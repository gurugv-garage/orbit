/**
 * The audio front-end: Opus decode → VAD → utterance ENDPOINTING (+ the enricher ring).
 * Extracted from the speech-watch processor (was stt-watch) so the transcription/orchestration
 * logic stays separate from the always-on audio sensor. This class IS one cohesive unit — the
 * Opus decode is fused into the VAD framing (`feed` → decode → `#process` → `#vadFrame`), and the
 * test hook `feedPcm` bypasses only the decode — so it is deliberately NOT split further.
 *
 * Per producer it depacketizes the WebRTC Opus audio RTP, decodes it in-process to 16 kHz mono
 * PCM (opusscript), and runs a voice-activity detector over 30 ms frames. Instead of blindly
 * transcribing fixed rolling windows (overlap-repeats + silence-hallucinations), it detects
 * UTTERANCES:
 *
 *   silence … → [speech starts] → buffer while voiced → [≥ENDPOINT_MS silence]
 *             → onUtterance(WHOLE utterance PCM).
 *
 * One final callback per thing the person says — no windowing artifacts, and the engine never
 * sees pure silence (so it can't hallucinate "Thank you"/"I'm sorry" loops). A max-utterance cap
 * flushes a runaway monologue. Decode mirrors the video FrameGrabber (werift depacketizes, opusscript
 * → 48 kHz PCM, decimate to 16 kHz). Transport-free: the caller wires onUtterance/onInterim/
 * onAcousticTrigger, so tests drive it via feedPcm. See docs/perception-pipeline.md §3.
 */
import OpusScript from 'opusscript';
import { dePacketizeRtpPackets } from 'werift';
import type { RtpPacket } from 'werift';
import { AudioTrigger } from './audio-trigger.js';

const OPUS_RATE = 48_000; // WebRTC Opus is 48 kHz
/** The STT sidecar (parakeet/whisper) wants 16 kHz — exported so the transcribe call names it. */
export const SAMPLE_RATE = 16_000;
const FRAME_MS = 30;
const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000;

/** Per-frame RMS at/above this counts as "voiced" (above comfort-noise hum).
 *  LOWERED 0.02 → 0.012 (the post-restart no-STT fix). Measured live: after an app
 *  restart the bot mic comes up at slightly reduced gain — real speech peaks ~0.018,
 *  JUST under the old 0.02 gate, so the VAD never fired and the utterance was never
 *  endpointed/transcribed (intermittent "UI says listening but no reply"). Healthy
 *  speech peaks ~0.021-0.023; true room tone sits ~0.001-0.004 — so 0.012 sits in the
 *  clean gap: it catches marginal-gain restart speech with margin, while staying well
 *  above comfort noise. See docs/findings/inprogress-stt-issue.md. */
export const SILENCE_RMS = Number(process.env.STT_SILENCE_RMS ?? 0.012);
/** SILENCE floor used WHILE THE BOT IS SPEAKING — the endpointing half of the
 *  barge problem (measured 2026-07-23).
 *
 *  The endpointer closes an utterance after ENDPOINT_MS of CONTIGUOUS sub-floor
 *  audio. The bot's own TTS residual sits ABOVE the normal 0.012 floor, so while
 *  it talks every frame scores "voiced", the silence counter never accumulates,
 *  and an interruption cannot endpoint until the reply ENDS. Measured over 6h of
 *  live traffic: utterances overlapping TTS took 4.5s median to endpoint (vs 2.6s
 *  in silence), p90 18.3s (vs 6.5s), one hit the 60s cap — and 54% of them ended
 *  only AFTER tts-end. That is why the barge hold times out and yields, and why a
 *  spoken "stop" lands too late to be read as a stop (the transcript is often
 *  fine; it just arrives after the moment it mattered — a better explanation than
 *  "STT mangled it", docs/rca/2026-07-21-barge-stop-continues.md).
 *
 *  Raising the FLOOR (not ENDPOINT_MS) makes more frames count as silence, so a
 *  real pause fills the 1300ms while the bot is still talking and the final
 *  arrives INSIDE the barge-hold window. 0.03 from the measured distributions:
 *  TTS residual p50 0.003 / p75 0.010 / p90 0.026; real speech p50 0.018 /
 *  p75 0.110 — so ~90% of residual reads as silence while typical speech stays
 *  above it. COST: speech quieter than 0.03 spoken OVER the bot may endpoint
 *  early and split mid-sentence; the first piece is normally enough for
 *  stop-intent and the remainder lands in the busy queue. Idle is unchanged
 *  (SILENCE_RMS) — this only applies while `isSpeaking` is true. */
export const SILENCE_RMS_SPEAKING = Number(process.env.STT_SILENCE_RMS_SPEAKING ?? 0.03);
/** The enricher payload window: a continuous never-drained PCM ring of the
 *  last N ms, snapshotted at a trigger so the interpreter hears the LEAD-UP too
 *  (bg-audio-summarizer.md §2 "trigger vs payload"). */
const ENRICH_RING_MS = Number(process.env.PERCEPTION_ENRICH_RING_MS ?? 10_000);
/** Silence this long after speech ends the utterance (endpoint). 1.3 s so natural
 *  mid-sentence pauses ("What time is the … meeting?") don't split a thought; the
 *  cost is ~0.6 s longer to commit after you actually stop. */
export const ENDPOINT_MS = Number(process.env.STT_ENDPOINT_MS ?? 1300);
/** POC-1 (EOU, docs/poc-plans/stt-poc.md): when the semantic end-of-utterance model
 *  has declared the speaker DONE (hintEndpoint()), only this much residual silence
 *  is required to commit — the 1300ms patience exists for maybe-mid-thought pauses,
 *  which an EOU hint says this isn't. A voiced frame after the hint disarms it
 *  (the model was premature; full patience resumes). */
export const EOU_RESIDUAL_MS = Number(process.env.STT_EOU_RESIDUAL_MS ?? 500); // 350→500 2026-08-20: real-voice mid-sentence pauses were being cut (the A2 split risk, live)
/** Ignore "utterances" shorter than this (clicks, stray noise). 180ms (was 350)
 *  so short real words — "hi", "yes", "no", "ok" — register as turns; 350 dropped
 *  a bare "hi" as noise. The engine's own confidence (no_speech_prob, Whisper only)
 *  still filters a genuine click that sneaks past this. */
export const MIN_UTTERANCE_MS = Number(process.env.STT_MIN_UTTERANCE_MS ?? 180);
/** Force-flush a monologue this long even without an endpoint — a safety cap so we
 *  don't buffer audio forever, NOT a normal endpoint. 60s (was 15s, which chopped a
 *  normal long sentence/count mid-thought). The real end is the VAD silence endpoint;
 *  this only catches a runaway. */
const MAX_UTTERANCE_MS = Number(process.env.STT_MAX_UTTERANCE_MS ?? 60_000);
/** Keep this much leading silence/onset before the first voiced frame (so we don't
 *  clip the first phoneme). */
const PREROLL_MS = 200;
/** SPEECH-ONSET hook threshold (barge-in "polite pause"): fire onSpeechStart only
 *  after this much VOICED audio inside the utterance. A single voiced frame is
 *  often a bump/click or the bot's own AEC residual; ~a quarter second of
 *  sustained voice is a person. Env-tunable for live iteration.
 *
 *  This span must be CONTIGUOUS (see #voicedMs below), not merely cumulative: a
 *  CLAP is a broadband transient — a sharp attack that clears the RMS `voiced`
 *  bar, then a fast decay. A single clap rings for well under 240ms, and two
 *  claps used to ACCUMULATE past the threshold across the silent gap between
 *  them, tripping the barge pause on applause/a hand-clap while the bot spoke
 *  (live 2026-07-21). Requiring an UNBROKEN run of voiced frames rejects the
 *  transient (it decays before 240ms) while still firing on real speech, whose
 *  envelope stays up. This is the "gate the onset on real speech, not raw
 *  energy" fix — done in the time domain so it keeps the sub-endpoint latency
 *  the pause needs (waiting for a parakeet word would land 300-800ms too late,
 *  after the overlap has already mangled STT). */
export const ONSET_SUSTAIN_MS = Number(process.env.STT_ONSET_SUSTAIN_MS ?? 240);
/** SPEECH-ONSET energy floor — the barge-in pause's OWN, HIGHER threshold, kept
 *  SEPARATE from SILENCE_RMS (2026-07-21). SILENCE_RMS (0.012) is deliberately low
 *  so quiet real speech still transcribes — but the barge pause reused it, so ANY
 *  faint sustained sound (a fan, distant chatter, the bot's own TTS echo, a hum)
 *  above 0.012 for 240ms paused the reply. The pause should fire only on a sound
 *  loud enough to be a real interruption spoken AT the bot, not ambient noise, so
 *  it gets its own bar here. Only the onset hook uses this; transcription still
 *  uses SILENCE_RMS (unchanged). Tune up if small noises still pause, down if a
 *  real close "stop" doesn't. Env-tunable for live iteration. */
