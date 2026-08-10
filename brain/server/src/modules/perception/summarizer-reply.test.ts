/**
 * Reading the summarizer's reply — now `{brief, memories}` in one call.
 *
 * The BRIEF is load-bearing (it is the robot's situational read, shown in the
 * console and fed into every turn), so the parser must never lose it to a model
 * that ignored the JSON contract. Memories are best effort and may be dropped.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSummaryReply } from './summarizer.js';

test('brief and memories are read out of the JSON', () => {
  const r = parseSummaryReply('{"brief":"Guru is at the desk, working.","memories":['
    + '{"subject":"Guru","claim":"keeps his bicycle in the back shed","type":"Fact"}]}');
  assert.equal(r.brief, 'Guru is at the desk, working.');
  assert.equal(r.memories.length, 1);
  assert.equal(r.memories[0]!.subject, 'guru', 'normalised');
  assert.equal(r.memories[0]!.type, 'fact');
});

test('an empty memories list is the normal answer', () => {
  const r = parseSummaryReply('{"brief":"Nothing of consequence happened.","memories":[]}');
  assert.equal(r.brief, 'Nothing of consequence happened.');
  assert.deepEqual(r.memories, []);
});

test('a reply that ignores the contract still yields the BRIEF', () => {
  // the summary must survive a model that answers in prose — losing the brief
  // would blind the robot; losing a memory just means waiting for next minute
  const r = parseSummaryReply('Guru is at the desk, working. Nothing needs attention.');
  assert.equal(r.brief, 'Guru is at the desk, working. Nothing needs attention.');
  assert.deepEqual(r.memories, []);
});

test('fenced JSON and malformed JSON are both handled', () => {
  assert.equal(parseSummaryReply('```json\n{"brief":"A quiet room.","memories":[]}\n```').brief, 'A quiet room.');
  const broken = parseSummaryReply('{"brief":"A quiet room." memories:');
  assert.match(broken.brief, /quiet room/, 'falls back to the raw text rather than losing it');
});

test('thin or malformed memories are dropped, the brief is kept', () => {
  const r = parseSummaryReply('{"brief":"Guru is working.","memories":['
    + '{"claim":"ok"},{"claim":""},{"nope":1},{"claim":"prefers tea in the morning"}]}');
  assert.equal(r.brief, 'Guru is working.');
  assert.deepEqual(r.memories.map((m) => m.claim), ['prefers tea in the morning']);
});

test('a memory with no subject is allowed', () => {
  const r = parseSummaryReply('{"brief":"b","memories":[{"claim":"the spare key is under the mat","type":"place"}]}');
  assert.equal(r.memories[0]!.subject, undefined);
  assert.equal(r.memories[0]!.type, 'place');
});
