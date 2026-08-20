/**
 * SpeechWatchProcessor — always-on server-side audio front-end + speech-to-text (perception pyramid
 * tier-1 audio sensor, docs/perception-pipeline.md §9), with VAD ENDPOINTING.
 *
 * Engine note: the actual transcriber is the STT sidecar (:8078), whose engine is
 * a sidecar flag — PARAKEET-TDT by default (since 2026-06-22), whisper as fallback.
 * Comments here that name "Whisper" describe behaviour first observed under it; the
 * silence-hallucination / confidence-metric details are Whisper-specific (Parakeet
 * returns null for all three metrics, so the metric-based gates below are DORMANT
 * under it — see isLowConfidence/confidenceTier). The VAD/endpointing is engine-
 * agnostic. See docs/perception-pipeline.md §3.
 *
 * Per producer it depacketizes the WebRTC Opus audio RTP, decodes it in-process to
 * 16 kHz mono PCM (opusscript), and runs a voice-activity detector over 30 ms
 * frames. Instead of blindly transcribing fixed rolling windows (which caused
 * overlap-repeats and silence-hallucinations), it detects UTTERANCES:
 *
 *   silence … → [speech starts] → buffer while voiced → [≥ENDPOINT_MS silence]
 *             → transcribe the WHOLE utterance ONCE → emit one clean `transcript`.
 *
 * This is the right shape for streaming STT: one final transcript per thing the
 * person says, no windowing artifacts, and the engine never sees pure silence (so it
 * can't hallucinate "Thank you"/"I'm sorry" loops). A max-utterance cap flushes a
 * very long monologue so we don't buffer forever.
 *
 * Decode mirrors the video FrameGrabber: werift depacketizes RTP, opusscript turns
 * each Opus packet into 48 kHz PCM, we decimate to 16 kHz.
 */