export const ONSET_RMS = Number(process.env.STT_ONSET_RMS ?? 0.035);
/** BARGE CONFIRM threshold (the duck→stop redesign, 2026-07-30): once the onset
 *  fired (the reply starts DUCKING, not pausing), this much CUMULATIVE loud audio
 *  (≥ ONSET_RMS, gaps simply don't count) inside the same utterance confirms a real
 *  interruption → the brain cuts the reply outright. Cumulative, not contiguous:
 *  "stop it" / "wait, listen" have word gaps a contiguous run would never survive,
 *  while a clap's decay or a door never accumulates 700ms of LOUD frames. */
export const SUSTAIN_MS = Number(process.env.BARGE_SUSTAIN_MS ?? 700);
/** Dropout tolerance for the contiguous-voice onset: real voice has micro-gaps
 *  (stop consonants, glottal closures) of a frame or two, so a single silent
 *  frame must NOT reset the onset run. Past this the run is considered broken (a
 *  clap's decay, or a gap between two claps) and the accumulator restarts. */
const ONSET_GAP_TOLERANCE_MS = Number(process.env.STT_ONSET_GAP_TOLERANCE_MS ?? 90);
/** LEVEL METER report interval, in ms of AUDIO consumed (not wall clock) — how often
 *  the raw energy + voiced verdict are pushed to the console (onLevel). 100ms ≈ 10 Hz
 *  on a live stream: fast enough to read as live, and ~3 frames per report so the
 *  aggregation still means something. This rides the `perception` bus to every
 *  subscribed browser, so it is deliberately NOT per-frame (33 Hz × every console ×
 *  every source is real traffic for a debug meter). */
const LEVEL_INTERVAL_MS = Number(process.env.STT_LEVEL_INTERVAL_MS ?? 100);
/** TURN RING — how much recent audio to retain so a whole TURN can be cut out of it
 *  afterwards (observability's per-turn timeline). Sized from the measured turn span
 *  (utterance audio start → TTS settled): p50 16s, p90 35s, p99 84s over 8414 turns,
 *  so 150s covers all but a handful and those are marked `truncated` rather than
 *  silently short. Costs ~32 kB/s → ~4.8 MB per audio stream, which is why this is a
 *  RING and not a disk log: writing continuously would be ~115 MB/h per stream.
 *  0 disables retention entirely. */
const TURN_RING_MS = Number(process.env.PERCEPTION_TURN_RING_MS ?? 150_000);
/** Prune the turn ring in BATCHES. At 150s the ring is ~5000 entries, and a shift()
 *  per frame would move ~165k array elements/second to reclaim one 30ms frame. Letting
 *  it overrun by this many frames and then splicing them all at once makes the cost
 *  amortized-constant; the only price is the ring running slightly long. */
const TURN_RING_SLACK_FRAMES = 128;
/** Cap on retained VAD marks (speech-on/onset/endpoint/…). Marks are edge-triggered so
 *  a normal turn produces a handful, but a pathological flapping VAD in a noisy room
 *  could produce one per frame — this bounds that without bounding the audio. */
const TURN_MARKS_MAX = 4_000;

/** One retained frame: the audio plus the two verdicts the endpointer reached on it.
 *  `voiced` and `floor` are kept per-frame (not recomputed later) precisely so the
 *  timeline can show what the detector ACTUALLY decided — including the dual-floor
 *  flip and any per-source override — rather than a plausible reconstruction. */
interface TurnFrame { atMs: number; f: Int16Array; voiced: boolean; floor: number; }
/** An edge in the endpointer's state machine, stamped on the same clock as the audio. */
export interface VadMark { atMs: number; k: VadMarkKind; v?: number }
export type VadMarkKind =
  | 'speech-on'      // #inSpeech ← true (first voiced frame; preroll prepended behind it)
  | 'onset'          // the barge-in onset gate fired (ONSET_SUSTAIN_MS contiguous ≥ ONSET_RMS)
  | 'sustained'      // barge CONFIRM: SUSTAIN_MS cumulative loud audio after the onset. v = loud ms
  | 'endpoint-arm'   // the silence countdown started (first sub-floor frame of a run)
  | 'blip'           // a voiced transient TOLERATED inside a silence run (endpointBlipMs)
  | 'endpoint'       // the countdown completed → utterance committed. v = voiced ms
  | 'eou-hint'       // POC-1: the semantic endpointer declared the speaker done
                     // (residual endpoint armed). v = silence ms already accumulated
  | 'max-utterance'  // MAX_UTTERANCE_MS cap force-flushed a monologue. v = utterance ms
  | 'flush'          // flushNow() force-committed (Summarize flush), not a real endpoint
  | 'vad-close'      // a real VAD said the tail has no speech → force-closed. v = utterance ms
  | 'min-utterance'; // committed span was under MIN_UTTERANCE_MS → dropped. v = voiced ms

/** WHY an utterance ended, handed to the commit callback so the record can say so.
 *  Only 'endpoint' is the normal path (ENDPOINT_MS of contiguous sub-floor audio);
 *  the rest each mean the RMS state machine did NOT reach a natural conclusion, and
 *  a reader comparing transcripts across them should know which is which. */
export type EndReason =
  | 'endpoint'       // normal: the silence run completed
  | 'max-utterance'  // MAX_UTTERANCE_MS cap force-flushed a monologue
  | 'flush'          // flushNow() (Summarize flush)
  | 'vad-close';     // a real VAD found no speech in the tail (see speech-watch.ts)
// (no 'min-utterance' here on purpose: that span is DROPPED, never committed, so it
//  can never reach the commit callback.)

/** What `sliceWav` hands back: audio on a wall clock, plus an honest account of what
 *  is missing from it. `gaps` are stretches with NO frame retained (a stalled stream,
 *  lost RTP, Opus DTX) — zero-filled in the PCM so the timeline stays aligned, and
 *  reported so a dropped stream is never rendered as a quiet room. */
export interface AudioSlice {
  wav: Buffer;
  t0: number;               // epoch ms of sample 0
  durationMs: number;
  gaps: { atMs: number; ms: number }[];
  truncated: boolean;       // the ring no longer reached back to the requested `from`
}
/** The endpointer's own decisions over the same window, compactly. `voicedRle` is a
 *  run-length encoding of the per-frame voiced bitmap starting from NOT-voiced, in
 *  frames (so `[4,10,3]` = 4 silent, 10 voiced, 3 silent); `floors` records the
 *  effective floor only when it CHANGES. A 16s turn is ~533 frames and lands in a few
 *  hundred bytes, small enough to live inside the turn record itself. */
export interface VadSlice {
  frameMs: number;
  voicedRle: number[];
  floors: { atMs: number; v: number }[];
  marks: VadMark[];
}

// ─────────────────────────── MERGED ACOUSTIC BATCH (perception-to-brain merge) ───────────────────────────
// The batch window feeds ONE context-aware interpreter call that replaces the two eager
// enricher calls (per-utterance speech-details + per-impulse sound). It accumulates ALL
// decoded PCM since the last fire (a DRAIN buffer, not the lossy 10s ring), and fires when
// a trigger is ARMED and the room is quiet — cutting the window at an ENDPOINT boundary so
// no word is split and no audio is missed between fires.
// ── DUAL-PATH BATCHING ──────────────────────────────────────────────────────────────────
// A batch fires on one of two paths, and `armedBy` records the CAUSE (not the content —
// an acoustic-triggered clip may still contain speech, and that's fine):
//
//   A) SPEECH path (low latency): a parakeet STT endpoint that returned real WORDS arms it.
//      After each endpoint we wait SPEECH_INACTIVITY_MS for new speech; if more speech starts
//      we extend (wait for its endpoint, then wait again — repeats indefinitely); once the lull
//      passes with no new speech, we FIRE. Chained sentences with sub-lull gaps = ONE clip.
//
//   B) ACOUSTIC path (ambient): an acoustic event (impulse/sustained), when no speech clip is
//      open, opens a window ANCHORED at that event; it fires ACOUSTIC_WINDOW_MS later regardless
//      of further acoustic events (they don't extend it). Continuous sound → back-to-back windows.
//
//   Speech OVERRIDES an open acoustic window: the clip START stays the acoustic marker (lead-up
//   sound kept) but the END switches to the speech path (endpoint + lull), so it fires BEFORE the
//   full window. armedBy stays 'acoustic' (audio was the cause; speech was found inside).
//
// The speech/non-speech distinction is made by PARAKEET (words vs '') via speechEndpoint(), NOT by
// the RMS VAD — an RMS blip (a quiet whir) is not speech, so it can only ever arm the acoustic path.
/** After a speech endpoint, wait this long for new speech before firing the speech clip. A new
 *  utterance within the window extends the clip (one grouped clip); silence past it fires. */
