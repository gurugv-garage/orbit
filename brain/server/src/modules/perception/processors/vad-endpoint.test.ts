import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UtteranceDetector } from './vad-endpoint.js';
import type { EndReason } from './vad-endpoint.js';

// Same fixtures as speech-watch.test.ts: FRAME_MS=30 @16kHz → 480 samples/frame.
// loud() is clearly voiced; quiet() is digital silence. Everything runs locally
// through feedPcm — no bot, no sidecar, no network.
const FRAME = 480;
const loud = (n: number) => {
  const f = new Int16Array(FRAME * n);
  for (let i = 0; i < f.length; i++) f[i] = i % 2 ? 8000 : -8000;
  return f;
};
const quiet = (n: number) => new Int16Array(FRAME * n);
const frames = (ms: number) => Math.round(ms / 30);

/** Captures what each commit was told about WHY the utterance ended. */
function reasonDetector() {
  const got: { ms: number; reason: EndReason }[] = [];
  const d = new UtteranceDetector((pcm, _s, _e, endReason) => {
    got.push({ ms: pcm.length / 16, reason: endReason });
  });
  return { d, got };
}

// ── endReason plumbing ───────────────────────────────────────────────────────
// The record shows WHY an utterance ended; 'endpoint' (a completed silence run)
// must be distinguishable from every force-close, because only the former means
// the RMS state machine reached a natural conclusion.

test('a normal silence-run close reports endReason "endpoint"', () => {
  const { d, got } = reasonDetector();
  d.feedPcm(loud(frames(1000)));
  d.feedPcm(quiet(frames(1600)));   // > ENDPOINT_MS (1300)
  assert.equal(got.length, 1, 'one utterance committed');
  assert.equal(got[0]?.reason, 'endpoint');
});

test('the MAX_UTTERANCE_MS cap reports endReason "max-utterance"', () => {
  const { d, got } = reasonDetector();
  // Unbroken voiced audio never produces a silence run, so only the cap can close
  // it. 61s > MAX_UTTERANCE_MS (60s).
  d.feedPcm(loud(frames(61_000)));
  assert.equal(got.length, 1, 'the cap force-flushed exactly one utterance');
  assert.equal(got[0]?.reason, 'max-utterance');
});

test('flushNow() defaults to "flush" and forwards an explicit reason', async () => {
  const a = reasonDetector();
  a.d.feedPcm(loud(frames(1000)));
  await a.d.flushNow();
  assert.equal(a.got[0]?.reason, 'flush', 'default reason is the Summarize flush');

  const b = reasonDetector();
  b.d.feedPcm(loud(frames(1000)));
  await b.d.flushNow('vad-close');
  assert.equal(b.got[0]?.reason, 'vad-close', 'VAD force-close is distinguishable');
});

test('flushNow() on no in-progress utterance is a no-op', async () => {
  const { d, got } = reasonDetector();
  await d.flushNow('vad-close');
  assert.equal(got.length, 0, 'nothing to commit → no commit');
});

test('a sub-MIN_UTTERANCE_MS force-close DROPS rather than committing', async () => {
  const { d, got } = reasonDetector();
  const drops: string[] = [];
  d.onDrop = (e) => { drops.push(e.reason); };
  d.feedPcm(loud(frames(90)));      // < MIN_UTTERANCE_MS (180)
  await d.flushNow('vad-close');
  assert.equal(got.length, 0, 'too-short span must not reach the commit path');
  assert.deepEqual(drops, ['min-utterance']);
});

// ── the VAD force-close's read-only window ───────────────────────────────────
// The force-close lives OUTSIDE this module (speech-watch polls a real VAD, which
// needs I/O this file must never do). These accessors are the whole seam, so they
// have to be honest about whether an utterance is open and what its tail holds.

test('inSpeech / utteranceMs track the in-progress utterance', () => {
  const { d } = reasonDetector();
  assert.equal(d.inSpeech, false, 'idle before any audio');
  assert.equal(d.utteranceMs, 0);

  d.feedPcm(loud(frames(900)));
  assert.equal(d.inSpeech, true, 'utterance open while voiced');
  assert.ok(d.utteranceMs >= 800, `utteranceMs tracks length, got ${d.utteranceMs}`);

  d.feedPcm(quiet(frames(1600)));   // completes the silence run → closes
  assert.equal(d.inSpeech, false, 'closed after the endpoint');
  assert.equal(d.utteranceMs, 0, 'counter resets with the utterance');
});

test('tailPcm returns the last N ms, and null when nothing is open', () => {
  const { d } = reasonDetector();
  assert.equal(d.tailPcm(2000), null, 'no utterance → no tail');

  d.feedPcm(loud(frames(3000)));
  const tail = d.tailPcm(1000);
  assert.ok(tail, 'tail available mid-utterance');
  // 1000ms at 16kHz = 16000 samples, quantised up to whole 30ms frames.
  assert.ok(tail.length >= 16_000 && tail.length <= 16_000 + FRAME,
    `~1s of audio, got ${tail.length} samples`);
});

test('tailPcm clamps to the utterance when asked for more than exists', () => {
  const { d } = reasonDetector();
  d.feedPcm(loud(frames(400)));
  const tail = d.tailPcm(5000);     // ask for far more than the ~400ms present
  assert.ok(tail, 'still returns what it has');
  assert.ok(tail.length <= 400 * 16 + FRAME * 2,
    `clamped to the utterance, got ${tail.length} samples`);
});

// THE CASE THAT MOTIVATED ALL OF THIS (measured live 2026-07-31): repeating room
// noise above the RMS floor keeps resetting the silence run, so the utterance never
// closes on its own. This is the local reproduction — proof that the RMS path alone
// cannot close it, which is exactly why the out-of-band VAD force-close exists.
test('repeating above-floor noise never endpoints — the force-close is load-bearing', () => {
  const { d, got } = reasonDetector();
  d.feedPcm(loud(frames(1000)));                       // real speech
  for (let i = 0; i < 30; i++) {                       // then 30s of "banging":
    d.feedPcm(loud(frames(300)));                      //   a 300ms thump…
    d.feedPcm(quiet(frames(700)));                     //   …every second
  }
  assert.equal(got.length, 0,
    'RMS alone cannot close this — no silence run ever reaches ENDPOINT_MS');
  assert.equal(d.inSpeech, true, 'still stuck open');
  assert.ok(d.tailPcm(3000), 'and the tail is available for the VAD to judge');
});
