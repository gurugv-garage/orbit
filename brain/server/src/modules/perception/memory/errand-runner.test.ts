/**
 * The errand clock — WHEN a due errand is actually raised.
 *
 * The behaviour under test is the one that kept failing live: an errand that is
 * due must be raised promptly, must not be raised while someone is mid-sentence,
 * must survive a failed raise, and must not wake a sleeping house.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeErrandTick, mayRaise, inQuietHours, errandPrompt, type DueErrand } from './errand-runner.js';

const BOT = 'desk-1';
const MIN = 60_000;
const POLICY = { quietStartHour: 22, quietEndHour: 7, errandAwakeMs: 45 * MIN };
const errand = (id: string, claim = 'take the bins out'): DueErrand =>
  ({ id, claim, window: 'soon', times: 0, lastAt: null });

/** Drive exactly N passes — no timers, no sleeping, no flake. */
function run(d: Parameters<typeof makeErrandTick>[0], ticks = 1) {
  const tick = makeErrandTick(d);
  for (let i = 0; i < ticks; i++) tick();
}

function harness(over: Partial<Parameters<typeof makeErrandTick>[0]> = {}) {
  const raised: string[] = [];
  const done: string[] = [];
  const logs: string[] = [];
  let due: DueErrand[] = [errand('e1')];
  const deps = {
    bots: () => [BOT],
    due: () => due,
    policy: () => POLICY,
    conversing: () => false,
    raise: (_b: string, e: DueErrand) => { raised.push(e.id); return true; },
    delivered: (_b: string, id: string) => { done.push(id); due = due.filter((x) => x.id !== id); },
    log: (m: string) => logs.push(m),
    ...over,
  };
  return { deps, raised, done, logs, setDue: (d: DueErrand[]) => { due = d; } };
}

test('a due errand is raised and retired', () => {
  const h = harness();
  run(h.deps);
  assert.deepEqual(h.raised, ['e1']);
  assert.deepEqual(h.done, ['e1']);
});

test('nothing is raised while the bot is mid-conversation', () => {
  const h = harness({ conversing: () => true });
  run(h.deps);
  assert.deepEqual(h.raised, [], 'it waits for the sentence to end');
  assert.deepEqual(h.done, []);
});

test('a raise that nobody could take leaves the errand due', () => {
  // no agent / quiet mode / recording — the errand must come round again rather
  // than being marked delivered to a mouth that never spoke it.
  const h = harness({ raise: () => false });
  run(h.deps, 2);
  assert.deepEqual(h.done, [], 'never retired');
  assert.ok(h.logs.some((l) => /stays due/.test(l)), 'and it says so');
});

test('one errand per tick — it does not empty the queue in one breath', () => {
  const h = harness();
  h.setDue([errand('a'), errand('b'), errand('c')]);
  run(h.deps, 1);
  assert.deepEqual(h.raised, ['a'], 'only the first; the rest wait for the next pass');
  run(h.deps, 1);
  assert.deepEqual(h.raised, ['a', 'b'], 'which comes seconds later');
});

test('a throwing dependency does not kill the clock', () => {
  let calls = 0;
  let due: DueErrand[] = [errand('e9')];
  const h = harness({
    due: () => { calls++; if (calls === 1) throw new Error('sqlite busy'); return due; },
    delivered: (_b: string, id: string) => { due = due.filter((x) => x.id !== id); },
  });
  run(h.deps, 3);
  assert.deepEqual(h.raised, ['e9'], 'it recovered on the next pass, and only raised it once');
  assert.ok(h.logs.some((l) => /tick failed/.test(l)));
});

test('quiet hours hold an errand unless someone is plainly still up', () => {
  assert.equal(mayRaise(14, 6 * 60 * MIN, POLICY), true, 'a quiet afternoon is always fine');
  // the live failure this exists for: asked at 22:01, due 22:16
  assert.equal(mayRaise(22, 15 * MIN, POLICY), true, 'they are right there, still talking');
  assert.equal(mayRaise(3, 5 * 60 * MIN, POLICY), false, 'a sleeping house stays quiet');
  assert.equal(mayRaise(2, POLICY.errandAwakeMs, POLICY), true, 'the window is inclusive');
  assert.equal(mayRaise(2, POLICY.errandAwakeMs + 1, POLICY), false);
  // a nonsense knob must not silently mean "never"
  assert.equal(mayRaise(23, 10 * MIN, { ...POLICY, errandAwakeMs: -1 }), true);
});

test('quiet hours wrap midnight; start === end disables them', () => {
  for (const h of [22, 23, 0, 3, 6]) assert.equal(inQuietHours(h, 22, 7), true, `${h}:00 is quiet`);
  for (const h of [7, 12, 21]) assert.equal(inQuietHours(h, 22, 7), false, `${h}:00 is not`);
  for (const h of [0, 12, 23]) assert.equal(inQuietHours(h, 0, 0), false, 'disabled');
});

test('the trigger hands the model the JOB, not a line to read out', () => {
  const p = errandPrompt({ claim: 'check the stock market and tell me', window: 'in 10 minutes' });
  assert.match(p, /check the stock market and tell me/, 'the request survives verbatim in the prompt');
  assert.match(p, /Work out what it actually needs/, 'the model decides how to carry it out');
  assert.match(p, /report what you found/, 'including going and finding something out first');
  assert.doesNotMatch(p, /say it now/i, 'it is not framed as "read this reminder aloud"');
});

test('a repeating errand that has come round before is offered as a history', () => {
  const p = errandPrompt({ claim: 'water the plants', window: 'every morning', times: 3, lastAt: Date.now() - 86_400_000 });
  assert.match(p, /done this 3 times before/);
  assert.match(p, /whether it actually got done/, 'so it can ask rather than repeat itself');
});