const SPEECH_INACTIVITY_MS = Number(process.env.PERCEPTION_SPEECH_INACTIVITY_MS ?? 3_000);
/** The acoustic (ambient/non-speech) window length: an acoustic event with no speech captures
 *  this many ms of audio, then fires. Anchored at the first event; continuous sound → back-to-back. */
const ACOUSTIC_WINDOW_MS = Number(process.env.PERCEPTION_ACOUSTIC_WINDOW_MS ?? 30_000);
/** Hard cap: if a clip somehow never reaches its fire condition (a true non-stop monologue with no
 *  lull, or a runaway), force-fire around here — but ONLY at an endpoint boundary so no word splits. */
const BATCH_MAX_MS = Number(process.env.PERCEPTION_BATCH_MAX_MS ?? 45_000);
/** Bound the drain buffer so a wedged interpreter can't grow it without limit (frames are
 *  dropped from the FRONT past this — a degraded but bounded window, logged by the caller). */
const BATCH_HARD_CAP_MS = Number(process.env.PERCEPTION_BATCH_HARD_CAP_MS ?? 90_000);

/** How often, while the user is mid-utterance, we re-transcribe the buffer-so-far
 *  to emit a live interim (partial) transcript for the bot UI. 800ms (NOT pibot's
 *  250ms): the contention probe showed a 400ms cadence starves the shared Metal GPU
 *  (vision completed 1 window in 12s); 800ms gives 3-5 live updates across a typical
 *  utterance with GPU gaps. Interims also fire ONLY while the bot is listening (a
 *  few seconds/turn), not on every ambient utterance, so the cost is bounded.
 *  Env-tunable from the playground. */
const INTERIM_INTERVAL_MS = Number(process.env.STT_INTERIM_INTERVAL_MS ?? 800);
/** Don't emit an interim until the utterance has at least this much voiced audio —
 *  a 100ms onset transcribes to junk and just makes the caption flicker. */
const INTERIM_MIN_AUDIO_MS = Number(process.env.STT_INTERIM_MIN_AUDIO_MS ?? 300);

/** The canonical 44-byte RIFF header for our one PCM format: 16 kHz mono int16.
 *  Lives HERE, beside SAMPLE_RATE, because this module owns the format — every
 *  other writer (utterance clips, turn clips, the enricher's in-memory wrap) is
 *  emitting the same bytes and used to hand-roll its own copy. */
export function wavHeader(dataBytes: number): Buffer {
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + dataBytes, 4); hdr.write('WAVE', 8); hdr.write('fmt ', 12);
  hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(SAMPLE_RATE, 24); hdr.writeUInt32LE(SAMPLE_RATE * 2, 28); hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(dataBytes, 40);
  return hdr;
}

/** Concatenate a list of equal-typed Int16 frames into one contiguous buffer. */
export function concatFrames(frames: Int16Array[]): Int16Array {
  let n = 0; for (const f of frames) n += f.length;
  const pcm = new Int16Array(n);
  let o = 0; for (const f of frames) { pcm.set(f, o); o += f.length; }
  return pcm;
}

export class UtteranceDetector {
  #dec: OpusScript | null = null;
  #started = false;
  #carry = new Int16Array(0);  // leftover samples < one frame
  #preroll: Int16Array[] = []; // recent silence frames (so onset isn't clipped)
  #utter: Int16Array[] = [];   // frames of the in-progress utterance
  #inSpeech = false;
  #silenceMs = 0;
  /** ms since the last VOICED frame (blips included — unlike #silenceMs, which
   *  deliberately counts through tolerated blips). This is the honest
   *  trailing-silence run for speechEndAt: endedAt − this = the last moment
   *  anyone actually spoke. */
  #sinceVoiceMs = 0;
  // POC-1 (EOU): the semantic endpointer said the speaker is done — shortens the
  // required silence to EOU_RESIDUAL_MS. Cleared by any real voiced frame
  // (premature hint) and at utterance end.
  #eouHinted = false;
  #blipMs = 0;      // run-length of the current voiced blip inside a silence span
  #utterMs = 0;
  #onUtterance: (pcm: Int16Array, startedAt: Date, endedAt: Date, endReason: EndReason, trailingSilenceMs?: number) => void | Promise<void>;
  #startedAt: Date | null = null;
  // INTERIM streaming state. #lastInterimMs = utterance-ms at the last interim tick;
  // #interimInFlight guards against piling up re-transcriptions if one is slow (the
  // probe showed under contention a pass can take >2s — never queue a second).
  #lastInterimMs = 0;
  #interimInFlight = false;
  // Opus decode success/failure counters — a sustained failure run is logged (a dead
  // decoder used to fail silently; see the post-restart STT investigation).
  #decodeOk = 0;
  #decodeFail = 0;
  // ENRICHER substrate: a continuous ring of the last ENRICH_RING_MS of frames
  // (voiced or not — never drained, unlike #utter) + the cheap per-frame trigger.
  #ring: Int16Array[] = [];
  #acoustic = new AudioTrigger();
  // ── TURN RING: audio + VAD decisions on a WALL CLOCK ──────────────────────────
  // Distinct from #ring (10s, enricher payload) and #batch (drained on every fire):
  // this one is never drained and every entry carries the epoch ms of its own audio,
  // so a turn can be cut out of it AFTER the fact by time. Frames are stamped from
  // the arrival clock rather than counted forward from a start time — RTP loss and
  // Opus DTX both break sample-counting, and a timeline that drifts is worse than
  // one with a visible hole in it.
  #turnRing: TurnFrame[] = [];
  #marks: VadMark[] = [];
  #clockMs = 0;          // wall time of the END of the last frame processed (0 = no audio yet)
  #lastFrameAtMs = 0;    // START of the last frame — what off-frame events stamp themselves with
  /** Retention window for the turn ring, ms. 0 disables audio/VAD retention entirely
   *  (the detector then behaves exactly as before). Settable per instance so a source
   *  that nobody will ever build a timeline for doesn't pay the memory. */
  turnRingMs = TURN_RING_MS;
  /** Clock seam. Production leaves this as Date.now; tests inject a deterministic
   *  clock. Only the turn ring reads it — the ring is the one part of this class
   *  whose correctness IS a function of wall time (gap detection, slice alignment),
   *  so it is the one part that must be testable without real sleeps. */
  now: () => number = Date.now;

  // ── AUDIO ENRICHER batch state (the dual-path context-aware pass) ──
  #batch: Int16Array[] = [];        // DRAIN buffer: all frames since the last fire (never lossy)
  #batchMs = 0;                     // ms of audio held in #batch
  #batchStartMs = 0;                // epoch ms of the batch's first frame (segment timestamps anchor here)
  #lastEndpointOffMs = 0;          // #batchMs at the most recent utterance endpoint (the safe cut point)
  #batchFiring = false;             // an enricher pass is in flight — don't fire again until it returns
  // PATH A (speech): parakeet confirmed WORDS on an endpoint → a speech clip is open. #speechDeadlineMs
  // is the #batchMs value at which the SPEECH_INACTIVITY lull elapses (fire then, if still quiet). A
  // new endpoint with words pushes it out; new speech onset also holds it open.
  #speechArmed = false;
  #speechDeadlineMs = 0;
  // PATH B (acoustic): an acoustic window is open, anchored at #acousticStartOffMs (a #batchMs offset);
  // it fires ACOUSTIC_WINDOW_MS of audio after that anchor. 0 = no acoustic window open.
  #acousticOpen = false;
  #acousticFireAtMs = 0;           // #batchMs at which the acoustic window fires (anchor + ACOUSTIC_WINDOW_MS)
  // ENRICH PATH GATES (console-tunable, live). Which of the two trigger paths may fire the enricher:
  //   #enrichSpeech   → Path A (parakeet speech endpoint) may arm. Default ON (real in-room speech is
  //                     the durable-memory signal everyone wants).
  //   #enrichNonSpeech→ Path B (acoustic/ambient event) may open a window. Default OFF (ambient sound
  //                     rarely carries value + costs a Gemini call). When OFF, an RMS event never opens
  //                     a window, so no acoustic-armed clip is ever produced.
  // Gating happens at the ARM points (not at fire) so a disabled path never even starts a clip.
  #enrichSpeech = true;
  #enrichNonSpeech = false;
  /** Fired when the batch is ready: the AUDIO ENRICHER should transcribe+interpret `windowPcm`
   *  (starting at epoch `startedAtMs`) in context and return segment records. The window is cut
   *  at an endpoint boundary; `armedBy` says what triggered (speech endpoint vs acoustic).
   *  Opt-in; the caller (speech-watch) owns the async pass and clears it via `enrichDone()`. */
  onEnrich?: (windowPcm: Int16Array, startedAtMs: number, armedBy: 'speech' | 'acoustic', voicedPct: number) => void;

