/**
 * Coverage — target distribution vs what the dataset actually holds.
 *
 * This is the instrument the harvest screen is steered by, so two things matter
 * more than the arithmetic:
 *
 *  - TARGETS ARE MEASURED, NOT INVENTED. The default target distribution is the
 *    production tag histogram. A deviation is then a visible choice rather than
 *    an unnoticed guess. (The bench's own case mix drifted this way unnoticed:
 *    `move` is 25% of cases against ~10% of real tool calls.)
 *  - HARVESTED AND SYNTHESISED ARE COUNTED SEPARATELY. A meter that lets
 *    authored examples satisfy a quota reports coverage of real traffic that
 *    you do not have. 23 of 41 tools have under 20 production examples, so this
 *    is the normal case, not an edge case.
 */

import { listCandidates, productionHistogram } from './candidates.js';
import { getDataset, items } from './store.js';
import type { Coverage, CoverageRow } from './types.js';

/** Default targets: the measured production distribution. */
export function defaultTargets(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { tag, pct } of productionHistogram()) out[tag] = pct;
  return out;
}

/** How many production examples exist per tag — the ceiling on `harvested`. */
export function availableByTag(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { tag, count } of productionHistogram()) out[tag] = count;
  return out;
}

/**
 * Coverage for one dataset against a size goal.
 * `unreachable` names tags whose target cannot be met from real traffic at all
 * — the answer to "is this distribution reachable by harvesting?", which is the
 * question slice 1 exists to settle.
 */
export function coverage(datasetId: string, goal = { train: 800, eval: 300 }): Coverage {
  const ds = getDataset(datasetId);
  if (!ds) throw new Error(`no dataset ${datasetId}`);
  const targets = Object.keys(ds.targets).length ? ds.targets : defaultTargets();
  const available = availableByTag();
  const all = items(datasetId);

  const have = {
    train: all.filter((i) => i.split === 'train').length,
    eval: all.filter((i) => i.split === 'eval').length,
  };
  const totalGoal = goal.train + goal.eval;

  const tags = new Set([...Object.keys(targets), ...all.map((i) => i.tag)]);
  const rows: CoverageRow[] = [...tags].map((tag) => {
    const mine = all.filter((i) => i.tag === tag);
    const synthesised = mine.filter((i) => i.provenance === 'synthesised').length;
    const targetPct = targets[tag] ?? 0;
    return {
      tag,
      targetPct,
      targetCount: Math.round(targetPct * totalGoal),
      harvested: mine.length - synthesised,
      synthesised,
      total: mine.length,
      available: available[tag] ?? 0,
    };
  }).sort((a, b) => (b.targetCount - b.total) - (a.targetCount - a.total));

  return {
    datasetId, goal, have, rows,
    unreachable: rows.filter((r) => r.targetCount > r.available).map((r) => r.tag),
  };
}

/** Candidate pool size per tag, for the "can I even fill this?" question. */
export function poolSize(): number {
  return listCandidates({ limit: 1e9 }).total;
}
