/**
 * The TURN RING — the base timeline behind the per-turn audio in observability.
 *
 * What matters here is not "does audio come back" but "does audio come back at the
 * RIGHT TIME": every event on the turn timeline is pinned to this clock, so a slice
 * that closes up a hole, or drifts against wall time, silently moves every mark
 * drawn against it. These tests drive a deterministic clock (`d.now`) so a stalled
 * stream can be simulated exactly rather than slept for.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UtteranceDetector, SAMPLE_RATE } from './vad-endpoint.js';

const FRAME_MS = 30;
const T0 = 1_700_000_000_000; // a fixed epoch so failures read the same every run

/** A detector on an injected clock, with the utterance callback swallowed. */
function mk(): { d: UtteranceDetector; clock: { t: number } } {
  const clock = { t: T0 };
  const d = new UtteranceDetector(() => { /* commits are not what these tests assert */ });
  d.now = () => clock.t;
  return { d, clock };
}

/** Feed `ms` of audio at amplitude `amp` (0-1), advancing the clock by its real
 *  duration first — i.e. exactly what live RTP does: the audio arrives having
 *  already happened. */
function feed(d: UtteranceDetector, clock: { t: number }, ms: number, amp: number): void {
  const n = Math.round((SAMPLE_RATE * ms) / 1000);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(amp * 32767 * Math.sin((2 * Math.PI * 300 * i) / SAMPLE_RATE));
  clock.t += ms;
  d.feedPcm(pcm);
}

const LOUD = 0.5;    // rms ~0.35 — comfortably voiced
const QUIET = 0.001; // rms ~0.0007 — comfortably under SILENCE_RMS (0.012)

