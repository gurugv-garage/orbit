/**
 * The turn's BASE TIMELINE — one continuous mic recording per turn.
 *
 * Debugging a turn used to mean reading three views that share no axis: the obs
 * step/tool bars, the conv_events feed, and a clip of only the utterance that
 * triggered it. Nothing said what the room actually sounded like WHILE the turn
 * ran, so "did the bot's voice overlap the user's?", "what was in the 3s gap
 * before it replied?" and "what did the gate hear when it said not-addressed?"
 * were answered by theory. This cuts the whole span out of the endpointer's ring
 * once the turn settles, so every other lane has something real to be drawn on.
 *
 * WHY A RING AND NOT A CONTINUOUS LOG: 16 kHz mono int16 is ~32 kB/s — writing
 * continuously is ~115 MB/h per stream, ~8 GB/day across the bots in this house.
 * Turns are cheap by comparison (measured p50 16s ≈ 650 kB), so we keep the last
 * PERCEPTION_TURN_RING_MS in memory and materialise only what a turn covers.
 *
 * WHAT IS NOT IN THE RECORDING: the bot's own reply. TTS is synthesised on the
 * phone and rendered through WebRTC as the AEC *reference* — it is never uplinked,
 * so what reaches us is AEC residual. Expect clear user speech, true silence while
 * it thinks, and a faint ghost under the reply. The reply's real content comes from
 * the step text + the station-stamped speech windows; the residual here is evidence
 * of LEAK, which is its own useful signal.
 */
