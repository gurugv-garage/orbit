/**
 * Engine selection. The point is that vision can never silently go blind: a missing key
 * or a bad console value must degrade to the local sidecar, visibly. Drives the live
 * setter (the same path the Studio uses) rather than re-importing per case.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visionEngine, visionEngineStatus, setVisionEngine } from './vision-snapshot.js';

const KEYS = ['GEMINI_API_KEY', 'GEMINI_API_KEY_PAID_ACC', 'GOOGLE_API_KEY'] as const;

/** Run `fn` with the Gemini keys forced present/absent, then restore the real env. */
function withKey(present: boolean, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  if (present) process.env.GEMINI_API_KEY = 'test-key';
  try { fn(); } finally {
    for (const k of KEYS) { if (saved[k] == null) delete process.env[k]; else process.env[k] = saved[k]!; }
  }
}

test('gemini runs when it is selected and a key exists', () => {
  withKey(true, () => {
    setVisionEngine({ engine: 'gemini' });
    assert.equal(visionEngine(), 'gemini');
    const st = visionEngineStatus();
    assert.equal(st.effective, 'gemini');
    assert.equal(st.degraded, undefined);
    assert.equal(st.geminiKey, true);
  });
});

test('falls back to the local sidecar when gemini is asked for with NO key', () => {
  withKey(false, () => {
    setVisionEngine({ engine: 'gemini' });
    assert.equal(visionEngine(), 'qwen', 'must not go blind without a key');
    const st = visionEngineStatus();
    assert.equal(st.engine, 'gemini', 'still reports what was ASKED for');
    assert.equal(st.effective, 'qwen', 'and what will actually run');
    assert.equal(st.geminiKey, false);
    assert.match(st.degraded ?? '', /no GEMINI_API_KEY/, 'the reason must be visible, not silent');
  });
});

test('qwen is honoured even when a key exists', () => {
  withKey(true, () => {
    setVisionEngine({ engine: 'qwen' });
    assert.equal(visionEngine(), 'qwen');
    assert.equal(visionEngineStatus().degraded, undefined, 'an explicit choice is not a degradation');
  });
});

test('the engine switches at runtime, both ways (the console contract)', () => {
  withKey(true, () => {
    setVisionEngine({ engine: 'qwen' });
    assert.equal(visionEngine(), 'qwen');
    setVisionEngine({ engine: 'gemini' });
    assert.equal(visionEngine(), 'gemini', 'switch takes effect with no restart');
    setVisionEngine({ engine: 'qwen' });
    assert.equal(visionEngine(), 'qwen', 'and switches back');
  });
});

test('engine names are case-insensitive (console/env typing)', () => {
  withKey(true, () => {
    setVisionEngine({ engine: 'GEMINI' });
    assert.equal(visionEngine(), 'gemini');
    setVisionEngine({ engine: 'Qwen' });
    assert.equal(visionEngine(), 'qwen');
  });
});

test('the gemini model is settable and reported', () => {
  const before = visionEngineStatus().geminiModel;
  setVisionEngine({ geminiModel: 'gemini-2.5-flash' });
  assert.equal(visionEngineStatus().geminiModel, 'gemini-2.5-flash');
  setVisionEngine({ geminiModel: before });   // restore
  assert.equal(visionEngineStatus().geminiModel, before);
});

test('the default gemini model is the cheapest measured tier', () => {
  // 2026-07-27: flash-lite billed ~Rs 76/mo at the measured call rate; the 3.x tiers
  // tokenise images ~4x more expensively. A silent default change would be a cost bug.
  assert.equal(process.env.VISION_GEMINI_MODEL ?? 'gemini-2.5-flash-lite', visionEngineStatus().geminiModel);
});

test('a bad value is REJECTED rather than silently blinding vision', () => {
  withKey(true, () => {
    setVisionEngine({ engine: 'gemini' });
    assert.throws(() => setVisionEngine({ engine: 'gpt-4' }), /unknown vision engine/);
    assert.throws(() => setVisionEngine({ geminiModel: '  ' }), /cannot be empty/);
    assert.equal(visionEngine(), 'gemini', 'state is unchanged after a rejected write');
  });
});
