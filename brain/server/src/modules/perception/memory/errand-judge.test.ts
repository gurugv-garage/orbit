/**
 * The errand judge's CODE half: reading its answer, and refusing to invent one.
 *
 * The judgement itself belongs to the model (that is the whole point — see
 * docs/stupid-hacks.md §1). What is testable here is that a malformed, empty or
 * junk answer produces NO errand, and that a good answer is read faithfully:
 * a bad parse writes a durable row nobody asked for.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseErrandJudgment, errandJudgePrompt, ERRAND_JUDGE_SYSTEM } from './errand-judge.js';

test('a plain "no errand" answer yields nothing', () => {
  assert.equal(parseErrandJudgment('{"errand": null}'), null);
  assert.equal(parseErrandJudgment('{"errand":null}\n'), null);
});

test('junk, empty and malformed answers yield nothing — never a guess', () => {
  for (const bad of ['', '   ', 'no', 'I think they wanted a reminder', '{', '{"errand":', 'null',
    '{"errand": {}}', '{"errand": {"claim": ""}}', '{"errand": {"claim": "ok"}}'.replace('ok', 'a')]) {
    assert.equal(parseErrandJudgment(bad), null, JSON.stringify(bad));
  }
});

test('a fenced answer is read (models wrap JSON in ```)', () => {
  const out = parseErrandJudgment('```json\n{"errand": {"claim": "call mum", "minutes": 10}}\n```')!;
  assert.equal(out.claim, 'call mum');
  assert.equal(out.minutes, 10);
});

test('the timing fields are read in order of how specific they are', () => {
  // minutes wins over everything
  const a = parseErrandJudgment('{"errand":{"claim":"x y","minutes":7,"at":"19:20","when":"soon"}}')!;
  assert.equal(a.minutes, 7);
  assert.equal(a.at, undefined);
  assert.equal(a.when, undefined);
  // then a clock time
  const b = parseErrandJudgment('{"errand":{"claim":"x y","at":"19:20","when":"soon"}}')!;
  assert.equal(b.at, '19:20');
  assert.equal(b.when, undefined);
  // then a window
  assert.equal(parseErrandJudgment('{"errand":{"claim":"x y","when":"Tomorrow Morning"}}')!.when, 'tomorrow morning');
});

test('an errand with no time at all still lands, rather than being lost', () => {
  // the judge said there IS an errand but gave no timing — the promise is real,
  // so it gets the soonest window rather than being dropped on the floor
  assert.equal(parseErrandJudgment('{"errand":{"claim":"water the plants"}}')!.when, 'soon');
});

test('nonsense timing is ignored, not trusted', () => {
  assert.equal(parseErrandJudgment('{"errand":{"claim":"x y","minutes":-5}}')!.when, 'soon');
  assert.equal(parseErrandJudgment('{"errand":{"claim":"x y","minutes":"soon"}}')!.when, 'soon');
  assert.equal(parseErrandJudgment('{"errand":{"claim":"x y","at":"half seven"}}')!.when, 'soon');
  // a delay longer than a day is capped, not stored as-is
  assert.equal(parseErrandJudgment('{"errand":{"claim":"x y","minutes":99999}}')!.minutes, 24 * 60);
});

test('repeat and subject are read only when they are the real values', () => {
  const a = parseErrandJudgment('{"errand":{"claim":"wind the clock","when":"tonight","repeat":"daily","subject":"Guru"}}')!;
  assert.equal(a.repeat, 'daily');
  assert.equal(a.subject, 'guru', 'normalised');
  const b = parseErrandJudgment('{"errand":{"claim":"x y","when":"soon","repeat":"sometimes"}}')!;
  assert.equal(b.repeat, undefined, 'an unknown cadence is dropped, not invented');
});

test('the prompt carries both sides of the exchange and the current time', () => {
  const p = errandJudgePrompt('the plants need watering this evening, set that up',
    "Got it! I'll remind you this evening.", 'Monday, August 10, 2026 at 9:45 AM');
  assert.match(p, /the plants need watering this evening/);
  assert.match(p, /I'll remind you this evening/, "the bot's own reply is evidence");
  assert.match(p, /Monday, August 10, 2026/, 'so "in ten minutes" can be resolved');
});

test('the instructions make "no errand" the easy answer', () => {
  assert.match(ERRAND_JUDGE_SYSTEM, /MOST EXCHANGES ARE NOT ERRANDS/);
  assert.match(ERRAND_JUDGE_SYSTEM, /When in doubt answer null/);
  // and keep the finding-out half of a job, which is what the regexes lost
  assert.match(ERRAND_JUDGE_SYSTEM, /KEEP the finding-out part/);
});
