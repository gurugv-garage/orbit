/**
 * The per-turn recording WINDOW — which span of audio a turn's base timeline covers.
 *
 * The bug this guards against is subtle and silent: `turn.startedAt` is stamped AFTER
 * STT finalised, so a window built from it (measured p50 1.55s) contains none of the
 * user's speech — the recording would open on the gap before the reply and look
 * plausible while missing the entire reason the turn happened. The real start is the
 * triggering utterance's own audio.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { turnAudioWindow, turnIsQuiet } from './turn-audio.js';
import type { TurnRecord } from './types.js';

const T = 1_700_000_000_000;
const PREROLL = 200;

function turn(patch: Partial<TurnRecord>): TurnRecord {
  return { turnId: 't1', sessionId: 's1', startedAt: T + 10_000, steps: [], llmCalls: 1, ...patch };
}

test('the window opens at the utterance AUDIO, not at the turn', () => {
  const t = turn({
    trigger: { kind: 'user', utteranceId: `dock-redmi:${T}` },
    startedAt: T + 3_000,   // the turn only starts once STT has finalised
    endedAt: T + 5_000,
    settledAt: T + 9_000,
  });
  const w = turnAudioWindow(t);
  assert.equal(w.from, T - PREROLL, 'opens a preroll before the first voiced frame');
  assert.equal(w.to, T + 9_000, 'closes when the TTS tail actually drained');
  assert.equal(w.clamped, false);
  // The whole point: the recording must be much longer than the turn itself.
  assert.ok(w.to - w.from > (t.endedAt! - t.startedAt) * 4);
});

test('a turn with no utterance falls back to the turn start', () => {
  const w = turnAudioWindow(turn({ trigger: { kind: 'self' }, endedAt: T + 12_000 }));
  assert.equal(w.from, T + 10_000 - PREROLL);
  assert.equal(w.to, T + 12_000);
});

test('a malformed utteranceId does not poison the window', () => {
  // '<bot>:<ms>' is minted by segmentation, but debug/injected turns use other
  // shapes ('debug:<ts>') and a NaN here would produce a NaN-length recording.
  for (const utteranceId of ['dock-redmi:notanumber', 'dock-redmi:', 'nocolon']) {
    const w = turnAudioWindow(turn({ trigger: { kind: 'user', utteranceId }, endedAt: T + 11_000 }));
    assert.ok(Number.isFinite(w.from) && Number.isFinite(w.to), `${utteranceId} → finite window`);
    assert.equal(w.from, T + 10_000 - PREROLL, `${utteranceId} → falls back to the turn start`);
  }
});

test('the window closes at the last speech window when nothing settled', () => {
  const w = turnAudioWindow(turn({
    trigger: { kind: 'user', utteranceId: `b:${T}` },
    endedAt: T + 4_000,
    speech: [{ startedAt: T + 4_100, endedAt: T + 6_000 }, { startedAt: T + 6_200, endedAt: T + 14_000 }],
  }));
  assert.equal(w.to, T + 14_000, 'the reply is most of what makes the recording worth having');
});

test('a runaway turn is clamped, keeping the START', () => {
  // The longest turn in the live db is 910s; the ring holds 150s, so an unclamped
  // window would allocate ~30 MB for audio that cannot possibly still exist.
  const w = turnAudioWindow(turn({
    trigger: { kind: 'task', utteranceId: `b:${T}` },
    startedAt: T, endedAt: T + 900_000, settledAt: T + 900_000,
  }));
  assert.equal(w.clamped, true);
  assert.equal(w.from, T - 200, 'the utterance that CAUSED the turn is never clamped away');
  assert.equal(w.to - w.from, 150_000);
});

test('a stuck TTS window does not drag the recording off the turn', () => {
  // Live 2026-07-29 (turn-f2060e60): a 29.9s turn carried a 242s "speaking" window
  // from a lost SpeakEnd. Following it verbatim put the recording at +97s..+247s —
  // 150s of afterwards, and not one frame of the turn it was attached to.
  const w = turnAudioWindow(turn({
    trigger: { kind: 'user', utteranceId: `dock-redmi:${T - 2_770}` },
    startedAt: T, endedAt: T + 29_870,
    settledAt: T + 247_390,
    speech: [{ startedAt: T + 5_100, endedAt: T + 247_370 }],
  }));
  assert.equal(w.from, T - 2_970, 'still opens at the triggering utterance');
  assert.ok(w.to <= T + 29_870 + 45_000, `tail is capped past TurnEnd (got +${w.to - T}ms)`);
  assert.ok(w.to > T + 29_870, 'but still covers the whole agent loop');
  assert.equal(w.clamped, false, 'capping the tail means no clamp is needed at all');
  assert.ok(w.to - w.from < 80_000, 'a sane recording, not 150s of afterwards');
});

test('a real TTS tail is still followed', () => {
  // The cap must not truncate genuine speech: p90 utterance→settle is 35s.
  const w = turnAudioWindow(turn({
    trigger: { kind: 'user', utteranceId: `b:${T}` },
    startedAt: T + 1_000, endedAt: T + 4_000,
    settledAt: T + 32_000, speech: [{ startedAt: T + 4_500, endedAt: T + 32_000 }],
  }));
  assert.equal(w.to, T + 32_000, 'a 28s tail is under the cap and kept in full');
});

test('quiet means the ROOM is quiet, not that the agent loop closed', () => {
  const base = { trigger: { kind: 'user' as const }, startedAt: T };
  const now = T + 3_000;
  assert.equal(turnIsQuiet(turn({ ...base }), now), false, 'still running');
  assert.equal(
    turnIsQuiet(turn({ ...base, endedAt: T + 2_000, speech: [{ startedAt: T + 2_100 }] }), now),
    false,
    'TurnEnd fired but the phone is still speaking — recording now would cut the reply off',
  );
  assert.equal(
    turnIsQuiet(turn({ ...base, endedAt: T + 2_000, speech: [{ startedAt: T + 2_100, endedAt: T + 8_000 }] }), now),
    true,
    'the TTS window closed',
  );
  assert.equal(
    turnIsQuiet(turn({ ...base, endedAt: T + 2_000, settledAt: T + 9_000, speech: [{ startedAt: T + 2_100 }] }), now),
    true,
    'settled wins even if a SpeakEnd was lost',
  );
});

test('a turn that produced text is NOT quiet until its reply plays', () => {
  // The live bug: at TurnEnd the speech array is still empty because the phone has
  // not started playing. Treating that as quiet recorded 16.7 s of a turn whose
  // reply ran +17.9 s → +29.7 s — the entire answer missing from the recording.
  const spoke = turn({
    startedAt: T, endedAt: T + 2_000,
    steps: [{ index: 0, startedAt: T, tools: [], text: 'Not much, Guru!' }],
  });
  assert.equal(turnIsQuiet(spoke, T + 2_500), false, 'text exists but no TTS window yet — keep waiting');
  assert.equal(turnIsQuiet(spoke, T + 60_000), true, 'past the grace, record what we have rather than wait forever');

  const silent = turn({
    startedAt: T, endedAt: T + 2_000,
    steps: [{ index: 0, startedAt: T, tools: [], text: '   ' }],
  });
  assert.equal(turnIsQuiet(silent, T + 2_500), true, 'a genuinely silent turn is quiet at TurnEnd');

  // Once the reply starts and finishes, quiet again — without waiting out the grace.
  const done = turn({
    startedAt: T, endedAt: T + 2_000,
    steps: [{ index: 0, startedAt: T, tools: [], text: 'hi' }],
    speech: [{ startedAt: T + 18_000, endedAt: T + 29_000 }],
  });
  assert.equal(turnIsQuiet(done, T + 29_100), true);
});
