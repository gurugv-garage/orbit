/**
 * The RANKER (docs/inprogress/memory-v2.md §5.1) — ONE scoring function behind
 * BOTH read paths: the passive grounding slice (push, §5.2) and recall_memory
 * (pull, §5.3). Pure: candidates in, scored candidates out. No SQL, no network.
 *
 * The rule that makes this a redesign rather than a tweak: NOTHING HERE IS A
 * FILTER. v1's `type`/`subject` were SQL WHERE clauses, so a model asking for
 * `type:'event'` against a store that only writes `'fact'` got a guaranteed
 * zero — that is exactly how the bot missed a birthday it had been told
 * (session s-5t8k). Here they are score boosts: a wrong hint reorders the
 * results, it can never empty them.
 *
 * What the terms mean:
 *   relevance  — does this answer the question being asked
 *   importance — does this matter long-term (NOT "is it true": confidence is a
 *                truth signal for the model's hedging, never a retrieval one;
 *                ranking on it is how 0.9-confidence chatter crowded out a
 *                0.7-confidence told fact in every v1 turn)
 *   recency    — newer first, but with a FLOOR: old durables fade, never die
 *   observed   — a person told us beats the extractor's guess, all else equal
 */

import { cosine, normSubject, type BeliefType, type BeliefWithVector } from './belief.js';

/**
 * TWO SIGNALS OF RELEVANCE, both measured on the real store before being wired
 * (src/dev/bench-embedders.ts, 2026-08-09):
 *
 *   • LEXICAL (this function) — pure code, microseconds. Wins whenever the
 *     question reuses the belief's words, which is most of the time: 6/8 probes
 *     top-1, versus 4/8 for the best embedder.
 *   • SEMANTIC (cosine over embeddings) — the only thing that catches a question
 *     phrased in different words than the belief. "What is so special about
 *     today?" scores 0.00 lexically against "birthday is August 6th", and that
 *     exact query is what started this rewrite.
 *
 * Neither subsumes the other, so `rankBeliefs` takes the max of the two. Running
 * both on every turn is affordable only because the embedder is local: MiniLM
 * embeds a query in ~9ms against Gemini's ~466ms.
 */

/** Content words of a phrase (3+ chars) — the unit lexical relevance compares. */
function contentWords(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
}

/** Words too common to be evidence of anything (they match everything). */
const STOP = new Set(['the', 'and', 'you', 'your', 'yours', 'are', 'was', 'were', 'has', 'have', 'had',
  'for', 'that', 'this', 'with', 'about', 'what', 'when', 'where', 'who', 'why', 'how', 'not', 'but',
  'can', 'did', 'does', 'done', 'get', 'got', 'his', 'her', 'their', 'they', 'them', 'she', 'him',
  'its', 'from', 'into', 'out', 'off', 'any', 'all', 'some', 'there', 'here', 'now', 'then', 'tell',
  'say', 'said', 'know', 'think', 'like', 'just', 'really', 'very', 'much', 'more', 'thing', 'things']);

/**
 * Lexical query↔claim relevance in [0,1]: the share of the query's meaningful
 * words that appear in the belief, with a prefix match so "birthdays" hits
 * "birthday". Returns 0 when the query carries no content words, which lets the
 * caller drop the term rather than score everything alike.
 */
export function lexicalRelevance(query: string, subject: string, claim: string): number {
  const q = contentWords(query).filter((w) => !STOP.has(w));
  if (!q.length) return 0;
  const hay = contentWords(`${subject} ${claim}`);
  if (!hay.length) return 0;
  let hits = 0;
  for (const w of new Set(q)) {
    if (hay.some((h) => h === w || (w.length >= 4 && (h.startsWith(w) || w.startsWith(h))))) hits++;
  }
  return hits / new Set(q).size;
}

/** Fixed weights (§5.1). Constants, not env knobs: they're validated by the
 *  replay set, and a change here is a code change with a test to update. */
export const W = { relevance: 0.50, importance: 0.25, recency: 0.15, observed: 0.10, hint: 0.05 } as const;

/** Recency half-life + floor: a belief a month old still scores meaningfully. */
export const RECENCY_HALF_LIFE_MS = 7 * 24 * 3600_000;
export const RECENCY_FLOOR = 0.25;

/** A row with no comparable vector (never embedded, or embedded by a DIFFERENT
 *  model) scores NEUTRAL on relevance rather than 0 — otherwise the backfill
 *  queue and any model swap would silently bury real beliefs (v1's cosine
 *  returned 0 for a dimension mismatch, with no way to notice). */
export const NEUTRAL_RELEVANCE = 0.5;

/** The passive slice's cut (§5.2). */
export const PASSIVE_TOP_K = 6;
export const PASSIVE_MIN_SCORE = 0.35;

export interface RankHints { subject?: string; type?: BeliefType }

/** Per-term breakdown — surfaced by the console so "why didn't X surface?" is
 *  answerable by looking, not by re-deriving the arithmetic (§5.5). */
