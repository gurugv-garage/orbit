/**
 * Sessions — because you remember evenings, not rows.
 *
 * 2,830 candidate rows is not how anyone recalls their own history. You know
 * "that Tuesday I was testing errands" and "that conversation at the desk was
 * real", and you can judge a whole session in a second where judging its rows
 * one at a time takes minutes.
 *
 * Test bursts are flagged rather than deleted: a run of near-identical
 * utterances in a short window is almost always scaffolding ("what is two plus
 * two? answer in one short sentence" x49), and harvesting it trains a model on
 * our test harness. Flagged, not hidden — it is a judgement, and the person who
 * was there gets to make it.
 */

import { listCandidates, type CandidateFilter } from './candidates.js';
import type { Candidate } from './types.js';

export interface SessionGroup {
  sessionId: string;
  from: number; to: number;
  count: number;
  /** how many of these turns are already in the dataset being built. */
  taken: number;
  /** distinct normalised utterances — low against `count` means repetition. */
  distinct: number;
  tags: string[];
  /** share of turns whose utterance repeats within the session. */
  repeatRatio: number;
  looksLikeTest: boolean;
  why: string | null;
  sample: string[];
}

/** A short window of heavily repeated phrasing reads as scaffolding. */
function judgeTest(count: number, distinct: number, spanMin: number): { is: boolean; why: string | null } {
  const repeat = count > 0 ? 1 - distinct / count : 0;
  if (count >= 6 && repeat >= 0.5) {
    return { is: true, why: `${count} turns but only ${distinct} distinct — ${Math.round(repeat * 100)}% repeats` };
  }
  if (count >= 10 && spanMin > 0 && count / spanMin >= 3) {
    return { is: true, why: `${count} turns in ${Math.round(spanMin)} min — burst` };
  }
  return { is: false, why: null };
}

export function listSessions(f: CandidateFilter, datasetId?: string): SessionGroup[] {
  const { rows } = listCandidates({ ...f, limit: 1e9, hideDuplicates: false }, datasetId);
  const by = new Map<string, Candidate[]>();
  for (const c of rows) {
    const arr = by.get(c.sessionId) ?? [];
    arr.push(c); by.set(c.sessionId, arr);
  }
  const out: SessionGroup[] = [];
  for (const [sessionId, cs] of by) {
    const ts = cs.map((c) => c.ts);
    const from = Math.min(...ts); const to = Math.max(...ts);
    const distinct = new Set(cs.map((c) => c.dedupKey)).size;
    const spanMin = (to - from) / 60000;
    const verdict = judgeTest(cs.length, distinct, spanMin);
    out.push({
      sessionId, from, to, count: cs.length, distinct,
      taken: cs.filter((c) => c.inDataset).length,
      tags: [...new Set(cs.map((c) => c.tag))].slice(0, 6),
      repeatRatio: cs.length ? 1 - distinct / cs.length : 0,
      looksLikeTest: verdict.is, why: verdict.why,
      sample: cs.slice(0, 3).map((c) => c.prompt),
    });
  }
  return out.sort((a, b) => b.to - a.to);
}
