/**
 * UX-health metrics derived from the observability turns — the regression
 * tripwire for "snappy and reliable". Computed on demand from TurnRecords
 * (no extra ingest state), served at GET /api/observability/health.
 *
 * What it watches (each maps to a live-observed failure mode):
 *  - mouthToTurnMs / mouthToSoundMs percentiles → the PRE-turn wait (endpoint
 *    silence + STT + admit + busy-hold) and the full felt latency (voice stops →
 *    bot makes sound); only on turns whose trigger carries speechEndAt
 *  - firstTokenMs / firstSpeechMs / settleMs percentiles → snappiness drifting
 *  - errorSteps → spoken "couldn't reach my model" failures (stopReason ERROR)
 *  - toolErrors → tool results carrying exceptions (e.g. the TurnLog CME)
 *  - midTurnSpeechDrops → the speaking signal fell BETWEEN sentences of one
 *    reply (the mic re-arm-over-own-voice bug; should be 0 after the
 *    SpeakingEdgeGate fix — any growth is a regression)
 *  - unfinishedTurns → turns that never got a TurnEnd (cancelled/crashed)
 *
 * Pure module → unit-tested without sqlite/bus (health.test.ts).
 */

import type { TurnRecord } from './types.js';

export interface TurnHealth {
  turnId: string;
  startedAt: number;
  /** speechEnd (the voice actually stopped) → TurnStart: the wait BEFORE the
   *  turn existed — endpoint silence + STT + admit + any busy-queue hold. */
  mouthToTurnMs?: number;
  /** speechEnd → first TTS audio: the FULL felt latency (you stop talking →
   *  the bot makes sound). The one number that matches the user's experience. */
  mouthToSoundMs?: number;
  /** TurnStart → first stream delta of step 1 (time-to-first-token). */
  firstTokenMs?: number;
  /** TurnStart → first TTS audio (the user hears something). */
  firstSpeechMs?: number;
  /** first speak frame sent → phone tts-start: transit + TTS engine spin-up
   *  (the "text on screen but silent" gap). */
  speakToSoundMs?: number;
  /** TurnStart → TurnSettled (TTS tail done — the full UX turn). */
  settleMs?: number;
  /** TurnStart → TurnEnd (the LLM loop only). */
  durationMs?: number;
  steps: number;
  /** steps that ended stopReason=ERROR (the spoken-failure path). */
  errorSteps: number;
  /** tool executions flagged isError. */
  toolErrors: number;
  /** speech windows that fell+rose again within one turn (mid-reply drop). */
  midTurnSpeechDrops: number;
  /** no TurnEnd ever arrived. */
  unfinished: boolean;
}

export function turnHealth(t: TurnRecord): TurnHealth {
  const firstStream = t.steps.map((s) => s.streamStartedAt).find((x) => x != null);
  // A SpeakStart that lands long after TurnEnd is not this turn's voice — the
  // session's obs turn id outlives the turn (the TTS run-out tail is legit), so
  // a later canned ack (wake "did you call me?") can stamp a stale window onto
  // a turn that never spoke, injecting a huge phantom mouthToSound outlier.
  // 15s covers any real post-loop TTS start; beyond it, disown the window.
  const ownSpeech = (t.speech ?? []).filter((w) =>
    t.endedAt == null || w.startedAt <= t.endedAt + 15_000);
  const firstSpeech = ownSpeech[0]?.startedAt;
  let drops = 0;
  const speech = t.speech ?? [];
  for (let i = 1; i < speech.length; i++) {
    const prev = speech[i - 1]!;
    const cur = speech[i]!;
    // A positive gap between windows = the speaking signal genuinely fell and
    // rose again. Only count gaps INSIDE the turn (before TurnEnd) — the tail
    // after endedAt is the legitimate post-loop TTS run-out.
    if (prev.endedAt != null && cur.startedAt > prev.endedAt
      && (t.endedAt == null || cur.startedAt <= t.endedAt)) drops++;
  }
  const speechEndAt = t.trigger?.speechEndAt;
  return {
    turnId: t.turnId,
    startedAt: t.startedAt,
    mouthToTurnMs: speechEndAt != null ? t.startedAt - speechEndAt : undefined,
    mouthToSoundMs: speechEndAt != null && firstSpeech != null ? firstSpeech - speechEndAt : undefined,
    firstTokenMs: firstStream != null ? firstStream - t.startedAt : undefined,
    firstSpeechMs: firstSpeech != null ? firstSpeech - t.startedAt : undefined,
    speakToSoundMs: t.firstSpeakSentAt != null && firstSpeech != null && firstSpeech >= t.firstSpeakSentAt
      ? firstSpeech - t.firstSpeakSentAt : undefined,
    settleMs: t.settledAt != null ? t.settledAt - t.startedAt : undefined,
    durationMs: t.endedAt != null ? t.endedAt - t.startedAt : undefined,
    steps: t.steps.length,
    errorSteps: t.steps.filter((s) => s.stopReason === 'ERROR').length,
    toolErrors: t.steps.reduce((n, s) => n + s.tools.filter((tc) => tc.isError).length, 0),
    midTurnSpeechDrops: drops,
    unfinished: t.endedAt == null,
  };
}

