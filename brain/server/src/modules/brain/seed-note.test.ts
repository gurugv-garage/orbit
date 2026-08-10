/**
 * The carried-forward memory note must not carry the ROBOT'S OWN CONDITION.
 *
 * Live failure this exists for: a session where the errand tool was briefly
 * broken compacted to "Orbit's reminder tool is not working", which then rode
 * every prompt of the NEXT session — so long after the bug was fixed and the
 * tool verified working, the bot kept apologising mid-delivery. Asking the
 * summarizer not to write it did not hold, so it is stripped in code.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripSelfCondition } from './session.js';

test('a stale claim about the bot\'s own tools is dropped', () => {
  const note = 'Guru may be nearby. Orbit is in a room with a staircase. '
    + "Orbit's reminder tool is not working, as it couldn't set reminders for rinsing a jar. "
    + 'Guru prefers tea.';
  const out = stripSelfCondition(note)!;
  assert.doesNotMatch(out, /reminder tool/i);
  assert.match(out, /Guru may be nearby/);
  assert.match(out, /staircase/);
  assert.match(out, /prefers tea/, 'the real facts survive');
});

test('the phrasings the summarizer actually produced are caught', () => {
  for (const bad of [
    'Orbit has a persistent issue with its reminder system, often expressing confusion.',
    'Orbit is experiencing visual system issues, initially reporting a woman then seeing no one.',
    'Orbit was unable to set the reminder.',
    'Its camera is offline.',
  ]) {
    assert.equal(stripSelfCondition(`Guru likes tea. ${bad}`), 'Guru likes tea.', bad);
  }
});

test('facts about the WORLD that merely mention trouble are kept', () => {
  // the filter needs BOTH a self-reference and a trouble word
  const keep = 'Guru is having trouble with his car. The kitchen tap is broken.';
  assert.equal(stripSelfCondition(keep), keep);
});

test('empty / all-stripped notes become undefined, not an empty seed', () => {
  assert.equal(stripSelfCondition(undefined), undefined);
  assert.equal(stripSelfCondition('Orbit could not see anything.'), undefined);
});
