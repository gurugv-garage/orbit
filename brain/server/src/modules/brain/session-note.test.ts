/**
 * The session-note judge's CODE half: reading its answer safely.
 *
 * The judgement — "is this sentence about the robot itself or about the world?"
 * — belongs to the model (see docs/stupid-hacks.md for the regex version that
 * deleted "Guru's camera is broken" and missed "I've been having a rough time
 * with what you asked me to set up"). What is testable here is that a bad
 * answer never loses a session's memory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJudgedNote, noteJudgePrompt, NOTE_JUDGE_SYSTEM } from './session-note.js';

test('a cleaned note is returned as-is', () => {
  assert.equal(parseJudgedNote('{"note": "Guru prefers tea. Diya is at college."}'),
    'Guru prefers tea. Diya is at college.');
  assert.equal(parseJudgedNote('```json\n{"note":"Guru prefers tea."}\n```'), 'Guru prefers tea.');
});

test('an explicit null means nothing was worth carrying', () => {
  assert.equal(parseJudgedNote('{"note": null}'), null);
  assert.equal(parseJudgedNote('{"note": "   "}'), null, 'blank is the same as nothing');
});

test('an UNREADABLE answer keeps the original — never loses the memory', () => {
  // undefined is the "keep what we had" signal. One stale sentence surviving is
  // a far smaller loss than dropping a whole session's memory because a model
  // returned something odd.
  for (const bad of ['', 'sure, here you go', '{', '{"nope": 1}', '{"note": 42}', 'null']) {
    assert.equal(parseJudgedNote(bad), undefined, JSON.stringify(bad));
  }
});

test('the prompt gives the model the note and the keep/remove rule', () => {
  const p = noteJudgePrompt('Orbit\'s reminder tool is not working. Guru prefers tea.');
  assert.match(p, /reminder tool is not working/, 'the note is included');
  assert.match(p, /=== JSON ===/);
  assert.match(NOTE_JUDGE_SYSTEM, /anything about ORBIT ITSELF/);
  assert.match(NOTE_JUDGE_SYSTEM, /KEEP only what a person would be annoyed to have to say again/);
  // memory is the durable carrier — the note is only the thread
  assert.match(NOTE_JUDGE_SYSTEM, /stored as MEMORIES/);
  assert.match(NOTE_JUDGE_SYSTEM, /durable facts that belong in memory rather than here/);
  // the case the regex version got wrong, spelled out for the model
  assert.match(NOTE_JUDGE_SYSTEM, /kitchen tap is broken/);
  assert.match(NOTE_JUDGE_SYSTEM, /remove or keep, nothing else/, 'it edits, it does not rewrite');
});
