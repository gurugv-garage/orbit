/**
 * WHEN an errand may be raised — the rule that decides whether the idle loop
 * speaks a reminder, extracted so it can be tested without a task process.
 *
 * The case that forced it: "remind me to go to sleep", asked at 22:01 and due at
 * 22:16 — sixteen minutes into quiet hours. Gating errands on quiet hours alone
 * suppressed it for eight hours and it was never raised at all. A night-time
 * reminder is exactly the kind someone means.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mayRaiseErrand, ERRAND_AWAKE_MS } from './picker.js';

const CFG = { quietStartHour: 22, quietEndHour: 7 };
const MIN = 60_000;

test('outside quiet hours an errand is always allowed', () => {
  assert.equal(mayRaiseErrand(14, 6 * 60 * MIN, CFG), true, 'a quiet afternoon');
  assert.equal(mayRaiseErrand(9, 90 * MIN, CFG), true);
});

test('inside quiet hours it needs someone plainly still awake', () => {
  // the live failure: asked at 22:01, due 22:16 — a voice minutes ago
  assert.equal(mayRaiseErrand(22, 15 * MIN, CFG), true, 'they are right there, still talking');
  assert.equal(mayRaiseErrand(23, 40 * MIN, CFG), true);
  // and the case the gate exists for
  assert.equal(mayRaiseErrand(3, 5 * 60 * MIN, CFG), false, 'a sleeping house stays quiet');
  assert.equal(mayRaiseErrand(23, 60 * MIN, CFG), false, 'an hour of silence reads as gone to bed');
});

test('the awake window is the boundary, inclusive', () => {
  assert.equal(mayRaiseErrand(2, ERRAND_AWAKE_MS, CFG), true);
  assert.equal(mayRaiseErrand(2, ERRAND_AWAKE_MS + 1, CFG), false);
});

test('quiet hours wrapping midnight are handled', () => {
  for (const h of [22, 23, 0, 3, 6]) {
    assert.equal(mayRaiseErrand(h, 5 * 60 * MIN, CFG), false, `${h}:00 is quiet`);
  }
  for (const h of [7, 12, 21]) {
    assert.equal(mayRaiseErrand(h, 5 * 60 * MIN, CFG), true, `${h}:00 is not`);
  }
});
