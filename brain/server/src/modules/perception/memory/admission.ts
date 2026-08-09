/**
 * ADMISSION (docs/inprogress/memory-v2.md §4.1–§4.4) — the ONE way a belief
 * enters the store, for both lanes:
 *
 *   Lane A "told"    — a person said it (the remember tool, remember_face's
 *                      details, a console write). Always admitted.
 *   Lane B "derived" — the extractor pulled it out of a span of perception.
 *                      IMPORTANCE-GATED: below the bar it is NOT stored at all,
 *                      because the span digest already recorded it. That gate
 *                      is the whole reason v2 doesn't re-accumulate the ~70%
 *                      ephemera v1 held ("asked me what's up" as a durable
 *                      belief, forever).
 *
 * Both lanes pass through `admit`, which owns the DIRECTION RULES (§4.4): a
 * derived observation may reinforce a told fact but may never rewrite its claim
 * or lower its numbers. v1's dedup was direction-blind — a weak re-extraction
 * (conf 0.45) overwrote a user-stated birthday and reset its recency.
 *
 * The LLM call lives here too (the extraction prompt), but every decision it
 * feeds is enforced by code below it: judgment at the judgment node, mechanics
 * in code.
 */

import type { BeliefStore, BeliefType, Derivation, LineageEdge, Actor } from './belief.js';
import { sameClaim } from './belief.js';

/** Below this, a derived claim is not worth durable storage (§4.2). A code
 *  constant, not a knob: it is a policy decision with a measurement behind it,
 *  and one that changes what the store PERMANENTLY keeps — the kind of thing
 *  that should move by a reviewed edit, not a stray env var. */
export const IMPORTANCE_GATE = 0.5;
/** An extractor may never be as sure as a person's own statement (§4.2). */
export const DERIVED_CONF_MAX = 0.8;
/** Lane A defaults (§4.1) — a person bothered to say it. */
export const TOLD_CONFIDENCE = 0.95;
export const TOLD_IMPORTANCE = 0.8;

export interface Candidate {
  botId: string;
  type: BeliefType;
  subject?: string;
  claim: string;
  confidence: number;
  importance: number;
  derivation: Derivation;
  lineage?: LineageEdge[];
  mediaRef?: string;
  /** did the caller actually pick `type`, or is it the default? (revise keeps
   *  the existing type when it was only a default) */
  typeExplicit?: boolean;
}

export type AdmitOutcome =
  | { action: 'stored'; id: string }
  | { action: 'reinforced'; id: string }
  | { action: 'revised'; id: string }
  | { action: 'rejected'; reason: string };

/**
 * Admit one candidate. Pure policy over the store's primitives — no network, no
 * LLM. Returns what actually happened so callers can log/report honestly.
 */
export function admit(store: BeliefStore, c: Candidate, actor: Actor): AdmitOutcome {
  const claim = c.claim.trim();
  if (!claim) return { action: 'rejected', reason: 'empty claim' };

  const derived = c.derivation === 'derived';
  const importance = Math.max(0, Math.min(1, c.importance));
  const confidence = Math.max(0, Math.min(1, derived ? Math.min(c.confidence, DERIVED_CONF_MAX) : c.confidence));

  // ── the importance gate (Lane B only): the episodic digest already has it ──
  if (derived && importance < IMPORTANCE_GATE) {
    return { action: 'rejected', reason: `importance ${importance.toFixed(2)} < ${IMPORTANCE_GATE}` };
  }

  // ── dedup + direction rules (§4.4) ──
  const existing = store.bySubject(c.botId, c.subject ?? '').find((b) => sameClaim(b.claim, claim));
  if (existing) {
    if (derived) {
      if (existing.derivation === 'observed') {
        // a machine guess may CONFIRM what a person told us, never rewrite it
        store.reinforce(c.botId, existing.id, { confidence }, actor, 'confirmed by perception');
        return { action: 'reinforced', id: existing.id };
      }
      // derived over derived: a surer reading supersedes, else it's more evidence
      if (confidence >= existing.confidence && claim !== existing.claim) {
        const id = store.revise(c.botId, existing.id, { claim, confidence, importance, type: c.type },
          actor, '', c.lineage);
        return id ? { action: 'revised', id } : { action: 'rejected', reason: 'lost a concurrent write' };
      }
      store.reinforce(c.botId, existing.id, { confidence }, actor, 'seen again');
      return { action: 'reinforced', id: existing.id };
    }
    // told: the person's latest word wins — but an identical restatement is
    // reinforcement, not a pointless new version
    if (claim === existing.claim) {
      store.reinforce(c.botId, existing.id, { confidence }, actor, 'said again');
      return { action: 'reinforced', id: existing.id };
    }
    // Keep the existing TYPE unless the caller genuinely chose one: `remember`'s
    // type arg is optional and defaults to 'fact', so a plain restatement would
    // otherwise demote a 'preference' or 'trait' to a bare fact.
    const id = store.revise(c.botId, existing.id,
      { claim, confidence, importance, type: c.typeExplicit ? c.type : existing.type,
        derivation: 'observed', mediaRef: c.mediaRef },
      actor, '', c.lineage);
    return id ? { action: 'revised', id } : { action: 'rejected', reason: 'lost a concurrent write' };
  }

  const id = store.remember({
    botId: c.botId, type: c.type, subject: c.subject, claim,
    confidence, importance, derivation: c.derivation, lineage: c.lineage, mediaRef: c.mediaRef,
  }, actor);
  return { action: 'stored', id };
}

