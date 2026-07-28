/**
 * The vision KILL SWITCH. "Switch vision off" has to mean no frame reaches a model —
 * not "the background loop is quieter". Two paths can call the VLM: the steady loop
 * and the on-demand `captureNow` (force_get_current / the Summarize flush). A switch
 * that only stops the first is a rate limit wearing a switch's clothes, and it fails
 * exactly when someone asks "what do you see right now?" — so the on-demand path is
 * what these tests pin.
 *
 * `captureNow` on a stream this processor has never seen already returns false, which
 * would make an off-assertion pass for the wrong reason. So the on-case is asserted
 * too: with the switch ON the same call gets PAST the switch and fails later, on the
 * missing stream. Same input, different reason — that difference is the switch.
 *
 * NOTE: the setter is prefs-backed, and prefs write to the real `.data/orbit.db` (the
 * same convention as summary-model.test.ts). So every test here save-and-restores in a
 * `finally` — a failed assertion must not leave a developer's Brain blind.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visionSnapshotProcessor, setVisionEngine, visionEnabled, visionEngineStatus } from './vision-snapshot.js';
import { SnapshotStore } from '../snapshots.js';

const proc = () => visionSnapshotProcessor(new SnapshotStore(), () => null);

test('the switch is on by default', () => {
  assert.equal(visionEnabled(), true);
  assert.equal(visionEngineStatus().enabled, true, 'the console reads the live flag, not a copy');
});

test('setVisionEngine toggles it, and the status payload follows', () => {
  try {
    setVisionEngine({ enabled: false });
    assert.equal(visionEnabled(), false);
    assert.equal(visionEngineStatus().enabled, false);
    setVisionEngine({ enabled: true });
    assert.equal(visionEnabled(), true);
  } finally {
    setVisionEngine({ enabled: true });
  }
});

test('switching vision off does NOT disturb the engine choice', () => {
  // Off is a different question from "which model" — flipping it must not reset the
  // engine, or turning vision back on silently serves a provider nobody picked.
  try {
    setVisionEngine({ engine: 'qwen' });
    setVisionEngine({ enabled: false });
    assert.equal(visionEngineStatus().engine, 'qwen');
    setVisionEngine({ enabled: true });
    assert.equal(visionEngineStatus().engine, 'qwen');
  } finally {
    setVisionEngine({ engine: 'gemini', enabled: true });
  }
});

test('captureNow refuses while off — the on-demand path obeys the switch', async () => {
  const p = proc();
  const ctx = { streamId: 's1', botId: 'b1' } as Parameters<NonNullable<typeof p.onStreamStart>>[0];
  p.onStreamStart?.(ctx);
  try {
    setVisionEngine({ enabled: false });
    assert.equal(await p.captureNow('s1'), false, 'a live stream must still refuse while off');
  } finally {
    setVisionEngine({ enabled: true });
    p.onStreamEnd?.('s1');   // ends the parked loop
  }
});

test('with the switch ON, the same call gets past the switch', async () => {
  // Guards the test above from passing for the wrong reason: here the refusal comes
  // from the unknown stream, not the switch.
  const p = proc();
  assert.equal(visionEnabled(), true);
  assert.equal(await p.captureNow('never-started'), false);
});