import type { RtpPacket } from 'werift';
import { WebSocket as EouWebSocket } from 'ws';
import type { MediaKind } from '../../media/tap.js';
import type { StreamContext, StreamProcessor } from '../processor.js';
import { makeSnapshot, isoIst, type SnapshotStore } from '../snapshots.js';
import { fuseWho, bestFace, type FaceSignal, type VoiceSignal } from '../who.js';
import { botConditions } from '../../../core/conditions.js';
import { nearDuplicate } from '../../../core/text-similarity.js';
import { recordConvEvent } from '../../observability/conv-events.js';
import {
  UtteranceDetector, SAMPLE_RATE, ENDPOINT_MS, wavHeader,
  SILENCE_RMS, SILENCE_RMS_SPEAKING, ONSET_RMS, ONSET_SUSTAIN_MS, MIN_UTTERANCE_MS,
} from './vad-endpoint.js';
import type { AudioSlice, VadSlice, EndReason } from './vad-endpoint.js';
import type { EnrichContext, EnrichResult } from './audio-enricher.js';
import { mkdirSync, writeFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { dataPath } from '../../../core/data-dir.js';

/** How much disk the enricher WAV-debug dump may use before it prunes the oldest files. */
// ~0.5-0.9 MB per window (14-29s @ 16 kHz mono). 200 MB ≈ ~300-400 windows ≈ a few hours of active
// conversation — enough to browse a tuning session and compare enricher text vs the real audio.
const ENRICH_SAVE_BUDGET_BYTES = Number(process.env.PERCEPTION_ENRICH_SAVE_MB ?? 200) * 1024 * 1024;

/** DEBUG (PERCEPTION_ENRICH_SAVE=1): dump the exact 16 kHz mono WAV the enricher received, so we
 *  can LISTEN and tell whether the enricher's text matches the audio (Gemini/prompt) or the audio
 *  itself is garbled (STT/mic) or misaligned (a bug). Filename encodes the window start + voiced%.
 *  Self-bounded: keeps the newest ~ENRICH_SAVE_BUDGET_BYTES (default 100 MB), pruning oldest. */
function saveEnrichWav(botId: string, pcm: Int16Array, startedAtMs: number, voicedPct: number): void {
  try {
    const dir = dataPath('enrich-audio', botId);
    mkdirSync(dir, { recursive: true });
    const db = pcm.length * 2;
    writeFileSync(`${dir}/${startedAtMs}_v${voicedPct}.wav`,
      Buffer.concat([wavHeader(db), Buffer.from(pcm.buffer, pcm.byteOffset, db)]));
    // prune oldest until under budget (the filename prefix = startedAtMs is a natural age sort).
    const files = readdirSync(dir).filter((f) => f.endsWith('.wav')).sort();
    let total = files.reduce((n, f) => n + statSync(join(dir, f)).size, 0);
    for (const f of files) { if (total <= ENRICH_SAVE_BUDGET_BYTES) break; try { total -= statSync(join(dir, f)).size; unlinkSync(join(dir, f)); } catch { /* */ } }
  } catch { /* debug best-effort */ }
}

/** Per-utterance audio dump (always on, self-bounded): the exact PCM each final
 *  transcript came from, so the console can PLAY any speech row (and enrollment can
 *  keep the clip). The path is THE shared contract between the writer (here), the
 *  enroll clip-copy (voice/service.ts) and the HTTP reader (perception/index.ts) —
 *  ABSOLUTE, under the shared station data root (core/data-dir.ts). */
export function utteranceWavPath(botId: string, startedAtMs: number): string {
  return dataPath('utterance-audio', botId, `${startedAtMs}.wav`);
}
const UTTER_SAVE_BUDGET_BYTES = Number(process.env.PERCEPTION_UTTER_SAVE_MB ?? 200) * 1024 * 1024;
// Prune every Nth save, not every save — readdir+stat-per-file on each utterance
// would put hundreds of sync syscalls on the hot audio path for no benefit (the
// budget only drifts by ~N clip sizes between prunes).
const UTTER_PRUNE_EVERY = 20;
let utterSavesSincePrune = 0;
function saveUtteranceWav(botId: string, pcm: Int16Array, startedAtMs: number): boolean {
  try {
    const dir = dataPath('utterance-audio', botId);
    mkdirSync(dir, { recursive: true });
    const db = pcm.length * 2;
    writeFileSync(utteranceWavPath(botId, startedAtMs),
      Buffer.concat([wavHeader(db), Buffer.from(pcm.buffer, pcm.byteOffset, db)]));
    if (++utterSavesSincePrune >= UTTER_PRUNE_EVERY) {
      utterSavesSincePrune = 0;
      const sizes = new Map(readdirSync(dir).filter((f) => f.endsWith('.wav')).sort()
        .map((f) => [f, statSync(join(dir, f)).size] as const));
      let total = [...sizes.values()].reduce((n, s) => n + s, 0);
      for (const [f, size] of sizes) {
        if (total <= UTTER_SAVE_BUDGET_BYTES) break;
        try { unlinkSync(join(dir, f)); total -= size; } catch { /* */ }
      }
    }
    return true;
  } catch { return false; }
}

/** A turn's worth of retained audio, the endpointer's decisions over it, and the
 *  thresholds that were actually in force. The thresholds travel WITH the slice
 *  because they are not global: a `sense-` stream rebinds the floor, the blip
 *  tolerance and the endpoint silence (see onStreamStart), so a reader that
 *  assumed the defaults would mis-draw every rover turn. */
export interface TurnAudioSlice extends AudioSlice {
  vad: VadSlice;
  streamId: string;
  cfg: VadThresholds;
}

/** Every threshold the endpointer + the density gate actually judged this audio
 *  against. Shipped WITH the recording so the console can draw the decision
 *  boundaries on the same axes as the RMS that was measured against them —
 *  and never hardcodes a number the server is free to retune by env. */
export interface VadThresholds {
  /** contiguous sub-floor ms that closes an utterance (ENDPOINT_MS, or a per-source override). */
  endpointMs: number;
  /** voiced-transient tolerance inside a silence run; 0 = strict contiguous silence. */
  blipMs: number;
  /** the IDLE voiced floor for this source (SILENCE_RMS, or a per-source override). */
  floor: number;
  /** the voiced floor while the bot's own TTS is playing (the dual floor). */
  floorSpeaking: number;
  /** the barge-in onset bar — deliberately higher than `floor`, and sustained. */
  onsetRms: number;
  onsetSustainMs: number;
  /** below this much voiced audio an utterance is discarded as noise. */
  minUtteranceMs: number;
  /** the density gate: % of the clip that must be voiced to be transcribed at all,
   *  idle vs while the bot speaks. 0 ⇒ the gate is disabled. */
  minVoicedPct: number;
  minVoicedPctIdle: number;
}

const SIDECAR_URL = process.env.PERCEPTION_SIDECAR_URL ?? 'http://127.0.0.1:8078';
/** POC-1 (EOU, docs/poc-plans/stt-poc.md): stream PCM to the semantic end-of-
 *  utterance sidecar (models/eou-poc/sidecar_eou.py) and endpoint on its verdict.
 *  Default OFF — the POC flag. */
const EOU_ENABLED = process.env.STT_EOU === '1';
const EOU_URL = process.env.STT_EOU_URL ?? 'ws://127.0.0.1:8077';

// ADDRESSED CLASSIFIER (observe-only shadow tap — docs/findings/should-respond-gate).
// A tiny frozen-LM + linear-head sidecar scores each utterance for "was this spoken
// TO the bot?" (addressed vs overheard room chatter). The score is STAMPED onto the
// speech record (payload.addressed) so we can watch/calibrate it live; it does NOT
// gate anything yet. Off unless the sidecar URL is reachable — a failed/absent call
// just leaves the field off (best-effort, never blocks or breaks the STT path).
const ADDRESSED_URL = process.env.ADDRESSED_SIDECAR_URL ?? 'http://127.0.0.1:8081';
const ADDRESSED_ON = process.env.ADDRESSED_CLASSIFIER !== '0'; // default on; set 0 to disable
/** Score P(addressed to the bot) for one utterance given recent conversation
 *  context. Returns null on any error/timeout so the caller simply omits the field. */
async function classifyAddressed(
  text: string,
  context: Array<{ role: 'user' | 'assistant'; text: string }>,
): Promise<number | null> {
  try {
    const r = await fetch(`${ADDRESSED_URL}/addressed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, context }),
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) return null;
    const j = (await r.json()) as { addressed?: number };
    return typeof j.addressed === 'number' ? j.addressed : null;
  } catch { return null; }
}
/** A1.4: the echo-gate (drop audio while the bot speaks) is OFF by default — the
 *  A1 AEC fix cancels the bot's own voice, and the gate would block voice
 *  barge-in. Set STT_ECHO_GATE=1 to re-enable on a device with weak AEC. */
const ECHO_GATE = process.env.STT_ECHO_GATE === '1';

// --------------------------------------------------------------------------- //
// VOICED-FRACTION GATE (acoustic hallucination backstop) — measured 2026-07-23.
// --------------------------------------------------------------------------- //
// Parakeet is a transducer with NO no-speech probability: handed a mostly-silent
// clip it cannot decline, so it emits a confident short word ("Yeah."/"Okay.").
// The VAD promotes near-silent AEC-residual buffers to "utterances" (a few faint
// blips clear the endpoint), and those become confident phantom transcripts.
// Measured on 18 confirmed-silent clips (no human spoke): phantoms were 5-32%
// voiced (median 10%), RMS ~0.006; QUIET-ROOM real speech is 42-73% voiced, RMS
// 0.025-0.17. A voiced-fraction floor separates those two. `voicedFraction`
// = fraction of 20ms frames at/above SILENCE_RMS. Below STT_MIN_VOICED_PCT the
// clip is treated as NON-SPEECH (transcript dropped, endpoint not armed).
//
// TWO-TIER FLOOR (2026-07-23, measured on 533 kept dropped clips): the phantom
// and real-speech voiced-fraction distributions OVERLAP at idle (phantoms 5-32%,
// median 10%; real far-field speech 2-33% — full sentences at 5-9%), so no single
// threshold separates them. But the COST asymmetry does:
//   • bot SPEAKING → TTS echo residual is the phantom factory and parakeet
//     transcribes echo into real-ish words the text gates can't catch → keep the
//     strict floor (MIN_VOICED_PCT, 35).
//   • otherwise (idle/listening/thinking) → no echo source; a phantom that
//     passes costs only enricher arming + a noisy record (no window ⇒ no reply;
//     wake needs the NAME) — while a dropped real utterance was the measured
//     16%-of-drops bug ("I don't know if you hear me clearly now" eaten at 31%
//     voiced) → low floor (MIN_VOICED_PCT_IDLE, 10 = the phantom median: kills
//     the densest phantom band, saves the 11-33% real-speech majority).
// The barge case is covered by timing: finals COMMIT ~1.3-2s after speech ends,
// past the 800ms isSpeaking tail, so a barge reply's commit usually lands in
// followup mode → low floor. Residual gap: speech committing while TTS still
// plays (long overlap) faces 35% — Fix B territory; the polite-pause mostly
// defuses it by silencing TTS ~300ms after onset.
// Re-measure after tuning: transcribe the kept dropped clips (all drops keep
// their WAV + a conv event) and count real words — the 2026-07-23 sweep is the
// baseline. STT_MIN_VOICED_PCT=0 disables the gate entirely.
const MIN_VOICED_PCT = Number(process.env.STT_MIN_VOICED_PCT ?? 35);
const MIN_VOICED_PCT_IDLE = Number(process.env.STT_MIN_VOICED_PCT_IDLE ?? 10);

// --------------------------------------------------------------------------- //
// SPEECH-DENSITY GATE (AEC-residue backstop) — measured 2026-07-23.
// --------------------------------------------------------------------------- //
// The bot's own TTS is CANCELLED by the phone's AEC, but what survives is a
// rhythmically speech-shaped, phonetically destroyed residue. The VAD sees energy
// above SILENCE_RMS and holds the utterance open for 19-25s; parakeet (a
// transducer that cannot decline) is handed that mush and emits the shortest
// plausible phrase — "I am a little worried.", "Oh yeah, we're some." Those
// fabrications scored tier `good`, passed every existing gate, and drove two
// self-conversation loops (docs/rca/2026-07-23-self-echo-loop.md).
//
// The separator is DENSITY: sustained voiced audio producing almost no words.
// Measured on 5 confirmed-real + 22 residue clips:
//   real speech   : 2.56 - 4.72 words per VOICED second (35 words in 8.1s voiced)
//   long residue  : 0.55 - 1.11 (5 words in 8.5s voiced)
// Deliberately NARROW — it only judges utterances with >= MIN_DENSITY_VOICED_S of
// voiced audio. SHORT residue ("Yeah.", "Okay.", "Thank you.") is acoustically
// IDENTICAL to a short real answer and is NOT separable this way; RMS was tested
// as a tie-breaker and rejected (real 0.055-0.183 vs residue 0.014-0.083 overlap).
// Those need the timing-based TTS-overlap rule instead (see the RCA).
const MIN_DENSITY_VOICED_S = Number(process.env.STT_DENSITY_MIN_VOICED_S ?? 4);
const MIN_WORDS_PER_VOICED_S = Number(process.env.STT_MIN_WORDS_PER_VOICED_S ?? 2);
/** The density verdict, as a PURE function of the two measurements — so the
 *  measured thresholds are pinned by a unit test (speech-watch.test.ts) and can
 *  never drift silently. True ⇒ AEC residue the engine hallucinated over. */
export function isLowDensity(voicedS: number, wordCount: number): boolean {
  if (voicedS < MIN_DENSITY_VOICED_S) return false;   // short clips are not judgeable
  return (wordCount / voicedS) < MIN_WORDS_PER_VOICED_S;
}

/** Seconds of voiced audio (frames at/above the voiced floor) in `pcm`. */
function voicedSeconds(pcm: Int16Array): number {
  const frame = Math.round(SAMPLE_RATE * 0.02); // 20ms, same test the VAD uses
  let voiced = 0;
  for (let i = 0; i + frame <= pcm.length; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j++) { const v = pcm[j]! / 32768; sum += v * v; }
    if (Math.sqrt(sum / frame) >= VOICED_FLOOR_RMS) voiced++;
  }
  return voiced * 0.02;
}
// Mirror the VAD endpointer's own voiced floor (vad-endpoint.ts SILENCE_RMS) via
// the same env var, so this gate's per-frame test is identical to the endpointer's.
const VOICED_FLOOR_RMS = Number(process.env.STT_SILENCE_RMS ?? 0.012);
/** Fraction (0-100) of 20ms frames in `pcm` whose RMS is at/above the voiced floor —
 *  the same per-frame voiced test the VAD endpointer uses. */
function voicedFractionPct(pcm: Int16Array): number {
  const frame = Math.round(SAMPLE_RATE * 0.02); // 20ms
  if (pcm.length < frame) return 0;
  let voiced = 0, total = 0;
  for (let i = 0; i + frame <= pcm.length; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j++) { const s = pcm[j]! / 32768; sum += s * s; }
    if (Math.sqrt(sum / frame) >= VOICED_FLOOR_RMS) voiced++;
    total++;
  }
  return total === 0 ? 0 : Math.round((voiced / total) * 100);
}

// --------------------------------------------------------------------------- //
// STT silence-hallucination backstop (the VAD should pre-empt these).
// --------------------------------------------------------------------------- //
// Canonical silence outputs — stock sign-off / caption phrases the engine emits from
// faint room noise (first seen under Whisper; the phrase list is engine-neutral). These
// are essentially NEVER real addressed speech, so they're dropped from becoming a turn
// UNCONDITIONALLY (still kept as a lowConfidence snapshot for the record). Observed
// live: "Thank you" → phantom "You're very welcome!".
const HALLUCINATION_PHRASES = new Set([
  'you', 'thank you', 'thanks for watching', 'thank you for watching',
  "i'm sorry", 'bye', 'bye.', '.', 'so', 'okay', 'the end',
  'thanks', 'thank you so much', 'thank you very much',
]);

// Short backchannels ("yeah", "mm hmm", "oh", "aww", "one sec") are AMBIGUOUS: a real
// confident "yeah" is a valid answer to the bot's question, but the same token from
// near-silence is a hallucination. So these are dropped as a turn ONLY when the engine
// is also UNSURE (lowConfidence) — a voiced, confident "yeah" still becomes a turn.
// (Under Parakeet, "unsure" can only come from the text heuristics — no metrics.)
const SOFT_BACKCHANNELS = new Set([
  'yeah', 'yep', 'mm', 'mm hmm', 'mhm', 'uh huh', 'hmm', 'oh', 'ah', 'aww', 'one sec',
]);
export function isLowConfBackchannel(text: string, lowConfidence: boolean): boolean {
  if (!lowConfidence) return false;
  return SOFT_BACKCHANNELS.has(text.toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ').trim());
}

/** The bot's listening on/off BEEP (a ToneGenerator blip) isn't an AEC reference
 *  (only TTS is rendered through the WebRTC loopback), so the mic hears it and
 *  the STT engine transcribes it as "beep"/"beep beep". Drop a transcript that is ONLY
 *  beep tokens so it never becomes an agent turn (the bot was replying to its own
 *  beep). A real sentence that merely CONTAINS "beep" still passes. */
function isBeepArtifact(text: string): boolean {
  const norm = text.toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm) return false;
  return norm.split(' ').every((w) => w === 'beep');
}

/** A transcript with no actual WORDS — pure punctuation / whitespace / a stray token
 *  like "!", ".", "?!". The STT engine emits these on a brief unvoiced blip. They carry zero
 *  content, so they must NEVER become an agent turn (observed: a lone "!" → the bot
 *  replied "Is there something you'd like to tell me?"). Kept as a snapshot upstream;
 *  just never addressed. Threshold <2 alphanumerics (so "!" / "." / "" are out, but a
 *  real one-letter token like "I" / a quiet "ok" still passes via the word filters). */
export function hasNoWords(text: string): boolean {
  return text.replace(/[^a-z0-9]/gi, '').length < 2;
}

export function isHallucination(text: string): boolean {
  const norm = text.toLowerCase().replace(/\s+/g, ' ').trim();
  if (HALLUCINATION_PHRASES.has(norm.replace(/[.!]+$/, ''))) return true;
  const words = norm.split(/\s+/).filter(Boolean);
  if (words.length < 4) return false;
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  if (Math.max(...counts.values()) / words.length > 0.5) return true;
  const clauses = norm.split(/[.!?]+/).map((c) => c.trim()).filter(Boolean);
  if (clauses.length >= 3) {
    const cc = new Map<string, number>();
    for (const c of clauses) cc.set(c, (cc.get(c) ?? 0) + 1);
    if (Math.max(...cc.values()) / clauses.length > 0.5) return true;
  }
  return false;
}

/** STT output + its own confidence tells (null when the sidecar is old/quiet). */
interface Transcription {
  text: string;
  model: string;                  // the STT model the sidecar actually ran (e.g. parakeet)
  avgLogprob: number | null;      // mean token log-prob; very negative = unsure
  noSpeechProb: number | null;    // P(silence/noise); high = likely hallucination
  compressionRatio: number | null; // gzip ratio; high = repetitive loop
  inferMs: number | null;         // sidecar-reported transcription latency
  /** the engine's OWN utterance confidence 0..1 (parakeet: geometric mean of token
   *  confidences — exp(mean token logprob)). Null on old sidecars / whisper. */
  engineConf: number | null;
  /** speaker embedding (unit-norm, sidecar --embed-model) — only when requested. */
  embedding: number[] | null;
  /** % of the clip a real VAD (silero, in the sidecar) calls speech. OBSERVE-ONLY:
   *  nothing gates on it. It exists because neither the endpointer (broadband RMS)
   *  nor parakeet's confidence can tell a transcript-worth-trusting from a confident
   *  decode of a rumble — see SpeechVad in models/perception-sidecar/sidecar.py.
   *  Null on an older sidecar or if silero failed to load. */
  vadSpeechPct: number | null;
  vadSpeechMs: number | null;
}

/** The STT model label: the sidecar's own report wins (per-call `model`, else its
 *  /health `stt_model`); else a configurable env; else a neutral fallback. NEVER a
 *  hardcoded engine name — the sidecar can be whisper, parakeet, … and the UI must
 *  reflect what actually ran. The /health value is cached after the first probe. */
const STT_MODEL_FALLBACK = process.env.PERCEPTION_STT_MODEL ?? 'stt-sidecar';
let healthSttModel: string | undefined; // cached from the sidecar /health
/** TTL on the cached /health model id. The sidecar can be restarted onto a DIFFERENT
 *  engine at any time from the console, and the MLX sidecar returns no per-response
 *  `model`, so this cache is the only source of the name stamped on every utterance.
 *  Cached forever, it kept labelling live whisper-medium transcriptions as parakeet —
 *  provenance that lies is worse than none, because every later comparison trusts it. */
const STT_MODEL_TTL_MS = 15_000;
let healthSttModelAt = 0;

async function sidecarSttModel(): Promise<string> {
  const fresh = Date.now() - healthSttModelAt < STT_MODEL_TTL_MS;
  if (healthSttModel && fresh) return healthSttModel;
  try {
    const r = await fetch(`${SIDECAR_URL}/health`, { signal: AbortSignal.timeout(2000) });
    const j = (await r.json()) as { stt_model?: string };
    if (j.stt_model) { healthSttModel = j.stt_model; healthSttModelAt = Date.now(); }
  } catch { /* keep the last known value rather than losing provenance entirely */ }
  return healthSttModel ?? STT_MODEL_FALLBACK;
}

/** Result of one transcribe attempt. We DISTINGUISH "the sidecar is unreachable/
 *  errored" from "the sidecar ran but heard nothing" — the former is a fault the
 *  user should be told about (the bot is deaf), the latter is just silence. */
type TranscribeResult =
  | { ok: true; transcription: Transcription | null }   // ran; maybe empty (silence)
  | { ok: false; error: string };                        // sidecar unreachable / errored

async function transcribe(pcm: Int16Array, embed = false): Promise<TranscribeResult> {
  try {
    const buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const r = await fetch(`${SIDECAR_URL}/transcribe`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      // embed:true only on the final-commit path (never interims) — the sidecar
      // then also returns the utterance's speaker embedding (voice fingerprint).
      body: JSON.stringify({ pcm_b64: buf.toString('base64'), sample_rate: SAMPLE_RATE, embed }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) return { ok: false, error: `STT sidecar returned ${r.status}` };
    const j = (await r.json()) as {
      text?: string; model?: string; avg_logprob?: number | null; no_speech_prob?: number | null;
      compression_ratio?: number | null; latency_ms?: number; embedding?: number[];
      confidence?: number | null; vad_speech_pct?: number | null; vad_speech_ms?: number | null;
    };
    const text = j.text?.trim();
    if (!text) return { ok: true, transcription: null };
    return {
      ok: true,
      transcription: {
        text,
        // the per-call model wins; else the sidecar's /health stt_model (cached);
        // else the env/neutral fallback. Trim the org prefix (mlx-community/…).
        model: (j.model ?? await sidecarSttModel()).replace(/^.*\//, ''),
        avgLogprob: j.avg_logprob ?? null,
        noSpeechProb: j.no_speech_prob ?? null,
        compressionRatio: j.compression_ratio ?? null,
        inferMs: j.latency_ms != null ? Math.round(j.latency_ms) : null,
        engineConf: typeof j.confidence === 'number' ? j.confidence : null,
        embedding: Array.isArray(j.embedding) ? j.embedding : null,
        vadSpeechPct: typeof j.vad_speech_pct === 'number' ? j.vad_speech_pct : null,
        vadSpeechMs: typeof j.vad_speech_ms === 'number' ? j.vad_speech_ms : null,
      },
    };
  } catch (e) {
    // ECONNREFUSED (sidecar not running) / timeout / DNS — the bot is DEAF.
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// Confidence gates on the engine's OWN metrics — the real hallucination tells, far
// better than a phrase blacklist. WHISPER ONLY: Parakeet returns null for all three,
// so under it these gates are dormant and only the text heuristics in isLowConfidence
// fire. Defaults are conservative (only flag clearly bad transcripts); all env-tunable
// from the perception playground.
const LOGPROB_MIN = Number(process.env.STT_LOGPROB_MIN ?? -1.0);   // below → unsure
const NOSPEECH_MAX = Number(process.env.STT_NOSPEECH_MAX ?? 0.5);  // above → likely noise
const COMPRESSION_MAX = Number(process.env.STT_COMPRESSION_MAX ?? 2.4); // above → repetitive loop
/** Shortest utterance worth a voice fingerprint — embeddings on sub-second
 *  far-field slivers matched nobody in the 2026-07-14 trial. */
const VOICE_MIN_S = Number(process.env.VOICE_MIN_S ?? 0.8);

/** Decide lowConfidence from the engine's metrics first, falling back to text heuristics
 *  (so it still works against Parakeet / an older sidecar that returns null metrics —
 *  every `!= null` guard short-circuits and only the text rule remains). We TAG, not
 *  drop — a flagged "oh!" / gasp can still be signal; the summarizer LLM decides. */
function isLowConfidence(t: Transcription): boolean {
  if (t.avgLogprob != null && t.avgLogprob < LOGPROB_MIN) return true;
  if (t.noSpeechProb != null && t.noSpeechProb > NOSPEECH_MAX) return true;
  if (t.compressionRatio != null && t.compressionRatio > COMPRESSION_MAX) return true;
  return isHallucination(t.text) || t.text.replace(/[^a-z0-9]/gi, '').length < 3;
}

/** GARBAGE tier — a transcript so unreliable its WORDS should not be presented to
 *  the brain as content (far-field mush, a repetition-loop hallucination like
 *  "I am a child. I am a child. …", pure noise). Distinct from merely "shaky": we
 *  still KEEP the record (tagged, raw text intact for the console/ring), but the
 *  grounding renders it as "[unclear speech]" so nothing downstream treats the
 *  garbled words as a fact. Tunable from the playground. */
// The RELIABLE garbage tell is a REPETITION LOOP: the engine emitting the same clause
// over and over on unclear audio. Compression ratio catches it WHEN present (Whisper);
// under Parakeet (null metrics) only the text-based isRepetitionLoop() fires. That
// caught every real hallucination in the captured data with zero false positives. Raw
// logprob/noSpeech alone are too aggressive (they nuke short legit utterances like
// "Thank you" / "Okay" that are quiet) — so they only escalate to GARBAGE when BOTH are
// bad together. (All metric branches are Whisper-only; dormant under Parakeet.)
//
// The combined (logprob AND no_speech) condition is WHISPER'S OWN silence/hallucination
// rule — OpenAI's transcribe.py marks a segment as silence only when
// `no_speech_prob > no_speech_threshold AND avg_logprob < logprob_threshold` (both),
// to avoid false-positives on confident speech that happens to have a high no-speech
// prob. We align our GARBAGE thresholds to Whisper's documented defaults: logprob -1.0,
// no_speech 0.6, compression 2.4. (Previously -1.15 logprob, which was stricter than
// Whisper's default and let borderline hallucinations like "I think" (-1.12, 0.59)
// through as a turn.) Env-tunable; the perception playground replays recordings to tune.
const GARBAGE_COMPRESSION = Number(process.env.STT_GARBAGE_COMPRESSION ?? 3.0); // repetition loop (> Whisper's 2.4: only flag a clear loop)
const GARBAGE_LOGPROB = Number(process.env.STT_GARBAGE_LOGPROB ?? -1.0);  // Whisper's logprob_threshold (combined only)
const GARBAGE_NOSPEECH = Number(process.env.STT_GARBAGE_NOSPEECH ?? 0.6); // Whisper's no_speech_threshold (combined only)

export type ConfTier = 'good' | 'shaky' | 'garbage';
// Parakeet tiering on the engine's OWN token confidence (calibrated 2026-07-14 on
// n=75 real bot utterances): junk fragments scored <0.75, word-salad 0.75–0.85,
// real speech 0.85+, clean 0.95+. Conservative defaults — garbage only for the
// clearly-non-transcribable tail; the mixed band is TAGGED shaky, never dropped.
const CONF_GARBAGE = Number(process.env.STT_CONF_GARBAGE ?? 0.72);
const CONF_SHAKY = Number(process.env.STT_CONF_SHAKY ?? 0.85);

/** Below this engine confidence an utterance is RECORDED but never becomes a turn.
 *
 *  The tiers above only TAG; this one withholds. Rationale, measured 2026-07-30 on a
 *  Redmi 6 Pro: the bot's own TTS reaches the mic as a faint residual (31 s of the bot
 *  counting raised the raw mic level 1.01× over the room floor, and the same audio
 *  transcribes to EMPTY), but that residual is still loud enough to endpoint clips and
 *  trip Silero (maxP 0.92 mid-reply). What comes back from those clips is exactly the
 *  shaky-transcript band — words the engine is unsure of, because there were no words.
 *  So a confidence floor separates cleanly: real speech clears it, residual cannot.
 *
 *  Applies ONLY when the engine reports its own confidence (parakeet). Whisper and old
 *  sidecars report null and are left alone — gating them here would withhold everything. */
const CONF_MIN_FOR_TURN = Number(process.env.STT_MIN_CONFIDENCE ?? 0.90);

export function confidenceTier(t: {
  avgLogprob: number | null; noSpeechProb: number | null; compressionRatio: number | null; text: string;
  engineConf?: number | null;
}): ConfTier {
  // GARBAGE: a repetition loop (the clearest tell), OR very-unsure AND very-non-speech
  // together (a single bad metric isn't enough — short quiet words read as both), OR
  // the engine's own confidence in the calibrated non-transcribable tail (parakeet).
  const loop = isRepetitionLoop(t.text)
    || (t.compressionRatio != null && t.compressionRatio >= GARBAGE_COMPRESSION);
  const veryUnsure = t.avgLogprob != null && t.avgLogprob <= GARBAGE_LOGPROB
    && t.noSpeechProb != null && t.noSpeechProb >= GARBAGE_NOSPEECH;
  if (loop || veryUnsure || (t.engineConf != null && t.engineConf < CONF_GARBAGE)) return 'garbage';
  if (t.engineConf != null && t.engineConf < CONF_SHAKY) return 'shaky';
  if (isLowConfidence(t as Transcription)) return 'shaky';
  return 'good';
}

/** A repetition-loop hallucination: the same short clause repeated many times
 *  ("I am a child. I am a child. …", "sir, sir, sir, …"). STT engines do this on
 *  unclear/far audio. Compression ratio catches it under Whisper; this text check is
 *  the only loop tell under Parakeet (null metrics), so check text regardless. */
function isRepetitionLoop(text: string): boolean {
  const norm = text.toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = norm.split(' ').filter(Boolean);
  if (words.length < 8) return false;
  // unique words / total — a loop has very few unique words for its length.
  const uniq = new Set(words).size;
  return uniq / words.length < 0.35;
}

interface StreamState {
  ctx: StreamContext;
  detector: UtteranceDetector;
  /** echo-gate: true while we're dropping audio because the bot is speaking. */
  muted: boolean;
  /** diagnostics: whether any RTP has arrived + a packet counter. */
  rtpSeen?: boolean;
  rtpCount?: number;
  /** unregister this detector from the live enrich-path gate (called on stream end). */
  unregisterEnrichPaths?: () => void;
  /** VAD force-close poller (see the VAD FORCE-CLOSE block below, and where the
   *  interval is created in onStreamStart) — cleared on stream end. */
  vadCloseTimer?: ReturnType<typeof setInterval>;
  /** POC-1: close the EOU sidecar link on stream end. */
  closeEou?: () => void;
}

// ── VAD FORCE-CLOSE ────────────────────────────────────────────────────────────
// The endpointer closes an utterance after ENDPOINT_MS of CONTIGUOUS sub-floor
// audio, judged on broadband RMS. RMS cannot tell a knock from a vowel, so in a
// room with repeating noise (banging, a fan clicking, cutlery) the silence run
// keeps resetting and the utterance never closes: measured 2026-07-31 on
// dock-redmi, one ran 27.8s carrying 4.2s of speech across three phrases and
// committed as a single run-on turn. Neither a higher floor nor endpointBlipMs
// fixes it — see the UNRESOLVED note at the detector setup below for why.
//
// This is the out-of-band answer: leave the RMS path exactly as it is, and when an
// utterance overruns, ask a real VAD (silero, already loaded in the STT sidecar)
// "has this person actually stopped talking?" If the tail holds no speech, commit
// through the normal flush path. It fires ONLY on the pathology — utterances that
// close normally never pay for it — and the audio, the min-utterance guard and the
// downstream contract are identical to any other commit.
//
// Cost, measured: silero is 5.9ms on a 2s tail and the sidecar round-trip is 0.3ms,
// against ~1,570 checks/day at these defaults (26% of utterances ever get checked)
// — about 11 seconds of CPU per day. It runs on a timer, never inside frame(), and
// silero is CPU-side so it never contends with parakeet on the single MLX thread.
//
// Failure direction is safe: if the sidecar is down or silero absent, the check
// no-ops and behaviour degrades to exactly today's. The risk to bound is the
// opposite — a false "no speech" force-closing over someone who is still talking,
// which is why the trailing-silence requirement is deliberately generous (2s) and
// why we look at a WINDOW ending now rather than a single instant.
/** Utterance must exceed this before we check at all — below it, normal endpointing
 *  is working and the check is pure waste. */
const VAD_CLOSE_AFTER_MS = Number(process.env.STT_VAD_CLOSE_AFTER_MS ?? 5000);
/** Required trailing non-speech before force-closing. Must comfortably exceed
 *  ENDPOINT_MS (1300) so this NEVER pre-empts a normal endpoint — it is a backstop
 *  for the case RMS can't see, not a second, faster endpointer. */
const VAD_CLOSE_SILENCE_MS = Number(process.env.STT_VAD_CLOSE_SILENCE_MS ?? 2000);
/** How often to re-check while an utterance is overrunning. */
const VAD_CLOSE_POLL_MS = Number(process.env.STT_VAD_CLOSE_POLL_MS ?? 1000);
/** Tail sent to the VAD. Must exceed VAD_CLOSE_SILENCE_MS so there is context
 *  around the decision, and stay small so the call stays single-digit ms. */
const VAD_CLOSE_TAIL_MS = Number(process.env.STT_VAD_CLOSE_TAIL_MS ?? 3000);
const VAD_CLOSE_ENABLED = process.env.STT_VAD_CLOSE !== '0';

/** Ask the sidecar how much speech is in `pcm` and how long since it ended.
 *  Returns null on ANY failure — a VAD that cannot be reached must never disturb
 *  the STT path, it just means no force-close happens. */
async function vadTail(pcm: Int16Array): Promise<{ trailingSilenceMs: number; speechMs: number } | null> {
  try {
    const buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const r = await fetch(`${SIDECAR_URL}/vad`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pcm_b64: buf.toString('base64'), sample_rate: SAMPLE_RATE }),
      signal: AbortSignal.timeout(2000), // a slow VAD is worthless here — skip this tick
    });
    if (!r.ok) return null;
    const j = (await r.json()) as { trailing_silence_ms?: number; speech_ms?: number };
    if (typeof j.trailing_silence_ms !== 'number') return null;
    return { trailingSilenceMs: j.trailing_silence_ms, speechMs: j.speech_ms ?? 0 };
  } catch { return null; }
}

/** A final transcript + its utterance window, handed to the A1.2 transcript hook. */
export interface FinalTranscriptEvent {
  botId: string;
  streamId: string;
  text: string;
  startedAt: number;
  endedAt: number;
  /** correlation id minted at segmentation (`<botId>:<audioStartMs>`) — follows
   *  this audio segment through snapshot → admit trace → turn trigger → obs. */
  utteranceId?: string;
  /** wall-clock the transcript COMMITTED (vs endedAt = the endpoint decision) —
   *  the STT lag every downstream decision lived with. */
  sttFinalAt?: number;
  /** when the voice actually STOPPED (endedAt minus the trailing-silence run) —
   *  the felt mouth-stop moment; absent on flush/vad-close commits. */
  speechEndAt?: number;
  lowConfidence: boolean;
  confTier?: ConfTier;
  /** The engine's own confidence metrics, carried through so observability shows WHY a
   *  transcript was tagged (and the addressed-decision trace can record them). Null
   *  under Parakeet (Whisper-only), in which case nothing tagged the transcript by metric. */
  avgLogprob?: number | null;
  noSpeechProb?: number | null;
  compressionRatio?: number | null;
  /** Voice fingerprint of the utterance (best enrolled candidate + whether it cleared
   *  the match bar) — the brain's HEARING identity, distinct from face identity. */
  voice?: import('../voice/service.js').VoiceLabel;
  /** Authoritative provenance — voice + concurrent face fused into one
   *  name+confidence+via (who.ts). The obs turn row + grounding read this. */
  who?: import('../who.js').Who;
}

/** A LIVE interim (partial) transcript emitted mid-utterance for the bot UI. seq is
 *  monotonic PER UTTERANCE (resets each new utterance) so the client can drop a stale
 *  out-of-order arrival. isFinal is always false here (the final goes via onFinal). */
export interface InterimTranscriptEvent {
  botId: string;
  streamId: string;
  text: string;
  /** the in-progress utterance's start (ms epoch) — pairs an interim with its final. */
  startedAt: number;
  /** monotonic within the utterance; the UI shows only a higher seq than last seen. */
  seq: number;
}

export function speechWatchProcessor(
  store: SnapshotStore,
  /** A1.2: called once per endpointed final utterance (text + window), so the
   *  brain can decide via the addressed latch whether it becomes an agent turn. */
  onFinal?: (e: FinalTranscriptEvent) => void,
  /** A1.2 echo-gate (2c.1 Tier 2): true while the bot's OWN TTS is playing. We
   *  drop audio then so the station never transcribes the bot's own voice (the
   *  self-transcribe feedback loop). Defaults to never-speaking. */
  isSpeaking?: (botId: string) => boolean,
  /** LIVE INTERIMS: emitted mid-utterance for the bot caption UI. Undefined = no
   *  interims (default). Best-effort, decoupled from the authoritative final path. */
  onInterim?: (e: InterimTranscriptEvent) => void,
  /** The listening gate for interims: re-transcribe mid-utterance ONLY while this
   *  returns true for the bot (i.e. the bot is in a listening/followup turn). Undefined
   *  ⇒ interims never fire. Keeps the cost bounded to active turns, not ambient speech. */
  isListening?: (botId: string) => boolean,
  /** AUDIO ENRICHER (the merged path): given a batch window's PCM + context, return diarized,
   *  context-aware SEGMENTS (accurate transcript + source/kind/salience/addressed). When wired,
   *  it REPLACES the two `backgroundAudio` calls: it lands the authoritative durable records
   *  (one per segment); parakeet then stays live-only. Undefined ⇒ the legacy backgroundAudio
   *  path is used instead. */
  enrich?: (pcm: Int16Array, sampleRate: number, botId: string, context: EnrichContext) => Promise<EnrichResult>,
  /** Context for the enricher: recent authoritative transcript + who's present (for name
   *  spelling / continuity). Pulled live from the store/grounding by the caller. */
  enrichContext?: (botId: string) => EnrichContext,
  /** An addressed in-room speech segment observed by the enricher → the brain's WAKE FALLBACK
   *  (the interpreter heard the robot's name the local STT garbled). Fired SYNCHRONOUSLY the moment
   *  the enricher's result lands — no queue/batch between detection and this call. Observation
   *  only; the brain's addressed latch is the sole authority on whether it becomes a turn. */
  onEnrichAddressed?: (e: { botId: string; text: string; conf: number; directive: string }) => void,
  /** Register a detector's enrich-path gate so console toggles (speech / non-speech triggers)
   *  apply live. Called once per detector with its `setEnrichPaths`; returns an unregister fn the
   *  stream teardown calls. Undefined ⇒ paths stay at the detector's defaults (speech on/non-speech
   *  off). Wired to perception's enricher_ state by the caller. */
  registerEnrichPaths?: (apply: (p: { speech: boolean; nonSpeech: boolean }) => void, botId?: string) => () => void,
  /** VOICE FINGERPRINT (observe-only trial): when set + enabled, finals ≥ VOICE_MIN_S
   *  request a speaker embedding from the sidecar and the label lands on the snapshot
   *  as `voice: {name, score}`. voice/service.ts owns matching + the enroll ring. */
  voiceId?: import('../voice/service.js').VoiceIdService,
  /** SPEECH ONSET (barge-in duck): fired once per utterance after
   *  ~ONSET_SUSTAIN_MS of sustained voice — long before the endpoint/transcript.
   *  The brain DUCKS the bot's TTS on it when the bot is mid-reply. */
  onSpeechStart?: (e: { botId: string; at: number }) => void,
  /** BARGE CONFIRM: fired at most once per utterance, only after onSpeechStart, when
   *  SUSTAIN_MS of cumulative loud audio proves a real interruption (not a cough/door).
   *  The brain cuts the ducked reply outright on it. */
  onSpeechSustained?: (e: { botId: string; at: number; loudMs: number }) => void,
  /** CAPTURE-TIME echo measurement (no gate reads this yet). Given an utterance's audio
   *  window, report how much of it overlapped the bot's OWN TTS playback and when that
   *  playback ended. `isSpeaking` above answers the same question at the WRONG instant —
   *  transcripts land ~1.5s after the audio, so it reads false for echo that ran to the
   *  end of a reply. Recorded on stt:final so the fix can be measured before it ships. */
  ttsOverlap?: (botId: string, from: number, to: number) => { overlapMs: number; ttsEnd: number },
): StreamProcessor & {
  /** Force-commit any in-progress utterance on EVERY stream now, awaiting the
   *  transcription. Used by the Summarize flush so a mid-sentence is captured. */
  flushAll(): Promise<void>;
  /** Cut a window of retained audio + the endpointer's own decisions for a BOT.
   *  Null when nothing was retained for that bot in that window. */
  sliceTurnAudio(botId: string, fromMs: number, toMs: number): TurnAudioSlice | null;
} {
  const streams = new Map<string, StreamState>();
  const unknownStreamsLogged = new Set<string>(); // diagnostic: log unknown-stream audio once

  return {
    flushAll: async () => { await Promise.all([...streams.values()].map((s) => s.detector.flushNow())); },

    // A turn belongs to a BOT, but audio is retained per STREAM — and a bot can have
    // more than one live audio source (the phone mic and a rover in the same room).
    // Nothing on the turn says which one it came from, so rather than guess we slice
    // every candidate and keep the one that actually HEARD the window (least missing
    // audio). Ties go to the first, which in practice is the phone.
    sliceTurnAudio(botId, fromMs, toMs) {
      let best: TurnAudioSlice | null = null;
      let bestMissing = Infinity;
      for (const [streamId, st] of streams) {
        if (st.ctx.botId !== botId) continue;
        const slice = st.detector.sliceWav(fromMs, toMs);
        const missing = slice.gaps.reduce((n, g) => n + g.ms, 0);
        if (missing >= bestMissing) continue;
        bestMissing = missing;
        best = {
          ...slice,
          vad: st.detector.sliceVad(fromMs, toMs),
          streamId,
          cfg: {
            endpointMs: st.detector.endpointMs ?? ENDPOINT_MS,
            blipMs: st.detector.endpointBlipMs ?? 0,
            floor: st.detector.silenceFloor ?? SILENCE_RMS,
            floorSpeaking: SILENCE_RMS_SPEAKING,
            onsetRms: ONSET_RMS,
            onsetSustainMs: ONSET_SUSTAIN_MS,
            minUtteranceMs: MIN_UTTERANCE_MS,
            minVoicedPct: MIN_VOICED_PCT,
            minVoicedPctIdle: MIN_VOICED_PCT_IDLE,
          },
        };
      }
      return best;
    },
    id: 'speech-watch',
    sources: '*',
    mediaKinds: ['audio'],
    channels: [],

    onStreamStart(ctx: StreamContext) {
      // IDEMPOTENT RE-ATTACH (the "listening but no response" bug): the SFU fires
      // onStreamStart repeatedly for the SAME streamId (ICE renegotiation / track
      // re-add on a station reload or network blip — observed firing every few
      // seconds with no matching onStreamEnd). The old code rebuilt the detector
      // each time and `streams.set` REPLACED it, throwing away the in-progress
      // utterance buffer mid-speech — so the VAD never accumulated a full utterance,
      // nothing ever endpointed, and every tap window timed out with no transcript.
      // Fix: if a detector already exists for this stream, KEEP it (a re-attach is
      // not a new stream). Audio keeps flowing into the SAME detector → utterances
      // endpoint normally.
      if (streams.has(ctx.streamId)) {
        console.log(`[speech-watch] onStreamStart: ${ctx.streamId} already attached — keeping existing detector (re-attach)`);
        return;
      }
      // DIAG: detector attach. (Re-enabled to debug the post-restart no-STT race.)
      console.log(`[speech-watch] onStreamStart: bot=${ctx.botId} streamId=${ctx.streamId} — speech detector attached`);
      // Each completed (or force-flushed) utterance → one transcription → snapshot.
      // Returns a Promise so flushNow() can await the commit before summarizing.
      // POC-1 (EOU) link state — declared ahead of `commit` (which fires the reset).
      // `eouGen` guards against the STALE-HINT race: the sidecar's decode loop is
      // serial, so a reset queued behind a slow decode of utterance N is processed
      // AFTER N's verdict was already sent — without identity on the wire that
      // verdict would land while N+1 is in speech and arm the 350ms endpoint on
      // N+1's first thinking pause. Every reset bumps the generation; the sidecar
      // echoes the generation of the audio it judged; a mismatch is dropped.
      let eouWs: EouWebSocket | null = null;
      let eouGen = 0;
      const eouReset = () => { try { if (eouWs && eouWs.readyState === 1) { eouGen++; eouWs.send(JSON.stringify({ type: 'reset', gen: eouGen })); } } catch { /* soft */ } };
      const commit = async (pcm: Int16Array, startedAt: Date, endedAt: Date,
                            endReason: EndReason = 'endpoint',
                            trailingSilenceMs?: number): Promise<void> => {
        eouReset(); // the sidecar's buffer must not bleed into the next utterance
        // Voice fingerprint: piggyback on the same sidecar call. Sub-VOICE_MIN_S
        // utterances skip it — embeddings on <0.8s far-field slivers are noise
        // (trial-measured), and the enroll ring shouldn't collect them either.
        const durS = pcm.length / SAMPLE_RATE;
        // Correlation id for this audio segment — every downstream trace (snapshot,
        // conv event, admit decision, turn trigger) carries it, so an utterance can
        // be followed end-to-end. The startedAtMs half doubles as the clip WAV key.
        const utteranceId = `${ctx.botId}:${startedAt.getTime()}`;
        // When the voice actually STOPPED (endedAt = the endpoint DECISION, which
        // lands trailingSilenceMs later — 1300ms by default). This is the felt
        // mouth-stop moment the turn trigger carries so obs can report the full
        // "you stopped talking → bot made sound" latency. Absent on flush/vad-close
        // commits (there the RMS silence run is not the person's speech end).
        const speechEndAt = trailingSilenceMs != null ? endedAt.getTime() - trailingSilenceMs : undefined;
        // VOICED-FRACTION GATE (measured 2026-07-23): a mostly-silent clip is
        // near-certainly parakeet hallucinating on AEC-residual — it has no
        // no-speech probability to decline. Drop it BEFORE the sidecar call (saves
        // the transcribe too) and DON'T arm the speech endpoint. ON at 35% (see
        // MIN_VOICED_PCT decl for the default + the ⚠️ barge-safety caveat): kills
        // the phantoms (measured 15→0 in a silent room) at the cost of a known,
        // still-unfixed risk of dropping a "stop"/"wait" barge spoken over TTS.
        // STT_MIN_VOICED_PCT=0 disables.
        // Measured for EVERY utterance (not just the dropped ones): without it on
        // stt:final there is no way to tell what a floor change would have done to
        // the clips that PASSED — the gap that made the echo fix unverifiable.
        const vpct = voicedFractionPct(pcm);
        // CAPTURE-TIME overlap with the bot's own TTS (measurement only — no gate
        // reads it yet). `echoShaped` = the voice died with the speaker: the last
        // voiced frame lands at/before TTS ended, which is what echo must do and
        // what a real interlocutor talking past the reply cannot. endedAt is stamped
        // ENDPOINT_MS after the last voiced frame, so subtract it back out.
        const ov = ttsOverlap?.(ctx.botId, startedAt.getTime(), endedAt.getTime());
        const lastVoiceAt = endedAt.getTime() - ENDPOINT_MS;
        const echo = ov && ov.overlapMs > 0
          ? { ttsOverlapMs: ov.overlapMs, voiceOutlivedTtsMs: lastVoiceAt - ov.ttsEnd }
          : undefined;
        if (MIN_VOICED_PCT > 0) {
          const speaking = isSpeaking?.(ctx.botId) ?? false;
          const floor = speaking ? MIN_VOICED_PCT : MIN_VOICED_PCT_IDLE;
          if (vpct < floor) {
            console.log(`[speech-watch] drop: ${vpct}% voiced < ${floor}% floor (${durS.toFixed(1)}s clip, speaking=${speaking}) — silent/echo, not transcribing`);
            // This drop is the known barge-unsafe gate (see MIN_VOICED_PCT decl):
            // it can eat a real "stop" spoken over TTS. So it must NEVER be
            // invisible — keep the AUDIO (the only falsifiable evidence) + a conv
            // event so the dropped clip can be played back later. Deliberately NO
            // snapshot: ambient drops run ~4/min and empty speech rows would flood
            // every snapshot consumer (grounding/summarizer/classifier context).
            const clip = saveUtteranceWav(ctx.botId, pcm, startedAt.getTime());
            recordConvEvent({
              botId: ctx.botId, lane: 'perception', type: 'stt:drop', verdict: 'voiced-fraction',
              utteranceId, audioStartAt: startedAt.getTime(), audioEndAt: endedAt.getTime(),
              detail: { voicedPct: vpct, floorPct: floor, speaking, durS: Number(durS.toFixed(1)), clip, ...echo },
            });
            detector.speechEndpoint(false); // treat as non-speech (don't arm the enrich fast-path)
            return;
          }
        }
        const wantEmbed = !!voiceId && voiceId.enabled() && durS >= VOICE_MIN_S;
        const res = await transcribe(pcm, wantEmbed);
        // Wall-clock instant the transcript LANDED (result committed). Distinct from
        // `inferMs` (the sidecar's own transcribe cost): sttDoneAt − endedAt is the
        // full "you stopped talking → transcript ready" latency the user actually
        // feels — it also includes the endpoint-silence wait + queue + round-trip.
        const sttDoneAt = Date.now();
        if (!res.ok) {
          // The sidecar is unreachable/errored → the bot is DEAF. Record it so the
          // brain can tell the user the real reason when they next try to talk
          // (generic ambient-error channel — core/conditions.ts).
          botConditions.report(ctx.botId, 'stt_unreachable',
            "I can't hear you right now — my speech recognition service isn't running. "
            + 'Please start the STT sidecar on the station.');
          recordConvEvent({
            botId: ctx.botId, lane: 'perception', type: 'stt:unreachable', verdict: res.error,
            utteranceId, audioStartAt: startedAt.getTime(), audioEndAt: endedAt.getTime(),
          });
          return;
        }
        // The sidecar answered → clear any prior deaf condition (recovered).
        botConditions.clear(ctx.botId, 'stt_unreachable');
        const tr = res.transcription;
        // SPEECH-vs-NONSPEECH signal for the enricher batch: parakeet is the authority, but a
        // far-field ROOM flickers the RMS VAD and parakeet emits SPURIOUS one/two-char artifacts on
        // those noise blips. If we treated any non-empty text as "speech" the fast path would arm on
        // noise AND keep pushing its lull (window never closes → the 90s hard-cap windows we saw).
        // So require a SUBSTANTIVE transcript: a non-garbage tier AND ≥2 real word-chars. A quiet
        // whir → '' or a garbage sliver → NOT speech (only the acoustic path can arm). This makes
        // "parakeet endpointed real words" the definition of a speech trigger.
        const words = (tr?.text ?? '').replace(/[^a-z0-9]/gi, '');
        const isRealSpeech = !!tr && words.length >= 2 && confidenceTier(tr) !== 'garbage';
        detector.speechEndpoint(isRealSpeech);
        if (!tr) {
          // the VAD endpointed a voiced span but the engine heard NOTHING — worth a
          // trace (it's a "tapped but no reply" shape the old pipeline hid).
          recordConvEvent({
            botId: ctx.botId, lane: 'perception', type: 'stt:empty',
            utteranceId, audioStartAt: startedAt.getTime(), audioEndAt: endedAt.getTime(), sttFinalAt: sttDoneAt,
          });
          return;
        }
        // Don't DROP shaky transcripts — a gasp / "oh!" / cut-off word can be
        // signal. TAG them lowConfidence (from the engine's own logprob/no-speech/
        // compression metrics under Whisper, falling back to text heuristics — which
        // is all there is under Parakeet) and let the summarizer LLM decide noise vs signal.
        const tier = confidenceTier(tr);
        const lowConfidence = tier !== 'good'; // back-compat flag (shaky OR garbage)
        // Label the utterance's voice + feed the enroll ring. Soft path: no
        // embedding (flag off / short clip / old sidecar) → no voice field.
        const voice = wantEmbed && tr.embedding
          ? voiceId!.handleUtterance(ctx.botId, tr.embedding, tr.text, startedAt.getTime(), durS)
          : undefined;
        // Keep the utterance's audio (bounded dump) so the console can play the row
        // and enrollment can retain the clip. `clip:true` tells the UI a ▶ exists.
        const clip = saveUtteranceWav(ctx.botId, pcm, startedAt.getTime());
        // PROVENANCE ("by whom"): fuse the fresh voice fingerprint with the face
        // identity STATE at speech-start (the last identity record as of then).
        // One authoritative `who` stamped on the record (who.ts) — grounding &
        // memory read it instead of re-deriving at render time.
        const idRec = store.stateAt('identity', isoIst(startedAt));
        const faces = (idRec?.payload as { faces?: FaceSignal[] } | undefined)?.faces;
        const who = fuseWho(voice as VoiceSignal | undefined, bestFace(faces));
        const rec = makeSnapshot({
          botId: ctx.botId,
          component: ctx.component,
          who,
          source: { id: ctx.streamId, kind: 'speech', device: 'bot-webrtc', host: 'station' },
          model: { name: tr.model, endpoint: SIDECAR_URL },
          from: startedAt, to: endedAt,
          payload: {
            text: tr.text, lowConfidence, confTier: tier,
            // the engine's OWN transcription confidence (parakeet token geo-mean) —
            // rides the generic payload.confidence so the console renders it (◷ %).
            ...(tr.engineConf != null ? { confidence: Number(tr.engineConf.toFixed(3)) } : {}),
            // who said it (voice fingerprint) — observe-only for now; the raw score
            // stays on the record so the trial can calibrate thresholds offline.
            ...(voice ? { voice } : {}),
            ...(clip ? { clip: true } : {}),
            // keep the raw metrics on the record for the playground to inspect/tune
            avgLogprob: tr.avgLogprob, noSpeechProb: tr.noSpeechProb, compressionRatio: tr.compressionRatio,
            inferMs: tr.inferMs,
            // how much of the clip a real VAD heard as speech. Nothing gates on this
            // yet — it rides the record so the Studio can show where a confident
            // transcript sits on top of audio containing no speech at all.
            ...(tr.vadSpeechPct != null ? { vadSpeechPct: tr.vadSpeechPct, vadSpeechMs: tr.vadSpeechMs } : {}),
            // WHY this utterance ended. Only 'endpoint' is the normal silence-run
            // close; the others mean the RMS state machine never reached one, which
            // changes how much to trust the segmentation (and often the transcript).
            // Recorded always — a reader comparing rows shouldn't have to infer it.
            endReason,
            // wall-clock (ms epoch) the transcript committed — pairs with interval.to
            // (speech end) so the console can show the spoken-end → transcript-ready lag.
            sttDoneAt,
            // Parakeet's record is LIVE-ONLY: it feeds the addressed-latch/onFinal + the console
            // STT lane, but the AUDIO ENRICHER's batch pass lands the authoritative durable
            // transcript. The memory arm prefers enricher segments over these (avoid double-count).
            liveOnly: true,
          },
        });
        store.add(rec);
        // ADDRESSED CLASSIFIER (observe-only): score "was this spoken TO the bot?"
        // OUT OF BAND — fire-and-forget so it never delays the STT/brain path. Build
        // recent conversation context from the last few speech records (the same
        // shape the classifier trained on), score, then patch payload.addressedP (a
        // 0..1 PROBABILITY) onto the record (store.update re-persists so disk/console
        // readers see it). Named `addressedP` to NOT collide with the enricher's
        // boolean `payload.addressed` (Gemini's later read) — the two sit side by
        // side as a live cross-check. A null score (sidecar down/slow) leaves the
        // field off. NOT a gate — nothing acts on this yet.
        if (ADDRESSED_ON) {
          const context = store.list(8)
            .filter((r) => r.source.kind === 'speech' && r !== rec && typeof r.payload.text === 'string')
            .slice(-4)
            .map((r) => ({ role: 'user' as const, text: String(r.payload.text) }));
          void classifyAddressed(tr.text, context).then((addressedP) => {
            if (addressedP != null) store.update(rec, { addressedP });
          });
        }
        // confidence rides along so downstream sees the engine's certainty, not a constant.
        // Parakeet now reports its own token confidence; Whisper maps from logprob;
        // only an old sidecar falls back to the 0.8 neutral default.
        const conf = tr.engineConf
          ?? (tr.avgLogprob != null ? Math.max(0, Math.min(1, 1 + tr.avgLogprob)) : 0.8);
        ctx.emit({ kind: 'transcript', source: 'speech-watch', payload: { text: tr.text, isFinal: true }, confidence: conf });
        // A1.2: hand the final transcript + its utterance window to the brain's
        // addressed latch so a tapped utterance can become an agent turn — UNLESS
        // it's the bot's own listening beep ("beep beep") or an STT silence-
        // hallucination ("Thank you" / "Yeah" / "Okay" / "you" emitted from near-
        // silence). Both still land as snapshots above for the record, but neither
        // may become an agent turn — otherwise the bot answers things no one said
        // (the "Thank you" → "You're very welcome!" phantom reply).
        // SPEECH-DENSITY (see MIN_WORDS_PER_VOICED_S): sustained voiced audio that
        // produced almost no words is AEC residue the engine hallucinated over,
        // not speech. Only judges long-voiced clips; short ones are exempt because
        // a one-word answer is indistinguishable from short residue.
        const voicedS = voicedSeconds(pcm);
        const wordCount = tr.text.split(/\s+/).filter((w) => /[a-z0-9]/i.test(w)).length;
        const density = voicedS > 0 ? wordCount / voicedS : Infinity;
        const lowDensity = isLowDensity(voicedS, wordCount);
        const withheld = lowDensity ? 'low-density'
          : isBeepArtifact(tr.text) ? 'beep-artifact'
          : isHallucination(tr.text) ? 'hallucination'
          : isLowConfBackchannel(tr.text, lowConfidence) ? 'low-conf-backchannel'
          : hasNoWords(tr.text) ? 'no-words'
          // Last in the chain so the SPECIFIC reasons above still win the label — this
          // one is the catch-all floor (CONF_MIN_FOR_TURN). Recorded, never a turn.
          : (tr.engineConf != null && tr.engineConf < CONF_MIN_FOR_TURN) ? 'low-confidence'
          : null;
        // Stamp the verdict onto the RECORD as well, not just the conv-event stream: the
        // Studio row is where you actually look at an utterance, and it had no way to show
        // that this one was kept for the record but never delivered onward.
        if (withheld) store.update(rec, { withheld });
        // Conv-event either way: a FINAL that reached the brain, or the explicit
        // withheld reason (the snapshot alone never said WHY it wasn't a turn).
        recordConvEvent({
          botId: ctx.botId, lane: 'perception',
          type: withheld ? 'stt:withheld' : 'stt:final',
          ...(withheld ? { verdict: withheld } : {}),
          text: tr.text, utteranceId,
          audioStartAt: startedAt.getTime(), audioEndAt: endedAt.getTime(), sttFinalAt: sttDoneAt,
          detail: { tier, ...(tr.engineConf != null ? { conf: Number(tr.engineConf.toFixed(3)) } : {}) ,
            ...(lowDensity ? { voicedS: Number(voicedS.toFixed(1)), words: wordCount, wordsPerVoicedS: Number(density.toFixed(2)) } : {}),
            // voicedPct on the clips that PASSED — the missing half of the picture.
            // Drops recorded it; finals never did, so "what would a stricter floor
            // have caught?" was unanswerable for exactly the utterances that ran as
            // turns. `ttsOverlapMs`/`voiceOutlivedTtsMs` come with it (absent when
            // the utterance never overlapped the bot's own voice).
            voicedPct: vpct, ...echo },
        });
        if (!withheld) {
          onFinal?.({
            botId: ctx.botId, streamId: ctx.streamId, text: tr.text,
            startedAt: startedAt.getTime(), endedAt: endedAt.getTime(), lowConfidence, confTier: tier,
            utteranceId, sttFinalAt: sttDoneAt, speechEndAt,
            avgLogprob: tr.avgLogprob, noSpeechProb: tr.noSpeechProb, compressionRatio: tr.compressionRatio,
            voice, // who the voice sounded like (fingerprint) — the brain's hearing-identity
            who,   // authoritative "by whom" (voice+face fused) — for the obs turn tag
          });
        }
      };
      const detector = new UtteranceDetector((pcm, startedAt, endedAt, endReason, trailingSilenceMs) => { void commit(pcm, startedAt, endedAt, endReason, trailingSilenceMs); });
      detector.commit = commit; // flushNow awaits this; the live path stays fire-and-forget
      // ── POC-1 (EOU, STT_EOU=1): stream this detector's decoded PCM to the semantic
      // endpointer sidecar; its {type:'eou'} shortens the endpoint via hintEndpoint().
      // Failure-soft everywhere: no sidecar / ws error ⇒ the silence timeout alone
      // (today's behavior). Reset is sent on every commit + utterance onset so the
      // sidecar's buffer tracks the current utterance.
      if (EOU_ENABLED) {
        try {
          const ws = new EouWebSocket(EOU_URL);
          eouWs = ws;
          ws.on('open', () => console.log(`[speech-watch] EOU link open for ${ctx.streamId}`));
          let eouStreak = 0; // consecutive EOU verdicts this generation
          ws.on('message', (data: unknown) => {
            try {
              const j = JSON.parse(String(data)) as { type?: string; gen?: number };
              if ((j.gen ?? 0) !== eouGen) return; // stale generation
              // TWO-CONSECUTIVE-EOU confirm (2026-08-20): one verdict at a
              // mid-thought pause was cutting real speakers off (decodes run
              // every ~480ms, so this demands ~1s of sustained "done" — a real
              // sentence end keeps emitting EOU and stays fast; a thinking
              // pause usually flips back to partial and disarms).
              if (j.type === 'eou') { if (++eouStreak >= 2) detector.hintEndpoint(); }
              else if (j.type === 'partial') eouStreak = 0;
            } catch { /* non-JSON — ignore */ }
          });
          ws.on('error', (e: Error) => { console.warn(`[speech-watch] EOU link error (${ctx.streamId}): ${e.message} — silence timeout only`); eouWs = null; });
          ws.on('close', () => { eouWs = null; });
          detector.onPcm = (pcm) => {
            // Backpressure: a stalled sidecar must not grow an unbounded socket
            // buffer of STALE audio (its verdict would be gen-dropped anyway) —
            // past ~2s of queued audio, drop; the silence timeout is the
            // documented fallback.
            if (eouWs && eouWs.readyState === 1 /* OPEN */ && eouWs.bufferedAmount < 64_000) {
              eouWs.send(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
            }
          };
          detector.onUtteranceStart = eouReset; // buffer = this utterance, not room ambience
        } catch (e) { console.warn(`[speech-watch] EOU link init failed: ${String(e)}`); eouWs = null; }
      }
      // Per-source endpointing for the rover's raw PDM mic (decoded /sense
      // ingest, ids "sense-<mac>"): no Android NS/AGC upstream, so the
      // dock-tuned defaults starve the endpointer — measured 2026-07-25
      // (24 s merged utterances at 0.012 floor; keyboard transients reset the
      // silence run → 7.8 s to endpoint). Knobs proven in the bot-rover-r1 POC.
      // Interim home per terminology.md open item 3 (component config vs
      // stream-health per-source config — env-tunable here until decided).
      // ── WHY endpointBlipMs IS NOT SET FOR THE PHONE (2026-07-31) ──
      // Read this before adding it here: it was tried, measured, and reverted. The
      // room case it was meant to fix is now handled by the VAD FORCE-CLOSE above.
      // Symptom: one dock-redmi utterance ran 27.8s carrying 4.2s of speech across
      // three phrases and committed as a single run-on turn. Cause is NOT the floor —
      // the room's transients keep clearing 0.012, so the 1300ms CONTIGUOUS silence
      // run never completes (longest run 1160ms, i.e. 140ms short). Raising
      // STT_SILENCE_RMS does nothing: the longest run is unchanged from 0.012 all the
      // way to 0.025, because the blocker is recurring spikes, not a raised floor.
      //
      // TRIED AND REVERTED: setting endpointBlipMs (the rover's 150ms) here too.
      // INCONCLUSIVE — it fixes ambient tick/hum (median burst 80ms; that 27.8s clip
      // replays to a 7.7s close) but NOT sustained banging, which is the case that
      // actually reproduces on demand. A hand on a table rings 160-280ms per hit, so
      // most hits exceed any sane tolerance, and — the structural part — a tolerated
      // blip only HOLDS the silence counter, it never grows it. With hits every
      // ~400ms occupying ~260ms each, only ~140ms per cycle accrues as silence, so
      // reaching 1300ms takes ~3.7s of wall time regardless of the tolerance:
      // measured 8.1s @150ms, 7.5s @300ms, 7.5s @800ms, against an ideal 4.1s. No
      // knob setting fixes it. (Safety was fine — mid-phrase cuts stayed flat at 2%
      // from 0→150ms over 89 VAD-confirmed speech clips — it just didn't solve it.)
      //
      // The limit is that an RMS floor cannot distinguish a knock from a vowel, and
      // every workaround inherits that. Silero heard ZERO speech across the whole
      // 5.3s banging stretch, so only a speech-aware test can close it — which is
      // what the VAD FORCE-CLOSE above does (verified live: the same banging test
      // now closes ~3s after the last word instead of running on).
      //
      // STILL OPEN: the force-close is a BACKSTOP — it waits VAD_CLOSE_AFTER_MS
      // before it even looks, so a noisy-room utterance still runs several seconds
      // longer than it should. The full fix is streaming silero AS the `voiced`
      // test in vad-endpoint.ts, which needs onnxruntime-node in the Brain (silero
      // lives in Python today). The observe-only vadSpeechPct tag on every speech
      // record is the instrument for judging whether that's worth building.
      if (ctx.streamId.startsWith('sense-')) {
        detector.silenceFloor = Number(process.env.SENSE_SILENCE_FLOOR ?? 0.016);
        detector.endpointBlipMs = Number(process.env.SENSE_ENDPOINT_BLIP_MS ?? 150);
        detector.endpointMs = Number(process.env.SENSE_ENDPOINT_MS ?? 1000);
      }
      if (onSpeechStart) {
        detector.onSpeechStart = (startedAt) => {
          // the acoustic barge-onset itself, at the SOURCE — whether or not the
          // brain acts on it (mode/cooldown/self-motion may all skip the hold).
          recordConvEvent({
            botId: ctx.botId, lane: 'perception', type: 'vad:onset',
            audioStartAt: startedAt.getTime(),
          });
          onSpeechStart({ botId: ctx.botId, at: startedAt.getTime() });
        };
      }
      if (onSpeechSustained) {
        detector.onSpeechSustained = (startedAt, loudMs) => {
          // the CONFIRM edge, at the source — recorded whether or not the brain
          // acts on it, so "why did/didn't the reply stop?" is answerable.
          recordConvEvent({
            botId: ctx.botId, lane: 'perception', type: 'vad:sustained',
            audioStartAt: startedAt.getTime(), detail: { loudMs },
          });
          onSpeechSustained({ botId: ctx.botId, at: startedAt.getTime(), loudMs });
        };
      }
      // DUAL SILENCE FLOOR: while the bot speaks, raise the endpointer's silence
      // floor so an interruption can endpoint DURING the reply instead of after it
      // (see SILENCE_RMS_SPEAKING). Same signal the voiced-fraction gate uses.
      if (isSpeaking) detector.isSpeaking = () => isSpeaking(ctx.botId);
      // gate deaths BEFORE transcription — previously fully invisible.
      detector.onDrop = ({ reason, voicedMs, startedAt }) => {
        recordConvEvent({
          botId: ctx.botId, lane: 'perception', type: 'stt:drop', verdict: reason,
          utteranceId: `${ctx.botId}:${startedAt}`, audioStartAt: startedAt,
          detail: { voicedMs },
        });
      };
      detector.onDecodeTrouble = (fails, ok) => {
        recordConvEvent({
          botId: ctx.botId, lane: 'perception', type: 'audio:decode-fail',
          detail: { fails, ok, streamId: ctx.streamId },
        });
      };
      // LEVEL METER → the console's live tile. The two signals the endpointer already
      // has and used to discard: `rms/peak` (raw energy) and `voiced` (the endpointer's
      // own verdict against `floor`). They are NOT the same thing, and the cases where
      // they disagree are the ones worth seeing — a clatter reads loud-but-unvoiced, and
      // far-field speech reads voiced-but-under-floor (the sense node's PDM problem).
      // Sent with `floor` so the console can draw the bar against the threshold actually
      // in force, which moves under the dual floor when the bot is speaking.
      // Bus-only + ephemeral: no snapshot record, no conv-event (10 Hz would swamp both).
      detector.onLevel = (m) => { ctx.emit({ kind: 'audio-level', source: 'speech-watch', payload: m }); };

      // ── AUDIO ENRICHER (merged path) ── when wired, ONE context-aware pass over each batch
      // window replaces the two backgroundAudio calls: it lands the authoritative durable
      // records (one per diarized segment). Parakeet then stays live-only (conversation/wake/
      // addressed-latch) and does NOT write the durable speech record.
      if (enrich) {
        // CROSS-BATCH dedup: overlapping windows re-transcribe boundary audio, so the same
        // sentence can come back in two consecutive batches. Remember the last few emitted texts
        // per stream and skip an immediate repeat. (In-batch dupes are handled in coalesceSegments.)
        const recentEnriched: string[] = [];
        const normText = (t: string) => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
        detector.onEnrich = (windowPcm, startedAtMs, armedBy, voicedPct) => {
         // The SYNCHRONOUS prologue (below, before `void enrich(...)`) must never throw without
         // calling enrichDone() — else #batchFiring stays true and the enricher wedges forever for
         // this stream. Wrap it; on any sync error, release the guard.
         try {
          const windowEndMs = startedAtMs + Math.round(windowPcm.length / (SAMPLE_RATE / 1000));
          // The raw parakeet STT that overlapped THIS window — parakeet endpoints per real utterance,
          // so a non-empty result is PROOF there was real speech here. Shown on the row (enricher vs
          // raw STT compare) AND used by the hallucination guard below.
          const sttHere = store.list()
            .filter((r) => r.source.kind === 'speech' && (r.payload as { liveOnly?: boolean }).liveOnly
              && Date.parse(r.interval.from) < windowEndMs && Date.parse(r.interval.to) > startedAtMs)
            .map((r) => String((r.payload as { text?: string }).text ?? '')).filter(Boolean);
          const sttWindow = sttHere.join(' ').slice(0, 300);
          // HALLUCINATION GUARD: a window that's almost all silence but comes back as a full
          // "conversation" is the model inventing it. Skip the enrich when <10% voiced AND armed by a
          // speech endpoint — BUT only if parakeet ALSO heard nothing here. If parakeet DID catch a
          // real utterance (sttHere non-empty), there's provably real speech in this window (just
          // quiet/far-field) and skipping would drop its enrichment — the exact "parakeet has it,
          // enricher doesn't" loss. So run enrich when parakeet found speech, guard only true silence.
          if (voicedPct < 10 && armedBy === 'speech' && sttHere.length === 0) {
            console.log(`[enrich] skip: ${voicedPct}% voiced, no parakeet STT — silent window (hallucination guard)`);
            detector.enrichDone(); return;
          }
          // DEBUG: dump the exact WAV the enricher receives (PERCEPTION_ENRICH_SAVE=1), so we can
          // LISTEN and confirm whether the enricher's text matches the actual audio or hallucinates.
          if (process.env.PERCEPTION_ENRICH_SAVE === '1') { void saveEnrichWav(ctx.botId, windowPcm, startedAtMs, voicedPct); }
          const context = enrichContext?.(ctx.botId) ?? {};
          void enrich(windowPcm, SAMPLE_RATE, ctx.botId, context)
            .then(({ segments: segs, meta }) => {
              // FIRED but produced NOTHING — Gemini 429/timeout/malformed (enrichAudio returns []),
              // OR everything was filtered. If parakeet DID hear speech here, this is a "parakeet has
              // it, enricher doesn't" miss — surface it so it's not silent.
              if (segs.length === 0 && sttHere.length > 0) {
                console.log(`[enrich] empty: fired ${meta.windowMs}ms window (${voicedPct}% voiced, ${meta.latencyMs}ms) but 0 segments — parakeet heard: "${sttWindow.slice(0, 80)}"`);
              }
              if (segs.length === 0) return;
              // ADDRESSED → the brain FIRST, before the record is written — ZERO avoidable work between
              // the enricher identifying "spoken to orbit" and the wake. Fires per addressed segment.
              for (const seg of segs) {
                if (seg.addressedToRobot && seg.source === 'speech') {
                  onEnrichAddressed?.({ botId: ctx.botId, text: seg.text, conf: seg.addressConf ?? 0.7, directive: seg.directive ?? '' });
                }
              }
              // ONE RECORD PER LLM CALL. The call took ONE audio clip (this batch window) and produced
              // N utterance SEGMENTS — they belong on ONE record as a `segments[]` field, NOT shattered
              // into N bus records the UI has to reassemble (that reassembly caused the duplicate-row /
              // wrong-audio / split-transcript bugs). The record's interval IS the real clip window
              // [startedAtMs, +windowMs] so ▶ plays exactly this audio. Per-segment fromMs/toMs are the
              // model's APPROXIMATE ordering hints — NOT reliable audio offsets (Gemini is not a forced
              // aligner), so we never seek by them; the whole clip is the unit you can trust.
              const stitched = segs.map((s) => s.text.trim()).filter(Boolean).join(' ');
              const nt = normText(stitched);
              // NEAR-duplicate, not exact: the enricher re-transcribes OVERLAPPING
              // audio windows, so the same speech comes back with different
              // punctuation and filler ("So, how do we separate the potassium
              // salts?" vs "how do we separate potassium salts"). Exact equality
              // caught almost none of those and let the duplicate record through.
              if (nt.length > 3 && recentEnriched.some((prev) => nearDuplicate(prev, nt))) return;
              recentEnriched.push(nt); if (recentEnriched.length > 6) recentEnriched.shift();
              // roll-ups so simple consumers (isSalient / dropSuperseded / vision-gate) don't walk segments.
              const hasSpeech = segs.some((s) => s.source === 'speech');
              const addressedToRobot = segs.some((s) => s.addressedToRobot && s.source === 'speech');
              const maxSalience = segs.some((s) => s.salience === 'startling') ? 'startling'
                : segs.some((s) => s.salience === 'notable') ? 'notable' : 'low';
              // the FIRST addressed segment's directive/conf, for the summarizer/brain convenience roll-up.
              const addr = segs.find((s) => s.addressedToRobot && s.source === 'speech');
              store.add(makeSnapshot({
                botId: ctx.botId,
                component: ctx.component,
                source: { id: ctx.streamId, kind: 'enriched', device: 'bot-webrtc', host: 'station' },
                model: { name: 'audio-enricher', endpoint: 'gemini' },
                from: new Date(startedAtMs), to: new Date(windowEndMs), // the REAL clip window
                payload: {
                  // the utterances this call produced (the expandable detail).
                  segments: segs.map((s) => ({
                    fromMs: s.fromMs, toMs: s.toMs, text: s.text,
                    ...(s.speaker != null ? { speaker: s.speaker } : {}),
                    audioSource: s.source,
                    ...(s.kind ? { audioKind: s.kind } : {}),
                    ...(s.transcriptConf != null ? { transcriptConf: s.transcriptConf } : {}),
                    salience: s.salience,
                    ...(s.salienceConf != null ? { salienceConf: s.salienceConf } : {}),
                    ...(s.summary ? { summary: s.summary } : {}),
                    ...(s.addressedToRobot ? { addressedToRobot: true } : {}),
                    ...(s.addressConf != null ? { addressConf: s.addressConf } : {}),
                    ...(s.directive ? { directive: s.directive } : {}),
                    ...(s.echo ? { echo: true } : {}),
                  })),
                  // ROLL-UPS (call-level) — the whole-clip transcript + cheap flags for simple consumers.
                  text: stitched, hasSpeech, addressedToRobot, maxSalience,
                  ...(addr?.directive ? { directive: addr.directive } : {}),
                  ...(addr?.addressConf != null ? { addressConf: addr.addressConf } : {}),
                  // CALL METADATA (once) — trigger + how much real audio + the raw parakeet STT here.
                  enriched: true, armedBy, voicedPct,
                  ...(sttWindow ? { sttWindow } : {}),
                  enrichBatchId: startedAtMs, // = the clip WAV's startedAtMs (▶ matches exactly by this)
                  windowMs: meta.windowMs,
                  enrichModel: meta.model, enrichMs: meta.latencyMs,
                  ...(meta.promptTokens != null ? { enrichPromptTokens: meta.promptTokens } : {}),
                  ...(meta.outputTokens != null ? { enrichOutputTokens: meta.outputTokens } : {}),
                  ...(meta.totalTokens != null ? { enrichTotalTokens: meta.totalTokens } : {}),
                  enrichPromptChars: meta.promptChars, enrichPrompt: meta.prompt,
                },
              }));
            })
            .catch(() => { /* enricher best-effort — parakeet's live path already ran */ })
            .finally(() => { detector.enrichDone(); });
         } catch { detector.enrichDone(); } // sync prologue threw → release the batch guard
        };
      }

      // (Non-speech acoustic events — a crash, music, laughter — are now produced by the AUDIO
      // ENRICHER: its batch pass emits them as 'sound' segments with source:'sound'. The old
      // per-impulse backgroundAudio path was removed with the merge.)
      // LIVE INTERIMS — only when a consumer (onInterim) AND a gate (isListening) are
      // wired. The detector calls onInterim(pcm) at INTERIM_INTERVAL_MS while in-speech;
      // we transcribe the partial and forward it with a per-utterance monotonic seq. A
      // blank/whitespace partial is skipped (don't flash an empty caption). These are
      // best-effort and NEVER touch the snapshot/final/addressed path above.
      if (onInterim && isListening) {
        let lastStartMs = 0; // detect a new utterance (startedAt changes) → reset seq
        let seq = 0;
        detector.shouldInterim = () => isListening(ctx.botId);
        detector.onInterim = async (pcm, startedAt) => {
          const startMs = startedAt.getTime();
          if (startMs !== lastStartMs) { lastStartMs = startMs; seq = 0; }
          const res = await transcribe(pcm);
          if (!res.ok || !res.transcription) return;
          const text = res.transcription.text.trim();
          if (!text) return; // don't emit an empty interim (flicker)
          onInterim({ botId: ctx.botId, streamId: ctx.streamId, text, startedAt: startMs, seq: seq++ });
        };
      }
      detector.start();
      // Live enrich-path gates (console speech / non-speech toggles). The registrar seeds the
      // detector with current state immediately and pushes future changes; keep the unregister.
      const unregisterEnrichPaths = registerEnrichPaths?.((p) => detector.setEnrichPaths(p), ctx.botId);
      // Backstop for utterances RMS can't close (see VAD FORCE-CLOSE above). One
      // timer per stream, cleared in onStreamEnd. Re-entrancy: `checking` gates the
      // whole async body, so a slow sidecar can never queue overlapping probes.
      let checking = false;
      const vadCloseTimer = VAD_CLOSE_ENABLED ? setInterval(() => {
        if (checking) return;
        const st = streams.get(ctx.streamId);
        // Only while an utterance is genuinely overrunning. Re-read utteranceMs
        // rather than trusting the tick — it may have closed since the last one.
        if (!st || !st.detector.inSpeech || st.detector.utteranceMs < VAD_CLOSE_AFTER_MS) return;
        const tail = st.detector.tailPcm(VAD_CLOSE_TAIL_MS);
        if (!tail) return;
        checking = true;
        void (async () => {
          try {
            const v = await vadTail(tail);
            if (!v || v.trailingSilenceMs < VAD_CLOSE_SILENCE_MS) return;
            // Re-check the detector AFTER the await: the normal endpoint may have
            // fired while the VAD was thinking, and flushing then would commit a
            // fresh, unrelated utterance.
            const cur = streams.get(ctx.streamId);
            if (!cur || cur.detector !== st.detector || !cur.detector.inSpeech) return;
            if (cur.detector.utteranceMs < VAD_CLOSE_AFTER_MS) return;
            const utterMs = Math.round(cur.detector.utteranceMs);
            console.warn(`[speech-watch] VAD force-close ${ctx.streamId}: `
              + `${utterMs}ms utterance, no speech for `
              + `${Math.round(v.trailingSilenceMs)}ms (RMS silence run never completed)`);
            // A force-close is a SEGMENTATION decision the RMS timeline cannot
            // explain — the voiced bitmap shows an utterance still in progress. Put
            // it on the conversation timeline so "why did this turn end there?" is
            // answerable without re-deriving it from the audio.
            recordConvEvent({
              botId: ctx.botId, lane: 'perception', type: 'vad:force-close',
              verdict: 'no-speech-in-tail',
              detail: { utteranceMs: utterMs,
                trailingSilenceMs: Math.round(v.trailingSilenceMs),
                tailSpeechMs: Math.round(v.speechMs),
                thresholdMs: VAD_CLOSE_SILENCE_MS },
            });
            await cur.detector.flushNow('vad-close');
          } finally { checking = false; }
        })();
      }, VAD_CLOSE_POLL_MS) : undefined;
      streams.set(ctx.streamId, { ctx, detector, muted: false, unregisterEnrichPaths, vadCloseTimer,
        closeEou: () => { try { eouWs?.close(); } catch { /* */ } eouWs = null; } });
    },

    onRtp(streamId: string, _kind: MediaKind, rtp: RtpPacket) {
      const st = streams.get(streamId);
      if (!st) {
        // Audio arriving for a stream with NO detector = the no-STT bug: a producer
        // (re)attached but onStreamStart never created its state. Log ONCE per
        // unknown stream so we see it without spamming every packet.
        if (!unknownStreamsLogged.has(streamId)) {
          unknownStreamsLogged.add(streamId);
          // DIAG: audio for a stream with no detector (re-enabled for the restart race).
          console.warn(`[speech-watch] onRtp for UNKNOWN stream ${streamId} — no detector, dropping audio (no onStreamStart fired?)`);
        }
        return;
      }
      // Echo-gate (2c.1 Tier 2): drop audio while the bot's own TTS plays so we
      // don't transcribe ourselves. NOW DEFAULT-OFF: the A1 AEC fix (TTS rendered
      // through WebRTC → software AEC) cancels the bot's voice at the source, so
      // this mute is redundant AND blocks voice barge-in (A1.4) — it deafens the
      // station exactly when the user might talk over the bot. Kept behind a flag
      // (STT_ECHO_GATE=1) as a one-line fallback for a device whose AEC is weaker.
      if (ECHO_GATE && isSpeaking?.(st.ctx.botId)) {
        if (!st.muted) { st.detector.reset(); st.muted = true; }
        return;
      }
      st.muted = false;
      // DIAG (re-enabled): confirm audio packets reach the detector (first packet +
      // a heartbeat every ~500) — distinguishes "detector attached but starved" from
      // "audio flowing but not endpointing" in the post-restart race.
      if (!st.rtpSeen) { st.rtpSeen = true; console.log(`[speech-watch] FIRST audio packet for ${streamId} — feeding detector`); }
      st.rtpCount = (st.rtpCount ?? 0) + 1;
      if (st.rtpCount % 500 === 0) console.log(`[speech-watch] ${streamId}: ${st.rtpCount} audio packets fed`);
      st.detector.feed(rtp);
    },

    onPcm(streamId: string, pcm: Int16Array) {
      // Decoded source (rover PCM ingest): same detector, same echo-gate, no
      // Opus decode — straight into the documented PCM seam.
      const st = streams.get(streamId);
      if (!st) return;
      if (ECHO_GATE && isSpeaking?.(st.ctx.botId)) {
        if (!st.muted) { st.detector.reset(); st.muted = true; }
        return;
      }
      st.muted = false;
      if (!st.rtpSeen) { st.rtpSeen = true; console.log(`[speech-watch] FIRST decoded PCM for ${streamId} — feeding detector`); }
      st.detector.feedPcm(pcm);
    },

    onStreamEnd(streamId: string) {
      console.warn(`[speech-watch] onStreamEnd: ${streamId} — detector stopped + removed`); // DIAG (restart hunt)
      const st = streams.get(streamId);
      st?.detector.stop();
      st?.unregisterEnrichPaths?.();
      st?.closeEou?.();
      if (st?.vadCloseTimer) clearInterval(st.vadCloseTimer); // else the poller leaks per stream
      streams.delete(streamId);
    },
  };
}
