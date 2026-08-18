/**
 * Goals — what you actually sat down to fix.
 *
 * Nobody opens this wanting 28 examples of `set_zoom`. You open it thinking
 * "it answers when people aren't talking to it" or "it never uses its tools".
 * A goal sets the filters and the target shape, so you never have to translate
 * a behaviour you care about into a tool name in our data model.
 *
 * Each one says plainly what it selects — a goal that quietly picks the wrong
 * turns is worse than no goal.
 */

export interface Goal {
  id: string; label: string; blurb: string;
  filters: { trigger?: string; outcome?: string; minWords?: number; tool?: string };
  /** 'balanced' spreads the target evenly across tools; 'production' mirrors real traffic. */
  preset: 'balanced' | 'production';
}

export const GOALS: Goal[] = [
  {
    id: 'tools', label: 'use its tools properly',
    blurb: 'turns where the bot actually called something — the cases that catch it answering in-head instead of using a tool',
    filters: { trigger: 'user', outcome: 'tool', minWords: 4 }, preset: 'balanced',
  },
  {
    id: 'addressing', label: 'know when it is being spoken to',
    blurb: 'ordinary spoken turns, including the short ones — where it should answer, and where it should stay out of it',
    filters: { trigger: 'user', minWords: 0 }, preset: 'production',
  },
  {
    id: 'brevity', label: 'keep its replies short',
    blurb: 'turns where it spoke; the labels cap length, so rambling fails',
    filters: { trigger: 'user', outcome: 'spoke', minWords: 4 }, preset: 'production',
  },
  {
    id: 'mistakes', label: 'stop repeating known mistakes',
    blurb: 'turns that errored — the ones that already went wrong once',
    filters: { trigger: 'user', outcome: 'error' }, preset: 'balanced',
  },
  {
    id: 'everything', label: 'browse everything',
    blurb: 'no opinion — all recorded turns, newest first',
    filters: { trigger: '', minWords: 0 }, preset: 'production',
  },
];