export interface ScoreParts {
  relevance: number; importance: number; recency: number; observed: number; hints: number;
}
export interface Ranked<T> { belief: T; score: number; parts: ScoreParts }

export function recencyScore(validFrom: number, now: number): number {
  const age = Math.max(0, now - validFrom);
  const decayed = Math.pow(0.5, age / RECENCY_HALF_LIFE_MS);
  return RECENCY_FLOOR + (1 - RECENCY_FLOOR) * decayed;
}

/**
 * Score + sort candidates, best first. `queryVector` absent (no query, or the
 * embedder was down/slow) → the relevance term DROPS and the remaining weights
 * renormalize, so a query-less recall is still a sensible ranking rather than a
 * differently-scaled one.
 */
export function rankBeliefs<T extends BeliefWithVector>(
  candidates: T[],
  queryVector: Float32Array | null,
  hints: RankHints,
  now: number,
  k: number,
  /** the raw query text — enables the LEXICAL relevance tier when no vector is
   *  available (the passive slice never waits on an embedding). */
  queryText?: string,
): Array<Ranked<T>> {
  const useRelevance = !!queryVector?.length || !!queryText?.trim();
  // renormalize so scores stay comparable across query/no-query calls
  const total = useRelevance
    ? W.relevance + W.importance + W.recency + W.observed
    : W.importance + W.recency + W.observed;
  const wRel = useRelevance ? W.relevance / total : 0;
  const wImp = W.importance / total, wRec = W.recency / total, wObs = W.observed / total;

  const wantSubject = normSubject(hints.subject);
  const hasText = !!queryText?.trim();
  const scored = candidates.map((b) => {
    // BOTH SIGNALS, whichever is stronger. Measured on the real store
    // (bench-embedders.ts, 2026-08-09): lexical wins when the question reuses
    // the belief's words ("when is my birthday"), and ONLY the vector catches
    // the case that started all this — "what is so special about today" shares
    // no word with "birthday is August 6th" and scores 0.00 lexically. Taking
    // the max means either kind of evidence can surface a belief, and neither
    // dilutes the other; averaging would have let a lexical zero drag a strong
    // semantic hit below the passive cut.
    const lex = hasText ? lexicalRelevance(queryText!, b.subject, b.claim) : 0;
    const sem = queryVector?.length
      ? (b.vector && b.vector.length === queryVector.length
        ? Math.max(0, cosine(queryVector, b.vector))
        : NEUTRAL_RELEVANCE)
      : 0;
    const relevance = !useRelevance ? 0 : Math.max(lex, sem);
    const recency = recencyScore(b.validFrom, now);
    const observed = b.derivation === 'observed' ? 1 : 0;
    let hits = 0;
    if (wantSubject && normSubject(b.subject) === wantSubject) hits++;
    if (hints.type && b.type === hints.type) hits++;
    const parts: ScoreParts = {
      relevance: wRel * relevance,
      importance: wImp * b.importance,
      recency: wRec * recency,
      observed: wObs * observed,
      hints: W.hint * hits,
    };
    const score = parts.relevance + parts.importance + parts.recency + parts.observed + parts.hints;
    return { belief: b, score, parts };
  });
  scored.sort((a, b) => b.score - a.score || b.belief.validFrom - a.belief.validFrom);
  return scored.slice(0, Math.max(1, k));
}

/**
 * The passive slice (§5.2): rank, cut at the score floor, cap at 6.
 *
 * Takes the utterance as TEXT, not a vector — this runs on every turn, so it
 * uses the lexical tier and never touches the network. `queryVector` stays
 * available for callers that already hold one (tests, or a future local
 * embedder fast enough for the turn path).
 */
export function passiveSlice<T extends BeliefWithVector>(
  candidates: T[], queryText: string | undefined, now: number, queryVector: Float32Array | null = null,
): Array<Ranked<T>> {
  return rankBeliefs(candidates, queryVector, {}, now, PASSIVE_TOP_K, queryText)
    .filter((r) => r.score >= PASSIVE_MIN_SCORE);
}

/**
 * Render the "What you already know" block. BOTH axes are shown: the model
 * needs confidence to hedge ("you told me" vs "I think I saw") and importance
 * explains why this line is in front of it. Returns '' when nothing clears the
 * bar — grounding then omits the section entirely.
 */
export function renderBeliefSlice(
  rows: Array<{ subject: string; claim: string; confidence: number; importance: number }>,
): string {
  const lines = rows
    .filter((b) => b.claim.trim())
    .map((b) => `• ${b.subject ? `${b.subject}: ` : ''}${b.claim.trim()}`
      + ` (belief — conf ${b.confidence.toFixed(2)}, matters ${b.importance.toFixed(2)})`);
  if (!lines.length) return '';
  return 'What you already know (durable beliefs — may be imperfect; weigh by confidence):\n'
    + lines.join('\n');
}
