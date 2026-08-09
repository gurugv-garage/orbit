/**
 * The CURATOR (docs/inprogress/memory-v2.md §4.8) — the lifecycle owner. An LLM
 * looks at everything the bot believes and proposes keep / forget / merge;
 * CODE decides what may actually happen.
 *
 * Why an LLM at all: deciding that four rows about tea are one habit, or that
 * "guru asked what time it is" was never worth keeping, is judgment. Why guards
 * around it: a model that hallucinates one id must not be able to delete a
 * person's stated birthday. So — judgment at the judgment node, enforcement in
 * code (the 2026-07-17 lesson, and the reason v1's replacement-by-nothing left
 * a 70%-junk store).
 *
 * DRY-RUN FIRST: `plan()` returns decisions and touches nothing. `apply()` runs
 * them through the guards. The console shows a plan, a human approves it, and
 * only then does anything change — which is also how the v1 → v2 migration
 * reviews its own first pass (§6).
 */

import type { Belief, BeliefStore, Actor } from './belief.js';

/** Never auto-forget more than this share of a bot's active beliefs in one
 *  pass — a runaway model can prune, it cannot wipe. */
export const FORGET_CAP_RATIO = 0.4;

export interface CuratorDecision {
  action: 'keep' | 'forget' | 'merge';
  /** the belief(s) this decision is about (8-char handles or full ids) */
  ids: string[];
  /** merge only: the consolidated claim + its axes */
  claim?: string;
  subject?: string;
  type?: string;
  importance?: number;
  /** the model's stated reason — shown in the console, stored in the op log */
  reason?: string;
}

export interface CuratorPlan {
  decisions: CuratorDecision[];
  /** decisions the guards will refuse, with why — surfaced BEFORE applying so
   *  the console can show the model's overreach instead of hiding it. */
  refusals: Array<{ decision: CuratorDecision; why: string }>;
}

export interface ApplyResult { forgotten: number; merged: number; kept: number; refused: number }

export const CURATOR_SYSTEM = [
  'You are a personal robot tidying your own long-term memory. You are shown beliefs you',
  'currently hold.',
  '',
  // ONLY CHANGES. Asking for a verdict per belief made the reply ~120 JSON objects
  // long, which blew past the 60s generation timeout on every pass — the curator
  // failed silently and repeatedly, burning a call each tick and tidying nothing
  // (found live, 2026-08-09). Listing only what should change makes the output
  // proportional to the work, not to the store.
  'List ONLY the beliefs that should CHANGE. Anything you do not mention is kept — that is the',
  'default and the common case. Say nothing about a belief that is fine.',
  '',
  'FORGET a belief that is: a passing pleasantry or one-off exchange with no lasting meaning',
  '("asked me what time it is", "said hello"), a transient scene detail ("someone was on the',
  'stairs"), something that was only ever true for a moment, or a duplicate of a better-worded',
  'belief you are keeping.',
  '',
  'MERGE several beliefs that say the same thing, or that together reveal one durable pattern,',
  'into a single clearer belief. Prefer a TRAIT when repeated events reveal a habit ("guru drinks',
  'tea in the morning" + "guru made tea after lunch" → trait "guru drinks tea through the day").',
  'Keep the merged claim faithful to what the originals actually support — do not invent detail.',
  '',
  'KEEP (by not mentioning) anything durable: names, relationships, preferences, commitments,',
  'dates, roles, traits. When in doubt, KEEP — forgetting is the destructive option. Beliefs',
  'marked "told" came from a person\'s own words; treat them as precious and never propose',
  'forgetting them.',
  '',
  'An EMPTY list is a perfectly good answer for a tidy store.',
  '',
  'Return STRICT JSON only: {"decisions":[{"action":"forget|merge","ids":["<id>",...],',
  '"claim":"<merged claim, merge only>","subject":"<subject, merge only>","type":"<type, merge',
  'only>","importance":<0..1, merge only>,"reason":"<short why>"}]}',
].join('\n');

/** Render the belief set for the model — ids it can name, both axes, and the
 *  provenance word it must respect. */
export function renderForCurator(beliefs: Belief[], now = Date.now()): string {
  return beliefs.map((b) => {
    const days = Math.max(0, Math.round((now - b.validFrom) / 86_400_000));
    const seen = b.lastRecalledAt ? `, last recalled ${Math.round((now - b.lastRecalledAt) / 86_400_000)}d ago` : ', never recalled';
    return `[${b.id.slice(0, 8)}] (${b.type}${b.subject ? ` about ${b.subject}` : ''}, `
      + `${b.derivation === 'observed' ? 'TOLD' : 'derived'}, conf ${b.confidence.toFixed(2)}, `
      + `matters ${b.importance.toFixed(2)}, ${days}d old${seen}) ${b.claim}`;
  }).join('\n');
}

export function parseCuratorReply(raw: string): CuratorDecision[] {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return [];
  try {
    const parsed = JSON.parse(m[0]) as { decisions?: CuratorDecision[] };
    return (parsed.decisions ?? []).filter((d) => d && Array.isArray(d.ids) && d.ids.length > 0);
  } catch { return []; }
}

