/**
 * DataSetType — what kind of set you are building, declared as composition.
 *
 * A type says "I need X of this and Y of that": named requirements with
 * counts, each carrying the harvest filter that FINDS more of it. The UI
 * renders a type as a needs list (have/need per requirement, one click to go
 * find), so collection is against a model instead of vibes.
 *
 * Two types to start, per the user's ask — in code, not config:
 *  - pipeline-smoke: the smallest set that exercises the whole pipeline
 *    (collect → label → run → export) in minutes. For testing the machinery.
 *  - bot-eval-v1: the real evaluation set. Counts follow the 2026-08-17 power
 *    analysis (~200 cases resolves a 10-point model gap; production traffic is
 *    86% chat, so tool-use is deliberately over-weighted vs production).
 */

import type { DatasetItem, Split } from './types.js';

export interface Requirement {
  id: string;
  label: string;
  split: Split;
  count: number;
  /** membership test against a stored item. */
  match: { tags?: string[]; anyTool?: boolean };
  /** harvest filter that finds candidates for this requirement. */
  find: { trigger?: string; outcome?: string; tool?: string; minWords?: number };
}

export interface DatasetType {
  id: string;
  label: string;
  blurb: string;
  requirements: Requirement[];
}

export const DATASET_TYPES: DatasetType[] = [
  {
    id: 'pipeline-smoke',
    label: 'pipeline smoke test',
    blurb: 'The smallest set that proves the machinery end to end — collect, label, run, export — in minutes. Not for real conclusions.',
    requirements: [
      { id: 'tooling', label: 'test cases where the bot used a tool', split: 'eval', count: 5,
        match: { anyTool: true }, find: { trigger: 'user', outcome: 'tool', minWords: 4 } },
      { id: 'chat', label: 'plain conversation test cases', split: 'eval', count: 5,
        match: { tags: ['chat'] }, find: { trigger: 'user', outcome: 'spoke', minWords: 4 } },
      { id: 'examples', label: 'examples to learn from (any kind)', split: 'train', count: 5,
        match: {}, find: { trigger: 'user', minWords: 4 } },
    ],
  },
  {
    id: 'bot-eval-v1',
    label: 'real bot evaluation',
    blurb: 'The set that can actually rank models: ~270 labelled cases resolves a ~10-point gap. Tool-use is over-weighted on purpose — production is 86% plain chat, which teaches nothing about tool discipline.',
    requirements: [
      { id: 'tooling', label: 'test cases where the bot should use a tool', split: 'eval', count: 120,
        match: { anyTool: true }, find: { trigger: 'user', outcome: 'tool', minWords: 4 } },
      { id: 'conversation', label: 'plain conversation & addressing test cases', split: 'eval', count: 150,
        match: { tags: ['chat'] }, find: { trigger: 'user', minWords: 0 } },
      { id: 'examples', label: 'tool-use examples to learn from', split: 'train', count: 100,
        match: { anyTool: true }, find: { trigger: 'user', outcome: 'tool', minWords: 4 } },
    ],
  },
];

export function datasetType(id: string | null | undefined): DatasetType | null {
  return DATASET_TYPES.find((t) => t.id === id) ?? null;
}

function matches(item: DatasetItem, r: Requirement): boolean {
  if (item.split !== r.split) return false;
  if (r.match.anyTool) return item.tag !== 'chat';
  if (r.match.tags) return r.match.tags.includes(item.tag);
  return true;
}

export interface Need {
  id: string; label: string; split: Split;
  have: number; need: number;
  find: Requirement['find'];
}

/** The needs list: how far each requirement is, given the set's items.
 *  Items count toward the FIRST requirement they match, so overlapping
 *  requirements never double-count one item. */
export function needsFor(typeId: string, items: DatasetItem[]): Need[] {
  const t = datasetType(typeId);
  if (!t) return [];
  const counts = new Map<string, number>();
  for (const item of items) {
    const r = t.requirements.find((x) => matches(item, x));
    if (r) counts.set(r.id, (counts.get(r.id) ?? 0) + 1);
  }
  return t.requirements.map((r) => ({
    id: r.id, label: r.label, split: r.split,
    have: counts.get(r.id) ?? 0, need: r.count, find: r.find,
  }));
}
