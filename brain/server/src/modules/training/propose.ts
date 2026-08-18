/**
 * Proposed eval labels.
 *
 * A proposal is DERIVED FROM WHAT THE RECORDED MODEL DID. That makes it a fast
 * starting point and a dangerous default: accept a queue of them unedited and
 * you have teacher-labeled eval data, where the teacher scores 100% by
 * construction and a model that FIXES its mistakes is marked wrong
 * (docs/inprogress/training-harvest.md).
 *
 * Two mitigations, both here rather than in the UI: proposals are deliberately
 * conservative (they assert only what is cheap to check and hard to argue
 * with), and every acceptance records whether a human changed it, so the share
 * of unedited acceptances is countable instead of invisible.
 */

import type { DatasetItem } from './types.js';

const MOOD_TAG = /^\s*\[(?:face|mood)\s*:\s*([a-z_-]+)\s*\]/i;

export interface Proposal {
  expect: Record<string, unknown>;
  /** why each assertion is there, shown next to it so a reviewer can judge it. */
  because: string[];
}

/** Propose an `expect` from the recorded turn. Conservative by design. */
export function propose(item: DatasetItem): Proposal {
  const speech = item.target?.speech ?? '';
  const calls = item.target?.tools ?? [];
  const spoken = speech.replace(/\[(?:face|mood)\s*:\s*[a-z_-]+\s*\]/gi, '').trim();
  const expect: Record<string, unknown> = {};
  const because: string[] = [];

  if (calls.length) {
    expect.tool = calls[0]!.name;
    because.push(`the recorded turn called ${calls.map((c) => c.name).join(', ')}`);
  } else {
    expect.noTool = true;
    because.push('the recorded turn called no tool');
  }

  if (spoken) {
    // round UP generously: the assertion should catch rambling, not pin the
    // model to the exact length the recorded one happened to produce.
    const cap = Math.max(120, Math.ceil((spoken.length * 1.5) / 20) * 20);
    expect.maxSpeechChars = cap;
    because.push(`it said ${spoken.length} chars; cap set to ${cap} to catch rambling, not to pin length`);
  } else {
    expect.silent = true;
    because.push('the recorded turn said nothing');
  }

  if (MOOD_TAG.test(speech)) {
    expect.moodTag = true;
    because.push('the reply opened with a [face:] mood tag');
  }

  return { expect, because };
}

/** True when the reviewer changed the proposal (drives expectSource). */
export function differs(proposed: Record<string, unknown>, accepted: Record<string, unknown>): boolean {
  return JSON.stringify(proposed) !== JSON.stringify(accepted);
}
