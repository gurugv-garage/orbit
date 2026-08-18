/**
 * "Where am I, what do I do next, when am I done?"
 *
 * A person opening this needs those answered continuously, not in a manual.
 * The answer is computed from actual state, so it cannot drift from reality.
 *
 * On DONE: there is no finished dataset, but there are honest stopping points,
 * and they come from why you started —
 *   - 10 labelled cases is enough to run against your bot and learn something.
 *   - ~200 is where a 10-point difference between two models stops being noise.
 *   - ~680 is where 5 points does (two-proportion test, 80% power, p≈0.9).
 * Past that you are buying precision you probably do not need.
 */

export interface Progress {
  train: number; evalTotal: number; labelled: number; runnable: number; lastRunFails: number | null;
}

export interface Step {
  /** which numbered mode the user should be in. */
  go: 'harvest' | 'dataset' | 'review' | 'tryout' | null;
  headline: string;
  detail: string;
  /** 0..1 toward the nearest meaningful milestone, or null when not applicable. */
  toward: { label: string; have: number; goal: number } | null;
  done: boolean;
}

export const MILESTONES = [
  { at: 10, label: 'enough to try against your bot' },
  { at: 200, label: 'enough to tell two models apart (10-point gap)' },
  { at: 680, label: 'enough to resolve a 5-point gap' },
];

export function nextStep(hasDataset: boolean, p: Progress): Step {
  if (!hasDataset) {
    return { go: null, done: false, toward: null,
      headline: 'Name a set to start',
      detail: 'Everything you collect goes into one named set you can run, freeze and come back to.' };
  }
  if (p.train + p.evalTotal === 0) {
    return { go: 'harvest', done: false, toward: null,
      headline: 'Collect some turns',
      detail: 'Pick a goal above, then take a session or individual turns. Turns you want to JUDGE the bot on go to eval.' };
  }
  if (p.evalTotal === 0) {
    return { go: 'harvest', done: false, toward: null,
      headline: 'Nothing to test with yet',
      detail: `${p.train} turns are in train (things to learn from). Send some to eval — those become the cases you score the bot against.` };
  }
  if (p.labelled === 0) {
    return { go: 'review', done: false, toward: { label: MILESTONES[0]!.label, have: 0, goal: 10 },
      headline: `Label a few of your ${p.evalTotal} eval turns`,
      detail: 'Say what the bot SHOULD have done. Ten is enough to be worth running — you do not have to do them all.' };
  }
  if (p.labelled < 10) {
    return { go: 'review', done: false, toward: { label: MILESTONES[0]!.label, have: p.labelled, goal: 10 },
      headline: `${p.labelled} labelled — a few more and it is worth running`,
      detail: 'Keep going, or jump to step 4 now if you are impatient; it will run what you have.' };
  }
  if (p.lastRunFails == null) {
    return { go: 'tryout', done: false, toward: { label: MILESTONES[1]!.label, have: p.labelled, goal: 200 },
      headline: `Run your ${p.runnable} labelled cases against the bot`,
      detail: 'This is the point of the exercise: see which real turns it gets wrong.' };
  }
  if (p.lastRunFails > 0) {
    return { go: 'tryout', done: true, toward: { label: MILESTONES[1]!.label, have: p.labelled, goal: 200 },
      headline: `${p.lastRunFails} case${p.lastRunFails === 1 ? '' : 's'} your bot gets wrong`,
      detail: 'That is a usable result — go fix them. Label more only if you want to compare two models, where ~200 cases is where a 10-point difference stops being noise.' };
  }
  return { go: 'harvest', done: true, toward: { label: MILESTONES[1]!.label, have: p.labelled, goal: 200 },
    headline: 'Your bot passes everything here',
    detail: 'These cases are too easy to be informative. Collect harder turns — ones where it errored, or where you remember it behaving badly.' };
}
