/**
 * Reading a spoken delay out of the utterance (tools.ts `spokenDelayMinutes`).
 *
 * This is code doing a job the model demonstrably will not: told to pass
 * `minutes` for "in 7 minutes", it twice chose the vaguer `when: 'soon'` and
 * discarded the number, through two rewrites of the tool description. The words
 * are in the utterance; a regex reads them exactly.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spokenDelayMinutes } from './tools.js';

test('digits, in minutes and hours', () => {
  assert.equal(spokenDelayMinutes('remind me in 10 minutes to check the oven'), 10);
  assert.equal(spokenDelayMinutes('Hey orbit, remind me in 2 mins to go to sleep'), 2);
  assert.equal(spokenDelayMinutes('remind me in 7 min to take the bread out'), 7);
  assert.equal(spokenDelayMinutes('in 2 hours remind me to call back'), 120);
  assert.equal(spokenDelayMinutes('remind me in 1 hr'), 60);
});

test('the words people actually say', () => {
  assert.equal(spokenDelayMinutes('remind me in an hour to stretch'), 60);
  assert.equal(spokenDelayMinutes('remind me in a couple of hours'), 120);
  assert.equal(spokenDelayMinutes('remind me in a few minutes'), 3);
  assert.equal(spokenDelayMinutes('remind me in ten minutes'), 10);
  assert.equal(spokenDelayMinutes('remind me in thirty minutes'), 30);
});

test('no delay spoken → null, so the coarse window is used instead', () => {
  assert.equal(spokenDelayMinutes('remind me tomorrow morning to call mum'), null);
  assert.equal(spokenDelayMinutes('remind me this evening to water the plants'), null);
  assert.equal(spokenDelayMinutes('what do you see right now'), null);
  assert.equal(spokenDelayMinutes(''), null);
  assert.equal(spokenDelayMinutes(undefined), null);
});

test('nonsense and out-of-range are refused rather than guessed at', () => {
  assert.equal(spokenDelayMinutes('remind me in 5000 minutes'), null, 'beyond a day is not a short delay');
  assert.equal(spokenDelayMinutes('in the morning remind me'), null, 'not a duration');
  assert.equal(spokenDelayMinutes('I ran 10 minutes today'), null, 'a duration, but not a delay — needs "in"');
});