test('slice returns exact-duration audio on the wall clock', () => {
  const { d, clock } = mk();
  feed(d, clock, 1_000, QUIET);
  feed(d, clock, 1_000, LOUD);
  feed(d, clock, 2_000, QUIET);

  const s = d.sliceWav(T0, T0 + 4_000);
  assert.equal(s.t0, T0);
  assert.equal(s.durationMs, 4_000);
  // 44-byte header + 4s of 16 kHz mono int16
  assert.equal(s.wav.length, 44 + 4 * SAMPLE_RATE * 2);
  assert.equal(s.wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(s.wav.readUInt32LE(40), 4 * SAMPLE_RATE * 2, 'data chunk size must match the body');
  assert.equal(s.truncated, false);
  assert.deepEqual(s.gaps, [], 'a continuous stream has no gaps');
});

test('a stalled stream leaves a hole at the right offset, not shifted audio', () => {
  const { d, clock } = mk();
  feed(d, clock, 1_000, LOUD);
  clock.t += 2_000;            // the stream stalls for 2s — nothing arrives
  feed(d, clock, 1_000, LOUD);

  const s = d.sliceWav(T0, T0 + 4_000);
  assert.equal(s.durationMs, 4_000);
  assert.equal(s.wav.length, 44 + 4 * SAMPLE_RATE * 2, 'the hole is zero-filled, so length is unchanged');

  assert.equal(s.gaps.length, 1, `expected one gap, got ${JSON.stringify(s.gaps)}`);
  const g = s.gaps[0]!;
  assert.ok(Math.abs(g.atMs - (T0 + 1_000)) <= FRAME_MS, `gap starts at the stall (got +${g.atMs - T0}ms)`);
  assert.ok(Math.abs(g.ms - 2_000) <= 2 * FRAME_MS, `gap is ~2s (got ${g.ms}ms)`);

  // The audio AFTER the stall must still sit at +3s. If the slice concatenated in
  // arrival order instead of placing by timestamp, it would have moved to +1s and
  // every event drawn against this timeline would be 2s out.
  const body = s.wav.subarray(44);
  const rmsAt = (sec: number): number => {
    let sum = 0;
    for (let i = 0; i < SAMPLE_RATE; i++) { const v = body.readInt16LE((sec * SAMPLE_RATE + i) * 2) / 32768; sum += v * v; }
    return Math.sqrt(sum / SAMPLE_RATE);
  };
  assert.ok(rmsAt(0) > 0.1, 'second 0 is the pre-stall audio');
  assert.ok(rmsAt(1) < 0.01, 'second 1 is the hole');
  assert.ok(rmsAt(2) < 0.01, 'second 2 is the hole');
  assert.ok(rmsAt(3) > 0.1, 'second 3 is the post-stall audio, still at its real time');
});

test('asking for audio the ring has forgotten reports truncated', () => {
  const { d, clock } = mk();
  d.turnRingMs = 500;                     // tiny ring
  feed(d, clock, 2_000, LOUD);            // overruns it

  const s = d.sliceWav(T0, T0 + 2_000);
  assert.equal(s.truncated, true, 'the window opens before anything the ring still holds');
  assert.ok(s.gaps.length > 0, 'the forgotten stretch is reported, not silently short');
  assert.equal(s.wav.length, 44 + 2 * SAMPLE_RATE * 2, 'still exactly the requested duration');
});

test('turnRingMs = 0 retains nothing', () => {
  const { d, clock } = mk();
  d.turnRingMs = 0;
  feed(d, clock, 1_000, LOUD);

  const s = d.sliceWav(T0, T0 + 1_000);
  assert.equal(s.truncated, true);
  assert.equal(d.sliceVad(T0, T0 + 1_000).marks.length, 0, 'no marks either — fully opted out');
});

test('the voiced bitmap stays aligned to the audio across a gap', () => {
  const { d, clock } = mk();
  feed(d, clock, 1_000, QUIET);
  clock.t += 1_000;                       // stall
  feed(d, clock, 1_000, LOUD);

  const v = d.sliceVad(T0, T0 + 3_000);
  assert.equal(v.frameMs, FRAME_MS);
  const slots = Math.ceil(3_000 / FRAME_MS);
  assert.equal(v.voicedRle.reduce((a, b) => a + b, 0), slots, 'the RLE covers the whole window');

  // Decode the RLE (always starts NOT-voiced) and check where the voice actually sits.
  const bitmap: number[] = [];
  v.voicedRle.forEach((run, i) => { for (let k = 0; k < run; k++) bitmap.push(i % 2); });
  const at = (ms: number): number => bitmap[Math.floor(ms / FRAME_MS)]!;
  assert.equal(at(500), 0, 'quiet first second');
  assert.equal(at(1_500), 0, 'the gap reads as not-voiced — no audio, no voice');
  assert.equal(at(2_500), 1, 'the voiced audio is still at +2s, not pulled forward');
});

test('the VAD trace records the edges the endpointer actually crossed', () => {
  const { d, clock } = mk();
  feed(d, clock, 500, QUIET);
  feed(d, clock, 800, LOUD);              // speech: onset gate should fire inside this
  feed(d, clock, 2_000, QUIET);           // > ENDPOINT_MS of silence → endpoint

  const v = d.sliceVad(T0, T0 + 4_000);
  const kinds = v.marks.map((m) => m.k);
  assert.ok(kinds.includes('speech-on'), `expected speech-on, got ${kinds.join(',')}`);
  assert.ok(kinds.includes('onset'), `expected onset, got ${kinds.join(',')}`);
  assert.ok(kinds.includes('endpoint-arm'), `expected endpoint-arm, got ${kinds.join(',')}`);
  assert.ok(kinds.includes('endpoint'), `expected endpoint, got ${kinds.join(',')}`);

  // Ordering is the point of a timeline: speech starts, then the onset gate clears,
  // then silence arms the countdown, then it completes.
  const idx = (k: (typeof kinds)[number]): number => kinds.indexOf(k);
  assert.ok(idx('speech-on') < idx('onset'));
  assert.ok(idx('onset') < idx('endpoint-arm'));
  assert.ok(idx('endpoint-arm') < idx('endpoint'));

  // And the marks must land inside the window they claim to describe.
  for (const m of v.marks) assert.ok(m.atMs >= T0 && m.atMs < T0 + 4_000, `mark ${m.k} out of window`);
  const speechOn = v.marks.find((m) => m.k === 'speech-on')!;
  assert.ok(Math.abs(speechOn.atMs - (T0 + 500)) <= 3 * FRAME_MS, 'speech-on lands where the voice starts');
});

test('the floor is recorded as it moved, not as it is now', () => {
  const { d, clock } = mk();
  let speaking = false;
  d.isSpeaking = () => speaking;

  feed(d, clock, 500, QUIET);            // idle floor
  speaking = true;
  feed(d, clock, 500, QUIET);            // elevated floor while the bot talks
  speaking = false;
  feed(d, clock, 500, QUIET);            // back to idle

  const v = d.sliceVad(T0, T0 + 1_500);
  assert.equal(v.floors.length, 3, `expected three floor steps, got ${JSON.stringify(v.floors)}`);
  assert.ok(v.floors[0]!.v < v.floors[1]!.v, 'the floor rises while the bot speaks');
  assert.ok(v.floors[2]!.v < v.floors[1]!.v, 'and drops back when it stops');
  assert.ok(Math.abs(v.floors[1]!.atMs - (T0 + 500)) <= 2 * FRAME_MS, 'the flip is stamped where it happened');
});