/**
 * Check decisions against the guards WITHOUT applying anything. Splits into
 * what may run and what is refused (and why) — the refusals are the interesting
 * half: they are where the model tried to do something it may not.
 */
export function plan(store: BeliefStore, botId: string, decisions: CuratorDecision[]): CuratorPlan {
  const active = store.list({ botId, limit: 10_000 });
  const byId = new Map(active.map((b) => [b.id, b]));
  const resolve = (handle: string): Belief | undefined => {
    let id: string | undefined;
    try { id = store.resolveId(botId, handle); } catch { return undefined; }  // ambiguous
    return id ? byId.get(id) : undefined;
  };
  const cap = Math.max(1, Math.floor(active.length * FORGET_CAP_RATIO));

  const ok: CuratorDecision[] = [];
  const refusals: CuratorPlan['refusals'] = [];
  let forgetCount = 0;

  for (const d of decisions) {
    const resolved = d.ids.map(resolve);
    if (resolved.some((b) => !b)) {
      refusals.push({ decision: d, why: 'names a belief that does not exist (or is ambiguous)' });
      continue;
    }
    const beliefs = resolved as Belief[];
    if (d.action === 'forget') {
      const told = beliefs.find((b) => b.derivation === 'observed');
      if (told) {
        refusals.push({ decision: d, why: `"${told.claim}" was told by a person — a human must approve forgetting it` });
        continue;
      }
      if (forgetCount + beliefs.length > cap) {
        refusals.push({ decision: d, why: `would exceed the per-pass forget cap (${cap} of ${active.length})` });
        continue;
      }
      forgetCount += beliefs.length;
    }
    if (d.action === 'merge') {
      if (!d.claim?.trim()) { refusals.push({ decision: d, why: 'merge without a claim' }); continue; }
      if (beliefs.length < 2) { refusals.push({ decision: d, why: 'merge of a single belief' }); continue; }
    }
    ok.push(d);
  }
  return { decisions: ok, refusals };
}

/**
 * Apply an already-guarded plan. A merge writes the consolidated belief FIRST
 * (carrying a `belief:<id>` lineage edge per folded row, so every folded
 * handle still resolves forward — §3.3), then retires the originals.
 */
export function apply(
  store: BeliefStore, botId: string, p: CuratorPlan, actor: Actor = 'curator', gate = 0.5,
): ApplyResult {
  const out: ApplyResult = { forgotten: 0, merged: 0, kept: 0, refused: p.refusals.length };
  for (const d of p.decisions) {
    const ids = d.ids.map((h) => { try { return store.resolveId(botId, h); } catch { return undefined; } })
      .filter((id): id is string => !!id);
    if (!ids.length) continue;
    if (d.action === 'keep') { out.kept += ids.length; continue; }

    if (d.action === 'forget') {
      for (const id of ids) if (store.forget(botId, id, actor, d.reason ?? '')) out.forgotten++;
      continue;
    }

    // merge: the survivors' provenance is the strongest of the folded rows —
    // consolidating things a person told you does not make them hearsay.
    const folded = ids.map((id) => store.get(botId, id)).filter((b): b is Belief => !!b && b.status === 'active');
    if (folded.length < 2) continue;
    const observed = folded.some((b) => b.derivation === 'observed');
    // A MERGE MUST CLEAR THE SAME BAR AS ANY OTHER WRITE. Left unchecked, the
    // curator folds two worthless rows into one worthless row that is NEWER and
    // has never been judged — it did exactly that with "Guru instructed Orbit to
    // attempt 'faith follow' … then informed Orbit it has a bug", laundering two
    // transcript lines into a fresh belief. Below the gate, the folded rows are
    // simply retired and nothing takes their place.
    const mergedImportance = d.importance ?? Math.max(...folded.map((b) => b.importance));
    if (!observed && mergedImportance < gate) {
      for (const b of folded) if (store.forget(botId, b.id, actor, d.reason ?? 'merged away (below the bar)')) out.forgotten++;
      continue;
    }
    const mergedId = store.remember({
      botId,
      type: (d.type as Belief['type']) ?? 'trait',
      subject: d.subject ?? folded[0]!.subject,
      claim: d.claim!.trim(),
      confidence: Math.max(...folded.map((b) => b.confidence)),
      importance: mergedImportance,
      derivation: observed ? 'observed' : 'derived',
      lineage: folded.map((b) => ({ sourceKind: 'belief', sourceId: b.id })),
    }, actor, d.reason ?? 'merged');
    for (const b of folded) store.forget(botId, b.id, actor, `merged into ${mergedId.slice(0, 8)}`);
    store.logExternal({
      botId, beliefId: mergedId, op: 'merge', actor,
      confBefore: null, confAfter: null, impBefore: null, impAfter: d.importance ?? null,
      note: `folded ${folded.length}: ${folded.map((b) => b.id.slice(0, 8)).join(', ')}`,
    });
    out.merged++;
  }
  return out;
}
