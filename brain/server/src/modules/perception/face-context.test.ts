/**
 * The face line is prepended to a prompt that this pipeline has repeatedly proven is
 * sensitive to over-instruction, so what it says (and does NOT say) is the contract:
 * per-frame attribution, names when recognised, an explicit "you may ignore this", and
 * silence when no faces were found.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderLine } from './face-context.js';

test('names the person and the frame they appear in', () => {
  const line = renderLine([{ frame: 1, faces: [{ name: 'guru', side: 'left' }] }]);
  assert.match(line, /frame 1: guru \(left\)/);
});

test('attributes per frame — a window is several images', () => {
  const line = renderLine([
    { frame: 1, faces: [{ name: 'guru', side: 'left' }] },
    { frame: 3, faces: [{ name: 'shweta', side: 'right' }] },
  ]);
  assert.match(line, /frame 1: guru/);
  assert.match(line, /frame 3: shweta/);
  assert.ok(line.indexOf('frame 1') < line.indexOf('frame 3'), 'frames stay in order');
});

test('one frame per line — the Studio renders this for humans too', () => {
  const line = renderLine([
    { frame: 1, faces: [{ name: 'guru', side: 'left' }] },
    { frame: 2, faces: [{ name: 'guru', side: 'centre' }] },
  ]);
  const body = line.split('\n').filter((l) => /^\s+frame/.test(l));
  assert.equal(body.length, 2, 'each frame is its own line');
});

test('an unknown face rules a person OUT rather than emitting a raw distance', () => {
  const line = renderLine([{
    frame: 2, faces: [{ side: 'right', nearest: { name: 'guru', distance: 0.71 } }],
  }]);
  assert.match(line, /not recognised/);
  assert.match(line, /not guru/, 'the nearest name is usable information');
  assert.doesNotMatch(line, /0\.71/, 'a bare distance is meaningless to the model');
});

test('an unknown with no gallery at all still reports a person is present', () => {
  const line = renderLine([{ frame: 1, faces: [{ side: 'centre' }] }]);
  assert.match(line, /someone not recognised \(centre\)/);
});

test('the line is EVIDENCE, not an instruction — the model may reject it', () => {
  const line = renderLine([{ frame: 1, faces: [{ name: 'guru', side: 'left' }] }]);
  assert.match(line, /ignore them if they do not/,
    'without this the model is told to name people, which is what caused hallucination before');
  assert.match(line, /^Face recognition/, 'says where the claim came from');
});

test('several faces in one frame are all listed, with position to disambiguate', () => {
  const line = renderLine([{
    frame: 1, faces: [{ name: 'guru', side: 'left' }, { name: 'shweta', side: 'right' }],
  }]);
  assert.match(line, /guru \(left\), shweta \(right\)/);
});

test('stays terse — no emotion, landmarks, scores or confidence prose', () => {
  const line = renderLine([{ frame: 1, faces: [{ name: 'guru', side: 'left' }] }]);
  assert.doesNotMatch(line, /happy|angry|neutral|expression|landmark|score|confidence/i);
  assert.ok(line.length < 200, `expected a short line, got ${line.length} chars`);
});