/** Lane A helper — the tools/console path, with the told defaults applied. */
export function admitTold(
  store: BeliefStore,
  t: { botId: string; type?: BeliefType; subject?: string; claim: string; mediaRef?: string; lineage?: LineageEdge[] },
  actor: Actor,
): AdmitOutcome {
  return admit(store, {
    botId: t.botId, type: t.type ?? 'fact', typeExplicit: t.type != null, subject: t.subject, claim: t.claim,
    confidence: TOLD_CONFIDENCE, importance: TOLD_IMPORTANCE, derivation: 'observed',
    mediaRef: t.mediaRef, lineage: t.lineage,
  }, actor);
}

// ─────────────────────────── Lane B: the extractor ──────────────────────────

/**
 * The extraction prompt. Carried over from v1 nearly verbatim — it was NOT the
 * problem (its faithfulness rules were earned by a hallucinated pull-up bar) —
 * with ONE addition: `importance`, the second axis. v1 asked only "how sure are
 * you", so certainty had to stand in for worth, and transient chatter arrived
 * at 0.9 and outranked everything durable.
 */
export const EXTRACT_SYSTEM = [
  'You are a personal robot deciding what, from a stretch of your perception, is worth REMEMBERING',
  'as a durable belief — the kind of thing still true and useful long after this hour is forgotten.',
  '',
  'REMEMBER mostly about PEOPLE and what passes between you and them: a person\'s name, a preference',
  'or habit they reveal, their role, a relationship, a commitment or plan, something they asked or',
  'told you, how an interaction went. That is what a companion keeps. Do NOT catalogue the SCENERY —',
  'furniture, room layout, lights, windows, fixtures are not worth a belief; skip them.',
  '',
  'ADDRESSED vs OVERHEARD: speech tagged "[→ TO YOU]" was said to you — a real interaction worth',
  'remembering. Speech tagged "[overheard — not to you]" is room chatter / a video / another',
  'conversation you were NOT part of — do NOT store it as a fact about your relationship with',
  'anyone, and do NOT record its content as something someone told YOU.',
  '',
  'FAITHFULNESS IS EVERYTHING — this becomes permanent memory, so a wrong belief is one you will',
  'carry for weeks. VISION is a SMALL model that HALLUCINATES objects (it notoriously invents',
  '"gymnastic rings / a pull-up bar / exercise apparatus" from straps, hooks, or cables). NEVER store',
  'a claim that rests on a single vision line, or on vision alone — a durable belief needs speech or',
  'repeated, consistent evidence. When unsure, DON\'T remember it. An empty list is the common,',
  'correct answer for a quiet or ordinary stretch. Never invent.',
  '',
  'First, label what KIND of thing each one is — this decides whether it is kept at all:',
  '  state — something that stays true: a name, a relationship, a preference, a trait, a',
  '          commitment, a date, where something lives. "guru prefers tea." "guru\'s birthday is',
  '          August 6th." "the standup is at eleven."',
  '  event — something that HAPPENED once: anything someone asked, said, instructed, mentioned,',
  '          tried, or planned in the moment. "guru asked me to take a photo." "guru said bro."',
  '          "guru instructed me to check my memory." These are already in your timeline;',
  '          recording them as beliefs is how a memory turns into a transcript.',
  'If you catch yourself writing "asked", "told me", "instructed", "mentioned", "used the term",',
  'or "plans to" — it is an event. Label it honestly; do not relabel it to keep it.',
  '',
  'Score each on TWO SEPARATE axes — do not collapse them:',
  '  confidence — how sure you are it is TRUE (0.4–0.7 typical; only speech-corroborated goes higher)',
  '  importance — how much it will MATTER a month from now. A birthday, a name, a preference, a',
  '    commitment: high (0.7–1.0). A pleasantry, a passing remark, what someone did for a moment,',
  '    "asked me what time it is": LOW (0.0–0.3) — you can be certain it happened and it still does',
  '    not deserve a permanent belief.',
  '',
  'Write each claim in the THIRD PERSON as a standalone sentence ("guru\'s birthday is August 6th"),',
  'never first person — a claim in the speaker\'s voice reads later as if YOU said it.',
  '',
  'Return STRICT JSON only, no prose: {"beliefs":[{"subject":"<short entity, e.g. guru>","kind":',
  '"state|event","type":"<person|preference|fact|event|place|trait>","claim":"<the claim>",',
  '"confidence":<0..1>,"importance":<0..1>}]}',
].join('\n');