export interface Percentiles { p50?: number; p90?: number; max?: number; n: number }

export function percentiles(values: number[]): Percentiles {
  const a = [...values].sort((x, y) => x - y);
  if (!a.length) return { n: 0 };
  const at = (q: number) => a[Math.min(a.length - 1, Math.floor(a.length * q))]!;
  return { p50: at(0.5), p90: at(0.9), max: a[a.length - 1]!, n: a.length };
}

export interface HealthSummary {
  window: number;                       // turns considered
  mouthToTurnMs: Percentiles;
  mouthToSoundMs: Percentiles;
  firstTokenMs: Percentiles;
  speakToSoundMs: Percentiles;
  firstSpeechMs: Percentiles;
  settleMs: Percentiles;
  durationMs: Percentiles;
  stepsPerTurn: Percentiles;
  /** counts over the window — regressions show up as these growing. */
  errorSteps: number;
  toolErrors: number;
  midTurnSpeechDrops: number;
  unfinishedTurns: number;
  /** input tokens of the LAST step seen (prompt growth watch); undefined until
   *  the bot ships usage. */
  lastInputTokens?: number;
  inputTokens: Percentiles;
}

export function healthSummary(turns: TurnRecord[]): HealthSummary {
  const hs = turns.map(turnHealth);
  const nums = (f: (h: TurnHealth) => number | undefined) =>
    hs.map(f).filter((x): x is number => x != null);
  const tokens = turns.flatMap((t) =>
    t.steps.map((s) => s.usage?.inputTokens).filter((x): x is number => x != null && x > 0));
  return {
    window: turns.length,
    mouthToTurnMs: percentiles(nums((h) => h.mouthToTurnMs)),
    mouthToSoundMs: percentiles(nums((h) => h.mouthToSoundMs)),
    firstTokenMs: percentiles(nums((h) => h.firstTokenMs)),
    speakToSoundMs: percentiles(nums((h) => h.speakToSoundMs)),
    firstSpeechMs: percentiles(nums((h) => h.firstSpeechMs)),
    settleMs: percentiles(nums((h) => h.settleMs)),
    durationMs: percentiles(nums((h) => h.durationMs)),
    stepsPerTurn: percentiles(hs.map((h) => h.steps)),
    errorSteps: hs.reduce((n, h) => n + h.errorSteps, 0),
    toolErrors: hs.reduce((n, h) => n + h.toolErrors, 0),
    midTurnSpeechDrops: hs.reduce((n, h) => n + h.midTurnSpeechDrops, 0),
    unfinishedTurns: hs.filter((h) => h.unfinished).length,
    lastInputTokens: tokens.length ? tokens[tokens.length - 1] : undefined,
    inputTokens: percentiles(tokens),
  };
}
