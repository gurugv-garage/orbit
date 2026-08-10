/**
 * The two-tier vision gate. The regex tier is asserted exactly; the semantic
 * tier is asserted only where the measured margin is wide (src/dev/
 * _probe-vision-intent.ts put every negative under 0.354 and these positives
 * over 0.48), so this stays a real test rather than a snapshot of one model's
 * exact numbers.
 *
 * Skipped wholesale when the ONNX isn't exported, like the embedder's own tests
 * — the suite must not depend on a 90MB artifact.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { wantsVision, VISION_SEMANTIC_THRESHOLD } from './vision-intent.js';

const haveModel = existsSync(fileURLToPath(new URL('../../../models/embed/minilm-l6-v2.onnx', import.meta.url)));

test('the exemplars cover what the retired regex used to catch alone', { skip: !haveModel }, async () => {
  // The regex tier was removed on 2026-08-10 after measuring that semantic
  // alone caught 19/19 with no false positives — but only once exemplars were
  // added for the "describe / photo / recognise" cluster, which had been
  // scoring 0.33-0.39. These are those cases: if an exemplar edit drops them
  // back under the bar, the gate silently stops attaching frames for them.
  for (const t of ['describe this', 'take a picture', 'recognise this', 'what do you see']) {
    const r = await wantsVision(t);
    assert.ok(r.wants, `"${t}" should attach a frame (scored ${r.score.toFixed(3)})`);
  }
});
test('semantic tier catches LOOKs the regex has no keyword for', { skip: !haveModel }, async () => {
  for (const t of ['is anyone else in the room', 'did I leave my keys on the desk', 'how many are there']) {
    const r = await wantsVision(t);
    assert.ok(r.wants, `"${t}" should attach a frame (scored ${r.score.toFixed(3)})`);
    assert.equal(r.via, 'semantic', 'and specifically NOT via the regex — that is the point');
  }
});

test('movement commands and ordinary chat still get no frame', { skip: !haveModel }, async () => {
  for (const t of ['move your head to the left', 'remind me to call mum at five',
    'what is the capital of France', 'tell me a story about a dragon']) {
    const r = await wantsVision(t);
    assert.equal(r.wants, false, `"${t}" must not pull a frame (scored ${r.score.toFixed(3)})`);
    assert.ok(r.score < VISION_SEMANTIC_THRESHOLD);
  }
});

test('one tier now, and the score rides every decision', { skip: !haveModel }, async () => {
  const r = await wantsVision('what do you see');
  assert.ok(r.wants);
  assert.equal(r.via, 'semantic', 'the regex tier is gone');
  assert.ok(r.score > 0, 'the score is reported so the threshold can be tuned from traces');
  assert.deepEqual(await wantsVision('  '), { wants: false, via: 'none', score: 0 });
});
