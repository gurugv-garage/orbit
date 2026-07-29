/**
 * The audio LEVEL meter (the console's per-tile mic read) and the world-state
 * guard that makes it safe to emit at 10 Hz.
 *
 * Two signals, deliberately distinct: `rms/peak` is raw energy, `voiced` is the
 * endpointer's verdict against `floor`. The pair only earns its place if the two
 * can disagree — loud-but-unvoiced (a clatter) and voiced-but-quiet (far-field
 * speech under a high floor) are the cases the console exists to show.
 *
 * The state guard is the other half: PerceptionState folds a handful of kinds and
 * used to fall through to a full re-broadcast for every OTHER kind, so a high-rate
 * ephemeral kind would have become a high-rate world-state storm to every console.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UtteranceDetector } from './processors/vad-endpoint.js';
import { PerceptionState } from './state.js';
import type { PerceptionResult } from './result.js';

const RATE = 16_000;

/** `ms` of a steady tone at amplitude `amp` (0..1), as 16-bit PCM. */
function tone(ms: number, amp: number): Int16Array {
  const n = Math.floor((RATE * ms) / 1000);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(Math.sin((2 * Math.PI * 220 * i) / RATE) * amp * 32767);
  return out;
}

type Level = Parameters<NonNullable<UtteranceDetector['onLevel']>>[0];

/** Feed audio through the REAL framing/VAD path, collecting level reports. */
function levels(feed: (d: UtteranceDetector) => void, tune?: (d: UtteranceDetector) => void): Level[] {
  const d = new UtteranceDetector(() => {});
  const got: Level[] = [];
  d.onLevel = (m) => got.push(m);
  tune?.(d);
  feed(d);
  return got;
}

test('level: reports at ~10 Hz, not per 30ms frame', () => {
  // 1s of audio = ~33 frames. A per-frame meter would be 33 reports; the throttle
  // must collapse that to ~10 (the bus carries this to every console).
  const got = levels((d) => d.feedPcm(tone(1000, 0.05)));
  assert.ok(got.length >= 7 && got.length <= 13, `expected ~10 reports for 1s, got ${got.length}`);
});

test('level: rms is real energy and tracks amplitude', () => {
  const quiet = levels((d) => d.feedPcm(tone(600, 0.004)));
  const loud = levels((d) => d.feedPcm(tone(600, 0.2)));
  assert.ok(quiet.length && loud.length);
  const mean = (l: Level[]) => l.reduce((a, b) => a + b.rms, 0) / l.length;
  assert.ok(mean(loud) > mean(quiet) * 10, `loud ${mean(loud)} should dwarf quiet ${mean(quiet)}`);
});

test('level: LOUD but UNVOICED — the elevated speaking floor separates the two signals', () => {
  // Amplitude 0.02: above the idle floor (0.012), below the speaking floor (0.03).
  // Same audio, different verdict — proving `voiced` is not a restatement of `rms`.
  const idle = levels((d) => d.feedPcm(tone(600, 0.02)));
  const speaking = levels((d) => d.feedPcm(tone(600, 0.02)), (d) => { d.isSpeaking = () => true; });
  assert.ok(idle.some((m) => m.voiced), 'should be voiced against the idle floor');
  assert.ok(speaking.every((m) => !m.voiced), 'same energy must read UNVOICED against the speaking floor');
  // ...and the energy itself is unchanged. Only the verdict moved.
  const near = (a: number, b: number) => Math.abs(a - b) < 0.005;
  assert.ok(near(idle[0]!.rms, speaking[0]!.rms), 'rms must not change with the floor');
  assert.ok(speaking[0]!.floor > idle[0]!.floor, 'the reported floor must show the dual floor moving');
  assert.ok(speaking.every((m) => m.speaking), 'speaking flag must be reported');
});

test('level: the reported floor honours a per-source override (the rover PDM mic)', () => {
  const got = levels((d) => d.feedPcm(tone(300, 0.02)), (d) => { d.silenceFloor = 0.05; });
  assert.ok(got.every((m) => m.floor === 0.05), 'per-source floor must be what the console draws');
  assert.ok(got.every((m) => !m.voiced), '0.02 is under a 0.05 floor → unvoiced');
});

test('level: peak survives the throttle so a short transient is never invisible', () => {
  // A single loud 30ms frame inside an otherwise quiet 100ms report window: the
  // MEAN would wash it out, so `peak` is what makes a click visible at 10 Hz.
  const got = levels((d) => {
    d.feedPcm(tone(30, 0.9));    // the transient
    d.feedPcm(tone(1000, 0.002)); // quiet room after
  });
  const hit = got.find((m) => m.peak > 0.3);
  assert.ok(hit, `a loud transient must show up in some peak; got ${got.map((m) => m.peak.toFixed(3))}`);
  assert.ok(hit.peak > hit.rms * 2, 'peak must exceed the averaged body it hides in');
});

test('level: inSpeech marks an open utterance', () => {
  const got = levels((d) => d.feedPcm(tone(800, 0.2)));
  assert.ok(got.some((m) => m.inSpeech), 'sustained loud audio should open an utterance');
});

// ── the world-state guard ──────────────────────────────────────────────────

/** A minimal in-process bus double: records what PerceptionState publishes. */
function busDouble() {
  const published: Array<{ topic: string; kind: string; payload: unknown }> = [];
  const handlers: Array<(m: any) => void> = [];
  return {
    published,
    bus: {
      on: (_topic: string, fn: (m: any) => void) => { handlers.push(fn); },
      publish: (m: any) => { published.push(m); },
    } as any,
    deliver: (r: PerceptionResult) => {
      for (const h of handlers) h({ topic: 'perception', kind: r.kind, payload: r, source: 'station' });
    },
  };
}

const result = (kind: string, payload: unknown): PerceptionResult =>
  ({ kind, botId: 'bot-1', streamId: 's1', ts: Date.now(), payload, source: 'test' });

test('state: a folded kind still broadcasts the aggregate', () => {
  const { bus, published, deliver } = busDouble();
  new PerceptionState(bus);
  deliver(result('presence', { present: true }));
  const states = published.filter((m) => m.kind === 'state');
  assert.equal(states.length, 1, 'presence must still update + broadcast');
  assert.equal((states[0]!.payload as any).present, true);
});

test('state: an UNFOLDED kind must NOT trigger a broadcast', () => {
  // The regression that matters: audio-level at 10 Hz/stream would otherwise
  // re-broadcast the entire world state (including recentTranscript) 10x/sec to
  // every console — identical bytes each time.
  const { bus, published, deliver } = busDouble();
  new PerceptionState(bus);
  for (let i = 0; i < 25; i++) deliver(result('audio-level', { rms: 0.1, voiced: true }));
  assert.equal(published.filter((m) => m.kind === 'state').length, 0,
    'an ephemeral high-rate kind must never reach the console as world state');
});

test('state: an unfolded kind does not disturb state built by folded ones', () => {
  const { bus, published, deliver } = busDouble();
  const st = new PerceptionState(bus);
  deliver(result('presence', { present: true }));
  deliver(result('transcript', { text: 'hello' }));
  const before = published.filter((m) => m.kind === 'state').length;
  deliver(result('audio-level', { rms: 0.1 }));
  deliver(result('some-future-kind', { anything: 1 }));
  assert.equal(published.filter((m) => m.kind === 'state').length, before, 'no extra broadcasts');
  const s = st.get('bot-1')!;
  assert.equal(s.present, true, 'folded state survives untouched');
  assert.equal(s.recentTranscript.length, 1);
});
