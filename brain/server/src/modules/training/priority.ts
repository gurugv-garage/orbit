/**
 * Review ordering.
 *
 * You will review about twenty items, not three hundred. That is not a failure
 * of will — it is the honest budget for a chore, and a design that needs 100
 * focused minutes produces a half-labelled set, which is worse than none
 * because the bias is invisible.
 *
 * So the queue is ordered so the FIRST twenty are worth the most, rather than
 * being whatever happened most recently.
 */

import type { DatasetItem } from './types.js';

export interface Scored { item: DatasetItem; score: number; why: string[] }

/**
 * Higher is reviewed sooner. Deliberately simple and legible — this decides
 * what a person spends attention on, so it should be arguable, not opaque.
 */
export function priority(item: DatasetItem, gapByTag: Record<string, number>): Scored {
  const why: string[] = [];
  let score = 0;

  const gap = gapByTag[item.tag] ?? 0;
  if (gap > 0) { score += Math.min(gap, 30); why.push(`${item.tag} is ${gap} under target`); }

  const calls = item.target?.tools?.length ?? 0;
  if (calls > 0) { score += 12; why.push(`the turn used ${calls === 1 ? 'a tool' : `${calls} tools`}`); }
  if (calls > 1) { score += 6; why.push('multi-step'); }

  const spoken = (item.target?.speech ?? '').trim();
  if (!spoken && !calls) { score -= 15; why.push('nothing happened in this turn'); }

  const words = item.input.prompt.trim().split(/\s+/).length;
  if (words <= 3) { score -= 10; why.push('very short utterance'); }
  if (words >= 8) { score += 4; why.push('substantial utterance'); }

  return { item, score, why };
}

export function orderForReview(items: DatasetItem[], gapByTag: Record<string, number>): Scored[] {
  return items.map((i) => priority(i, gapByTag)).sort((a, b) => b.score - a.score);
}
