/**
 * Provenance tagger fusion — the "by whom" contract.
 *   npx tsx --test src/modules/perception/who.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fuseWho, bestFace, renderWho, WHO_UNKNOWN } from './who.js';

test('neither signal → unknown (name null, confidence 0)', () => {
  assert.deepEqual(fuseWho(undefined, undefined), WHO_UNKNOWN);
  assert.deepEqual(fuseWho({ name: 'unknown' }, { name: null, confidence: 0 }), WHO_UNKNOWN);
  assert.deepEqual(fuseWho({ name: 'other', match: false }, null), WHO_UNKNOWN); // decoy
});

test('voice-only match → named with the voice confidence', () => {
  const w = fuseWho({ name: 'guru', score: 0.7, match: true }, null);
  assert.equal(w.name, 'guru');
  assert.deepEqual(w.via, ['voice']);
  assert.ok(w.confidence >= 0.6, `expected confident, got ${w.confidence}`);
});

test('voice below match gate → low-confidence guess (name kept, hedged)', () => {
  const w = fuseWho({ name: 'guru', score: 0.3, match: false }, null);
  assert.equal(w.name, 'guru');
  assert.ok(w.confidence > 0 && w.confidence < 0.3, `expected low, got ${w.confidence}`);
});

test('face-only confident → named via face', () => {
  const w = fuseWho(null, { name: 'sia', confidence: 0.8 });
  assert.equal(w.name, 'sia');
  assert.deepEqual(w.via, ['face']);
  assert.ok(w.confidence >= 0.6);
});

test('face tentative → hedged confidence', () => {
  const w = fuseWho(null, { name: null, tentative: 'sia', confidence: 0.7 });
  assert.equal(w.name, 'sia');
  assert.ok(w.confidence < 0.7, 'tentative is knocked down');
});

test('both AGREE → boosted confidence, both via', () => {
  const w = fuseWho({ name: 'guru', score: 0.65, match: true }, { name: 'guru', confidence: 0.7 });
  assert.equal(w.name, 'guru');
  assert.deepEqual(w.via.sort(), ['face', 'voice']);
  assert.ok(w.confidence > 0.7, `agreement should boost, got ${w.confidence}`);
});

test('both DISAGREE → stronger wins, confidence dropped', () => {
  // voice says guru (strong), face says sia (weaker) → guru but not confident
  const w = fuseWho({ name: 'guru', score: 0.7, match: true }, { name: 'sia', confidence: 0.45 });
  assert.equal(w.name, 'guru');
  assert.deepEqual(w.via, ['voice']);
  assert.ok(w.confidence < 0.7, `conflict must lower confidence, got ${w.confidence}`);
});

test('bestFace picks confident over tentative, then by confidence', () => {
  assert.equal(bestFace([]), undefined);
  assert.equal(bestFace([{ name: null, confidence: 0.9 }]), undefined); // unnamed
  const f = bestFace([
    { name: null, tentative: 'x', confidence: 0.9 },
    { name: 'guru', confidence: 0.5 },
  ]);
  assert.equal(f?.name, 'guru'); // confident beats a higher-scored tentative
});

test('renderWho: confident / likely / uncertain / unknown', () => {
  assert.equal(renderWho({ name: 'guru', confidence: 0.8, via: ['voice'] }), 'guru');
  assert.equal(renderWho({ name: 'guru', confidence: 0.4, via: ['voice'] }), 'guru (likely)');
  assert.equal(renderWho({ name: 'guru', confidence: 0.15, via: ['voice'] }), 'guru? (uncertain)');
  assert.equal(renderWho(WHO_UNKNOWN), 'unknown');
  assert.equal(renderWho(undefined), 'unknown');
});