  // Same as onUtterance but awaitable — used by flushNow so the caller knows the
  // transcript is persisted. Set alongside the constructor callback.
  commit?: (pcm: Int16Array, startedAt: Date, endedAt: Date, endReason: EndReason, trailingSilenceMs?: number) => Promise<void>;
  // SPEECH-ONSET hook (barge-in "polite pause"): fired ONCE per utterance, as soon
  // as ONSET_SUSTAIN_MS of voiced audio has accumulated — long before the endpoint
  // or any transcription. The consumer (brain) uses it to hold the bot's TTS the
  // moment someone starts talking over it. Opt-in; transport-free like the others.
  onSpeechStart?: (startedAt: Date) => void;
  // BARGE CONFIRM (fires at most once per utterance, only ever after onSpeechStart):
  // SUSTAIN_MS of cumulative LOUD audio — this is no cough, someone is really
  // talking. The consumer (brain) cuts the ducked reply outright on this signal.
  onSpeechSustained?: (startedAt: Date, loudMs: number) => void;
  /** "Is the bot speaking right now?" — selects the elevated silence floor so an
   *  interruption can endpoint DURING the reply (see SILENCE_RMS_SPEAKING). Unset
   *  ⇒ always the normal floor, i.e. exactly the pre-2026-07-23 behaviour. */
  isSpeaking?: () => boolean;
  /** Per-instance silence floor override. The env floor (STT_SILENCE_RMS) is tuned
   *  for the BOT's mic; a source with a different noise profile (the sense node's
   *  PDM mic behind a digital gain) sets its own here. Unset ⇒ the global floor —
   *  exactly the prior behaviour. Ignored while isSpeaking() elevates the floor. */
  silenceFloor?: number;
  /** Endpoint BLIP tolerance (ms): a voiced transient no longer than this inside a
   *  silence run does NOT reset the endpoint counter — it is merely not counted as
   *  silence. Keyboard clicks / cup clinks are 1-2 frames; real resumed speech runs
   *  longer and still resets. The endpoint's mirror of ONSET_GAP_TOLERANCE_MS (the
   *  clap-reject). Unset/0 ⇒ strict contiguous silence — the prior behaviour. Built
   *  for un-denoised sources (the sense node's raw PDM feed); the bot's Android
   *  audio front-end suppresses these transients before we ever see them.
   *
   *  SCOPE LIMIT (measured 2026-07-31, before reaching for this on a new source):
   *  a tolerated blip HOLDS #silenceMs, it never grows it — only sub-floor frames
   *  do. So against REPEATING noise the close time is set by how much of each cycle
   *  is sub-floor, not by the tolerance. Table-banging (~260ms hits every ~400ms)
   *  leaves ~140ms of silence per cycle and needs ~3.7s of wall time to reach
   *  ENDPOINT_MS at ANY tolerance — 8.1s @150ms vs 7.5s @800ms, ideal 4.1s. This
   *  knob buys short ambient ticks, not sustained noise; that needs a speech-aware
   *  voiced test. See the UNRESOLVED note in speech-watch.ts's detector setup. */
  endpointBlipMs?: number;
  /** Per-instance endpoint silence override (ms). The 1300 default protects natural
   *  mid-sentence pauses in conversation; a console-ish source can trade a little
   *  split risk for faster commits. Unset ⇒ ENDPOINT_MS. */
  endpointMs?: number;
  // GATE-DEATH hook (observability): an utterance the detector discarded before
  // anyone downstream could see it — today only the sub-MIN_UTTERANCE_MS drop
  // (the self-documented "tapped but no reply" cause). Opt-in, transport-free.
  onDrop?: (info: { reason: 'min-utterance'; voicedMs: number; startedAt: number }) => void;
  // DECODE-TROUBLE hook (observability): sustained opus decode failures — a dead
  // decoder is audio silently vanishing. Fired at the same cadence as the console
  // warnings (first failure + every 200th).
  onDecodeTrouble?: (fails: number, ok: number) => void;
  /** LEVEL hook (console meter): the raw per-frame energy and the endpointer's OWN
   *  verdicts, throttled to LEVEL_INTERVAL_MS. Two DISTINCT signals that disagree in
   *  exactly the interesting cases — a clatter is loud-but-not-voiced, far-field
   *  speech is voiced-but-quiet — so both are reported, alongside the floor actually
   *  in force (the dual floor moves when the bot speaks). `peak` is the max RMS since
   *  the last report so a transient between reports isn't invisible at 10 Hz; `voiced`
   *  is true if ANY frame in the interval passed the floor (same reason). Opt-in and
   *  transport-free like the rest — the processor decides where it goes. */
  onLevel?: (m: {
    rms: number; peak: number; voiced: boolean; floor: number;
    inSpeech: boolean; onset: boolean; speaking: boolean;
  }) => void;
  // LEVEL METER accumulators — aggregate every frame, report at LEVEL_INTERVAL_MS.
  #lvlPeak = 0;         // max RMS since the last report (transients survive the throttle)
  #lvlSum = 0;          // mean RMS over the interval (the bar's steady body)
  #lvlN = 0;
  #lvlVoiced = false;   // ANY frame passed the floor since the last report
  #lvlAtMs = 0;         // AUDIO ms accumulated since the last report (not wall clock)
  #voicedMs = 0;        // CONTIGUOUS voiced ms for the onset (resets on a real gap; NOT cumulative)
  #onsetGapMs = 0;      // running silence within the voiced run (tolerated up to ONSET_GAP_TOLERANCE_MS)
  #onsetFired = false;
  #loudMs = 0;          // CUMULATIVE loud ms this utterance (the barge-confirm counter; gaps don't reset it)
  #sustainFired = false;
  // INTERIM hook: called at ~INTERIM_INTERVAL_MS while in-speech with the partial
  // utterance PCM, ONLY when shouldInterim() returns true (the listening gate). The
  // processor wires this to transcribe()+emit; the detector stays transport-free so
  // tests can drive it. Returns a promise so we can clear #interimInFlight on settle.
  onInterim?: (pcm: Int16Array, startedAt: Date) => Promise<void>;
  // The listening gate — interims are skipped unless this returns true (or is unset,
  // in which case interims never fire: opt-in). Cheap, called per candidate tick.
  shouldInterim?: () => boolean;
  // ACOUSTIC TRIGGER hook (enricher): fired on an impulse (crash/bang) or a
  // sustained-energy stretch (music/alarm) with the last ENRICH_RING_MS of PCM — the
  // lead-up included. Speech endpoints stay on the onUtterance path. Opt-in.
  onAcousticTrigger?: (kind: 'impulse' | 'sustained', windowPcm: Int16Array, at: Date) => void;

  constructor(onUtterance: (pcm: Int16Array, startedAt: Date, endedAt: Date, endReason: EndReason, trailingSilenceMs?: number) => void | Promise<void>) {
    this.#onUtterance = onUtterance;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#dec = new OpusScript(OPUS_RATE, 1, OpusScript.Application.AUDIO);
  }

