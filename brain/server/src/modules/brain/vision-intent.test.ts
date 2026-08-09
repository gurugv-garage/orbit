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
import { isVisionIntent } from './prompt.js';

const haveModel = existsSync(fileURLToPath(new URL('../../../models/embed/minilm-l6-v2.onnx', import.meta.url)));

test('the regex tier still decides on its own phrasings', () => {
  assert.ok(isVisionIntent('what do you see'));
  assert.ok(isVisionIntent('describe this'));
  assert.ok(isVisionIntent('what am I holding'));
  assert.ok(!isVisionIntent('move your head left'));
  assert.ok(!isVisionIntent('remind me to call mum'));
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

test('the tiers are OR, and the score is always reported', { skip: !haveModel }, async () => {
  const r = await wantsVision('what do you see');
  assert.ok(r.wants);
  assert.equal(r.via, 'regex', 'the cheap tier wins when both would fire');
  assert.ok(r.score > 0, 'but the semantic score is still reported, so it can be tuned from traces');
  assert.deepEqual(await wantsVision('  '), { wants: false, via: 'none', score: 0 });
});