import { mkdirSync, writeFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { dataPath } from '../../core/data-dir.js';
import { getTurnAudioApi } from '../perception/index.js';
import type { TurnAudio, TurnRecord } from './types.js';

/** Keep this much lead-in before the first voiced frame — matches the endpointer's
 *  own preroll, so the recording opens where the utterance clip does rather than
 *  clipping the first phoneme off the thing that started the turn. */
const PREROLL_MS = 200;
/** Hard cap on a single turn's recording. The measured p99 turn span is 84s, but the
 *  observed MAX is 910s (a runaway task turn) — and the slice allocates for the whole
 *  window up front, so an uncapped span would try to build a ~30 MB buffer for audio
 *  the 150s ring cannot possibly still hold. Clamping keeps the tail (the useful end)
 *  and marks the result truncated. */
const MAX_SPAN_MS = Number(process.env.OBS_TURN_AUDIO_MAX_MS ?? 150_000);
/** How far past TurnEnd the recording will follow a reported TTS tail. The tail is
 *  phone-reported, and a lost SpeakEnd makes it unbounded; measured p90 for the
 *  whole utterance→settle span is 35s, so 45s past TurnEnd is generous for real
 *  speech and still rejects a stuck window. */
const TAIL_CAP_MS = Number(process.env.OBS_TURN_AUDIO_TAIL_CAP_MS ?? 45_000);
/** Wait this long after the turn goes quiet before cutting: audio arrives slightly
 *  after it happens, and slicing at the exact settle instant clips the last frames. */
export const SETTLE_DELAY_MS = Number(process.env.OBS_TURN_AUDIO_DELAY_MS ?? 800);
/** Poll interval while a turn has ended but its reply has not started. Slow on
 *  purpose — it is a backstop for a SpeakStart that never arrives, not the primary
 *  signal (an actual SpeakEnd/TurnSettled re-arms the capture immediately). */
export const RECHECK_MS = Number(process.env.OBS_TURN_AUDIO_RECHECK_MS ?? 2_000);
/** Disk budget, matching the utterance-clip convention. ~650 kB/turn ⇒ 200 MB is
 *  ~300 turns of scrollback. 0 disables recording entirely. */
const BUDGET_BYTES = Number(process.env.OBS_TURN_AUDIO_MB ?? 200) * 1024 * 1024;
/** Prune every Nth write, not every write — readdir+stat-per-file on each turn is
 *  hundreds of sync syscalls for a budget that only drifts by a few clips between
 *  prunes. Same reasoning as the utterance dump. */
const PRUNE_EVERY = 10;
let savesSincePrune = 0;

/** THE shared contract between the writer (here) and the HTTP reader
 *  (observability/index.ts). Absolute, under the one station data root. */
export function turnWavPath(botId: string, turnId: string): string {
  return dataPath('turn-audio', botId, `${turnId}.wav`);
}

/** Shortest recording worth keeping. A real conversational turn cannot be briefer
 *  than this — the endpoint silence alone is 1.3 s — so anything under it is a turn
 *  that never touched the room. */
const MIN_SPAN_MS = 1_000;

/** Does this turn have room audio worth pinning a timeline to?
 *
 *  Without this guard, every background perception turn (vision-snapshot, summary,
 *  introspect — several per minute, all instantaneous) writes a file containing
 *  nothing but the 200 ms preroll. Those aren't merely useless: they churn the
 *  prune budget and would evict the conversation recordings this exists for. They
 *  also reuse their turn ids across runs, so they'd overwrite each other's files.
 *
 *  A turn qualifies if the bot SPOKE into the room, or if it was triggered by a
 *  real microphone utterance — `<botId>:<audioStartMs>`, exactly as segmentation
 *  mints it. Injected ids (`debug:<ts>`, `<source>:<ts>`) have no audio behind
 *  them and are deliberately excluded on the hearing side. */
export function turnHasRoomAudio(botId: string, turn: TurnRecord): boolean {
  if ((turn.speech ?? []).length > 0) return true;
  const uid = turn.trigger?.utteranceId ?? '';
  return uid.startsWith(`${botId}:`) && /^\d{13}$/.test(uid.slice(botId.length + 1));
}

/** How long to keep waiting for TTS that a turn's text implies but the phone has
 *  not started yet. Synthesis + the round trip take a second or two, and measured
 *  live a reply can begin ~18 s after TurnEnd on a slow turn. Past this we assume
 *  the speech was lost or suppressed and record what we have. */
const SPEAK_GRACE_MS = Number(process.env.OBS_TURN_AUDIO_SPEAK_GRACE_MS ?? 20_000);

/** Is this turn over as far as the ROOM is concerned?
 *
 *  Not the same as TurnEnd: the agent loop closes while the phone is still
 *  speaking, and the reply is most of what makes the recording worth having.
 *
 *  The subtle case — and a bug caught live — is a turn that has ENDED with an
 *  EMPTY speech array. That looks quiet but usually is not: the phone has simply
 *  not started playing yet. Recording then cuts the reply off entirely (measured:
 *  a 16.7 s recording of a turn whose reply ran +17.9 s → +29.7 s — the whole
 *  answer missing). So if the turn produced text to speak, keep waiting; only a
 *  turn that genuinely said nothing is quiet at TurnEnd. `now` is a parameter so
 *  the grace is testable without sleeping. */
export function turnIsQuiet(turn: TurnRecord, now: number): boolean {
  if (turn.settledAt != null) return true;
  if (turn.endedAt == null) return false;
  const windows = turn.speech ?? [];
  if (windows.some((w) => w.endedAt == null)) return false; // mid-reply
  if (windows.length > 0) return true;                      // spoke, and finished
  const willSpeak = turn.steps.some((s) => (s.text ?? '').trim().length > 0);
  if (!willSpeak) return true;                              // genuinely silent turn
  return now - turn.endedAt >= SPEAK_GRACE_MS;              // waited long enough
}

/** The span to record: the audio that STARTED the turn through the end of the
 *  spoken reply.
 *
 *  Deliberately not `startedAt → endedAt`: a turn starts after STT already
 *  finalised, so that window (measured p50 1.55s) contains none of the user's
 *  speech. The real start is the triggering utterance's own audio, whose epoch ms
 *  is the suffix of `trigger.utteranceId` — the same number that names its clip on
 *  disk. Turns with no utterance (self-thoughts, tasks, console pokes) fall back to
 *  the turn start and simply have less lead-in. */
export function turnAudioWindow(turn: TurnRecord): { from: number; to: number; clamped: boolean } {
  const utterMs = Number(turn.trigger?.utteranceId?.split(':').pop());
  const from = (Number.isFinite(utterMs) && utterMs > 0 ? utterMs : turn.startedAt) - PREROLL_MS;

  const reported = Math.max(
    turn.settledAt ?? 0,
    turn.endedAt ?? 0,
    ...(turn.speech ?? []).map((w) => w.endedAt ?? w.startedAt),
    turn.startedAt,
  );
  // CAP THE TAIL. `settledAt` / the last speech window are phone-reported, and a
  // lost SpeakEnd leaves them arbitrarily late — seen live: a 29.9s turn carrying a
  // 242s "speaking" window. Following that verbatim slid the recording 97s PAST the
  // turn and then clamped, so the file documented four minutes of afterwards and
  // none of the turn itself. A genuine TTS tail after TurnEnd is seconds.
  const tailCap = (turn.endedAt ?? turn.startedAt) + TAIL_CAP_MS;
  const to = Math.max(turn.endedAt ?? turn.startedAt, Math.min(reported, tailCap));

  // If the span is still too long, clamp the END. The START is the utterance that
  // caused the turn and the decisions taken on it — losing that leaves a recording
  // that cannot explain the thing it is attached to.
  const clamped = to - from > MAX_SPAN_MS;
  return { from, to: clamped ? from + MAX_SPAN_MS : to, clamped };
}

/** Cut the turn's span out of the retained ring and write it. Returns the anchor to
 *  hang on the turn record, or null when there was nothing to record (no audio
 *  retained for that bot, a zero-length window, or recording disabled). */
export function captureTurnAudio(botId: string, turn: TurnRecord): TurnAudio | null {
  if (BUDGET_BYTES <= 0) return null;
  if (!turnHasRoomAudio(botId, turn)) return null;
  const api = getTurnAudioApi();
  if (!api) return null;
  const { from, to, clamped } = turnAudioWindow(turn);
  if (to - from < MIN_SPAN_MS) return null;

  const slice = api.slice(botId, from, to);
  if (!slice) return null;
  // A slice that is ENTIRELY gap means this bot had no audio stream up at the time
  // (phone asleep, rover unclaimed). Writing seconds of digital silence and a ▶ that
  // plays nothing is worse than having no recording at all.
  if (slice.gaps.reduce((n, g) => n + g.ms, 0) >= slice.durationMs) return null;

  try {
    const dir = dataPath('turn-audio', botId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(turnWavPath(botId, turn.turnId), slice.wav);
    if (++savesSincePrune >= PRUNE_EVERY) { savesSincePrune = 0; prune(dir); }
  } catch (err) {
    console.warn(`[obs] turn audio write failed for ${botId}/${turn.turnId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }

  return {
    t0: slice.t0,
    durationMs: slice.durationMs,
    streamId: slice.streamId,
    ...(slice.gaps.length ? { gaps: slice.gaps } : {}),
    ...(slice.truncated || clamped ? { truncated: true } : {}),
    vad: { ...slice.vad, cfg: slice.cfg },
  };
}

/** Oldest-first eviction to stay under budget. Unlike the utterance dump the
 *  filename is a turn id, not a timestamp, so age comes from mtime rather than
 *  from sorting the names. */
function prune(dir: string): void {
  try {
    const files = readdirSync(dir).filter((f) => f.endsWith('.wav'))
      .map((f) => { const s = statSync(join(dir, f)); return { f, size: s.size, at: s.mtimeMs }; })
      .sort((a, b) => a.at - b.at);
    let total = files.reduce((n, x) => n + x.size, 0);
    for (const x of files) {
      if (total <= BUDGET_BYTES) break;
      try { unlinkSync(join(dir, x.f)); total -= x.size; } catch { /* */ }
    }
  } catch { /* best-effort */ }
}
