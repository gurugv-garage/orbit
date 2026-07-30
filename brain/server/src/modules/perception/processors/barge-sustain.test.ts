/**
 * BARGE CONFIRM (duck → confirm → stop, 2026-07-30): the sustain gate that decides
 * whether a reply actually gets CUT. The onset (240ms contiguous loud) only ducks the
 * volume — cheap to be wrong about. `onSpeechSustained` is the expensive edge: it
 * aborts the bot's reply outright, so what these tests pin down is that it fires on
 * real sustained speech (including gappy real speech — "stop it", "wait, listen"),
 * and never on the transients that used to pause the polite-pause machine: claps,
 * coughs, doors. One firing per utterance, always after the onset, never without it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UtteranceDetector, SAMPLE_RATE, SUSTAIN_MS } from './vad-endpoint.js';

const T0 = 1_700_000_000_000;

function mk(): { d: UtteranceDetector; clock: { t: number }; onsets: number[]; sustains: number[] } {
  const clock = { t: T0 };
  const d = new UtteranceDetector(() => { /* commits are not what these tests assert */ });
  d.now = () => clock.t;
  const onsets: number[] = [];
  const sustains: number[] = [];
  d.onSpeechStart = () => onsets.push(clock.t);
  d.onSpeechSustained = (_at, loudMs) => sustains.push(loudMs);
  return { d, clock, onsets, sustains };
}

function feed(d: UtteranceDetector, clock: { t: number }, ms: number, amp: number): void {
  const n = Math.round((SAMPLE_RATE * ms) / 1000);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(amp * 32767 * Math.sin((2 * Math.PI * 300 * i) / SAMPLE_RATE));
  clock.t += ms;
  d.feedPcm(pcm);
}

const LOUD = 0.5;    // rms ~0.35 — well over ONSET_RMS (0.035)
const QUIET = 0.001; // rms ~0.0007 — under SILENCE_RMS (0.012)
// Voiced-but-not-loud: over the transcription floor (0.012), under the onset floor
// (0.035) — a fan / distant chatter. Rms of a sine is amp/√2, so amp 0.03 → ~0.021.
const FAINT = 0.03;

test('continuous loud speech: onset first, then exactly one sustain at SUSTAIN_MS', () => {
  const { d, clock, onsets, sustains } = mk();
  feed(d, clock, 500, QUIET);
  feed(d, clock, 2_000, LOUD); // one long interruption
  assert.equal(onsets.length, 1, 'onset fires once');
  assert.equal(sustains.length, 1, 'sustain fires once, not per frame');
  // fired the moment cumulative loud crossed the bar, not at utterance end
  assert.ok(sustains[0]! >= SUSTAIN_MS && sustains[0]! < SUSTAIN_MS + 100,
    `fired at ~${SUSTAIN_MS}ms of loud audio (got ${sustains[0]}ms)`);
});

test('gappy real speech ("stop it… wait") still confirms — the counter is cumulative', () => {
  const { d, clock, sustains } = mk();
  feed(d, clock, 500, QUIET);
  // words with real inter-word gaps: 300ms loud / 200ms quiet, repeated.
  // Contiguous-run logic would reset every gap and never confirm; cumulative
  // loud crosses SUSTAIN_MS on the third word. Gaps stay under ENDPOINT_MS so
  // it remains ONE utterance.
  for (let i = 0; i < 4; i++) {
    feed(d, clock, 300, LOUD);
    feed(d, clock, 200, QUIET);
  }
  assert.equal(sustains.length, 1, 'four 300ms words = 1200ms loud ⇒ confirmed');
});

test('a clap/cough-length transient ducks at most — it never confirms', () => {
  const { d, clock, onsets, sustains } = mk();
  feed(d, clock, 500, QUIET);
  feed(d, clock, 300, LOUD);    // long enough to fire the 240ms onset (the duck)
  feed(d, clock, 2_000, QUIET); // then the room goes quiet — endpoint runs out
  assert.equal(onsets.length, 1, 'the onset (duck) did fire');
  assert.equal(sustains.length, 0, '300ms of loud is a dip, never a cut');
});

test('faint sustained sound (fan/echo/distant chatter) neither ducks nor confirms', () => {
  const { d, clock, onsets, sustains } = mk();
  feed(d, clock, 500, QUIET);
  feed(d, clock, 3_000, FAINT); // voiced enough to transcribe, never LOUD
  assert.equal(onsets.length, 0, 'sub-ONSET_RMS audio must not duck');
  assert.equal(sustains.length, 0, 'and therefore can never confirm');
});

test('a fresh utterance starts a fresh counter — loudness does not leak across endpoints', () => {
  const { d, clock, sustains } = mk();
  feed(d, clock, 500, QUIET);
  feed(d, clock, 500, LOUD);    // utterance 1: 500ms loud — under the bar
  feed(d, clock, 2_000, QUIET); // endpoint (1.3s) passes → utterance committed
  feed(d, clock, 500, LOUD);    // utterance 2: another 500ms — also under the bar
  feed(d, clock, 2_000, QUIET);
  assert.equal(sustains.length, 0,
    'two sub-threshold utterances must not sum to a confirm across the endpoint');
});