export interface ExtractedBelief {
  subject?: string; type?: string; claim?: string; confidence?: number; importance?: number;
  /** 'state' = stays true · 'event' = happened once (never becomes a belief, §4.2) */
  kind?: string;
}

/** Parse the extractor's reply. Tolerant of prose around the JSON (models add
 *  it); returns [] on anything unusable rather than throwing into the trim pass. */
export function parseExtraction(raw: string): ExtractedBelief[] {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return [];
  try {
    const parsed = JSON.parse(m[0]) as { beliefs?: ExtractedBelief[]; facts?: ExtractedBelief[] };
    return parsed.beliefs ?? parsed.facts ?? [];   // `facts` = v1's key, still accepted
  } catch { return []; }
}

const isType = (s: unknown): s is BeliefType =>
  typeof s === 'string' && ['person', 'preference', 'fact', 'event', 'place', 'trait'].includes(s);

/**
 * Turn parsed extractions into admitted beliefs. Every candidate carries the
 * span's lineage (§4.2: coarse but honest — the LLM is not asked for per-fact
 * evidence), and every REJECTION is logged, so the console can show what the
 * gate is throwing away rather than leaving it invisible.
 */
export function admitExtracted(
  store: BeliefStore, botId: string, items: ExtractedBelief[], lineage: LineageEdge[], actor: Actor = 'extractor',
): { stored: number; reinforced: number; revised: number; rejected: number } {
  const tally = { stored: 0, reinforced: 0, revised: 0, rejected: 0 };
  for (const it of items) {
    const claim = (it.claim ?? '').trim();
    if (!claim) { tally.rejected++; continue; }
    // EVENTS ARE NOT BELIEFS. The model self-scores importance generously — it
    // filed "Guru instructed Orbit to check its memory" at 1.00 — so importance
    // alone cannot hold the line. Asking WHAT KIND of thing this is instead is a
    // classification it can actually do, and the refusal then lives in code
    // rather than in a prompt sentence the model may ignore.
    if ((it.kind ?? '').toLowerCase() === 'event') {
      tally.rejected++;
      store.logExternal({
        botId, beliefId: '-', op: 'remember', actor,
        confBefore: null, confAfter: null, impBefore: null, impAfter: it.importance ?? null,
        note: `rejected: an event, not a belief — "${claim.slice(0, 80)}"`,
      });
      continue;
    }
    const out = admit(store, {
      botId,
      type: isType(it.type) ? it.type : 'fact',
      subject: it.subject,
      claim,
      confidence: typeof it.confidence === 'number' ? it.confidence : 0.5,
      importance: typeof it.importance === 'number' ? it.importance : 0.4,
      derivation: 'derived',
      lineage,
    }, actor);
    tally[out.action === 'rejected' ? 'rejected' : out.action]++;
    if (out.action === 'rejected') {
      // a dropped candidate is a DECISION; record it (v1 dropped silently)
      store.logExternal({
        botId, beliefId: '-', op: 'remember', actor,
        confBefore: null, confAfter: null, impBefore: null, impAfter: it.importance ?? null,
        note: `rejected: ${out.reason} — "${claim.slice(0, 80)}"`,
      });
    }
  }
  return tally;
}

/**
 * Retire every DERIVED belief that today's admission gate would refuse — the
 * retroactive application of §4.2 to rows that predate it.
 *
 * This exists because the v1 import grandfathered junk: v1's extractor had no
 * importance axis, the first `seedImportance` invented one from confidence, and
 * 421 of 695 rows on the live store ended up above a bar they had never cleared
 * (conversation logs — "asked me if I was broken", "was walking down the
 * stairs" — sitting as durable beliefs).
 *
 * Deterministic on purpose: one rule, no model, so what happens is explicable
 * and identical every run. TOLD beliefs are never touched, and forgetting is the
 * soft kind — the rows stay recoverable until the 90-day purge (§4.9).
 */
export function pruneBelowGate(
  store: BeliefStore, botId: string, dry: boolean, gate = IMPORTANCE_GATE,
): { candidates: number; pruned: number; sample: string[] } {
  const doomed = store.list({ botId, limit: 100_000 })
    .filter((b) => b.derivation === 'derived' && b.importance < gate);
  const sample = doomed.slice(0, 8).map((b) => `${b.subject}: ${b.claim}`.slice(0, 90));
  if (dry) return { candidates: doomed.length, pruned: 0, sample };
  let pruned = 0;
  for (const b of doomed) {
    if (store.forget(botId, b.id, 'prune', `below the admission gate (importance ${b.importance.toFixed(2)} < ${gate})`)) pruned++;
  }
  return { candidates: doomed.length, pruned, sample };
}