  feed(rtp: RtpPacket): void {
    if (!this.#started || !this.#dec) return;
    try {
      const frame = dePacketizeRtpPackets('opus', [rtp]);
      const data = frame?.data;
      if (!data?.length) return;
      const decoded = this.#dec.decode(data);
      const pcm48 = new Int16Array(decoded.buffer, decoded.byteOffset, Math.floor(decoded.length / 2));
      const out = new Int16Array(Math.floor(pcm48.length / 3)); // 48k → 16k
      for (let i = 0; i < out.length; i++) out[i] = pcm48[i * 3]!;
      this.#decodeOk++;
      this.#process(out);
    } catch (err) {
      // DIAG (post-restart no-STT hunt): a SILENT decode failure here is the suspected
      // root cause — packets "fed" but decode to nothing → no VAD → no utterance. Count
      // it and log the first error + a periodic summary so a dead decoder is never
      // invisible. (docs/findings/inprogress-stt-issue.md)
      this.#decodeFail++;
      if (this.#decodeFail === 1) {
        console.warn(`[speech-watch] OPUS DECODE FAILED (first): ${err instanceof Error ? err.message : String(err)}`);
        this.onDecodeTrouble?.(this.#decodeFail, this.#decodeOk);
      }
      if (this.#decodeFail % 200 === 0) {
        console.warn(`[speech-watch] opus decode: ${this.#decodeFail} failures / ${this.#decodeOk} ok`);
        this.onDecodeTrouble?.(this.#decodeFail, this.#decodeOk);
      }
    }
  }

  /** Test-only: inject raw 16 kHz mono PCM straight into the VAD (bypasses the
   *  Opus decode in feed()). Exercises the exact same framing + endpoint code
   *  the production path runs, so local tests reflect real cut-off behavior. */
  feedPcm(pcm: Int16Array): void { this.#process(pcm); }

  /** POC-1 (EOU): raw 16 kHz PCM tap — every decoded sample, voiced or not, in
   *  arrival order. The EOU link streams this to the semantic endpointer sidecar.
   *  Optional; nothing else observes it. */
  onPcm?: (pcm: Int16Array) => void;
  /** POC-1 (EOU): utterance onset (the speech-on transition, NOT the barge
   *  onSpeechStart which waits for a sustained-loud run) — the EOU link resets the
   *  sidecar's buffer here so the semantic judge sees THIS utterance, not
   *  accumulated room ambience. */
  onUtteranceStart?: () => void;

  /** POC-1 (EOU): the external semantic endpointer declared the speaker DONE.
   *  ONLY arms the shortened endpoint — the in-speech frame path owns the
   *  actual commit (one rule, one log line; it also honours per-source
   *  endpointMs overrides via effectiveEndpointMs, which an immediate commit
   *  here would bypass). Costs at most one 30ms frame of latency. A later
   *  voiced frame disarms — the hint was premature, full patience resumes. */
  hintEndpoint(): void {
    if (!this.#inSpeech || this.#eouHinted) return;
    this.#eouHinted = true;
    this.#mark('eou-hint', this.#silenceMs);
  }

  /** Append decoded PCM, slice into 30 ms frames, run VAD per frame.
   *
   *  Each frame is stamped with the wall time of its own audio. A burst that arrives
   *  now is treated as ENDING now, so its frames are back-dated by their own length —
   *  which is right for live RTP (it arrives as it is spoken) and keeps a bunched
   *  delivery from claiming the audio all happened at the instant it landed. When a
   *  stream stalls, the next burst's start simply lands past the previous end and the
   *  hole shows up as a gap in `sliceWav` instead of being silently closed up. */
  #process(add: Int16Array): void {
    const buf = new Int16Array(this.#carry.length + add.length);
    buf.set(this.#carry); buf.set(add, this.#carry.length);
    const nFrames = Math.floor(buf.length / FRAME_SAMPLES);
    // This burst ends "now"; walk its frames back from there. Never rewind behind the
    // previous frame — a late delivery must not stamp audio into already-recorded time.
    let atMs = Math.max(this.now() - nFrames * FRAME_MS, this.#clockMs);
    let off = 0;
    for (; off + FRAME_SAMPLES <= buf.length; off += FRAME_SAMPLES) {
      this.#vadFrame(buf.subarray(off, off + FRAME_SAMPLES), atMs);
      atMs += FRAME_MS;
    }
    if (nFrames > 0) this.#clockMs = atMs;
    this.#carry = buf.slice(off);
    // EOU tap — AFTER the frame loop, and only while in-speech: the loop may
    // have fired onUtteranceStart/commit (each sends the sidecar a reset), so
    // tapping here guarantees the reset reaches the wire BEFORE the chunk that
    // spans the boundary — else the sidecar drops the utterance's opening
    // syllables and judges a headless sentence (spurious early EOU). Gating on
    // in-speech also stops the 24/7 ambience stream (the sidecar's buffer is
    // reset at onset anyway, so pre-onset audio was never used).
    if (this.#inSpeech) this.onPcm?.(add);
  }

  /** Record an endpointer state edge on the audio clock. Cheap and edge-triggered —
   *  see TURN_MARKS_MAX for why it is still bounded. */
  #mark(k: VadMarkKind, v?: number): void {
    if (this.turnRingMs <= 0) return;
    this.#marks.push({ atMs: this.#lastFrameAtMs, k, ...(v != null ? { v } : {}) });
    if (this.#marks.length > TURN_MARKS_MAX) this.#marks.splice(0, TURN_MARKS_MAX >> 2);
  }

  #vadFrame(frame: Int16Array, atMs: number): void {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) { const v = frame[i]! / 32768; sum += v * v; }
    const rms = Math.sqrt(sum / frame.length);
    // DUAL FLOOR: while the bot speaks, its own TTS residual would otherwise
    // score every frame voiced and block endpointing until the reply ends.
    const speaking = !!this.isSpeaking?.();
    const floor = speaking ? SILENCE_RMS_SPEAKING : (this.silenceFloor ?? SILENCE_RMS);
    const voiced = rms >= floor;
    this.#lastFrameAtMs = atMs;

    // TURN RING: retain the frame WITH the two verdicts just reached on it. Storing
    // `voiced`/`floor` rather than recomputing them later is the whole point — the
    // floor moves under `isSpeaking` and under per-source overrides, so a later
    // reconstruction would quietly disagree with what actually happened, which is
    // exactly the disagreement the timeline exists to surface.
    if (this.turnRingMs > 0) {
      this.#turnRing.push({ atMs, f: frame.slice(), voiced, floor });
      const cap = Math.ceil(this.turnRingMs / FRAME_MS);
      // Slack is capped at a QUARTER of the ring, not a flat frame count: at the
      // 150s default the flat 128 frames is a rounding error, but on a short ring
      // (a test, or a source configured to retain very little) it would dominate
      // and the ring would quietly hold several times its stated window.
      const slack = Math.min(TURN_RING_SLACK_FRAMES, Math.max(1, cap >> 2));
      if (this.#turnRing.length > cap + slack) {
        this.#turnRing.splice(0, this.#turnRing.length - cap);
        const oldest = this.#turnRing[0]!.atMs;
        const keep = this.#marks.findIndex((m) => m.atMs >= oldest);
        if (keep > 0) this.#marks.splice(0, keep);
      }
    }

    // LEVEL METER: accumulate every frame, report at ~LEVEL_INTERVAL_MS. Aggregating
    // (rather than sampling every Nth frame) is what keeps a 30ms transient visible at
    // a 10 Hz report rate — sampling would simply miss it.
    if (this.onLevel) {
      this.#lvlSum += rms; this.#lvlN++;
      if (rms > this.#lvlPeak) this.#lvlPeak = rms;
      if (voiced) this.#lvlVoiced = true;
      // Throttle on AUDIO time (frames consumed), not the wall clock: live RTP
      // arrives in real time so the two agree, but a burst — a test feeding a
      // second of PCM at once, or a reconnect flushing a backlog — would emit
      // one report for the whole burst under a wall-clock gate, silently losing
      // the meter exactly when audio is bunched up. Frames consumed is the
      // honest denominator, and it makes the cadence reproducible.
      this.#lvlAtMs += FRAME_MS;
      if (this.#lvlAtMs >= LEVEL_INTERVAL_MS) {
        this.onLevel({
          rms: this.#lvlSum / this.#lvlN, peak: this.#lvlPeak, voiced: this.#lvlVoiced,
          floor, inSpeech: this.#inSpeech, onset: this.#onsetFired, speaking,
        });
        this.#lvlSum = 0; this.#lvlN = 0; this.#lvlPeak = 0; this.#lvlVoiced = false;
        this.#lvlAtMs = 0;
      }
    }

    // ENRICHER ring + trigger: every frame (voiced or not) lands in the ring;
    // the cheap trigger runs per frame and snapshots the ring when something acoustically
    // significant that is NOT a speech endpoint happens. Sensing is never slowed — the
    // expensive interpretation downstream owns its own cooldown.
    this.#ring.push(frame);
    const ringCap = ENRICH_RING_MS / FRAME_MS;
    if (this.#ring.length > ringCap) this.#ring.shift();
    // The cheap acoustic trigger runs whenever EITHER consumer wants it (the legacy sound
    // path OR the merged enricher's arming). Capture its verdict once.
    let acousticTrig: 'impulse' | 'sustained' | null = null;
    if (this.onAcousticTrigger || this.onEnrich) {
      acousticTrig = this.#acoustic.frame(rms, FRAME_MS, Date.now(), this.#inSpeech);
      if (acousticTrig && this.onAcousticTrigger) this.onAcousticTrigger(acousticTrig, concatFrames(this.#ring), new Date());
    }

    // AUDIO ENRICHER drain buffer: accumulate EVERY frame since the last fire. Unlike the
    // 10s ring this is never lossy within a batch (bounded only by the hard cap).
    if (this.onEnrich) {
      if (!this.#batch.length) this.#batchStartMs = Date.now() - FRAME_MS;
      this.#batch.push(frame);
      this.#batchMs += FRAME_MS;
      // PATH B arm: an acoustic event, when NO acoustic window is already open, opens one anchored
      // HERE (fires ACOUSTIC_WINDOW_MS of audio later). Further acoustic events during the window do
      // NOT extend it (anchored). A speech clip owns the batch instead when one is open (speech wins).
      if (this.#enrichNonSpeech && acousticTrig && !this.#acousticOpen && !this.#speechArmed) {
        this.#acousticOpen = true;
        this.#acousticFireAtMs = this.#batchMs + ACOUSTIC_WINDOW_MS;
      }
      // bound the drain buffer (wedged enricher safety): drop from the FRONT past the hard cap.
      while (this.#batchMs > BATCH_HARD_CAP_MS && this.#batch.length > 1) {
        this.#batch.shift(); this.#batchMs -= FRAME_MS;
        this.#batchStartMs += FRAME_MS;
        this.#lastEndpointOffMs = Math.max(0, this.#lastEndpointOffMs - FRAME_MS);
        this.#acousticFireAtMs = Math.max(0, this.#acousticFireAtMs - FRAME_MS);
        this.#speechDeadlineMs = Math.max(0, this.#speechDeadlineMs - FRAME_MS);
      }
      this.#maybeEnrich(voiced);
    }

    if (this.#inSpeech) {
      this.#utter.push(frame);
      this.#utterMs += FRAME_MS;
      if (voiced) {
        this.#blipMs += FRAME_MS;
        // A short transient is TOLERATED (silence counter holds, doesn't grow);
        // past the tolerance it's real speech again → full reset. Tolerance 0
        // (the default) makes any voiced frame reset — the original behaviour.
        // Mark the tolerated case on its FIRST frame only: "voice came back but the
        // countdown kept running" is the edge worth seeing, and it is invisible in
        // the voiced bitmap alone (which shows a voiced frame and no reset).
        this.#sinceVoiceMs = 0; // any voiced frame — even a tolerated blip — moves the real mouth-stop
        if (this.#blipMs > (this.endpointBlipMs ?? 0)) { this.#silenceMs = 0; this.#eouHinted = false; } // speech resumed → a prior EOU hint was premature
        else if (this.#blipMs === FRAME_MS && this.#silenceMs > 0) this.#mark('blip');
      } else {
        this.#blipMs = 0;
        if (this.#silenceMs === 0) this.#mark('endpoint-arm'); // the countdown starts here
        this.#silenceMs += FRAME_MS;
        this.#sinceVoiceMs += FRAME_MS;
      }
      // CONTIGUOUS-LOUD onset (clap reject + small-noise reject): only an UNBROKEN
      // run of audio above the HIGHER onset floor (ONSET_RMS, not the low
      // transcription SILENCE_RMS) arms the barge pause — so a faint sustained
      // sound (fan/hum/echo/distant chatter) that is "voiced" enough to transcribe
      // is NOT loud enough to pause. A loud frame extends the run; a sub-floor
      // frame is tolerated up to ONSET_GAP_TOLERANCE_MS (voice micro-gaps), past
      // which the run resets — so a clap's decay, and the gap between two claps,
      // never accumulate to the threshold. (Only matters until the onset fires.)
      const loud = rms >= ONSET_RMS;
      // Barge-confirm counter: every LOUD frame of the utterance counts, gaps simply
      // don't add (cumulative — see SUSTAIN_MS for why contiguous would be wrong here).
      if (loud) this.#loudMs += FRAME_MS;
      if (!this.#onsetFired) {
        if (loud) {
          this.#voicedMs += FRAME_MS;
          this.#onsetGapMs = 0;
          if (this.#voicedMs >= ONSET_SUSTAIN_MS) {
            this.#onsetFired = true;
            this.#mark('onset', Math.round(rms * 1000) / 1000);
            this.onSpeechStart?.(this.#startedAt ?? new Date());
          }
        } else {
          this.#onsetGapMs += FRAME_MS;
          if (this.#onsetGapMs > ONSET_GAP_TOLERANCE_MS) this.#voicedMs = 0;
        }
      } else if (!this.#sustainFired && this.#loudMs >= SUSTAIN_MS) {
        // Only ever AFTER the onset (the duck is already in), at most once per
        // utterance. The counter includes the onset run itself, so for continuous
        // speech this lands ~(SUSTAIN_MS − ONSET_SUSTAIN_MS) after the duck began.
        this.#sustainFired = true;
        this.#mark('sustained', this.#loudMs);
        this.onSpeechSustained?.(this.#startedAt ?? new Date(), this.#loudMs);
      }
      // POC-1 (EOU): a semantic end-of-utterance hint shortens the endpoint wait to
      // EOU_RESIDUAL_MS — full patience only applies when the EOU model hasn't
      // declared the speaker done. Fallback unchanged when no hint (or no sidecar).
      const epMs = this.endpointMs ?? ENDPOINT_MS;
      const effectiveEndpointMs = this.#eouHinted ? Math.min(EOU_RESIDUAL_MS, epMs) : epMs;
      if (this.#silenceMs >= effectiveEndpointMs || this.#utterMs >= MAX_UTTERANCE_MS) {
        const capped = this.#utterMs >= MAX_UTTERANCE_MS;
        if (!capped && this.#eouHinted && this.#silenceMs < epMs) {
          console.log(`[vad] EOU-hinted endpoint: committed at ${this.#silenceMs}ms silence (saved ~${epMs - this.#silenceMs}ms)`);
        }
        if (capped) this.#mark('max-utterance', this.#utterMs);
        this.#endUtterance(capped); return;
      }
      this.#maybeInterim();
    } else if (voiced) {
      // speech onset — start an utterance, prepend the preroll.
      this.#mark('speech-on');
      this.#inSpeech = true;
      this.#silenceMs = 0; this.#sinceVoiceMs = 0; this.#utterMs = 0;
      // Seed the barge-onset run only if this first frame is LOUD (>= ONSET_RMS),
      // not merely voiced (>= SILENCE_RMS) — a quiet-start utterance must build the
      // onset run from its first genuinely loud frame, not get a free 30ms.
      this.#voicedMs = rms >= ONSET_RMS ? FRAME_MS : 0; this.#onsetGapMs = 0; this.#onsetFired = false;
      this.#loudMs = this.#voicedMs; this.#sustainFired = false; // confirm counter starts with the utterance
      this.#lastInterimMs = 0; // fresh utterance → interim cadence restarts
      this.#startedAt = new Date();
      this.#utter = [...this.#preroll, frame];
      this.#preroll = [];
      this.#eouHinted = false; // each utterance earns its own hint
      this.onUtteranceStart?.(); // POC-1: pin the EOU sidecar's buffer to this utterance
    } else {
      // keep a short trailing preroll of silence frames.
      this.#preroll.push(frame);
      const max = PREROLL_MS / FRAME_MS;
      if (this.#preroll.length > max) this.#preroll.shift();
    }
  }

  /** While in-speech, fire a live interim re-transcription at INTERIM_INTERVAL_MS —
   *  but ONLY when: the listening gate is open (shouldInterim), a hook is wired, no
   *  pass is already in flight (don't queue — a slow pass under GPU contention can
   *  exceed the interval), and we have enough audio to be worth transcribing. Each
   *  interim re-transcribes the WHOLE utterance-so-far (growing buffer), so context
   *  only grows — the partial naturally self-corrects as more audio arrives, and the
   *  final endpointed transcript is still the full-context authoritative one. */
  #maybeInterim(): void {
    if (!this.onInterim || this.#interimInFlight) return;
    if (this.#utterMs < INTERIM_MIN_AUDIO_MS) return;
    if (this.#utterMs - this.#lastInterimMs < INTERIM_INTERVAL_MS) return;
    if (!this.shouldInterim?.()) return;
    this.#lastInterimMs = this.#utterMs;
    this.#interimInFlight = true;
    const pcm = concatFrames(this.#utter);
    const started = this.#startedAt ?? new Date();
    void this.onInterim(pcm, started).catch(() => { /* interims are best-effort */ })
      .finally(() => { this.#interimInFlight = false; });
  }

  /** DUAL-PATH fire decision, run per frame. Two independent ways a batch fires:
   *   A) SPEECH: a speech clip is open (#speechArmed) and the SPEECH_INACTIVITY lull has elapsed
   *      (#batchMs past #speechDeadlineMs) with no new utterance in progress → fire at the last
   *      endpoint boundary. A new endpoint-with-words pushes #speechDeadlineMs out (grouping).
   *   B) ACOUSTIC: an acoustic window is open (#acousticOpen) and #batchMs reached its anchored
   *      fire time (#acousticFireAtMs) → fire. If a speech clip opened inside the window, path A
   *      fires it FIRST (speech overrides — earlier), so B only fires a pure-ambient window.
   *   Plus a hard-cap safety (BATCH_MAX_MS) so nothing buffers unboundedly. All fires cut at the
   *   last endpoint boundary when one exists; a pure-acoustic window with no endpoint cuts at the
   *   whole buffer (there's no word to split). */
  #maybeEnrich(voiced: boolean): void {
    if (!this.onEnrich || this.#batchFiring) return;
    const endpointCut = this.#lastEndpointOffMs; // >0 ⇒ a completed utterance boundary exists

    // ── PATH A: speech clip ── fire once the SPEECH_INACTIVITY lull has elapsed since the last
    // REAL-speech endpoint (#speechDeadlineMs). We do NOT gate on !#inSpeech: a noisy room flickers
    // the RMS VAD in and out of #inSpeech continuously, so that gate would block firing forever. The
    // deadline already means "3s since real speech AND no newer real speech" (a new utterance pushes
    // it via speechEndpoint), and we cut at the last ENDPOINT boundary, which never splits a word.
    if (this.#speechArmed && endpointCut > 0 && this.#batchMs >= this.#speechDeadlineMs) {
      this.#fireEnrich(endpointCut, 'speech');
      return;
    }

    // ── PATH B: acoustic window ── fire when the anchored window elapses. Cut at the last endpoint
    // if one exists (keep whole utterances intact); else cut the whole buffer (pure non-speech).
    // Same reasoning: don't gate on !#inSpeech (would stall in continuous sound).
    if (this.#acousticOpen && this.#batchMs >= this.#acousticFireAtMs) {
      this.#fireEnrich(endpointCut > 0 ? endpointCut : this.#batchMs, 'acoustic');
      return;
    }

    // ── HARD-CAP safety ── never let the buffer grow past BATCH_MAX_MS while armed. In a noisy room
    // the VAD can stay #inSpeech continuously (never a quiet gap), so this must fire EVEN mid-speech —
    // but ONLY at the last endpoint boundary (a completed utterance) so no word is split. If there's
    // no endpoint yet (a true non-stop monologue), we wait for one; the drain buffer's own hard cap
    // (BATCH_HARD_CAP_MS) is the final backstop. This is what prevents the 90s runaway windows.
    if ((this.#speechArmed || this.#acousticOpen) && this.#batchMs >= BATCH_MAX_MS && endpointCut > 0) {
      this.#fireEnrich(endpointCut, this.#speechArmed ? 'speech' : 'acoustic');
    }
  }

  /** Cut the batch at `cutFrames*FRAME_MS` worth of audio, hand the window to the enricher,
   *  and retain the REMAINDER (audio after the cut) as the start of the next batch so nothing
   *  is missed and windows never overlap. */
  #fireEnrich(cutMs: number, armedBy: 'speech' | 'acoustic'): void {
    const cutFrames = Math.round(cutMs / FRAME_MS);
    const head = this.#batch.slice(0, cutFrames);
    const tail = this.#batch.slice(cutFrames);
    const startedAtMs = this.#batchStartMs;
    // advance the cursor: the remainder becomes the new batch; timestamps continue from the cut.
    this.#batch = tail;
    this.#batchStartMs = startedAtMs + cutFrames * FRAME_MS;
    this.#batchMs = tail.length * FRAME_MS;
    this.#lastEndpointOffMs = 0;   // no endpoint boundary in the fresh remainder yet
    // disarm BOTH paths — a new endpoint-with-words / acoustic event re-arms for the next clip.
    this.#speechArmed = false; this.#speechDeadlineMs = 0;
    this.#acousticOpen = false; this.#acousticFireAtMs = 0;
    this.#batchFiring = true;
    const pcm = concatFrames(head);
    // DIAG: how much of this window is actually VOICED? A window that's mostly silence but comes
    // back as a full "conversation" is the model hallucinating (the goodbye-loop bug).
    let voicedFrames = 0;
    for (let i = 0; i + FRAME_SAMPLES <= pcm.length; i += FRAME_SAMPLES) {
      let sum = 0; for (let j = 0; j < FRAME_SAMPLES; j++) { const v = pcm[i + j]! / 32768; sum += v * v; }
      if (Math.sqrt(sum / FRAME_SAMPLES) >= SILENCE_RMS) voicedFrames++;
    }
    const totalFrames = Math.floor(pcm.length / FRAME_SAMPLES) || 1;
    const voicedPct = Math.round((voicedFrames / totalFrames) * 100);
    console.log(`[enrich] fire: ${(pcm.length / SAMPLE_RATE).toFixed(1)}s window, ${voicedPct}% voiced, armedBy=${armedBy}`);
    this.onEnrich!(pcm, startedAtMs, armedBy, voicedPct);
  }

  /** The enricher pass finished — allow the next fire. Called by the owner after its async
   *  interpret+persist completes (success or failure), like #interimInFlight for interims. */
  enrichDone(): void { this.#batchFiring = false; }

  /** `cappedByMax` = this close was the MAX_UTTERANCE_MS backstop, not a real
   *  silence run. Decided by the caller, since #utterMs is reset below. */
  #endUtterance(cappedByMax = false): void {
    const frames = this.#utter;
    const ms = this.#utterMs - this.#silenceMs; // voiced span
    // endedAt minus this = when the voice actually STOPPED (the felt mouth-stop
    // moment; obs mouthToTurnMs seam) — the exact silence run the state machine
    // counted, in audio time. endedAt itself is wall-clock (same provenance as
    // startedAt), so a delivery stall inside the trailing run shifts the derived
    // mouth-stop by the stall — bounded by jitter in live RTP, and the stall is
    // visible as a sliceWav gap. A max-utterance cap means they were still
    // talking at the cut → 0.
    const endedAtWall = new Date();
    const trailingSilenceMs = cappedByMax ? 0 : Math.min(this.#silenceMs, this.#sinceVoiceMs);
    const startedAtMs = this.#startedAt?.getTime() ?? Date.now();
    this.#inSpeech = false; this.#utter = []; this.#silenceMs = 0; this.#utterMs = 0;
    this.#eouHinted = false;
    this.#lastInterimMs = 0;
    if (ms < MIN_UTTERANCE_MS) {           // too short → noise (a clipped/quiet onset
      this.#mark('min-utterance', ms);
      this.onDrop?.({ reason: 'min-utterance', voicedMs: ms, startedAt: startedAtMs });
      return;                              // under MIN_UTTERANCE_MS is dropped here — the
                                           // cause of an occasional "tapped but no reply"
                                           // when only a fragment of speech was voiced).
    }
    // Record the endpoint boundary (a safe cut point — a completed utterance). We DON'T arm the
    // speech path here: that's PARAKEET-driven (words vs '') via speechEndpoint(), called by the
    // owner once transcription returns. An RMS endpoint alone is not proof of speech (a whir trips
    // it). So we just mark the cut and hand the utterance off; arming waits for the verdict.
    if (this.onEnrich) this.#lastEndpointOffMs = this.#batchMs;
    this.#mark('endpoint', ms);
    // The cap and the natural close share this path; the mark above already
    // distinguished them, and the commit callback gets the same distinction.
    this.#onUtterance(concatFrames(frames), this.#startedAt ?? new Date(), endedAtWall,
      cappedByMax ? 'max-utterance' : 'endpoint', trailingSilenceMs);
    this.#startedAt = null;
  }

  /** PARAKEET's verdict on the just-endpointed utterance, from the owner (speech-watch) after STT
   *  returns. `hasWords` = the utterance transcribed to real words → this is a SPEECH endpoint →
   *  open/extend the speech clip (fire SPEECH_INACTIVITY_MS after this, if no new speech). `false`
   *  (parakeet returned '') → NOT speech → leave the speech path alone (only the acoustic path can
   *  arm). This is what makes "STT had an endpoint" the definition of a speech trigger. */
  speechEndpoint(hasWords: boolean): void {
    if (!this.onEnrich || !hasWords || !this.#enrichSpeech) return;
    this.#speechArmed = true;
    this.#speechDeadlineMs = this.#batchMs + SPEECH_INACTIVITY_MS;
    // speech OVERRIDES an open acoustic window: keep the window's START (the acoustic marker, so the
    // lead-up sound is in the clip) but let the SPEECH path own the END → fires before the full window.
    // (armedBy still reports 'acoustic' when a window was open — the audio was the cause.)
  }

  /** Console-tunable: which enricher trigger PATHS are live. `speech` gates Path A (parakeet
   *  speech endpoint), `nonSpeech` gates Path B (acoustic/ambient event). A path turned off
   *  never ARMS, so no clip of that kind is produced (nor its Gemini call). Applied live. */
  setEnrichPaths(paths: { speech: boolean; nonSpeech: boolean }): void {
    this.#enrichSpeech = paths.speech;
    this.#enrichNonSpeech = paths.nonSpeech;
    // If non-speech was just disabled, retire any acoustic window that's mid-flight (no speech
    // has overridden it — a pure acoustic clip would fire under the now-disabled path).
    if (!this.#enrichNonSpeech && this.#acousticOpen && !this.#speechArmed) {
      this.#acousticOpen = false; this.#acousticFireAtMs = 0;
    }
  }

  /** Is an utterance open right now, and how long has it been running? Read-only
   *  windows for an OUT-OF-BAND supervisor (the VAD force-close in speech-watch).
   *  This module stays pure DSP — it never does I/O — so anything needing a model
   *  or a network call polls these instead of being invoked from inside frame(). */
  get inSpeech(): boolean { return this.#inSpeech; }
  get utteranceMs(): number { return this.#utterMs; }

  /** The last `ms` of the in-progress utterance as contiguous PCM (null if no
   *  utterance is open). Used to ask a real VAD "has this person actually stopped
   *  talking?" — a question RMS cannot answer, since a knock and a vowel both clear
   *  the floor. Returns the whole utterance when it is shorter than `ms`. */
  tailPcm(ms: number): Int16Array | null {
    if (!this.#inSpeech || !this.#utter.length) return null;
    const want = Math.max(1, Math.ceil(ms / FRAME_MS));
    return concatFrames(this.#utter.slice(-want));
  }

  /** Force-commit an in-progress utterance NOW (don't wait for the silence
   *  endpoint). No-op if not currently in speech. Awaits the commit (via `commit`)
   *  so the caller knows the transcript is persisted. Two callers today:
   *  the Summarize flush (so the thing you're mid-saying lands in the store before
   *  we summarize) and the VAD force-close in speech-watch. `reason` selects the
   *  timeline mark and is forwarded to the commit callback so the record can say
   *  which it was — the audio, the min-utterance guard and the downstream contract
   *  are identical either way. */
  async flushNow(reason: 'flush' | 'vad-close' = 'flush'): Promise<void> {
    if (!this.#inSpeech) return;
    const frames = this.#utter;
    const ms = this.#utterMs - this.#silenceMs;
    this.#inSpeech = false; this.#utter = []; this.#silenceMs = 0; this.#utterMs = 0;
    this.#eouHinted = false;
    if (ms < MIN_UTTERANCE_MS) {
      this.#mark('min-utterance', ms);
      this.onDrop?.({ reason: 'min-utterance', voicedMs: ms, startedAt: this.#startedAt?.getTime() ?? Date.now() });
      return;
    }
    this.#mark(reason, ms);
    const started = this.#startedAt ?? new Date();
    this.#startedAt = null;
    await (this.commit ?? this.#onUtterance)(concatFrames(frames), started, new Date(), reason);
  }

  /** Drop any in-progress utterance + buffers WITHOUT committing. Used by the
   *  echo-gate: when the bot starts speaking, anything captured up to that point
   *  is either the user's tail (already endpointed) or onset of the bot's own
   *  voice — neither should commit. Keeps the decoder alive (unlike stop()). */
  reset(): void {
    this.#inSpeech = false;
    this.#utter = []; this.#preroll = []; this.#carry = new Int16Array(0);
    this.#silenceMs = 0; this.#utterMs = 0; this.#startedAt = null;
    this.#lastInterimMs = 0;
  }

  /** Cut a window of retained audio out of the ring, on the wall clock.
   *
   *  Frames are placed by their OWN timestamp rather than concatenated in arrival
   *  order, so a stalled stream leaves a real hole at the real offset instead of
   *  pulling later audio earlier — everything downstream pins events to this
   *  timeline by absolute time, and closing up a hole would silently shift them.
   *  Uncovered stretches are zero-filled (so the PCM stays the right length) and
   *  reported in `gaps` (so silence-because-nothing-arrived is never read as a
   *  quiet room). */
  sliceWav(fromMs: number, toMs: number): AudioSlice {
    const durationMs = Math.max(0, toMs - fromMs);
    const nSamples = Math.round((durationMs / 1000) * SAMPLE_RATE);
    const pcm = new Int16Array(nSamples);
    const slots = Math.ceil(nSamples / FRAME_SAMPLES);
    const covered = new Uint8Array(slots);
    const oldest = this.#turnRing[0]?.atMs;
    // "truncated" = the ring had already forgotten the start of the window. Missing
    // audio at the END is just a gap (a turn still in flight), not truncation.
    const truncated = oldest == null || oldest > fromMs + FRAME_MS;

    for (const e of this.#turnRing) {
      if (e.atMs + FRAME_MS <= fromMs || e.atMs >= toMs) continue;
      const off = Math.round(((e.atMs - fromMs) / 1000) * SAMPLE_RATE);
      const src0 = off < 0 ? -off : 0;
      const dst0 = off < 0 ? 0 : off;
      const n = Math.min(e.f.length - src0, nSamples - dst0);
      if (n <= 0) continue;
      pcm.set(e.f.subarray(src0, src0 + n), dst0);
      for (let i = Math.floor(dst0 / FRAME_SAMPLES); i * FRAME_SAMPLES < dst0 + n && i < slots; i++) covered[i] = 1;
    }

    const gaps: { atMs: number; ms: number }[] = [];
    for (let i = 0, run = -1; i <= slots; i++) {
      const miss = i < slots && !covered[i];
      if (miss && run < 0) run = i;
      else if (!miss && run >= 0) { gaps.push({ atMs: fromMs + run * FRAME_MS, ms: (i - run) * FRAME_MS }); run = -1; }
    }
    const body = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    return { wav: Buffer.concat([wavHeader(body.length), body]), t0: fromMs, durationMs, gaps, truncated };
  }

  /** The endpointer's own decisions over the same window — what it DID, not what the
   *  audio would suggest it should have done.
   *
   *  Indexed on the same wall-clock frame grid as `sliceWav`, NOT on ring order: with
   *  a gap in the stream the two would otherwise drift apart and the voiced bitmap
   *  would paint onto the wrong part of the waveform. A missing frame reads as
   *  not-voiced (no audio, no voice) and carries no floor. */
  sliceVad(fromMs: number, toMs: number): VadSlice {
    const slots = Math.ceil(Math.max(0, toMs - fromMs) / FRAME_MS);
    const voiced = new Uint8Array(slots);
    const floor = new Float64Array(slots); // 0 = no frame retained for this slot
    for (const e of this.#turnRing) {
      const i = Math.round((e.atMs - fromMs) / FRAME_MS);
      if (i < 0 || i >= slots) continue;
      if (e.voiced) voiced[i] = 1;
      floor[i] = e.floor;
    }
    // RLE the bitmap, always starting from a NOT-voiced run (a leading 0 when the
    // window opens mid-speech) so the decoder never needs a phase flag.
    const voicedRle: number[] = [];
    let cur = 0, run = 0;
    for (let i = 0; i < slots; i++) {
      if (voiced[i] === cur) run++;
      else { voicedRle.push(run); cur = voiced[i]!; run = 1; }
    }
    if (run > 0) voicedRle.push(run);
    // Floor STEPS only — it changes when the bot starts/stops speaking (the dual
    // floor) or on a per-source override, and those flips are the interesting part.
    const floors: { atMs: number; v: number }[] = [];
    let last = -1;
    for (let i = 0; i < slots; i++) {
      const v = floor[i]!;
      if (v === 0 || v === last) continue;
      floors.push({ atMs: fromMs + i * FRAME_MS, v });
      last = v;
    }
    return {
      frameMs: FRAME_MS, voicedRle, floors,
      marks: this.#marks.filter((m) => m.atMs >= fromMs && m.atMs < toMs),
    };
  }

  stop(): void {
    this.#started = false;
    this.#turnRing = []; this.#marks = []; this.#clockMs = 0;
    try { this.#dec?.delete(); } catch { /* */ }
    this.#dec = null;
    this.#utter = []; this.#preroll = []; this.#carry = new Int16Array(0);
  }
}
