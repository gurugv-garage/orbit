/**
 * Perception module — owns the `perception` topic, the per-bot world-state, and
 * the processor registry's contents. The PerceptionProcessingHub itself is built in main.ts
 * (it must be the SFU's media tap, wired before the perception module inits); this
 * module registers processors onto it and aggregates their results into
 * PerceptionState, exposed over REST + pushed live on the `perception` topic.
 *
 *   GET /api/perception          all bots' world states
 *   GET /api/perception/:botId  one bot's world state
 *   POST /api/perception/result  worker/sidecar processors post results here (Phase 2)
 *
 * The bot subscribes to `perception` (directed results) and re-grounds its agent;
 * the browser console subscribes (undirected `state`) and renders a panel.
 */

import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Bus } from '../../core/bus.js';
import { json } from '../../core/http.js';
import type { IncomingMessage } from 'node:http';
import type { RouteContext, StationModule } from '../../core/module.js';
import { fileURLToPath } from 'node:url';
import type { PerceptionProcessingHub } from './perception-processing-hub.js';
import { PerceptionState } from './state.js';
import { presenceProcessor } from './processors/presence.js';
import { faceRecognitionProcessor } from './processors/face-recognition.js';
import { visionSnapshotProcessor } from './processors/vision-snapshot.js';
import { identitySnapshotProcessor } from './processors/identity-snapshot.js';
import { speechWatchProcessor, utteranceWavPath } from './processors/speech-watch.js';
import type { TurnAudioSlice } from './processors/speech-watch.js';
import { enrichAudio } from './processors/audio-enricher.js';
import { bodyCmdLog, type BodyCmdEntry } from './processors/bodycmd-log.js';
import { SnapshotStore, isoIst, sampleEvenly, makeSnapshot, type SnapshotRecord } from './snapshots.js';
import { PerceiveStore, type PerceivePayload } from './perceive.js';
import { TakeStore } from './takes.js';
import { summarize, geminiText, stitch, summaryModelId, setSummaryModel } from './summarizer.js';
import { pref, setPref } from './prefs.js';
import { buildGrounding, presentRelevantBeliefs, type LastSummary, isSalient } from './grounding.js';
import { SidecarSupervisor } from './sidecars.js';
import {
  BeliefStore, type Belief, type BeliefType, type LineageEdge, type OpKind, BELIEF_TYPES,
} from './memory/belief.js';
import { localEmbedder, localEmbedStatus } from './memory/local-embedder.js';
import { rankBeliefs, passiveSlice, renderBeliefSlice, type RankHints, type Ranked } from './memory/ranker.js';
import { admitTold, admitExtracted, parseExtraction, pruneBelowGate, IMPORTANCE_GATE, EXTRACT_SYSTEM } from './memory/admission.js';
import {
  scheduleErrand, errandOf, historyOf, clearErrand, makeDueNow, windowOpensAt, STALE_AFTER_MS,
  activeErrands,
  dueErrandsFor, completeErrand,
} from './memory/errands.js';
import { errandJudgePrompt, parseErrandJudgment } from './memory/errand-judge.js';
import { parseClock, msUntilNext } from '../../tasks/_harness/clock.js';
import type { DueErrand } from './memory/errand-runner.js';
import { MemoryMaintenance } from './memory/maintenance.js';
import { apply as applyCuratorPlan, type CuratorPlan } from './memory/curator.js';
import { startGateWatcher, type RaisedThought } from './attention/gate-watcher.js';
import { startAutoSummarizer } from './auto-summarizer.js';
import { summarySchedule, setSummarySchedule } from './auto-summarizer.js';
import { selfCompressAndTrim, recordsSince, spanSummariesSince,
  recordsInWindow, spanSummariesInWindow, listBotHistory, botHistory } from './retention.js';
import { DEFAULT_GATE_CONFIG, type GateConfig, type GateOutcome } from './attention/gate.js';
import { orbitDb } from '../../core/db.js';
import { setVisionExtra, getVisionExtra, visionBase } from './vision-instruction.js';
import { visionEngineStatus, setVisionEngine } from './processors/vision-snapshot.js';
import {
  CAPABILITIES, resolveProvider, providerReady, unmetRequirements, needsProcess, providerSidecar,
} from './capabilities.js';
import { sttEngineStatus, setSttEngine } from './sidecars.js';
import { Gallery } from './face/gallery.js';
import { describeFace, describeAllFaces, type DetectedFace } from './face/recognizer.js';

/** Where a belief's evidence image lives (memory-v2 §3.5) — owned by the belief,
 *  deleted when it is purged, so it can't rot like a pointer into the obs
 *  turn-images or the 48h search shots would. */
export function beliefMediaDir(botId: string): string {
  return dataPath('memory-media', botId);
}

/** A base64 JPEG (the bot's on-device camera frame) → its face descriptor. */
async function describeBase64(b64: string): Promise<number[] | null> {
  try { return await describeFace(Buffer.from(b64, 'base64')); } catch { return null; }
}
/** All faces in a base64 JPEG, left-to-right. Empty on decode/parse failure. */
async function describeAllBase64(b64: string): Promise<DetectedFace[]> {
  try { return await describeAllFaces(Buffer.from(b64, 'base64')); } catch { return []; }
}
/** A horizontal position word from a normalized x (0=left … 1=right). */
function sideOf(cx: number): 'left' | 'center' | 'right' {
  return cx < 0.4 ? 'left' : cx > 0.6 ? 'right' : 'center';
}
/** The MLX sidecars (the only out-of-process perception pieces). Same URLs +
 *  defaults the processors use (vision-snapshot.ts / speech-watch.ts). */
const SIDECARS = [
  { name: 'vision', kind: 'qwen2.5-VL temporal', modelField: 'temporal_model',
    url: process.env.TEMPORAL_SIDECAR_URL ?? 'http://127.0.0.1:8080' },
  { name: 'speech', kind: 'whisper small.en', modelField: 'stt_model',
    url: process.env.PERCEPTION_SIDECAR_URL ?? 'http://127.0.0.1:8078' },
  // observe-only addressed classifier (docs/findings/should-respond-gate) — scores
  // payload.addressed on speech records; not a gate.
  { name: 'addressed', kind: 'Qwen3-0.6B + linear head', modelField: 'base_model',
    url: process.env.ADDRESSED_SIDECAR_URL ?? 'http://127.0.0.1:8081' },
] as const;

export interface SidecarHealth {
  name: string; kind: string; url: string; up: boolean;
  model?: string | null; latencyMs?: number; error?: string;
}

/** Ping each sidecar's GET /health with a short timeout; never throws. */
async function pingSidecars(): Promise<SidecarHealth[]> {
  return Promise.all(SIDECARS.map(async (s): Promise<SidecarHealth> => {
    const t0 = Date.now();
    try {
      const r = await fetch(`${s.url}/health`, { signal: AbortSignal.timeout(1500) });
      const latencyMs = Date.now() - t0;
      if (!r.ok) return { name: s.name, kind: s.kind, url: s.url, up: false, latencyMs, error: `HTTP ${r.status}` };
      const body = (await r.json()) as Record<string, unknown>;
      const model = (body[s.modelField] as string | undefined) ?? null;
      // the chip label is the LIVE model when the sidecar reports one — the
      // static `kind` is only a fallback (it lied "whisper" while parakeet ran).
      const kind = model ? model.replace(/^.*\//, '') : s.kind;
      return { name: s.name, kind, url: s.url, up: true, model, latencyMs };
    } catch (err) {
      return { name: s.name, kind: s.kind, url: s.url, up: false,
        error: err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
    }
  }));
}

/** The bot most of these records belong to (the store mixes bots; a summarize
 *  window is normally one bot's). Empty string if there are none. */
function dominantBot(recs: { botId: string }[]): string {
  const tally = new Map<string, number>();
  for (const r of recs) if (r.botId) tally.set(r.botId, (tally.get(r.botId) ?? 0) + 1);
  let best = '', n = 0;
  for (const [d, c] of tally) if (c > n) { best = d; n = c; }
  return best;
}

/** Named people in the LATEST identity record of a bot's recent records — used to
 *  bias the grounding memory slice toward beliefs about who's actually here. Only
 *  RECOGNISED names (not 'unknown'/null); empty if no identity yet. */
function presentNamesFromRecent(recent: SnapshotRecord[]): string[] {
  const id = [...recent].reverse().find((r) => r.source.kind === 'identity');
  const faces = (id?.payload.faces as Array<{ name: string | null }> | undefined) ?? [];
  return faces.map((f) => f.name).filter((n): n is string => !!n);
}
import { makeResult, type PerceptionResult } from './result.js';
import { classifyDistance, TENTATIVE_THRESHOLD } from './face/gallery.js';
import { VoiceIdService } from './voice/service.js';
import { dataPath } from '../../core/data-dir.js';

// Gallery persists next to the server's data (alongside the db). One file.
const GALLERY_PATH = fileURLToPath(new URL('../../../data/face-gallery.json', import.meta.url));
// Voice twin of the face gallery — same data root, one file.
const VOICE_GALLERY_PATH = fileURLToPath(new URL('../../../data/voice-gallery.json', import.meta.url));
// Enrolled samples' audio clips — permanent (deleted only with their sample).
const VOICE_CLIPS_DIR = fileURLToPath(new URL('../../../data/voice-clips', import.meta.url));

// recollect_face frame sampling: how many of the grabber's latest frames to try
// before declaring "no one", and the gap between tries (so we sample DIFFERENT live
// frames). Tolerates a single blurred/dropped/blink frame. Tune via env.
const RECOGNIZE_FRAME_TRIES = Number(process.env.RECOGNIZE_FRAME_TRIES ?? 3);
const RECOGNIZE_FRAME_GAP_MS = Number(process.env.RECOGNIZE_FRAME_GAP_MS ?? 120);

// force_get_current consensus: how many fresh vision captures to take for an on-demand
// "what do you see now?". The small VLM is capable but inconsistent frame-to-frame, so
// several reads let the Gemini summarizer reconcile to the majority. 3 ≈ a few seconds
// (captures serialize on the single MLX sidecar). Tune via env.
const FORCE_GET_CAPTURES = Number(process.env.FORCE_GET_CAPTURES ?? 3);

/** One recognized (or unrecognized) face, as the brain's tools consume it. */
export interface RecognizedPerson {
  name: string | null;
  tentative: string | null;
  confidence: number;
  side: 'left' | 'center' | 'right';
  /** normalized bounding box 0..1 (x,y = top-left; w,h = size) — for control loops
   *  (faceFollow) that need WHERE precisely, not just the coarse `side`. */
  box: { x: number; y: number; w: number; h: number };
}
export interface RecognizeOut {
  name: string | null;
  tentative: string | null;
  confidence: number;
  noFace: boolean;
  people: RecognizedPerson[];
  /** the exact frame (base64 JPEG) recognition RAN on — so a follow-up "take a photo of
   *  them" sends the frame the verdict was formed in, not a fresh (possibly-changed) view
   *  (frame-provenance audit, 2026-07-21). Absent when recognition used no frame (voice-only). */
  frameB64?: string;
}

/**
 * In-process face API for the server brain's tools (remember/recollect/
 * confirm/forget_face) — the same operations the WS request/result flow
 * serves, minus the round-trip. Photo-first (the turn-request's attached
 * camera JPEG); falls back to the bot's live SFU frame via `streamId`.
 */
export interface FaceToolsApi {
  enroll(opts: { name: string; photo?: string; streamId?: string }): Promise<{ ok: boolean; reason?: string }>;
  recognize(opts: { photo?: string; streamId?: string }): Promise<RecognizeOut>;
  confirm(opts: { name: string; photo?: string; streamId?: string }): Promise<{ ok: boolean }>;
  forget(opts: { name: string; streamId?: string }): Promise<{ ok: boolean }>;
  /** The latest decoded frame of a live SFU stream as base64 JPEG — the
   *  brain's vision source when the phone didn't attach a photo (the video
   *  is already flowing; vision turns need no extra upload). */
  frame(streamId: string): string | undefined;
  /** frame(), but only one decoded at/after `minTs` — visual-search judges
   *  post-settle frames only, never a mid-move smear. */
  frameSince(streamId: string, minTs: number): string | undefined;
  /** The frame the camera was showing AT `tMs` (station-clock epoch) as base64 JPEG —
   *  the "look back to a moment" source for time-parameterized capture. undefined if
   *  `t` predates the retained window. */
  frameAt(streamId: string, tMs: number): string | undefined;
  /** Is this name enrolled in the gallery (case-insensitive)? — the gallery pre-check
   *  used by visual_search: "do I actually know this person before I go looking?". */
  knowsPerson(name: string): boolean;
  /** Canonical display names of everyone enrolled — so find_person can say who it CAN find. */
  knownNames(): string[];
}

const faceToolsRef: { current?: FaceToolsApi } = {};
/** The live FaceToolsApi (set when the perception module inits). */
export function getFaceTools(): FaceToolsApi | undefined {
  return faceToolsRef.current;
}

/**
 * Perception GROUNDING for the brain (docs/perception-to-brain.md Decision 3.1):
 * the per-turn context block — the last summary (stamped with staleness) plus the
 * raw stream since it. Pulled synchronously when a turn is built (no Gemini on the
 * turn's critical path); the brain injects the returned string into the prompt.
 * Returns undefined when nothing has been perceived yet (a cold bot).
 */
export interface PerceptionGroundingApi {
  /**
   * The grounding block for `botId` right now, or undefined if there's nothing.
   *
   * ASYNC as of memory-v2: the passive belief slice embeds `query` (the turn's
   * trigger utterance) so it can surface what's RELEVANT to what was just said,
   * not merely what was written most recently. The embed is capped at ~300ms and
   * falls back to a query-less ranking, so a turn is never blocked on it; the
   * episodic half of the block is still assembled synchronously in-process.
   *
   * `coherent` (coherence-layer.md step 1): salient-events-only tail — the
   * self-thought variant. Conversations omit it and get the full raw tail.
   */
  forBot(botId: string, opts?: { coherent?: boolean; query?: string }): Promise<string | undefined>;
  /**
   * FORCE a fresh summary of the live moment NOW (docs/perception-to-brain.md 3.2
   * `force_get_current`): flush the in-flight tail (open utterance + a one-shot
   * vision capture), summarize the just-closed window, cache it as the bot's last
   * summary (so grounding goes live), and return the summary text. Costs a Gemini
   * call + a vision capture — deliberate, agent-invoked, NOT per-turn. `streamId`
   * is the bot's live camera stream (for the vision flush); omit if none.
   */
  forceCurrent(botId: string, streamId?: string, windowMs?: number): Promise<{ summary: string; error?: string; window: { from: string; to: string } }>;
}

const groundingRef: { current?: PerceptionGroundingApi } = {};

/** FEEDBACK LOOP (coherence-layer.md §4): the brain reports an unprompted SPOKEN
 *  remark; a minute later we pair it with the salient perception that followed and
 *  add the pair as a 'summary'-kind ring record (source.id 'feedback-pair') — curator
 *  evidence that a remark landed well, oddly, or into a void. */
const selfRemarkRef: { current?: (botId: string, text: string) => void } = {};

/** BOREDOM-ON-COHERENCE pulse (coherence-layer.md step 5): epoch ms of the last
 *  SALIENT record for a bot, or null when perception is cold/unwired. */
const salientPulseRef: { current?: (botId: string) => number | null } = {};
export function lastSalientAt(botId: string): number | null {
  return salientPulseRef.current?.(botId) ?? null;
}
export function noteSelfRemark(botId: string, text: string): void {
  selfRemarkRef.current?.(botId, text);
}
/** The durable PERCEPTION SPAN since a checkpoint (§7c) — the "everything I've perceived since
 *  I last introspected" feed the ego reads. ONE stream, TWO fidelities: for the OLDER part of
 *  the span (where raw was trimmed) it reads the stream's own **span-summaries** (perception
 *  compressed its tail); for the RECENT part it reads RAW (the enriched truth), stitched into a
 *  clean transcript. Consumption is the constraint, not storage — so raw is capped by
 *  `maxRecords` (the most recent N; §7c "read raw up to a budget"). Chronological: summaries of
 *  the older gap first, then the recent raw. Returns '' only if the span has neither. */
/** MEMORY-ARM DEDUP: the audio enricher writes the authoritative speech records; parakeet also
 *  writes a live-only record for the SAME utterance (for the addressed-latch/console). The memory
 *  arm must NOT summarize both — drop each `liveOnly` speech record whose span overlaps an ENRICHED
 *  speech record (the enriched one is the truth). Non-speech + un-superseded records pass through. */
export function dropSupersededSpeech(records: SnapshotRecord[]): SnapshotRecord[] {
  // ENRICHED speech = a one-per-call 'enriched' record that CONTAINS real in-room speech (the
  // hasSpeech roll-up; a pure media/sound call doesn't supersede a spoken utterance). Only those
  // override a live-only parakeet 'speech' record whose span the enriched clip window covers.
  const enriched = records.filter((r) => r.source.kind === 'enriched'
    && (r.payload as { hasSpeech?: boolean }).hasSpeech === true);
  if (!enriched.length) return records; // no enricher speech → nothing supersedes parakeet
  const overlaps = (a: SnapshotRecord, b: SnapshotRecord) =>
    a.interval.from <= b.interval.to && b.interval.from <= a.interval.to;
  return records.filter((r) => {
    if (r.source.kind !== 'speech' || !(r.payload as { liveOnly?: boolean }).liveOnly) return true;
    return !enriched.some((e) => overlaps(e, r)); // drop a live-only utterance the enricher covered
  });
}

export function perceptionSince(botId: string, sinceIso: string, maxRecords = 300): string {
  const raw = dropSupersededSpeech(recordsSince(botId, sinceIso).filter((r) => r.source.kind !== 'summary'));
  const capped = raw.slice(-maxRecords); // most-recent N raw (the consumption budget)
  const parts: string[] = [];
  // OLDER fidelity: span-summaries whose span starts at/after the checkpoint. If raw was capped,
  // the span-summaries covering the trimmed-off older gap are exactly what fills it.
  const summaries = spanSummariesSince(botId, sinceIso);
  if (summaries.length) {
    const digest = summaries.map((s) => {
      const from = (s.interval.from.slice(11, 16)); const to = s.interval.to.slice(11, 16);
      return `[earlier, ${from}–${to}] ${s.payload.text}`;
    }).join('\n');
    parts.push(`EARLIER (compressed — raw no longer retained):\n${digest}`);
  } else if (raw.length > capped.length) {
    parts.push(`(earlier ${raw.length - capped.length} perceptions omitted for length)`);
  }
  // RECENT fidelity: the raw span — with OFFLINE gaps labelled. A stretch with NO records is
  // DOWNTIME (the station was off — nothing was written), NOT an empty room (an idle-but-running
  // bot still emits records, even sparse ones). The self must read a gap as its own downtime, not
  // the world emptying — else a restart looks like abandonment.
  if (capped.length) parts.push(stitchWithGaps(capped));
  return parts.join('\n\n');
}

/** The RECONCILED perception feed for the ego (the fix for the "my eyes are broken" spiral). The
 *  ego must NOT reason over raw sensor lines — a small vision model that hallucinates objects, an
 *  identity detector that flickers "no one" mid-presence, and overheard (not addressed) speech all
 *  CONTRADICT each other, and a faithful reasoner reads that as "my senses are defective" rather
 *  than "my senses are noisy". Quality-control belongs in the SUMMARIZER (one place, no buck-
 *  passing — user decision 2026-07-10): so the ego reads the summarizer's reconciled output, never
 *  raw. Assembles: span-summaries (older, already reconciled) + the rolling summary (recent
 *  reconciled "now") + an ON-DEMAND summary of the un-summarized tail (same summarizer). Async
 *  (the tail summary is a Gemini call); introspection is already an LLM call at ≤hourly cadence, so
 *  the extra call is cheap. Falls back to `perceptionSince` (raw) only if summarization is
 *  unavailable, so a fresh bot / no-Gemini still works. */
export async function reconciledPerceptionSince(
  botId: string, sinceIso: string, rollingSummary?: { text: string; toIso?: string },
): Promise<string> {
  const parts: string[] = [];
  // OLDER: reconciled span-summaries since the checkpoint.
  const summaries = spanSummariesSince(botId, sinceIso);
  if (summaries.length) {
    const digest = summaries.map((s) => `[earlier, ${s.interval.from.slice(11, 16)}–${s.interval.to.slice(11, 16)}] ${s.payload.text}`).join('\n');
    parts.push(`EARLIER (your reconciled memory of older spans):\n${digest}`);
  }
  // RECENT: the rolling summary (the summarizer's reconciled "what's going on now").
  const rollTo = rollingSummary?.toIso;
  if (rollingSummary?.text) parts.push(`RECENTLY (your reconciled read of the current stretch):\n${rollingSummary.text}`);
  // TAIL: records newer than the rolling summary's window — summarize on demand so the ego never
  // sees raw. Boundary = max(checkpoint, rolling.to); if there's a meaningful tail, reconcile it.
  const tailSinceIso = rollTo && rollTo > sinceIso ? rollTo : sinceIso;
  const tail = dropSupersededSpeech(recordsSince(botId, tailSinceIso).filter((r) => r.source.kind !== 'summary')).slice(-120);
  if (tail.length >= 2) {
    try {
      const r = await summarize(tail, { windowFromIso: tailSinceIso });
      if (r.summary && !/^\(/.test(r.summary.trim())) parts.push(`JUST NOW (reconciled from the latest, still-uncompressed moments):\n${r.summary.trim()}`);
    } catch { /* tail reconcile best-effort — a summarizer failure just omits the freshest sliver */ }
  }
  // Fallback: if nothing reconciled was available at all (fresh bot / no Gemini), give raw so the
  // ego isn't blind — better a noisy read than none, and a fresh bot has little to misread yet.
  if (!parts.length) return perceptionSince(botId, sinceIso);
  return parts.join('\n\n');
}

/** Stitch the raw records, but insert an explicit DOWNTIME marker wherever there's a no-record gap
 *  longer than OFFLINE_GAP_MS between consecutive records. "No records at all" is the offline
 *  signal (records-that-say-"no one" are a real empty room and pass through untouched). */
const OFFLINE_GAP_MS = Number(process.env.PERCEPTION_OFFLINE_GAP_MS ?? 20 * 60_000); // > 20 min silence = downtime
function stitchWithGaps(records: SnapshotRecord[]): string {
  if (records.length < 2) return stitch(records);
  const out: string[] = [];
  for (let i = 0; i < records.length; i++) {
    if (i > 0) {
      const prevEnd = Date.parse(records[i - 1]!.interval.to || records[i - 1]!.interval.from);
      const thisStart = Date.parse(records[i]!.interval.from);
      const gapMs = thisStart - prevEnd;
      if (gapMs > OFFLINE_GAP_MS) {
        const h = Math.floor(gapMs / 3600_000), m = Math.round((gapMs % 3600_000) / 60_000);
        const dur = h ? `${h}h${m ? ` ${m}m` : ''}` : `${m}m`;
        out.push(`[⚠ offline ~${dur} — no perception recorded here; this was DOWNTIME (you were off), not an empty room]`);
      }
    }
    out.push(stitch([records[i]!]));
  }
  return out.join('\n');
}
/** The span-digest prompt (§7c self-compression, quality path). This runs at TRIM time over a
 *  whole aged-out span (hours), and its job is different from the ~60 s "what's going on right
 *  now" situational brief: it produces the DURABLE MEMORY of a past stretch of the bot's life —
 *  what a self would want to still know after the raw is gone. So it keeps the throughline, the
 *  people, the notable events and changes, and the emotional arc; compresses steady-state; and
 *  stays faithful (it must not invent — thin/absent perception should read as a quiet, empty
 *  stretch, not a fabricated scene). Text-in/text-out over the already-stitched transcript. */
const SPAN_DIGEST_SYSTEM = [
  'You are a personal robot compressing your own memory of a PAST stretch of time (the raw',
  'perception for it is about to be discarded — this digest is all you will keep of it).',
  'From the time-stamped perception transcript below, write a compact, faithful memory of what',
  'happened over this span — the kind of thing you would want to still remember later.',
  '',
  'Keep: the throughline (what the span was mostly about), who was present (name them when',
  'IDENTITY/diarization support it), notable events and CHANGES (someone arriving/leaving, a',
  'request, a conflict, a resolution), and the emotional arc if one is legible. Compress',
  'steady-state and repetition to a phrase. Drop noise, flicker, and low-confidence junk.',
  '',
  'Be faithful above all — this becomes memory, so a fabrication here is a false memory. Do NOT',
  'invent presence or events from thin/ambiguous perception; if the span was mostly empty or',
  'quiet, say so plainly ("a long quiet stretch, no one around") rather than inventing a scene.',
  'A single VISION line is a guess, not fact. Write a few plain sentences, past tense, no preamble.',
].join('\n');

/** Compress one aged-out span into a durable memory digest (injected into selfCompressAndTrim). Stitches
 *  the raw records into a transcript, then runs the span-digest prompt. Returns '' on failure so
 *  retention keeps the raw for a retry (never silent loss). */
async function trimSpanDigest(records: SnapshotRecord[]): Promise<string> {
  try {
    if (!records.length) return '';
    const botId = records[0]!.botId;
    const transcript = stitch(records);
    const text = await geminiText(
      `${SPAN_DIGEST_SYSTEM}\n\n=== PERCEPTION TIMELINE (span) ===\n${transcript}\n\n=== MEMORY ===`,
      botId, 'span-digest',
    );
    return (text || '').trim();
  } catch { return ''; }
}


/** The live PerceptionGroundingApi (set when the perception module inits). */
export function getPerceptionGrounding(): PerceptionGroundingApi | undefined {
  return groundingRef.current;
}

/**
 * The MEMORY facade for the brain (docs/perception-to-brain.md Decision 4 + the
 * 3.2 pull tools) — the bot's unified, evolving, per-bot memory, exposed the
 * way an LLM agent reaches for it: discover (subjects/recent), recall (structured
 * AND/OR semantic), inspect (lineage), and mutate (remember/update/forget). Wraps
 * MemoryStore so the brain never touches sqlite directly (same facade pattern as
 * FaceToolsApi). A `memoryHit` carries the lineage inline for inspect.
 */
export interface MemoryApi {
  /** RANKED recall (memory-v2 §5.1): hints boost, they never filter — so a
   *  wrong `type` guess reorders the answer instead of emptying it. */
  recall(botId: string, query?: string, hints?: RankHints, limit?: number): Promise<Array<Ranked<Belief>>>;
  inspect(botId: string, id: string): { belief: Belief; lineage: LineageEdge[] } | undefined;
  remember(t: { botId: string; type?: BeliefType; subject?: string; claim: string; mediaRef?: string; actor: string }):
    { action: string; id?: string; reason?: string };
  update(botId: string, id: string, patch: { claim?: string; subject?: string; importance?: number }, actor: string): string | null;
  forget(botId: string, id: string, actor: string): boolean;
  /** Model-facing `[8-char]` handle → live id, following revisions/merges forward. */
  resolveId(botId: string, handle: string): string | undefined;
  subjects(botId: string): string[];
  recent(botId: string, limit?: number): Belief[];
  count(botId: string): number;
  /** Absolute path of a belief's evidence image (§3.5). */
  mediaPath(botId: string, basename: string): string;
  /** Set a light-weight errand — a reminder the bot raises at a quiet moment
   *  once its (coarse) window opens. errands.ts explains why this is not a task. */
  setErrand(r: { botId: string; claim: string; subject?: string; window?: string; minutes?: number; repeat?: 'daily' | 'weekly' | null; actor: string }):
    { id: string; dueAt: number; updated: boolean };
  /**
   * Did this exchange contain a request to do something later? A cheap model
   * decides (memory/errand-judge.ts) and code records the result — so an errand
   * lands whether or not the conversing model remembered to call the tool.
   * Runs AFTER the turn: null when there was no errand in it.
   */
  errandFromTurn(botId: string, utterance: string, reply: string, existingId?: string):
    Promise<{ id: string; dueAt: number; updated: boolean; claim: string } | null>;
  /** Errands whose time has come — one indexed read, called on a short timer by
   *  the errand runner (errand-runner.ts). */
  dueErrands(botId: string, now?: number): DueErrand[];
  /** A one-shot retires, a repeating one advances to its next window. */
  deliverErrand(botId: string, id: string): 'advanced' | 'retired' | 'gone';
  /** Everything still pending, so the bot can answer "what am I meant to do?"
   *  and find the one it is being asked to drop. */
  listErrands(botId: string): Array<{ id: string; claim: string; window: string; repeat: string | null }>;
  /** "Stop reminding me about that" — a HARD delete (row, occurrences, lineage,
   *  op history), because a cancelled errand must leave nothing that resurfaces. */
  cancelErrand(botId: string, id: string): boolean;
}

const memoryRef: { current?: MemoryApi } = {};
/** The live MemoryApi (set when the perception module inits). */
export function getMemoryApi(): MemoryApi | undefined {
  return memoryRef.current;
}
/** The live BeliefStore (the console's memory inspector REST routes). */
const beliefStoreRef: { current?: BeliefStore } = {};
export function getBeliefStore(): BeliefStore | undefined {
  return beliefStoreRef.current;
}

/** Set by the perception module at init; called by the CONDUCTOR's
 *  `consolidation` behaviour (memory-v2 §4.10) — heavy memory upkeep runs only
 *  in the idle windows the conductor already governs for this bot. */
export let setConsolidationAllowed: (botId: string, on: boolean) => void = () => {};
/** One maintenance tick for a bot (`force` = the console's Run-now). */
export let runMemoryMaintenance: (botId: string, force?: boolean) => Promise<unknown> = async () => undefined;
/** One curator pass; `dry` returns the plan without applying it. */
export let runMemoryCurator: (botId: string, dry: boolean) => Promise<unknown> = async () => undefined;

/** RUNTIME state of the AUDIO ENRICHER (Gemini) — flippable live from the Perception Studio
 *  (GET/POST /api/perception/enricher). The enricher is ALWAYS ON (it's
 *  the sole authoritative audio path now), so `enabled` is retained only for API back-compat;
 *  `model` is the live-selectable Gemini model the enricher runs. Seeded from
 *  PERCEPTION_ENRICH_MODEL.
 *  TRIGGER PATHS (which audio starts an enrich call): `speech` = Path A, parakeet speech endpoint
 *  (real in-room speech); `nonSpeech` = Path B, acoustic/ambient event. Default speech ON /
 *  nonSpeech OFF — only real speech reaches Gemini; ambient sound is ignored (no value + costs a
 *  call). A disabled path never arms, so no clip of that kind is produced. Pushed live to every
 *  detector via `applyEnrichPaths()`. */
// Prefs-backed, like the vision/STT/summary choices: this was the last live-settable
// knob held in a bare module object, so every console change to the enricher's model or
// trigger paths was lost on the next restart — silently, with the console showing the
// value you picked right up until the process died.
const enricher_ = {
  enabled: true,
  model: pref('enricher.model', process.env.PERCEPTION_ENRICH_MODEL || 'gemini-2.5-flash-lite'),
  speech: pref('enricher.speech', !!process.env.PERCEPTION_ENRICH_MODEL),
  nonSpeech: pref('enricher.nonSpeech', false),
};

/** Per-Bot perception PROFILE (terminology.md: senses — STT + vision — are
 *  Brain stream-health and always run; ENRICHMENT — Gemini re-transcribe,
 *  auto-summary — is Bot policy). Default policy: bots with a voice surface
 *  run 'full'; listener-only bots (the rover) run 'senses'. Per-bot override:
 *  PERCEPTION_PROFILE_<BOT>=full|senses (bot name uppercased, - → _). */
let hasVoiceProbe: ((bot: string) => boolean) | undefined;
export function setVoiceProbe(probe: (bot: string) => boolean): void { hasVoiceProbe = probe; }
export function perceptionProfile(botId: string): 'full' | 'senses' {
  const env = process.env[`PERCEPTION_PROFILE_${botId.toUpperCase().replace(/-/g, '_')}`];
  if (env === 'full' || env === 'senses') return env;
  return hasVoiceProbe && !hasVoiceProbe(botId) ? 'senses' : 'full';
}
export function getEnricherState() { return { ...enricher_ }; }
/** The model the live enricher should use right now (console-selectable). */
export function currentEnrichModel(): string { return enricher_.model; }

/** The ONE way to change enricher config, so a write can never land in memory without
 *  also landing in prefs — three separate assignment sites is exactly how the old bare
 *  module object drifted out of sync with what the console displayed. */
export function setEnricherConfig(next: { model?: string; speech?: boolean; nonSpeech?: boolean }): void {
  if (typeof next.model === 'string' && next.model.trim()) {
    enricher_.model = next.model.trim();
    setPref('enricher.model', enricher_.model);
  }
  if (typeof next.speech === 'boolean') {
    enricher_.speech = next.speech;
    setPref('enricher.speech', next.speech);
  }
  if (typeof next.nonSpeech === 'boolean') {
    enricher_.nonSpeech = next.nonSpeech;
    setPref('enricher.nonSpeech', next.nonSpeech);
  }
}
/** Live detectors that want the enrich-path gates pushed to them. speech-watch registers each
 *  UtteranceDetector's `setEnrichPaths` here so a console toggle applies without a restart. */
const enrichPathSinks = new Map<(p: { speech: boolean; nonSpeech: boolean }) => void, string | undefined>();
function pathsFor(botId?: string): { speech: boolean; nonSpeech: boolean } {
  // a 'senses'-profile bot never arms the (paid) enricher, whatever the console toggles say.
  if (botId && perceptionProfile(botId) === 'senses') return { speech: false, nonSpeech: false };
  return { speech: enricher_.speech, nonSpeech: enricher_.nonSpeech };
}
export function registerEnrichPathSink(apply: (p: { speech: boolean; nonSpeech: boolean }) => void, botId?: string): () => void {
  apply(pathsFor(botId)); // seed the new detector with current state
  enrichPathSinks.set(apply, botId);
  return () => { enrichPathSinks.delete(apply); };
}
function applyEnrichPaths(): void {
  for (const [apply, botId] of enrichPathSinks) apply(pathsFor(botId));
}
/** Re-evaluate per-bot enrich gating NOW — call when the roster changes (a
 *  voice surface appearing/disappearing flips a bot's profile; the gate was
 *  otherwise frozen at detector attach time). Cheap: N sinks, no I/O. */
export function reapplyEnrichPaths(): void { applyEnrichPaths(); }

/** Bot-addressed OBSERVATIONS from the background audio interpreter — the brain
 *  registers a handler and DECIDES (wake fallback for the local STT mis-hearing the
 *  robot's name: Parakeet renders "orbit" as "alright"/"hey now", so the local wake
 *  matcher never sees it, but the online interpreter hears the name in the audio). */
export interface BgAddressedEvent { botId: string; directive: string; transcript: string; conf: number }
let bgAddressedHandler: ((e: BgAddressedEvent) => void) | undefined;
export function getBgAddressedApi() {
  return { onAddressed: (h: (e: BgAddressedEvent) => void) => { bgAddressedHandler = h; } };
}

/** The brain stamps its authoritative addressed-vs-overheard decision onto the speech snapshot
 *  (docs/TODO.md §3.0). Set when the perception module inits; the brain calls it from every branch
 *  of onAddressedFinal (ran-a-turn / wake → addressed=true; not-addressed → addressed=false). */
let markAddressedHandler: ((botId: string, endedAtMs: number, addressed: boolean | undefined, verdict?: string) => void) | undefined;
/** `verdict` = the conv outcome the utterance produced (wake+command / barge:confirmed /
 *  RAN-TURN / merge / queue:busy / skip:*) — shown as a badge on the Studio row so a
 *  speech record says what the conversation DID with it, not just that it was heard. */
export function markSpeechAddressed(botId: string, endedAtMs: number, addressed: boolean | undefined, verdict?: string): void {
  markAddressedHandler?.(botId, endedAtMs, addressed, verdict);
}

/** The brain calls this the moment it WAKES the robot from an enricher-addressed utterance, so the
 *  enricher record that triggered it gets stamped `wokeRobot: true` — visible on the row (🤖). The
 *  wake happens downstream of the record write, so this patches it after the fact (by matching the
 *  most recent enriched addressed record for the bot with this text). */
let markWokeHandler: ((botId: string, text: string) => void) | undefined;
export function markEnrichWoke(botId: string, text: string): void { markWokeHandler?.(botId, text); }

/**
 * The proactive ATTENTION GATE control surface (docs/perception-to-brain.md Phase 5).
 * The brain registers `onRaise` so a gate firing becomes a self-thought
 * (enqueueAutonomousTurn); the console toggles `enabled` + reads recent decisions.
 */
export interface GateApi {
  setEnabled(on: boolean): void;
  isEnabled(): boolean;
  /** the brain calls this once to receive raised thoughts. */
  onRaise(fn: (t: RaisedThought) => void): void;
  /** recent gate decisions (raises + why-not), newest first — for the console. */
  recentDecisions(limit?: number): Array<{ ts: number; botId: string; raised: boolean; detail: string }>;
}
const gateRef: { current?: GateApi } = {};
/** The live GateApi (set when the perception module inits). */
export function getGateApi(): GateApi | undefined {
  return gateRef.current;
}

/**
 * Final-transcript hook (A1.2, the always-on-mic shift). The server STT
 * (speech-watch) emits one final transcript per endpointed utterance; the brain
 * registers `onFinal` to receive each with its utterance window, so it can decide
 * — via the addressed latch — whether that utterance becomes an agent turn.
 * Mirrors GateApi.onRaise (a single consumer, set once at brain init).
 */
export interface FinalTranscript {
  botId: string;
  streamId: string;
  text: string;
  /** the utterance's VAD window (ms epoch) — drives the addressed correlation. */
  startedAt: number;
  endedAt: number;
  /** correlation id minted at segmentation (`<botId>:<audioStartMs>`) — threads
   *  this audio segment through snapshot → admit trace → turn trigger → obs. */
  utteranceId?: string;
  /** wall-clock the transcript committed (endedAt = the endpoint DECISION;
   *  the gap is the STT lag every downstream decision lived with). */
  sttFinalAt?: number;
  /** when the voice actually STOPPED (endedAt minus the trailing-silence run) —
   *  absent on flush/vad-close commits, where that run is unknowable. */
  speechEndAt?: number;
  /** Whisper's own confidence flag (a gasp/low-conf word is tagged, not dropped). */
  lowConfidence: boolean;
  /** graded confidence: 'good' | 'shaky' | 'garbage'. A 'garbage' addressed utterance
   *  (far-field mush / repetition-loop) should not become a confident agent turn. */
  confTier?: 'good' | 'shaky' | 'garbage';
  /** Voice fingerprint (hearing-identity): the best enrolled candidate for this
   *  utterance's voice + whether it cleared the match threshold. */
  voice?: { name: string; score?: number; match?: boolean };
}
/** A LIVE interim (partial) transcript — emitted mid-utterance for the bot caption
 *  UI. Cosmetic: the authoritative transcript is still the endpointed FinalTranscript.
 *  seq is monotonic per utterance (resets each utterance) so a stale arrival is dropped. */
export interface InterimTranscript {
  botId: string;
  streamId: string;
  text: string;
  startedAt: number;
  seq: number;
}
export interface TranscriptApi {
  /** the brain calls this once to receive final transcripts. */
  onFinal(fn: (t: FinalTranscript) => void): void;
  /** A1.2 echo-gate: the brain reports when the bot's OWN TTS is playing, so
   *  the STT processor drops audio then (no self-transcribe). Mirrors the brain's
   *  noteSpeech signal (the phone's speech-status frames). */
  setSpeaking(botId: string, speaking: boolean): void;
  /** the brain calls this once to receive LIVE interim (partial) transcripts to
   *  forward to the bot caption UI. Best-effort; decoupled from onFinal. */
  onInterim(fn: (t: InterimTranscript) => void): void;
  /** the brain calls this once to receive SPEECH-ONSET events (someone started
   *  talking — fired after ~240ms of sustained voice, long before the final).
   *  Drives the barge-in "polite pause": hold TTS while the bot is mid-reply. */
  onSpeechStart(fn: (e: { botId: string; at: number }) => void): void;
  /** the brain calls this once to receive BARGE-CONFIRM events: SUSTAIN_MS of
   *  cumulative loud audio inside one utterance, only ever after its onset —
   *  a real interruption, not a cough. The brain cuts the ducked reply on it. */
  onSpeechSustained(fn: (e: { botId: string; at: number; loudMs: number }) => void): void;
  /** the brain registers HOW to check "is bot X in a listening/followup turn" — the
   *  gate that decides whether interims are produced at all (bounds the GPU cost to
   *  active turns, not ambient speech). Until set, NO interims fire. */
  setListeningResolver(fn: (botId: string) => boolean): void;
}
const transcriptRef: { current?: TranscriptApi } = {};
/** The live TranscriptApi (set when the perception module inits). */
export function getTranscriptApi(): TranscriptApi | undefined {
  return transcriptRef.current;
}

/** Read-only access to the snapshot store for other modules (the capture/judging
 *  harness needs the snapshots produced during a recorded window). */
export interface SnapshotsApi {
  /** Snapshots whose interval overlaps [fromIso, toIso], optionally one bot. */
  inWindow(fromIso: string, toIso: string, botId?: string): SnapshotRecord[];
}
const snapshotsRef: { current?: SnapshotsApi } = {};
export function getSnapshotsApi(): SnapshotsApi | undefined {
  return snapshotsRef.current;
}

/** Retained-audio access for other modules — today the observability module, which
 *  cuts one WAV per turn out of the endpointer's ring so a turn has a base timeline
 *  to pin its events against (docs: the per-turn audio timeline).
 *
 *  Deliberately a PULL seam, not a push: perception has no idea what a "turn" is,
 *  and the window only becomes knowable once the turn has settled. Retention is
 *  bounded by the ring (PERCEPTION_TURN_RING_MS), so a caller that asks too late
 *  gets a truncated slice rather than nothing — see AudioSlice.truncated. */
export interface TurnAudioApi {
  slice(botId: string, fromMs: number, toMs: number): TurnAudioSlice | null;
}
const turnAudioRef: { current?: TurnAudioApi } = {};
export function getTurnAudioApi(): TurnAudioApi | undefined {
  return turnAudioRef.current;
}

/** The live per-bot `perceive` store (on-device MLKit face-track). Reachable by the
 *  faceFollow `face-track` capability (the fast face source — §7) and the console.
 *  Set when the perception module inits. */
const perceiveRef: { current?: PerceiveStore } = {};
export function getPerceiveStore(): PerceiveStore | undefined {
  return perceiveRef.current;
}


/** The camera-moving signal, set by main.ts from the MotionExecutor. Perception stays
 *  decoupled from bodylink (clean layering) — main wires the two together. Returns true
 *  if the bot's head panned within the settle window (self-motion, not world change). */
const cameraMovingRef: { current?: (botId: string) => boolean } = {};
export function setCameraMoving(fn: (botId: string) => boolean): void { cameraMovingRef.current = fn; }

/** The body-command AUDIT sink — main.ts hands this to the MotionExecutor so every servo
 *  command (accepted OR rejected) lands on the perception timeline as a 'bodymotion' record.
 *  Keyed by bot, camera-independent (see bodycmd-log.ts). The ref is filled in init(). */
const bodyCmdRef: { push?: (e: BodyCmdEntry) => void } = {};
export function bodyCmdSink(): (e: BodyCmdEntry) => void {
  return (e) => bodyCmdRef.push?.(e);
}

export function perceptionModule(getHub: () => PerceptionProcessingHub): StationModule {
  let state: PerceptionState;
  const snapshots = new SnapshotStore(); // WebRTC vision+speech snapshot records
  snapshotsRef.current = {
    inWindow: (fromIso, toIso, botId) =>
      snapshots.inWindow(fromIso, toIso).filter((r) => !botId || r.botId === botId),
  };
  // ADDRESSED-STAMP (docs/TODO.md §3.0 seam): the BRAIN owns the authoritative addressed-vs-
  // overheard decision (tap / wake / conversation-window latch). It calls this to stamp the
  // decision onto the SPEECH snapshot, so the summarizer, fact-extraction, and the ego can tell
  // "said TO the bot" from room chatter — instead of treating all speech identically (which made
  // the ego think overheard workout instructions were addressed to it). Finds the speech record by
  // its utterance end time (± a small tolerance) and patches payload.addressed. Best-effort.
  markAddressedHandler = (botId, endedAtMs, addressed, verdict) => {
    try {
      const to = isoIst(new Date(endedAtMs));
      const win = 4000; // ± tolerance: match the utterance whose end is near endedAtMs
      const from = new Date(endedAtMs - 60_000 + 5.5 * 3600_000).toISOString();
      const cands = snapshots.inWindow(from, isoIst(new Date(endedAtMs + win)))
        .filter((r) => r.botId === botId && r.source.kind === 'speech');
      // the record whose `to` (utterance end) is closest to endedAtMs
      let best: SnapshotRecord | undefined; let bestDist = win;
      for (const r of cands) {
        const d = Math.abs(Date.parse(r.interval.to) - Date.parse(to));
        if (d <= bestDist) { best = r; bestDist = d; }
      }
      if (best) snapshots.update(best, {
        ...(addressed !== undefined ? { addressed } : {}),
        ...(verdict ? { convVerdict: verdict } : {}),
      });
    } catch { /* best-effort — never break the turn path */ }
  };
  // WOKE THE ROBOT: stamp the enriched addressed record that triggered a wake (so the row shows 🤖).
  // The wake fires synchronously off the enricher result but AFTER the record is written, so we
  // patch the most recent enriched+addressed record for the bot whose text matches.
  markWokeHandler = (botId, text) => {
    try {
      const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
      const want = norm(text);
      const recent = snapshots.list().filter((r) => r.botId === botId && r.source.kind === 'enriched'
        && (r.payload as { addressedToRobot?: boolean }).addressedToRobot);
      // newest record whose ADDRESSED SEGMENT text matches the wake text (walk from the end). One
      // fused record carries N segments; match the addressed one, not the stitched roll-up.
      for (let i = recent.length - 1; i >= 0; i--) {
        const segs = (recent[i]!.payload as { segments?: Array<{ text?: string; addressedToRobot?: boolean }> }).segments ?? [];
        if (segs.some((s) => s.addressedToRobot && norm(String(s.text ?? '')) === want)) {
          snapshots.update(recent[i]!, { wokeRobot: true });
          break;
        }
      }
    } catch { /* best-effort */ }
  };
  const takes = new TakeStore();         // frozen snapshot bundles for A/B replay
  // LIVE per-bot face-track (the on-device MLKit `perceive` stream, §7) — latest-state,
  // NOT the heavy snapshot ring. The faceFollow `face-track` capability reads it.
  const perceive = new PerceiveStore();
  perceiveRef.current = perceive;
  // Latest produced summary PER BOT — the head of perception grounding (3.1). Set
  // on each successful /snapshots/summarize; read synchronously by the brain facade.
  // PERSISTED to .data (coherence-layer.md §6): the rolling picture is the coherence
  // engine's short-horizon state — a station restart used to amnesia-wipe the day
  // (grounding starts from it). Loaded at construction;
  // written on each set (summaries are ≥60 s apart, a write per set is nothing).
  const LAST_SUMMARY_FILE = dataPath('perception', 'last-summary.json');
  const lastSummary = new Map<string, LastSummary>();
  try {
    const raw = JSON.parse(readFileSync(LAST_SUMMARY_FILE, 'utf8')) as Record<string, LastSummary>;
    for (const [bot, v] of Object.entries(raw)) if (v?.text && v.window?.from) lastSummary.set(bot, v);
    if (lastSummary.size) console.log(`[perception] restored ${lastSummary.size} rolling summar${lastSummary.size === 1 ? 'y' : 'ies'} from disk`);
  } catch { /* first boot / no file — fine */ }
  const persistLastSummaries = () => {
    try {
      mkdirSync(dirname(LAST_SUMMARY_FILE), { recursive: true });
      writeFileSync(LAST_SUMMARY_FILE, JSON.stringify(Object.fromEntries(lastSummary), null, 2));
    } catch (err) { console.warn(`[perception] last-summary persist failed: ${String(err)}`); }
  };
  // The per-bot BELIEF store (memory-v2) — durable sqlite; vectors are stamped by
  // the maintenance backfill, never inline on a write. Backs the six memory tools,
  // the passive grounding slice, and the console.
  const beliefs = new BeliefStore(orbitDb());
  // The embedder: in-process MiniLM, no network, no key (memory-v2 §4.7).
  const embedder = localEmbedder();
  /** Per-bot flag set by the CONDUCTOR's `consolidation` behaviour: may the heavy
   *  half of maintenance (embed batches, the curator's LLM pass) run right now?
   *  The conductor owns WHEN; maintenance owns WHAT (memory-v2 §4.10). */
  const consolidationAllowed = new Map<string, boolean>();
  /** The last dry-run plan per bot — what `curate?dry=0` applies, so a human
   *  approves the decisions they actually saw. */
  const lastCuratorPlan = new Map<string, CuratorPlan>();
  /**
   * Embed a retrieval query under a hard time cap — used by the PULL path
   * (recall_memory) only. The model has already decided to search there, and a
   * tool call that takes ~600ms is unremarkable.
   *
   * The passive slice deliberately does NOT call this: Gemini embeddings
   * measured 580–745ms live (2026-08-09), which is a lot to put in front of
   * every reply, so the per-turn slice uses the ranker's LEXICAL tier instead
   * (ranker.ts). The cap is generous rather than tight because a cap that
   * always fires would make semantic recall silently dead — the exact failure
   * mode this rewrite exists to remove.
   */
  const QUERY_EMBED_CAP_MS = 2500;
  /** The per-TURN cap. Tight on purpose: the local embedder answers in ~9ms, so
   *  anything slower means the remote fallback is in play and the slice should
   *  fall back to lexical rather than delay a reply. */
  const PASSIVE_EMBED_CAP_MS = 120;
  const embedQueryCapped = async (query?: string, capMs = QUERY_EMBED_CAP_MS): Promise<Float32Array | null> => {
    const q = (query ?? '').trim();
    if (!q) return null;
    return Promise.race([
      embedder.embed(q).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), capMs).unref?.()),
    ]);
  };
  /**
   * Embed a JUST-WRITTEN belief in the background — fire-and-forget, never
   * awaited by the caller (memory-v2 §4.7: writes return the moment the row
   * lands, and no network call may sit between a person speaking and the bot
   * answering).
   *
   * Without this a new belief is only semantically searchable after the next
   * maintenance tick — up to 30 minutes, and only once the bot is idle. "Remember
   * my sister dances" followed a minute later by "what do you know about my
   * sister?" would find it lexically but not by meaning. This closes that window
   * to about a second while keeping the write itself synchronous.
   */
  const embedSoon = (botId: string, id: string | undefined): void => {
    if (!id) return;
    const b = beliefs.get(botId, id);
    if (!b || b.embedModel === embedder.model) return;
    void embedder.embed(`${b.subject ? `${b.subject}: ` : ''}${b.claim}`)
      .then((vec) => { if (vec) beliefs.applyEmbedding(botId, id, vec, embedder.model); })
      .catch(() => { /* the backfill retries it — never surfaces to the caller */ });
  };

  const maintenance = new MemoryMaintenance({
    store: beliefs, embedder,
    heavyAllowed: (botId) => consolidationAllowed.get(botId) ?? false,
    curate: (botId, prompt) => geminiText(prompt, botId, 'memory-curator'),
    deleteMedia: (botId, base) => { try { unlinkSync(`${beliefMediaDir(botId)}/${base}`); } catch { /* gone already */ } },
    log: (line) => console.log(line),
  });
  const sidecars = new SidecarSupervisor(); // start/stop the MLX sidecars from the console
  let bus: Bus;
  const gallery = new Gallery(GALLERY_PATH);
  const face = faceRecognitionProcessor(gallery);
  // VOICE FINGERPRINT (observe-only trial): per-utterance speaker embeddings from
  // the STT sidecar (--embed-model), matched against an enrolled voice gallery —
  // the audio twin of the face gallery above. Labels speech snapshots only; no
  // brain/addressed wiring yet. Kill: PERCEPTION_VOICE_ID=0.
  const voiceId = new VoiceIdService(VOICE_GALLERY_PATH, VOICE_CLIPS_DIR);
  // A1.2: the brain registers onFinal (via TranscriptApi) to receive each final
  // utterance; we hold the single handler and forward speech-watch's events to it.
  // It also reports `speaking` per bot (echo-gate) — speech-watch drops audio then.
  let finalHandler: ((t: FinalTranscript) => void) | undefined;
  // LIVE INTERIMS: the brain registers a handler (to forward partials to the bot UI)
  // and a listening-resolver (the gate — only produce interims during an active turn).
  let interimHandler: ((t: InterimTranscript) => void) | undefined;
  let listeningResolver: ((botId: string) => boolean) | undefined;
  let speechStartHandler: ((e: { botId: string; at: number }) => void) | undefined;
  let speechSustainedHandler: ((e: { botId: string; at: number; loudMs: number }) => void) | undefined;
  // Echo-gate: a bot is "speaking" while its TTS plays AND for a short tail after
  // (TTS reverb + AEC settle still leak into the mic just after speech-status off).
  // Map botId → epoch ms until which it counts as speaking.
  //
  // CRITICAL: the deadline is ALWAYS FINITE and self-healing. `speaking:true` does
  // NOT latch forever — it sets a bounded window that each subsequent frame extends.
  // If a `speaking:false` (or a long TTS's repeated keepalives) is ever lost, the
  // gate auto-recovers when the window lapses instead of stranding the station
  // permanently deaf (the stuck-mute bug). A real long reply re-sends speech-status
  // as it streams sentences, so the window keeps extending while TTS actually plays.
  const SPEAK_ON_WINDOW_MS = 6_000; // a single speech-status:true holds the mute this long…
  const SPEAK_TAIL_MS = 800;        // …and a speech-status:false leaves this much tail.
  const speakingUntil = new Map<string, number>();
  // ── TTS PLAYBACK SPANS (capture-time overlap, measurement only) ──────────────
  // `speakingUntil` answers "is the bot speaking RIGHT NOW" — the only question the
  // echo gates ask today, and the wrong one: a transcript lands ~1.5s after the audio
  // ends (ENDPOINT_MS 1300 + transcribe), by which time TTS has stopped and the gate
  // sees "not speaking". Measured over 254 replies: every one of the 41 utterances
  // that began during TTS but committed after it escaped `skip:self-echo` — 0 caught.
  //
  // These spans retain WHEN the bot's voice was actually in the room, so an utterance
  // can be judged by whether its AUDIO overlapped, not by when its transcript arrived.
  // Recorded on stt:final for now (no gate reads them yet) so the fix can be measured
  // against the same baseline before any behaviour changes.
  //
  // Self-healing like `speakingUntil`: an unclosed span (a lost speech-status:false)
  // resolves to the same finite deadline rather than latching open forever.
  type TtsSpan = { from: number; to: number | null; lastTrueAt: number };
  const TTS_SPANS_KEPT = 8; // a few replies back — utterances are judged within seconds
  const ttsSpans = new Map<string, TtsSpan[]>();
  const spanEnd = (s: TtsSpan) => s.to ?? s.lastTrueAt + SPEAK_ON_WINDOW_MS;
  /** Milliseconds of [from,to] that overlapped this bot's own TTS playback. */
  const ttsOverlapMs = (botId: string, from: number, to: number): number => {
    let ms = 0;
    for (const s of ttsSpans.get(botId) ?? []) {
      ms += Math.max(0, Math.min(to, spanEnd(s)) - Math.max(from, s.from));
    }
    return ms;
  };
  /** End of the LAST TTS playback that this utterance overlapped (0 = none) — lets a
   *  consumer compare against the utterance's last voiced frame, since echo cannot
   *  outlive the speaker that produced it. */
  const ttsEndFor = (botId: string, from: number, to: number): number => {
    let end = 0;
    for (const s of ttsSpans.get(botId) ?? []) {
      const e = spanEnd(s);
      if (Math.min(to, e) > Math.max(from, s.from)) end = Math.max(end, e);
    }
    return end;
  };
  transcriptRef.current = {
    onFinal: (fn) => { finalHandler = fn; },
    setSpeaking: (botId, on) => {
      const now = Date.now();
      speakingUntil.set(botId, now + (on ? SPEAK_ON_WINDOW_MS : SPEAK_TAIL_MS));
      const spans = ttsSpans.get(botId) ?? [];
      const last = spans[spans.length - 1];
      const open = last && last.to === null ? last : undefined;
      if (on) {
        // keepalives re-assert `true` every few seconds — extend the open span, don't
        // start a new one (edge detection, or every reply becomes N spans).
        if (open) open.lastTrueAt = now;
        else {
          spans.push({ from: now, to: null, lastTrueAt: now });
          if (spans.length > TTS_SPANS_KEPT) spans.shift();
        }
      } else if (open) {
        open.to = now + SPEAK_TAIL_MS; // include the AEC-settle tail: it still leaks
      }
      ttsSpans.set(botId, spans);
    },
    onInterim: (fn) => { interimHandler = fn; },
    onSpeechStart: (fn) => { speechStartHandler = fn; },
    onSpeechSustained: (fn) => { speechSustainedHandler = fn; },
    setListeningResolver: (fn) => { listeningResolver = fn; },
  };
  // AUDIO ENRICHER (production split, docs/findings/recall-reliability.md): each
  // VAD-gated utterance is async re-transcribed online (Gemini) to UPGRADE the
  // snapshot with a better, DIARIZED transcript for recall. The live addressed-turn
  // path stays local Whisper. This is a RUNTIME toggle (the Perception Studio
  // flips it live) rather than a fixed env var: PERCEPTION_ENRICH_MODEL only seeds
  // the model name + the initial enabled state, so existing setups behave as before
  // (env set → on at boot; env unset → off, but still flippable on at runtime).
  // Seed the enricher's live-selectable model from PERCEPTION_ENRICH_MODEL.
  // Env UNSET ⇒ both trigger paths seed OFF (no window ever arms, zero Gemini
  // calls) — the documented "env unset → off at boot, still flippable from the
  // console". Set the env to re-enable at boot. (2026-07-14: unset — the voice-
  // fingerprint stage replaces the enricher; parakeet records are the durable
  // truth via dropSupersededSpeech's no-enricher fallback.)
  // (model + trigger paths are seeded above from prefs-over-env; nothing to re-seed here.)
  // CONTEXT-AWARE: assemble the recent-discussion context for a bot (rolling summary
  // + who's present) so Gemini disambiguates names/topic/homophones. Cheap (a few
  // hundred chars; audio dominates the cost).
  const bgContext = (botId: string): string => {
    const parts: string[] = [];
    const sum = lastSummary.get(botId)?.text;
    if (sum) parts.push(`Recent: ${sum.slice(0, 600)}`);
    const names = [...new Set(
      snapshots.list().filter((r) => r.botId === botId && r.source.kind === 'identity')
        .slice(-8)
        .flatMap((r) => ((r.payload.faces as Array<{ name?: string | null }> | undefined) ?? [])
          .map((f) => f.name).filter((n): n is string => !!n)),
    )];
    if (names.length) parts.push(`People present: ${names.join(', ')}.`);
    return parts.join('\n');
  };
  // ── AUDIO ENRICHER (the merged audio path) ── the debounced vad-endpoint batch window →
  // ONE context-aware call that lands the authoritative diarized transcript (+ per-segment
  // acoustic read: source/kind/salience/addressed). This REPLACES the old two enricher calls
  // (speech-details patch + per-impulse sound). Always on; parakeet is live-only.
  const enrich = (pcm: Int16Array, rate: number, botId: string, context: import('./processors/audio-enricher.js').EnrichContext) =>
    enrichAudio(pcm, rate, enricher_.model, context, botId); // model is live-selectable from the console
  const enrichCtx = (botId: string): import('./processors/audio-enricher.js').EnrichContext => {
    const names = [...new Set(
      snapshots.list().filter((r) => r.botId === botId && r.source.kind === 'identity').slice(-8)
        .flatMap((r) => ((r.payload.faces as Array<{ name?: string | null }> | undefined) ?? [])
          .map((f) => f.name).filter((n): n is string => !!n)),
    )];
    return { recentTranscript: bgContext(botId) || undefined, present: names };
  };
  const stt = speechWatchProcessor(
    snapshots,
    (e) => finalHandler?.(e),
    (botId) => Date.now() < (speakingUntil.get(botId) ?? 0),
    // LIVE INTERIMS → brain → directed caption frame to the bot. Gated on the
    // brain's listening-resolver (only during an active listening/followup turn);
    // if the brain never registers one, interims never fire (resolver stays undefined).
    (e) => interimHandler?.(e),
    (botId) => listeningResolver?.(botId) ?? false,
    enrich,
    enrichCtx,
    // the enricher's addressed in-room segments → the brain's wake fallback.
    // enricher-addressed → brain, SYNCHRONOUS (no batching between detect and send); pass the
    // enricher's ACTUAL address confidence + directive (was hardcoded 0.7/empty — wasted signal).
    (e) => bgAddressedHandler?.({ botId: e.botId, directive: e.directive, transcript: e.text, conf: e.conf }),
    registerEnrichPathSink, // live speech / non-speech trigger gates → each detector
    voiceId, // 🎙→👤 voice fingerprint on finals (observe-only)
    // SPEECH ONSET → brain (barge-in duck): someone started talking —
    // if the bot is mid-reply the brain ducks its TTS while the confirm decides.
    (e) => speechStartHandler?.(e),
    // BARGE CONFIRM → brain: sustained loud voice proved a real interruption —
    // the brain cuts the ducked reply outright.
    (e) => speechSustainedHandler?.(e),
    // CAPTURE-TIME echo measurement (observe-only): did this utterance's AUDIO
    // overlap the bot's own TTS, and did the voice outlive the speaker?
    (botId, from, to) => ({ overlapMs: ttsOverlapMs(botId, from, to), ttsEnd: ttsEndFor(botId, from, to) }),
  ); // 🎙 speech (exposes flushAll + sliceTurnAudio)
  // Retained audio is reachable by turn-time window (observability's per-turn timeline).
  turnAudioRef.current = { slice: (botId, from, to) => stt.sliceTurnAudio(botId, from, to) };
  // 🤖 bodymotion — the robot's own body/gaze stream: one record per servo command (bot-keyed,
  // camera-independent). Fills the module ref so main.ts's MotionExecutor wiring pushes every
  // command here. (Consolidated: the old thin camera-ego processor is gone — "is the head moving
  // now?" is answered by MotionExecutor.recentlyMoved, which vision + identity read directly.)
  const bodyLog = bodyCmdLog(snapshots);
  bodyCmdRef.push = (e) => bodyLog.push(e);
  // Vision reuses the face processor's decoded frame (ONE ffmpeg per bot, not two). The
  // camera-moving signal comes from the MotionExecutor (set by main via setCameraMoving) —
  // its lastMotionAt/recentlyMoved is the real "my head just moved" signal (the single source
  // of truth for self-motion, now that the old moving/stationary bodymotion flag is gone).
  const vision = visionSnapshotProcessor(snapshots, (sid) => face.currentFrame(sid),
    (botId) => cameraMovingRef.current?.(botId) ?? false, // 👁 vision + self-motion tag
    gallery); // names the faces in a window so the describer can say WHO, not "the person"

  /** Publish a result directed to its bot + an undirected copy (state/console). */
  function fanResult(r: PerceptionResult): void {
    bus.publish({ topic: 'perception', kind: r.kind, payload: r, source: 'station', to: r.botId });
    bus.publish({ topic: 'perception', kind: r.kind, payload: r, source: 'station' });
  }

  return {
    name: 'perception',
    topic: 'perception',
    description: 'stream-processing results + per-bot world-state (presence, identity, …)',

    init(b: Bus) {
      bus = b;
      state = new PerceptionState(bus);
      const hub = getHub();
      // Always-on processors. More land here as phases progress (audio, …).
      // ONE WebRTC perception pipeline. The browser publishes mic+cam to the SFU;
      // these processors tap that stream. Vision = qwen (scene+action, one model,
      // latency-bound windows); speech = whisper utterances. Both emit shared-format
      // snapshot records (IST from/to/duration + source) into the SnapshotStore.
      hub.register(presenceProcessor());
      hub.register(face);
      // THREE snapshot streams, same format, kept separate (LLM merge later):
      hub.register(stt);    // 🎙 speech (whisper)
      hub.register(vision); // 👁 vision (qwen, no identity)
      hub.register(identitySnapshotProcessor(snapshots, // 👤 identity (face-api + boxes)
        (sid) => face.recognizeAllCurrent(sid),
        // ego-aware: don't drop people mid-move. Same bot-keyed self-motion signal vision uses
        // (motion.recentlyMoved via setCameraMoving) — the old bodymotion.current() flag is gone.
        (botId) => cameraMovingRef.current?.(botId) ?? false));

      // Summarize a bot's recent window and cache it as `lastSummary` (so grounding
      // goes live). Shared by force_get_current, the console, and the A1.5
      // auto-summarizer. `flush` (default true) force-ends the in-flight tail first.
      const summarizeWindowAndCache = async (
        botId: string, opts?: { streamId?: string; windowMs?: number; flush?: boolean; cache?: boolean; captures?: number },
      ): Promise<{ summary: string; error?: string; window: { from: string; to: string } }> => {
        // Anchor the window START before the (possibly multi-second) captures, so the
        // window is GUARANTEED to span every fresh read regardless of inference time.
        const startedAt = Date.now();
        if (opts?.flush !== false) {
          try { await stt.flushAll(); } catch { /* best-effort */ }
          if (opts?.streamId) {
            // CONSENSUS: the small vision model is capable but INCONSISTENT frame-to-frame
            // (a held mug read correctly on one frame, as "smartphone"/"ruler" on the next).
            // For an on-demand "what do you see now?", take a few fresh captures so the
            // summary window holds several independent reads — the Gemini summarizer then
            // reconciles them (majority wins) instead of trusting one possibly-bad frame.
            const n = Math.max(1, opts?.captures ?? 1);
            for (let i = 0; i < n; i++) {
              try { await vision.captureNow(opts.streamId); } catch { /* best-effort */ }
            }
          }
        }
        const toIso = isoIst(new Date());
        // window = max(requested window, the span we just spent capturing) so all the
        // fresh consensus reads are included even if inference ran long.
        const windowMs = Math.max(opts?.windowMs ?? 60_000, Date.now() - startedAt + 1_000);
        const fromIso = isoIst(new Date(Date.now() - windowMs));
        // exclude prior SUMMARY records: a summary must digest the streams, not itself.
        const recs = dropSupersededSpeech(snapshots.inWindowWithState(fromIso, toIso)
          .filter((r) => r.botId === botId && r.source.kind !== 'summary'));
        // KEYFRAMES as the tie-breaker: the small VLM (qwen-3B) is inconsistent and, on a
        // sparse window, a single wrong sentence ("a person on a pull-up bar" for straps on a
        // hook) becomes the headline with nothing to check it. Send the actual keyframes so
        // Gemini SEES the scene and can override the VLM's text. Default-on for the background
        // path; PERCEPTION_SUMMARY_KEYFRAMES=0 disables. maxKeyframes bounds the image cost.
        const wantKf = process.env.PERCEPTION_SUMMARY_KEYFRAMES !== '0';
        const keyframes = wantKf
          ? snapshots.keyframesInWindow(fromIso, toIso, Number(process.env.PERCEPTION_SUMMARY_MAX_KEYFRAMES ?? 4))
          : undefined;
        // WHAT IT ALREADY BELIEVES rides along, so the summarizer can say nothing
        // rather than say it again. Cheap: subject + claim only, newest first.
        const known = beliefs.list({ botId, limit: 80 })
          .map((b) => (b.subject ? `${b.subject}: ${b.claim}` : b.claim));
        const result = await summarize(recs, { windowFromIso: fromIso, keyframes, known });
        // Only update the BACKGROUND grounding (lastSummary) when this is a background-
        // scope summary. A tight "right now" read (force_get_current, ~6s window) must
        // NOT overwrite the 60s background sense — it's a momentary answer, not the
        // ongoing context — so it passes cache:false.
        // MEMORIES the summarizer noticed while writing the brief — no extra call,
        // it rides the one that was happening anyway. Only on the BACKGROUND pass
        // (cache !== false): a tight "right now" read is a momentary answer, not a
        // stretch worth mining. Best effort by design — admission still applies the
        // ordinary gates, and a miss costs nothing because the next window comes
        // round in a minute.
        if (!result.error && opts?.cache !== false) {
          const lineage: LineageEdge[] = recs.slice(-8).map((r) => ({
            sourceKind: 'snapshot', sourceId: `${r.source.kind}@${r.interval.from}`,
          }));
          let stored = 0;
          for (const m of result.memories ?? []) {
            try {
              const out = admitTold(beliefs, {
                botId, claim: m.claim, subject: m.subject,
                type: (BELIEF_TYPES as readonly string[]).includes(m.type ?? '') ? m.type as BeliefType : undefined,
                lineage,
              }, 'summarizer');
              if ('id' in out && out.id) { stored++; embedSoon(botId, out.id); }
            } catch { /* one bad memory must not cost the others */ }
          }
          // ALWAYS say what happened. Logging only when something was stored made
          // "the model saw nothing worth remembering", "everything was already
          // known" and "the reply was not JSON" all look identical: silence.
          const offered = result.memories?.length ?? 0;
          console.log(`[memory] ${botId}: summarizer offered ${offered}, stored ${stored}`
            + (result.replyUnparsed ? ' (reply was NOT JSON — brief recovered from raw text)' : '')
            + (offered > stored ? ' (rest already known / below the bar)' : ''));
        }
        if (result.summary && !result.error && opts?.cache !== false) {
          lastSummary.set(botId, {
            botId, text: result.summary,
            window: { from: fromIso, to: toIso }, computedAt: Date.now(),
          });
          persistLastSummaries();
          // The summary is also a RING RECORD (kind 'summary') — the coherence pulse.
          // Durable facts come from the trim pass (extractFactsFromSpan), not from these
          // pulses; the Studio shows them, and the summarize input above excludes them.
          snapshots.add(makeSnapshot({
            botId,
            source: { id: 'rolling-summary', kind: 'summary', device: 'station', host: 'station' },
            model: { name: 'gemini-summarizer', endpoint: 'in-process' },
            from: new Date(fromIso), to: new Date(toIso),
            // LINEAGE: the EXACT stitched input the summarizer digested (truncated) +
            // the record count — the Studio shows it collapsible per pulse, so how each
            // coherence layer line was built is inspectable, not inferred.
            payload: { text: result.summary, inputCount: recs.length, inputs: stitch(recs, fromIso).slice(0, 4_000) },
          }));
        }
        return { summary: result.summary, error: result.error, window: { from: fromIso, to: toIso } };
      };

      // Perception grounding facade for the brain (3.1): synchronously build the
      // per-turn context block for a bot — last summary (with staleness) + the raw
      // stream since it, from this bot's records. No network; the brain injects it.
      groundingRef.current = {
        async forBot(botId: string, opts?: { coherent?: boolean; query?: string }): Promise<string | undefined> {
          const now = Date.now();
          // this bot's recent records (the store mixes bots; records are tagged).
          const recent = dropSupersededSpeech(snapshots.list().filter((r) => r.botId === botId && r.source.kind !== 'summary'));
          const block = buildGrounding({
            last: lastSummary.get(botId) ?? null,
            recent,
            now,
            nowIso: isoIst(new Date(now)),
            coherent: opts?.coherent === true,
          });
          // PASSIVE long-term memory (memory-v2 §5.2): the beliefs most RELEVANT to
          // what was just said, so the agent knows what it knows without having to
          // call recall_memory. v1 took the 40 most-recently-WRITTEN rows and sorted
          // them by confidence — no relevance at all — which is how a told birthday
          // sat unseen behind six newer, more-confident scraps of chatter.
          //
          // The utterance is the query, matched LEXICALLY (ranker.ts): pure code,
          // no network, so this stays off the turn's critical path. Semantic
          // matching lives in the recall_memory tool, where waiting is fine.
          let memBlock = '';
          try {
            const present = presentNamesFromRecent(recent);   // names in the latest identity record
            const cand = presentRelevantBeliefs(beliefs.candidates(botId), present);
            // BOTH relevance signals: lexical always, plus the semantic vector
            // when the local embedder can produce one inside the cap. This is
            // affordable per-turn only because the embedder is in-process
            // (~9ms); with the remote one it degrades to lexical alone.
            const qv = await embedQueryCapped(opts?.query, PASSIVE_EMBED_CAP_MS);
            const top = passiveSlice(cand, opts?.query, now, qv);
            memBlock = renderBeliefSlice(top.map((r) => r.belief));
            if (top.length) beliefs.touchRecalled(botId, top.map((r) => r.belief.id));
          } catch (err) {
            console.warn(`[memory] ${botId}: passive slice failed (ignored): ${String(err)}`);
          }

          const out = [block, memBlock].filter(Boolean).join('\n\n');
          return out || undefined;
        },
        async forceCurrent(botId, streamId, windowMs) {
          // Flush the in-flight tail (so "right now" is captured), then summarize a TIGHT
          // window around it. captures:FORCE_GET_CAPTURES — take several fresh reads so the
          // summarizer reconciles the inconsistent small-model object-ID (majority wins).
          // cache:false — this momentary read must not overwrite the 60s background sense
          // (lastSummary). force_get_current is the deliberate, on-demand path; the A1.5
          // auto-summarizer caches via the same helper (single capture).
          return summarizeWindowAndCache(botId, {
            streamId, windowMs, flush: true, cache: false, captures: FORCE_GET_CAPTURES,
          });
        },
      };

      salientPulseRef.current = (botId: string) => {
        let latest: string | null = null;
        for (const r of snapshots.list()) {
          if (r.botId !== botId || r.source.kind === 'summary' || !isSalient(r)) continue;
          if (r.source.kind === 'bodymotion') continue; // the robot's own motion is not a world event
          if (!latest || r.interval.to > latest) latest = r.interval.to;
        }
        return latest ? new Date(latest).getTime() : null;
      };

      // FEEDBACK PAIRS: remark → wait one minute → pair with the salient reaction.
      const REACTION_WINDOW_MS = 60_000;
      selfRemarkRef.current = (botId: string, text: string) => {
        const saidAtIso = isoIst(new Date());
        const t = setTimeout(() => {
          try {
            const reactions = snapshots.list()
              .filter((r) => r.botId === botId && r.interval.from > saidAtIso && r.source.kind !== 'summary')
              .filter(isSalient)
              .slice(-4)
              .map((r) => `${r.source.kind}: ${(r.payload.text ?? '').toString().trim()}`)
              .filter((l) => l.length > 8);
            const reaction = reactions.length ? reactions.join(' · ') : 'no visible reaction';
            snapshots.add(makeSnapshot({
              botId,
              source: { id: 'feedback-pair', kind: 'summary', device: 'station', host: 'station' },
              model: { name: 'feedback-loop', endpoint: 'in-process' },
              from: new Date(Date.now() - REACTION_WINDOW_MS), to: new Date(),
              payload: { text: `orbit remarked unprompted: "${text}". Reaction in the following minute: ${reaction}.` },
            }));
            console.log(`[coherence] feedback pair recorded for ${botId} (${reactions.length} reaction records)`);
          } catch (err) { console.warn(`[coherence] feedback pair failed: ${String(err)}`); }
        }, REACTION_WINDOW_MS);
        t.unref?.();
      };

      // MEMORY facade (memory-v2 §5.3) — the brain's discover/recall/inspect/mutate
      // surface. Every entry is BOT-SCOPED (v1's id-only mutators let one bot
      // forget another's belief and report success), and recall goes through the
      // ranker, so a `type`/`subject` hint reorders instead of dead-ending.
      beliefStoreRef.current = beliefs;
      memoryRef.current = {
        async recall(botId, query, hints, limit) {
          const qv = await embedQueryCapped(query);
          const top = rankBeliefs(beliefs.candidates(botId), qv, hints ?? {}, Date.now(), limit ?? 12, query);
          if (top.length) beliefs.touchRecalled(botId, top.map((r) => r.belief.id));
          return top;
        },
        inspect(botId, id) {
          const b = beliefs.get(botId, id);
          return b ? { belief: b, lineage: beliefs.lineage(id) } : undefined;
        },
        remember: (t) => {
          const out = admitTold(beliefs, t, t.actor);
          embedSoon(t.botId, 'id' in out ? out.id : undefined);   // background, not awaited
          return out;
        },
        update: (botId, id, patch, actor) => {
          const newId = beliefs.revise(botId, id, patch, actor);
          embedSoon(botId, newId ?? undefined);
          return newId;
        },
        forget: (botId, id, actor) => beliefs.forget(botId, id, actor),
        resolveId: (botId, handle) => beliefs.resolveId(botId, handle),
        subjects: (botId) => beliefs.subjects(botId),
        recent: (botId, limit) => beliefs.list({ botId, limit }),
        count: (botId) => beliefs.count(botId),
        mediaPath: (botId, base) => `${beliefMediaDir(botId)}/${base}`,
        setErrand: (r) => {
          const out = scheduleErrand(beliefs, r, r.actor);
          embedSoon(r.botId, out.id);
          return out;
        },
        // The deterministic backstop (errands.ts readErrandRequest): the words
        // asked for a reminder, so one exists whether or not the model calls the
        // tool. Idempotent — if it does call, dedup merges them.
        dueErrands: (botId, now = Date.now()) => dueErrandsFor(beliefs, botId, now).map((b) => ({
          id: b.id, claim: b.claim, window: errandOf(b)!.window, ...historyOf(beliefs, botId, b.id),
        })),
        deliverErrand: (botId, id) => completeErrand(beliefs, botId, id),
        listErrands: (botId) => activeErrands(beliefs, botId).map((b) => ({
          id: b.id, claim: b.claim, window: errandOf(b)!.window, repeat: errandOf(b)!.repeat ?? null,
        })),
        cancelErrand: (botId, id) => clearErrand(beliefs, botId, id),
        errandFromTurn: async (botId, utterance, reply, existingId) => {
          if (!utterance.trim()) return null;
          const nowLocal = new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
          const raw = await geminiText(errandJudgePrompt(utterance, reply, nowLocal), botId, 'errand-judge',
            'gemini-2.5-flash-lite').catch(() => '');
          const j = parseErrandJudgment(raw);
          if (!j) return null;
          // MECHANICS from here: a clock time becomes a delay, and scheduling,
          // dedup and expiry are the store's job — the model only judged.
          let minutes = j.minutes;
          if (minutes == null && j.at) {
            const clock = parseClock(j.at);
            if (clock) minutes = Math.round(msUntilNext(clock, 'Asia/Kolkata') / 60_000);
          }
          // If the conversing model ALREADY wrote one this turn, correct THAT row
          // rather than matching on wording. The two describe the same request in
          // different words often enough that claim-similarity dedup misses, and
          // the result is the same errand twice — seen live: "water the plants
          // this evening" recorded once by the tool and again by the judge.
          if (existingId) {
            const prev = beliefs.get(botId, existingId);
            const cur = prev && errandOf(prev);
            if (cur) {
              const dueAt = minutes != null ? Date.now() + minutes * 60_000
                : windowOpensAt(j.when ?? 'soon', Date.now());
              const label = minutes != null
                ? `in ${minutes < 60 ? `${minutes} minutes` : `${(minutes / 60).toFixed(minutes % 60 ? 1 : 0)} hours`}`
                : (j.when ?? 'soon');
              beliefs.updateErrand(botId, existingId, {
                claim: j.claim,
                value: { ...cur, dueAt, window: label, repeat: j.repeat ?? cur.repeat ?? null },
                validTo: (j.repeat ?? cur.repeat) ? null : dueAt + STALE_AFTER_MS,
              });
              console.log(`[errand] ${botId}: judge corrected the turn's errand — "${j.claim.slice(0, 60)}" (${label})`);
              return { id: existingId, dueAt, updated: true, claim: j.claim };
            }
          }
          const out = scheduleErrand(beliefs, {
            botId, claim: j.claim, subject: j.subject,
            window: minutes != null ? undefined : j.when, minutes,
            repeat: j.repeat ?? null,
          }, 'judge');
          embedSoon(botId, out.id);
          console.log(`[errand] ${botId}: judged an errand from the turn — "${j.claim.slice(0, 60)}"`
            + ` (${out.updated ? 'updated' : 'new'})`);
          return { ...out, claim: j.claim };
        },
      };
      // The CONDUCTOR's `consolidation` behaviour flips this (memory-v2 §4.10):
      // the bot's existing idle system decides when heavy memory work may run.
      setConsolidationAllowed = (botId, on) => { consolidationAllowed.set(botId, on); };
      runMemoryMaintenance = (botId, force) => maintenance.tick(botId, force);
      runMemoryCurator = (botId, dry) => maintenance.runCurator(botId, dry);

      // PROACTIVE ATTENTION GATE (Phase 5) — watches the snapshot stream and raises a
      // self-thought when something is worth the robot's attention (arrival / strong
      // emotion / [relevance, stubbed]). OFF by default — proactivity is opt-in. The
      // brain registers onRaise → enqueueAutonomousTurn; the console toggles + reads
      // recent decisions.
      const gateCfg: GateConfig = { ...DEFAULT_GATE_CONFIG };
      let raiseHandler: ((t: RaisedThought) => void) | undefined;
      const decisions: Array<{ ts: number; botId: string; raised: boolean; detail: string }> = [];
      const noteDecision = (botId: string, o: GateOutcome) => {
        // log only RAISES and the gate being enabled-but-quiet for an interesting
        // reason (skip the constant "gate disabled" noise).
        if (!o.raise && (o.reason === 'gate disabled' || o.reason === 'nothing worth raising')) return;
        decisions.push({ ts: Date.now(), botId, raised: o.raise, detail: o.raise ? `${o.kind}: ${o.text}` : o.reason });
        if (decisions.length > 50) decisions.splice(0, decisions.length - 50);
      };
      startGateWatcher(snapshots, () => gateCfg, (t) => raiseHandler?.(t), noteDecision,
        (botId) => cameraMovingRef.current?.(botId) ?? false);

      // Durable perception retention + SELF-COMPRESSION (§7c). The ONE summarizer pass, at trim,
      // per closed clock-hour, produces TWO outputs (apart from each other, one checkpoint):
      //   ① trimSpanDigest → a durable span-summary (COMPRESSES the timeline; replaces aged raw)
      // Durable BELIEFS are NOT mined here any more. They used to be a second
      // hourly call (extractBeliefsFromSpan) over the same speech the rolling
      // summarizer had already read; that job now rides the rolling summary
      // itself, which costs no extra call and lands a fact within a minute
      // instead of within an hour.
      // `summarizeSpan` failing keeps the raw for a retry (no hole); extraction is best-effort
      // (the digest is the contract). Interval env-tunable (accelerate for tests).
      //
      // The SAME timer runs the memory maintenance tick (memory-v2 §4.10) — one
      // periodic owner for backfill/purge/curator/integrity. Its heavy half waits
      // for the conductor's idle window; purge + integrity run every tick.
      const trimTimer = setInterval(() => {
        selfCompressAndTrim(
          Date.now(),
          (records) => trimSpanDigest(records),
        )
          .then((touched) => { if (touched.length) console.log(`[perception] retention self-compress+trim: ${touched.join(',')}`); })
          .catch((err) => console.error('[perception] retention trim failed', err));
        maintenance.tickAll().catch((err) => console.error('[memory] maintenance tick failed', err));
      }, Number(process.env.PERCEPTION_TRIM_INTERVAL_MS ?? 30 * 60_000));
      (trimTimer as { unref?: () => void }).unref?.();

      // A1.5 auto-summarizer: keep grounding's lastSummary fresh without a manual
      // /summarize. Per active bot (those with recent records), on a debounced
      // cadence, fuse the recent window + cache it. Cheap: skips idle bots +
      // throttles busy ones (shouldSummarize). OFF if PERCEPTION_AUTO_SUMMARY=0.
      // Always START the timer; `enabled` is checked per tick inside it (and is
      // live-settable), so the Studio can turn auto-summary back on without a restart.
      {
        // Count records per bot from one store scan, memoized for a beat so the
        // auto-summarizer's activeBots()+countFor(d)×N calls in a single tick
        // share ONE pass over snapshots (instead of rescanning per bot).
        let countCache: { at: number; map: Map<string, number> } | null = null;
        const botCounts = (): Map<string, number> => {
          const now = Date.now();
          if (countCache && now - countCache.at < 1_000) return countCache.map;
          const m = new Map<string, number>();
          for (const r of snapshots.list()) {
            if (perceptionProfile(r.botId) === 'senses') continue; // enrichment is Bot policy
            if (r.source.kind === 'summary') continue; // the pulse must not feed its own trigger
            if ((r.payload as { gap?: boolean }).gap) continue; // frame-accounting gaps aren't new CONTENT — don't trigger a summary of "nothing happened"
            m.set(r.botId, (m.get(r.botId) ?? 0) + 1);
          }
          countCache = { at: now, map: m };
          return m;
        };
        startAutoSummarizer({
          store: snapshots,
          activeBots: () => [...botCounts().keys()],
          countFor: (d) => botCounts().get(d) ?? 0,
          summarizeAndCache: async (d) => { await summarizeWindowAndCache(d, { flush: true }); },
          log: (m) => console.log(m),
        });
      }

      // DURABLE FACTS are extracted inline by the summarizer's trim pass
      // (extractFactsFromSpan, wired above) — the retired background curator's job. No
      // separate consolidate/reconcile loop: the same span the digest summarizes yields
      // durable beliefs into the MemoryStore (append + light dedup), one checkpoint.
      gateRef.current = {
        setEnabled: (on) => { gateCfg.enabled = on; },
        isEnabled: () => gateCfg.enabled,
        onRaise: (fn) => { raiseHandler = fn; },
        recentDecisions: (limit = 20) => decisions.slice(-limit).reverse(),
      };

      // In-process face API for the server brain (docs/decision-traces/server-brain-impl.md §3.1):
      // the same operations the WS request/result flow below serves, exposed as
      // function calls so the brain's tools skip the round-trip.
      faceToolsRef.current = {
        async enroll({ name, photo, streamId }) {
          const n = name.trim();
          if (!n) return { ok: false, reason: 'no name' };
          if (photo) {
            const d = await describeBase64(photo);
            if (!d) return { ok: false, reason: 'no face detected' };
            gallery.enroll(n, d, photo, gallery.has(n)); // append for a known name
            return { ok: true };
          }
          if (streamId) return face.enrollCurrent(streamId, n);
          return { ok: false, reason: 'no photo or stream' };
        },
        async recognize({ photo, streamId }) {
          let faces: DetectedFace[] = [];
          let usedFrameB64: string | undefined; // the frame recognition actually ran on
          if (photo) {
            faces = await describeAllBase64(photo);
            usedFrameB64 = photo;
          } else if (streamId) {
            // FLICKER TOLERANCE: a single live frame is unreliable — face-api misses a
            // face on a blurred / dropped / mid-blink frame, which made recollect_face
            // hard-return "No one is in front of you" even though the DEBOUNCED identity
            // stream (CONFIRM/DROP hysteresis) confidently showed the person present —
            // the "I see you, but I don't see you" greeting. Sample up to a few of the
            // grabber's latest frames a beat apart and take the first that has a face,
            // so one bad frame no longer reads as "no one". (grabber.latest() refreshes
            // continuously from the SFU, so successive reads are genuinely new frames.)
            for (let attempt = 0; attempt < RECOGNIZE_FRAME_TRIES; attempt++) {
              const buf = face.currentFrame(streamId);
              if (buf) {
                usedFrameB64 = buf.toString('base64'); // remember the frame we judged (even if no face)
                try { faces = await describeAllFaces(buf); } catch { faces = []; }
              }
              if (faces.length > 0) break;
              if (attempt < RECOGNIZE_FRAME_TRIES - 1) await new Promise((r) => setTimeout(r, RECOGNIZE_FRAME_GAP_MS));
            }
          }
          const people = faces.map((f) => {
            const m = gallery.match(f.descriptor, TENTATIVE_THRESHOLD);
            const verdict = m ? classifyDistance(m.distance) : 'none';
            return {
              name: verdict === 'confident' ? m!.name : null,
              tentative: verdict === 'tentative' ? m!.name : null,
              confidence: m ? Math.max(0, 1 - m.distance) : 0,
              side: sideOf(f.cx),
              box: f.box,
            };
          });
          const confident = people.filter((x) => x.name).sort((a, b) => b.confidence - a.confidence);
          const tentatives = people.filter((x) => !x.name && x.tentative).sort((a, b) => b.confidence - a.confidence);
          const primary = confident[0] ?? tentatives[0];
          return {
            name: confident[0]?.name ?? null,
            tentative: confident[0] ? null : (tentatives[0]?.tentative ?? null),
            confidence: primary?.confidence ?? 0,
            noFace: faces.length === 0,
            people,
          };
        },
        async confirm({ name, photo, streamId }) {
          const n = name.trim();
          if (!n) return { ok: false };
          if (photo) {
            const d = await describeBase64(photo);
            if (d) { gallery.enroll(n, d, photo, true); return { ok: true }; }
            return { ok: false };
          }
          if (streamId) {
            const r = await face.enrollCurrent(streamId, n);
            return { ok: r.ok };
          }
          return { ok: false };
        },
        frame(streamId) {
          return face.currentFrame(streamId)?.toString('base64');
        },
        frameSince(streamId, minTs) {
          return face.currentFrameSince(streamId, minTs)?.toString('base64');
        },
        frameAt(streamId, tMs) {
          return face.currentFrameAt(streamId, tMs)?.toString('base64');
        },
        async forget({ name, streamId }) {
          const n = name.trim();
          if (!n) return { ok: false };
          if (streamId) { void face.forgetCurrent(streamId, n); return { ok: true }; }
          return { ok: gallery.remove(n) };
        },
        knowsPerson(name) { return !!name?.trim() && gallery.has(name.trim()); },
        knownNames() { return gallery.names(); },
      };

      // Agent-driven enrollment over the WS: the bot's `remember_face` tool
      // publishes `perception`/`enroll-request {name}`; we enroll the face it's
      // currently streaming (streamId = the app's peer id = msg.source) and reply
      // `enroll-result` directed back to that bot.
      bus.on('perception', (msg) => {
        if (msg.source === 'station') return;
        const p = msg.payload as { name?: string; reqId?: string; photo?: string } | null;
        // The bot sends `photo` = its CLEAN on-device camera JPEG (base64). We
        // recognize/enroll from THAT directly — no dependency on the live WebRTC
        // stream (which decodes lossily and drops). This is the on-demand path.
        if (msg.kind === 'enroll-request') {
          const name = p?.name?.trim();
          if (!name || !p?.photo) {
            bus.publish({ topic: 'perception', kind: 'enroll-result', payload: { ok: false, reason: name ? 'no photo' : 'no name' }, source: 'station', to: msg.source });
            return;
          }
          void describeBase64(p.photo).then((d) => {
            const ok = !!d;
            // APPEND for a known name (another angle → recognition improves).
            // Replacing on every "my name is X" wiped a person's whole sample
            // set down to one possibly-bad frame — recognition got WORSE each
            // time someone re-introduced themselves. Full replacement is a
            // deliberate console action (REST /gallery), not a voice flow.
            if (d) gallery.enroll(name, d, p.photo, gallery.has(name));
            bus.publish({ topic: 'perception', kind: 'enroll-result', payload: { name, ok, reason: ok ? undefined : 'no face detected' }, source: 'station', to: msg.source });
          });
        } else if (msg.kind === 'recognize-request') {
          const reqId = p?.reqId;
          void describeAllBase64(p?.photo ?? '').then((faces) => {
            // Classify EVERY face: confident name, tentative name, or unknown —
            // each tagged with its side (left/center/right) so the bot can say
            // "Guru on the left, someone I don't know on the right". The
            // confident/tentative split is [classifyDistance] — ONE definition;
            // the raw confidence rides along for display only (the bot must
            // act on the categorical fields, never re-threshold the float).
            const people = faces.map((f) => {
              const m = gallery.match(f.descriptor, TENTATIVE_THRESHOLD);
              const verdict = m ? classifyDistance(m.distance) : 'none';
              return {
                name: verdict === 'confident' ? m!.name : null,
                tentative: verdict === 'tentative' ? m!.name : null,
                confidence: m ? Math.max(0, 1 - m.distance) : 0,
                side: sideOf(f.cx),
              };
            });
            // Back-compat single fields (the bot caches one identity): pick the
            // best confident match, else the best tentative.
            const confident = people.filter((x) => x.name).sort((a, b) => b.confidence - a.confidence);
            const tentatives = people.filter((x) => !x.name && x.tentative).sort((a, b) => b.confidence - a.confidence);
            const primary = confident[0] ?? tentatives[0];
            const out = {
              name: confident[0]?.name ?? null,
              tentative: confident[0] ? null : (tentatives[0]?.tentative ?? null),
              confidence: primary?.confidence ?? 0,
              noFace: faces.length === 0,
              people, // the full per-face list (multi-person)
            };
            bus.publish({ topic: 'perception', kind: 'recognize-result', payload: { reqId, ...out }, source: 'station', to: msg.source });
          });
        } else if (msg.kind === 'confirm-request') {
          // confirm_face: user said "yes I'm X" → append this capture (descriptor
          // + its photo) as another angle, so it's visible/deletable in the console.
          const name = p?.name?.trim();
          if (name && p?.photo) void describeBase64(p.photo).then((d) => { if (d) gallery.enroll(name, d, p.photo, true); });
        } else if (msg.kind === 'forget-request') {
          // forget_face: "that's not me" → drop the wrong association.
          const name = (msg.payload as { name?: string } | null)?.name?.trim();
          if (name) void face.forgetCurrent(msg.source, name);
        }
      });

      // The `perceive` stream (docs/decision-traces/facefollow-and-actuator-lease.md §7):
      // the phone forwards its on-device MLKit face perception (~1 Hz, deduped on the
      // phone) as topic `perceive`, kind `frame`. We resolve the originating peer to its
      // bot (same peer→bot mapping snapshots use) and stash it as the bot's LIVE
      // latest face-track — NOT the heavy snapshot ring (this is high-rate geometry the
      // faceFollow loop reads, history nobody needs).
      bus.on('perceive', (msg) => {
        if (msg.source === 'station') return;
        // DEBUG telemetry (perceive/telemetry): the phone's 1 Hz detection-health report.
        // Log it so a stream STALL is diagnosable without adb — see which stage stops:
        //   framesIn=0        → CAMERA stalled (no frames to the analyzer)
        //   framesIn>0, passes=0 → the analysis GATE is stuck (interval/throttle bug)
        //   passes>0, hits=0  → the DETECTOR is blind (you're there but MLKit misses you)
        //   lastFaceMsAgo climbing → going blind; intervalMs = current adaptive cadence
        if (msg.kind === 'telemetry') {
          const t = msg.payload as { framesIn?: number; facePasses?: number; faceHits?: number; lastFaceMsAgo?: number; intervalMs?: number } | null;
          if (t) {
            const botId = getHub().resolveBot(msg.source);
            console.log(`[perceive-tel] ${botId} framesIn=${t.framesIn} passes=${t.facePasses} hits=${t.faceHits} lastFace=${t.lastFaceMsAgo}ms interval=${t.intervalMs}ms`);
          }
          return;
        }
        // Battery (perceive/battery): the phone's own charge, published on CHANGE
        // only. The dock's low-battery face + spoken warnings are entirely LOCAL
        // (app-side BatteryWatch) — a dying phone is exactly when this link is
        // least trustworthy, so nothing here is in that path. This is for
        // visibility: "why did the dock go dark at 3am" is answerable afterwards.
        if (msg.kind === 'battery') {
          const b = msg.payload as { level?: number; charging?: boolean } | null;
          if (typeof b?.level === 'number') {
            const botId = getHub().resolveBot(msg.source);
            console.log(`[battery] ${botId} ${b.level}%${b.charging ? ' charging' : ' discharging'}`);
          }
          return;
        }
        if (msg.kind !== 'frame') return;
        const payload = msg.payload as PerceivePayload | null;
        if (!payload || !Array.isArray(payload.faces)) return;
        const botId = getHub().resolveBot(msg.source);
        perceive.update(botId, payload);
        // TODO(perceive→ring): optionally fold payload.identity into the SnapshotStore
        // (the ring already models that kind) so it joins the recall record. Deferred:
        // the on-device identity here would need the same CONFIRM/DROP hysteresis the
        // identity stream applies (else ~1 Hz raw would spam the ring + skew the
        // summarizer), which is more than a few lines. Face GEOMETRY never goes in the ring.
        // (Emotion is no longer on this stream — the station's face-api handles it.)
      });

      // Generic reconnect snapshot: when a bot (re)joins, push it its current
      // world-state so the agent re-grounds immediately (identity is one field).
      bus.on('station', (msg) => {
        if (msg.kind !== 'peer-joined') return;
        const p = msg.payload as { caps?: string[]; id?: string; bot?: string } | null;
        // re-ground whichever component renders identity/face state (the phone
        // declares the 'face' cap) — routing by capability, not role.
        if (!p?.bot || !(p.caps ?? []).includes('face')) return;
        const ws = state.get(p.bot);
        if (ws) bus.publish({ topic: 'perception', kind: 'snapshot', payload: ws, source: 'station', to: p.id });
      });
    },

    async route(ctx: RouteContext) {
      const { req, res, subPath } = ctx;

      if (req.method === 'GET' && subPath === '/') {
        json(res, 200, state.all());
        return true;
      }
      // ── HISTORY (offline review) — the persisted perception on disk (§7c), so the console
      // can show a bot that ISN'T live-streaming right now. Keyed by STABLE bot name, so an
      // offline bot (and one reconnecting with a new peerId) is the same history.
      // GET /bots → [{ bot, from, to, lastSeen, hasSummaries, days }] — every bot with
      //   on-disk history. The console UNIONS this with /media/status producers (live ∪ history)
      //   to build its source selector; `live` is computed client-side against that producer list.
      if (req.method === 'GET' && subPath === '/bots') {
        json(res, 200, listBotHistory());
        return true;
      }
      // GET /history?bot=X[&from=ISO&to=ISO] → the persisted timeline for a pinned window,
      //   in the SAME SnapshotRecord shape as /snapshots (so the console timeline renders it
      //   unchanged; span-summaries ride in as kind:'summary' rows = the older, lossy fidelity).
      //   Defaults to the full retained span for the bot when from/to are omitted.
      if (req.method === 'GET' && subPath === '/history') {
        const u = new URL(req.url ?? '', 'http://x');
        const bot = u.searchParams.get('bot') ?? '';
        if (!bot) { json(res, 400, { error: 'bot query param required' }); return true; }
        const hist = botHistory(bot);
        const fromIso = u.searchParams.get('from') || hist?.from || isoIst(new Date(Date.now() - 6 * 3600_000));
        const toIso = u.searchParams.get('to') || hist?.to || isoIst(new Date());
        // raw records + the compressed older tail, merged and sorted (the timeline expects one feed).
        const recs = [
          ...recordsInWindow(bot, fromIso, toIso),
          ...spanSummariesInWindow(bot, fromIso, toIso),
        ].sort((a, b) => (a.interval.from < b.interval.from ? -1 : a.interval.from > b.interval.from ? 1 : 0));
        json(res, 200, { bot, window: { from: fromIso, to: toIso }, records: recs });
        return true;
      }
      // The bot's LATEST on-device face-track (the `perceive` stream, §7) — live state
      // for the console + debugging. GET /api/perception/:botId/perceive → { ts, payload }
      // or { error } when nothing's arrived. Must precede the bare /:botId catch-all.
      const pm = subPath.match(/^\/([^/]+)\/perceive$/);
      if (pm && req.method === 'GET') {
        const botId = decodeURIComponent(pm[1]!);
        const entry = perceive.latest(botId);
        json(res, 200, entry ?? { error: 'no perceive frame', botId });
        return true;
      }
      // ── SIDECAR HEALTH — the two MLX apps are the only out-of-process pieces
      // (operations/perception-runbook.md §1). Ping each /health (short timeout) so the console
      // can show up/down + which model is loaded, without anyone sshing in.
      // GET /sidecars → [{ name, url, up, model?, latencyMs?, error? }, …]
      if (req.method === 'GET' && subPath === '/sidecars') {
        json(res, 200, await pingSidecars());
        return true;
      }
      // Start/stop/restart a sidecar from the console (single-laptop dev convenience).
      // POST /sidecars/:name/{start|stop|restart} → { ok, … } (liveness via the GET above)
      const scm = subPath.match(/^\/sidecars\/(vision|speech)\/(start|stop|restart)$/);
      if (scm && req.method === 'POST') {
        const name = scm[1] as 'vision' | 'speech';
        const op = scm[2] as 'start' | 'stop' | 'restart';
        // start/restart refuse to double-bind: if the port already serves, treat as up.
        if (op !== 'stop') {
          const live = (await pingSidecars()).find((s) => s.name === name);
          if (op === 'start' && live?.up) { json(res, 200, { ok: true, alreadyUp: true }); return true; }
        }
        const r = op === 'start' ? await sidecars.start(name)
          : op === 'stop' ? await sidecars.stop(name)
          : await sidecars.restart(name);
        json(res, r.ok ? 200 : 500, r);
        return true;
      }
      // ── ATTENTION GATE (Phase 5) — the console's proactivity control (5c). ──
      // GET /gate → { enabled, recent: [...] }
      if (req.method === 'GET' && subPath === '/gate') {
        json(res, 200, { enabled: gateRef.current?.isEnabled() ?? false, recent: gateRef.current?.recentDecisions(20) ?? [] });
        return true;
      }
      // POST /gate {enabled} → toggle proactivity
      // POST /debug/speech {bot, text, who?, addressed?} → inject a SPEECH snapshot
      // exactly as the STT processor would emit one.
      //
      // Why this exists: `debug/hear` injects a turn straight into the brain and
      // never touches the perception feed, so anything downstream of the speech
      // SNAPSHOT — the rolling summarizer, and the durable memories it now
      // notices — could not be exercised without a person talking to the mic.
      // Three "failures" were chased before that was understood.
      //
      // It simulates the STT OUTPUT, not the audio path: VAD, endpointing, the
      // engine and its confidences are all upstream of here and untested by it.
      if (req.method === 'POST' && subPath === '/debug/speech') {
        const body = await parseBody<{ bot?: string; text?: string; who?: string; addressed?: boolean }>(req);
        const botId = String(body.bot ?? '').trim();
        const text = String(body.text ?? '').trim();
        if (!botId || !text) { json(res, 400, { error: 'bot and text are required' }); return true; }
        const toMs = Date.now();
        const to = new Date(toMs);
        const from = new Date(toMs - Math.max(1_000, Math.min(text.length * 60, 15_000)));
        const rec = makeSnapshot({
          botId,
          ...(body.who ? { who: { name: body.who, confidence: 0.9, via: ['voice' as const] } } : {}),
          source: { id: `debug:${botId}`, kind: 'speech', device: 'debug', host: 'station' },
          model: { name: 'debug-injected', endpoint: 'in-process' },
          from, to,
          payload: { text, confidence: 0.95, addressed: body.addressed !== false },
        });
        snapshots.add(rec);
        markSpeechAddressed(botId, toMs, body.addressed !== false);
        json(res, 200, { ok: true, at: isoIst(to), text });
        return true;
      }
      if (req.method === 'POST' && subPath === '/gate') {
        const b = await parseBody<{ enabled?: boolean }>(req);
        gateRef.current?.setEnabled(b.enabled === true);
        json(res, 200, { ok: true, enabled: gateRef.current?.isEnabled() ?? false });
        return true;
      }

      // ── DEBUG: run face recognition on an arbitrary photo (base64 JPEG) ──
      // POST /recognize {photoB64} → RecognizeOut. The off-device adjudicator for
      // visual_search false-positives: "who does the gallery think is in THIS
      // saved frame, at what confidence?" — without standing in front of the bot.
      if (req.method === 'POST' && subPath === '/recognize') {
        const b = await parseBody<{ photoB64?: string }>(req);
        if (!b.photoB64) { json(res, 400, { error: 'photoB64 (base64 JPEG) required' }); return true; }
        const ft = faceToolsRef.current;
        if (!ft) { json(res, 503, { error: 'face tools not ready' }); return true; }
        const out = await ft.recognize({ photo: b.photoB64 });
        json(res, 200, out);
        return true;
      }

      // ── MEMORY v2 — the console's belief inspector. Every route bot-scoped. ──
      // GET /memory?bot=X[&q=&subject=&type=&inactive=1&order=score]
      //   order=score → the RANKER's view: exactly what a turn would see, with the
      //   per-term breakdown, so "why didn't X surface?" is answered by looking.
      if (req.method === 'GET' && subPath === '/memory') {
        const u = new URL(req.url ?? '', 'http://x');
        const bot = u.searchParams.get('bot') ?? '';
        if (!bot) { json(res, 400, { error: 'bot query param required' }); return true; }
        const q = u.searchParams.get('q') || u.searchParams.get('query') || '';
        const subject = u.searchParams.get('subject') || undefined;
        const type = (u.searchParams.get('type') as BeliefType) || undefined;
        const limit = Number(u.searchParams.get('limit') ?? 50);
        const base = {
          count: beliefs.count(bot), subjects: beliefs.subjects(bot),
          coverage: beliefs.embedCoverage(bot, embedder.model), embedModel: embedder.model,
          types: BELIEF_TYPES,
        };
        if (u.searchParams.get('order') === 'score' || q) {
          const qv = await embedQueryCapped(q);
          const ranked = rankBeliefs(beliefs.candidates(bot), qv, { subject, type }, Date.now(), limit, q);
          json(res, 200, {
            ...base, ranked: true, embeddedQuery: !!qv,
            passiveCut: { topK: 6, minScore: 0.35 },
            beliefs: ranked.map((r) => ({ ...r.belief, vector: undefined, score: r.score, parts: r.parts })),
          });
          return true;
        }
        json(res, 200, {
          ...base, ranked: false,
          beliefs: beliefs.list({ botId: bot, subject, type, limit, includeInactive: u.searchParams.get('inactive') === '1' }),
        });
        return true;
      }
      // GET /memory/embedder → which model backs semantic recall, and whether it
      // actually loaded (the console shows "semantic recall off" rather than
      // leaving a silent degradation to be discovered later).
      if (subPath === '/memory/embedder' && req.method === 'GET') {
        json(res, 200, localEmbedStatus());
        return true;
      }
      // GET /memory/errands?bot=X → the light-weight reminders, with their
      // schedule and how they've gone before. Separate from the belief list
      // because they read as a to-do list, not as things the bot believes.
      if (req.method === 'GET' && subPath === '/memory/errands') {
        const u = new URL(req.url ?? '', 'http://x');
        const bot = u.searchParams.get('bot') ?? '';
        if (!bot) { json(res, 400, { error: 'bot query param required' }); return true; }
        const now = Date.now();
        const rows = beliefs.list({ botId: bot, limit: 500 })
          .map((b) => ({ b, r: errandOf(b) }))
          .filter((x) => x.r)
          .map(({ b, r }) => ({
            id: b.id, claim: b.claim, subject: b.subject,
            window: r!.window, dueAt: r!.dueAt, repeat: r!.repeat ?? null,
            due: r!.dueAt <= now, validTo: b.validTo,
            ...historyOf(beliefs, bot, b.id),
            occurrences: beliefs.occurrences(bot, b.id, 5).recent,
          }))
          .sort((a, b) => a.dueAt - b.dueAt);
        json(res, 200, { errands: rows, now });
        return true;
      }
      // POST /memory/errands/:id/due-now?bot=X → bring the window forward, so
      // delivery can be tested without waiting one out (src/dev/validate-errand-raise.ts).
      const dueNowM = subPath.match(/^\/memory\/errands\/([^/]+)\/due-now$/);
      if (dueNowM && req.method === 'POST') {
        const bot = new URL(req.url ?? '', 'http://x').searchParams.get('bot') ?? '';
        const id = beliefs.resolveId(bot, decodeURIComponent(dueNowM[1]!));
        const ok = !!(id && makeDueNow(beliefs, bot, id));
        json(res, ok ? 200 : 404, { ok });
        return true;
      }
      // DELETE /memory/errands/:id?bot=X → cancel outright. Hard delete, not the
      // soft forget beliefs get: "stop reminding me" must leave nothing behind.
      const errM = subPath.match(/^\/memory\/errands\/([^/]+)$/);
      if (errM && req.method === 'DELETE') {
        const bot = new URL(req.url ?? '', 'http://x').searchParams.get('bot') ?? '';
        const id = beliefs.resolveId(bot, decodeURIComponent(errM[1]!));
        const ok = !!(id && clearErrand(beliefs, bot, id));
        json(res, ok ? 200 : 404, { ok });
        return true;
      }
      // GET /memory/ops?bot=X[&belief=&op=&actor=&limit=] → the operations log (§3.4):
      // every write the store has made, including the automatic ones.
      if (req.method === 'GET' && subPath === '/memory/ops') {
        const u = new URL(req.url ?? '', 'http://x');
        const bot = u.searchParams.get('bot') ?? '';
        if (!bot) { json(res, 400, { error: 'bot query param required' }); return true; }
        json(res, 200, {
          ops: beliefs.ops(bot, {
            limit: Number(u.searchParams.get('limit') ?? 100),
            beliefId: u.searchParams.get('belief') || undefined,
            op: (u.searchParams.get('op') as OpKind) || undefined,
            actor: u.searchParams.get('actor') || undefined,
          }),
        });
        return true;
      }
      // GET /memory/item/:id?bot=X → one belief + lineage + its own op history
      let mm = subPath.match(/^\/memory\/item\/([^/]+)$/);
      if (mm && req.method === 'GET') {
        const u = new URL(req.url ?? '', 'http://x');
        const bot = u.searchParams.get('bot') ?? '';
        const id = beliefs.resolveId(bot, decodeURIComponent(mm[1]!)) ?? decodeURIComponent(mm[1]!);
        const b = beliefs.get(bot, id);
        if (!b) { json(res, 404, { error: 'no such belief' }); return true; }
        // The VECTOR, summarized: the full 384 floats are noise to read, but the
        // shape, norm and a slice of it make "is this really embedded, and with
        // what?" answerable by looking instead of by trusting a label.
        const vec = beliefs.vectorOf(bot, id);
        const vector = vec ? {
          model: b.embedModel, dim: vec.length,
          norm: Math.sqrt(vec.reduce((acc, x) => acc + x * x, 0)),
          preview: Array.from(vec.slice(0, 64)),
        } : null;
        json(res, 200, {
          belief: b, vector, lineage: beliefs.lineage(id),
          ops: beliefs.ops(bot, { beliefId: id, limit: 50 }),
        });
        return true;
      }
      // GET /memory/media/:bot/:file → a belief's evidence image (§3.5)
      // The bot segment is matched BEFORE decoding, so `[^/]+` happily accepts
      // `..%2f..%2fetc` and decodeURIComponent then turns it into a traversal.
      // Decode first, then require a plain bot name — same shape as the basename
      // guard the search-shot reader uses.
      const mediaM = subPath.match(/^\/memory\/media\/([^/]+)\/([a-zA-Z0-9._-]+\.jpg)$/);
      if (mediaM && req.method === 'GET') {
        const mediaBot = decodeURIComponent(mediaM[1]!);
        if (!/^[a-zA-Z0-9._-]+$/.test(mediaBot)) { json(res, 400, { error: 'bad bot' }); return true; }
        try {
          const buf = readFileSync(`${beliefMediaDir(mediaBot)}/${mediaM[2]!}`);
          res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600' });
          res.end(buf);
        } catch { json(res, 404, { error: 'no image for that belief' }); }
        return true;
      }
      // POST /memory {bot, type?, subject?, claim} → a TOLD belief (console add)
      if (req.method === 'POST' && subPath === '/memory') {
        const b = await parseBody<{ bot?: string; type?: BeliefType; subject?: string; claim?: string }>(req);
        if (!b.bot || !b.claim?.trim()) { json(res, 400, { error: 'bot + claim required' }); return true; }
        const out = admitTold(beliefs, { botId: b.bot, type: b.type, subject: b.subject, claim: b.claim.trim() }, 'console');
        embedSoon(b.bot, 'id' in out ? out.id : undefined);
        json(res, 200, { ok: out.action !== 'rejected', ...out });
        return true;
      }
      // PATCH /memory/item/:id {bot, claim?, subject?, importance?} → revise
      mm = subPath.match(/^\/memory\/item\/([^/]+)$/);
      if (mm && req.method === 'PATCH') {
        const b = await parseBody<{ bot?: string; claim?: string; subject?: string; importance?: number }>(req);
        if (!b.bot) { json(res, 400, { error: 'bot required' }); return true; }
        const id = beliefs.resolveId(b.bot, decodeURIComponent(mm[1]!));
        const newId = id ? beliefs.revise(b.bot, id, b, 'console') : null;
        embedSoon(b.bot, newId ?? undefined);
        json(res, newId ? 200 : 404, { ok: !!newId, id: newId });
        return true;
      }
      // POST /memory/item/:id/reinforce {bot} → more evidence, no new version
      const rf = subPath.match(/^\/memory\/item\/([^/]+)\/reinforce$/);
      if (rf && req.method === 'POST') {
        const b = await parseBody<{ bot?: string }>(req);
        const id = b.bot ? beliefs.resolveId(b.bot, decodeURIComponent(rf[1]!)) : undefined;
        const ok = !!(b.bot && id && beliefs.reinforce(b.bot, id, {}, 'console'));
        json(res, ok ? 200 : 404, { ok });
        return true;
      }
      // DELETE /memory/item/:id?bot=X → forget
      mm = subPath.match(/^\/memory\/item\/([^/]+)$/);
      if (mm && req.method === 'DELETE') {
        const bot = new URL(req.url ?? '', 'http://x').searchParams.get('bot') ?? '';
        const id = beliefs.resolveId(bot, decodeURIComponent(mm[1]!));
        const ok = !!(id && beliefs.forget(bot, id, 'console'));
        json(res, ok ? 200 : 404, { ok });
        return true;
      }
      // POST /memory/curate?bot=X[&dry=1] → the curator (§4.8). DRY BY DEFAULT:
      // a pass that deletes beliefs must be looked at before it runs.
      if (req.method === 'POST' && subPath === '/memory/curate') {
        const u = new URL(req.url ?? '', 'http://x');
        const bot = u.searchParams.get('bot') ?? '';
        if (!bot) { json(res, 400, { error: 'bot query param required' }); return true; }
        const dry = u.searchParams.get('dry') !== '0';
        if (dry) {
          const run = await maintenance.runCurator(bot, true);
          lastCuratorPlan.set(bot, run.plan);
          json(res, 200, { dry, ...run });
          return true;
        }
        // APPLY THE PLAN THE HUMAN JUST READ. Re-running the LLM here would make
        // the dry-run gate theatre: the model could return an entirely different
        // set of decisions from the ones that were approved.
        const approved = lastCuratorPlan.get(bot);
        if (!approved) { json(res, 409, { error: 'no reviewed plan — run a dry pass first' }); return true; }
        lastCuratorPlan.delete(bot);
        json(res, 200, { dry: false, plan: approved, applied: applyCuratorPlan(beliefs, bot, approved) });
        return true;
      }
      // POST /memory/maintain?bot=X[&force=1] → one tick, on demand
      if (req.method === 'POST' && subPath === '/memory/maintain') {
        const u = new URL(req.url ?? '', 'http://x');
        const bot = u.searchParams.get('bot') ?? '';
        const force = u.searchParams.get('force') === '1';
        json(res, 200, bot ? await maintenance.tick(bot, force) : { ticks: await maintenance.tickAll(force) });
        return true;
      }
      // POST /memory/prune?bot=X[&dry=0] → retire derived beliefs the live
      // admission gate would refuse (the v1 import's grandfathered rows). DRY by
      // default, like every other destructive memory route.
      if (req.method === 'POST' && subPath === '/memory/prune') {
        const u = new URL(req.url ?? '', 'http://x');
        const bot = u.searchParams.get('bot') ?? '';
        if (!bot) { json(res, 400, { error: 'bot query param required' }); return true; }
        const dry = u.searchParams.get('dry') !== '0';
        json(res, 200, { dry, gate: IMPORTANCE_GATE, ...pruneBelowGate(beliefs, bot, dry) });
        return true;
      }
      // POST /memory/sweep?bot=X[&dry=0] → curator over the WHOLE store in
      // batches, rather than the one batch a daily tick takes.
      if (req.method === 'POST' && subPath === '/memory/sweep') {
        const u = new URL(req.url ?? '', 'http://x');
        const bot = u.searchParams.get('bot') ?? '';
        if (!bot) { json(res, 400, { error: 'bot query param required' }); return true; }
        const dry = u.searchParams.get('dry') !== '0';
        json(res, 200, { dry, ...(await maintenance.sweep(bot, dry)) });
        return true;
      }

      // Snapshot records (WebRTC vision + speech), shared format, ordered by start.
      // GET /snapshots[?limit=N]; POST /snapshots/clear wipes the ring.
      if (req.method === 'GET' && subPath === '/snapshots') {
        const q = new URL(req.url ?? '', 'http://x').searchParams;
        const limit = Number(q.get('limit') ?? 300);
        // ?bot=X scopes to one bot/stream's snapshots (the console source selector);
        // omitted/all = the merged feed across every producer.
        const bot = q.get('bot');
        // ?kind=X scopes to one stream (e.g. 'bodymotion' for the body-command stream).
        // Filter BEFORE limiting so you get the last N OF THAT KIND, not the last N overall
        // (else a rare kind is buried under high-rate vision/speech and returns empty).
        const kind = q.get('kind');
        let recs = snapshots.list();
        if (bot && bot !== 'all') recs = recs.filter((r) => r.botId === bot);
        if (kind && kind !== 'all') recs = recs.filter((r) => r.source.kind === kind);
        json(res, 200, recs.slice(-limit));
        return true;
      }
      if (req.method === 'POST' && subPath === '/snapshots/clear') {
        snapshots.clear();
        json(res, 200, { ok: true });
        return true;
      }
      // Flush in-flight perception so a Summarize right after captures the NOW:
      // force-commit any open utterance + take a fresh one-shot vision analysis,
      // awaiting both so they're in the store before the (separate) summarize call.
      // POST /snapshots/flush {streamId?} → {ok, vision:bool}
      if (req.method === 'POST' && subPath === '/snapshots/flush') {
        const body = await parseBody<{ streamId?: string }>(req);
        await stt.flushAll(); // every audio stream's open utterance
        let visionCommitted = false;
        if (body.streamId) visionCommitted = await vision.captureNow(body.streamId);
        json(res, 200, { ok: true, vision: visionCommitted });
        return true;
      }
      // (The old POST /bodymotion mock-injection route is gone — bodymotion records now come
      //  ONLY from real servo commands via the MotionExecutor sink. Removed 2026-07-20.)
      // Summarize the last `windowMs` of snapshots via Gemini. Optional keyframes.
      // POST /snapshots/summarize {windowMs, withKeyframes?, maxKeyframes?}
      // → {summary, model, counts, prompt:{system,transcript}, withKeyframes, error?}
      if (req.method === 'POST' && subPath === '/snapshots/summarize') {
        const body = await parseBody<
          { windowMs?: number; fromIso?: string; toIso?: string;
            withKeyframes?: boolean; maxKeyframes?: number; model?: string; bot?: string }>(req);
        // Prefer EXPLICIT bounds (the client pins the window at click time so the
        // log and the LLM input agree exactly). Fall back to windowMs = [now-w, now]
        // for older callers. inWindowWithState = overlap + carried-in state streams.
        const toIso = body.toIso ?? isoIst(new Date());
        const fromIso = body.fromIso ?? isoIst(new Date(Date.now() - (body.windowMs ?? 60_000)));
        // inWindowWithState carries forward the last identity/bodymotion BEFORE the
        // window, so the summary knows the camera/presence state it ENTERED with
        // (a pan or a person that last changed before the window isn't lost).
        // ?bot scopes the summary to one source (the console selector); else all.
        // Exclude prior SUMMARY records: a summary must digest the raw streams, not itself
        // (the comment below promised this; the filter was missing → summaries fed on their
        // own past output, drifting). Matches the auto/background path.
        let recs = snapshots.inWindowWithState(fromIso, toIso)
          .filter((r) => r.source.kind !== 'summary')
          .filter((r) => !body.bot || body.bot === 'all' || r.botId === body.bot);
        // OFFLINE HISTORY: when this window is scoped to one bot and the ring has nothing for it
        // (an offline bot, or a window older than the ~1000-record ring), fall back to the durable
        // on-disk records so "Summarize" works over persisted history, not just the live tail (§7c).
        // Ring-first keeps the live path exact (carried-in state streams); disk is the fallback only.
        if (!recs.length && body.bot && body.bot !== 'all') {
          recs = recordsInWindow(body.bot, fromIso, toIso).filter((r) => r.source.kind !== 'summary');
        }
        const keyframes = body.withKeyframes
          ? snapshots.keyframesInWindow(fromIso, toIso, body.maxKeyframes ?? 6) : undefined;
        const result = await summarize(recs, { keyframes, model: body.model, windowFromIso: fromIso });
        // Cache it as the head of grounding (3.1) for whichever bot this window is
        // about — the dominant botId in the summarized records. A real (non-empty,
        // non-error) summary only; an error/empty leaves the prior summary in place.
        const botId = dominantBot(recs);
        if (botId && result.summary && !result.error) {
          lastSummary.set(botId, {
            botId, text: result.summary,
            window: { from: fromIso, to: toIso }, computedAt: Date.now(),
          });
          persistLastSummaries();
          // The summary is also a RING RECORD (kind 'summary') — the coherence pulse.
          // Durable facts come from the trim pass (extractFactsFromSpan), not from these
          // pulses; the Studio shows them, and the summarize input above excludes them.
          snapshots.add(makeSnapshot({
            botId,
            source: { id: 'rolling-summary', kind: 'summary', device: 'station', host: 'station' },
            model: { name: 'gemini-summarizer', endpoint: 'in-process' },
            from: new Date(fromIso), to: new Date(toIso),
            // LINEAGE: the EXACT stitched input the summarizer digested (truncated) +
            // the record count — the Studio shows it collapsible per pulse, so how each
            // coherence layer line was built is inspectable, not inferred.
            payload: { text: result.summary, inputCount: recs.length, inputs: stitch(recs, fromIso).slice(0, 4_000) },
          }));
        }
        // Echo the exact window used so the console can pin its log to it.
        json(res, 200, { ...result, window: { from: fromIso, to: toIso } });
        return true;
      }
      // --- TAKES: freeze a window to disk for apples-to-apples A/B replay ------
      // Save the current window (or all) as a named, immutable take.
      // POST /takes/save {name, windowMs?}  (omit windowMs → save everything)
      if (req.method === 'POST' && subPath === '/takes/save') {
        const body = await parseBody<{ name?: string; windowMs?: number }>(req);
        const name = body.name?.trim();
        if (!name) { json(res, 400, { error: 'take needs a name' }); return true; }
        const recs = body.windowMs
          ? snapshots.since(isoIst(new Date(Date.now() - body.windowMs)))
          : snapshots.list();
        const kf = body.windowMs
          ? snapshots.keyframesAllSince(isoIst(new Date(Date.now() - body.windowMs)))
          : snapshots.keyframesAllSince('');
        if (recs.length === 0) { json(res, 400, { error: 'nothing to save in this window' }); return true; }
        json(res, 200, takes.save(name, recs, kf));
        return true;
      }
      // List saved takes (metadata only).  GET /takes
      if (req.method === 'GET' && subPath === '/takes') {
        json(res, 200, takes.list());
        return true;
      }
      // Summarize a SAVED take — same fixed input, varied prompt/model/keyframes.
      // POST /takes/summarize {name, withKeyframes?, maxKeyframes?, model?}
      if (req.method === 'POST' && subPath === '/takes/summarize') {
        const body = await parseBody<
          { name?: string; withKeyframes?: boolean; maxKeyframes?: number; model?: string }>(req);
        const take = body.name ? takes.load(body.name) : null;
        if (!take) { json(res, 404, { error: 'no such take' }); return true; }
        const keyframes = body.withKeyframes
          ? sampleEvenly(take.keyframes, body.maxKeyframes ?? 6) : undefined;
        json(res, 200, { ...await summarize(take.records, { keyframes, model: body.model }),
          take: take.name, window: take.range });
        return true;
      }
      // Load a take's records into the view (so the log shows the frozen data).
      // GET /takes/load?name=…
      if (req.method === 'GET' && subPath === '/takes/load') {
        const name = new URL(req.url ?? '', 'http://x').searchParams.get('name') ?? '';
        const take = takes.load(name);
        if (!take) { json(res, 404, { error: 'no such take' }); return true; }
        json(res, 200, { name: take.name, range: take.range, counts: take.counts, records: take.records });
        return true;
      }
      if (req.method === 'POST' && subPath === '/takes/delete') {
        const body = await parseBody<{ name?: string }>(req);
        json(res, 200, { deleted: body.name ? takes.delete(body.name) : false });
        return true;
      }
      // Steer the vision instruction. GET → {base, extra}; POST {extra} sets it.
      if (req.method === 'GET' && subPath === '/instruction') {
        json(res, 200, { base: visionBase(), extra: getVisionExtra() });
        return true;
      }
      if (req.method === 'POST' && subPath === '/instruction') {
        const body = await parseBody<{ extra?: string }>(req);
        setVisionExtra(body.extra ?? '');
        json(res, 200, { base: visionBase(), extra: getVisionExtra() });
        return true;
      }
      /** GET → current config; POST → validate, apply, return the RESOLVED config.
       *  Three live-config surfaces (vision engine, stt engine, summary schedule) had
       *  the identical try/catch-400/echo-status block; this is that block, once.
       *  `after` runs only on a successful write (e.g. restarting a sidecar). */
      const liveConfigRoute = async <T>(
        path: string, status: () => T, apply: (b: Record<string, unknown>) => void,
        after?: (b: Record<string, unknown>) => Promise<void>,
      ): Promise<boolean> => {
        if (subPath !== path) return false;
        if (req.method === 'GET') { json(res, 200, status()); return true; }
        if (req.method !== 'POST') return false;
        const body = await parseBody<Record<string, unknown>>(req);
        try { apply(body); } catch (e) {
          json(res, 400, { error: (e as Error).message });
          return true;
        }
        if (after) { try { await after(body); } catch { /* surfaced by the health poll */ } }
        json(res, 200, status());
        return true;
      };

      // VISION ENGINE. GET → live config; POST {engine?, geminiModel?} switches the running
      // pipeline. `effective` differs from `engine` when gemini is picked with no API key.
      // CAPABILITIES — the declarative answer to "what can serve this job, and what does
      // each option need?". The console renders its dropdowns and its "needs a sidecar,
      // and that sidecar is stopped" warnings from THIS, instead of hardcoding which
      // capability implies which process in four separate places.
      if (req.method === 'GET' && subPath === '/capabilities') {
        const health = await pingSidecars().catch(() => [] as { name: string; up: boolean }[]);
        json(res, 200, CAPABILITIES.map((c) => {
          // Where each node's live choice actually lives. Nodes with one implementation
          // report their default — the row still shows what runs and what it costs.
          const vs = visionEngineStatus(); const ss = sttEngineStatus();
          const sch = summarySchedule();
          // `auto` = the knobs that govern what this capability does ON ITS OWN, carried
          // so ONE panel can own every automatic behaviour. They used to be scattered —
          // the summarizer's cadence lived in the Summarize section, the enricher's
          // trigger paths in the enricher panel — which is how the ⏱ auto checkbox ended
          // up in a different part of the page from the switch that outranked it.
          // Declared as a list of typed controls, not a per-capability shape, so the
          // console renders them without knowing which capability it is looking at.
          const live: Record<string, {
            selected: string; model?: string; enabled?: boolean;
            auto?: Array<
              | { key: string; kind: 'choice'; label: string; value: number; title?: string;
                  options: { value: number; label: string }[] }
              | { key: string; kind: 'flag'; label: string; value: boolean; title?: string }>;
          }> = {
            vision: { selected: vs.engine, model: vs.geminiModel, enabled: vs.enabled },
            speech: { selected: ss.engine, model: ss.whisperModel },
            // The enricher is OFF unless at least one trigger path is live. Reporting it
            // as simply "configured" showed a healthy green for a node doing nothing.
            enricher: {
              selected: 'gemini', model: enricher_.model,
              enabled: enricher_.speech || enricher_.nonSpeech,
              // WHICH audio fires a (paid) enrich call on its own — the enricher's whole
              // automatic behaviour, so it belongs here rather than in its own panel.
              auto: [
                { key: 'speech', kind: 'flag', value: enricher_.speech, label: 'speech',
                  title: 'a parakeet speech endpoint (real in-room words) fires a clip' },
                { key: 'nonSpeech', kind: 'flag', value: enricher_.nonSpeech, label: 'non-speech',
                  title: 'an acoustic/ambient event (clunk, hum, music, laughter) opens a ~30s window and fires a clip' },
              ],
            },
            // The LIVE value, not process.env — reading env back was what made the
            // console display a summary-model change that never took effect.
            // `enabled` IS the auto-summary schedule's own flag: the summarizer's
            // automatic behaviour is the background timer, so the pill and the old
            // ⏱ auto checkbox were the same switch. One flag, one control.
            summarizer: {
              selected: 'gemini', model: summaryModelId(), enabled: sch.enabled,
              auto: [
                { key: 'intervalMs', kind: 'choice', value: sch.intervalMs, label: 'every',
                  title: 'how often, at most, a bot is auto-summarized. Each summary is a paid call.',
                  options: [
                    { value: 30_000, label: '30s' }, { value: 60_000, label: '60s' },
                    { value: 300_000, label: '5m' }, { value: 900_000, label: '15m' },
                    { value: 1_800_000, label: '30m' },
                  ],
                },
                { key: 'minNewRecords', kind: 'choice', value: sch.minNewRecords, label: 'after',
                  title: 'hold until at least this many new records have landed since the last summary',
                  options: [
                    { value: 1, label: '1 new' }, { value: 3, label: '3 new' },
                    { value: 5, label: '5 new' }, { value: 10, label: '10 new' },
                  ],
                },
              ],
            },
            // Reported, not assumed: voiceid and face used to fall through to the
            // registry's declared default, so their rows showed config that was never
            // observed. voiceid at least has an on/off worth telling the truth about.
            voiceid: { selected: 'titanet', enabled: voiceId?.enabled() ?? false },
          };
          const selected = live[c.id]?.selected ?? c.defaultProvider;
          // The model must ride along: without it the console keeps its own copy, and a
          // copy is what let the UI show small.en while medium.en was loaded.
          const model = live[c.id]?.model;
          const { effective, degraded } = resolveProvider(c.id, selected);
          return {
            id: c.id, label: c.label, icon: c.icon, purpose: c.purpose,
            order: c.order, switchable: !!c.switchable,
            detail: c.detail, toggleable: !!c.toggleable,
            enabled: live[c.id]?.enabled ?? true,
            auto: live[c.id]?.auto,
            selected, effective, degraded, model,
            providers: c.providers.map((p) => ({
              ...p,
              // Attach the LIVE state of whatever this provider needs, so the console
              // never has to know which sidecar belongs to which capability.
              requires: (p.requires ?? []).map((r) => r.type === 'sidecar'
                ? { ...r, up: health.find((h) => h.name === r.name)?.up ?? false }
                : r),
              needsProcess: needsProcess(p),
              sidecar: providerSidecar(p),
              ready: providerReady(p),
              unmet: unmetRequirements(p).map((u) => u.reason),
            })),
          };
        }));
        return true;
      }
      // Set ANY capability's provider (and its model) through one route, so the console
      // does not need a per-capability endpoint — or per-capability knowledge — to change
      // a choice. Delegates to the existing typed setters, which own validation.
      if (req.method === 'POST' && subPath.startsWith('/capabilities/')) {
        const capId = decodeURIComponent(subPath.slice('/capabilities/'.length));
        const body = await parseBody<{
          provider?: string; model?: string; enabled?: boolean;
          /** the capability's automatic-behaviour knobs, by the `auto[].key` the GET
           *  advertised — so the console posts back what it was given, no per-capability
           *  endpoint and no per-capability knowledge on either side. */
          auto?: Record<string, number | boolean>;
        }>(req);
        try {
          if (capId === 'vision') {
            setVisionEngine({
              ...(body.provider ? { engine: body.provider } : {}),
              ...(body.model ? { geminiModel: body.model } : {}),
              ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            });
          } else if (capId === 'speech') {
            setSttEngine({
              ...(body.provider ? { engine: body.provider } : {}),
              ...(body.model ? { whisperModel: body.model } : {}),
            });
            // The speech sidecar loads ONE model per process, so a change only lands on
            // restart. Do it here rather than leaving the console showing an engine that
            // is not the one actually running.
            await sidecars.restart('speech').catch(() => {});
          } else if (capId === 'enricher') {
            if (body.model) setEnricherConfig({ model: body.model });
            // The enricher has no single `enabled` flag — it is on when a trigger path is
            // armed. Translate the generic switch here so the console can toggle EVERY
            // toggleable capability through this one route, instead of knowing that this
            // particular one is really two booleans. Off kills both paths; on restores the
            // speech path (the default arming; nonSpeech stays the deliberate opt-in).
            if (typeof body.enabled === 'boolean') {
              setEnricherConfig(body.enabled ? { speech: true } : { speech: false, nonSpeech: false });
            }
            // The trigger paths themselves — the enricher's automatic behaviour, now
            // driven from the capabilities panel rather than its own section.
            if (typeof body.auto?.speech === 'boolean') setEnricherConfig({ speech: body.auto.speech });
            if (typeof body.auto?.nonSpeech === 'boolean') setEnricherConfig({ nonSpeech: body.auto.nonSpeech });
          } else if (capId === 'voiceid') {
            const on = body.enabled;
            if (typeof on === 'boolean') voiceId?.setEnabled(on);
          } else if (capId === 'summarizer') {
            if (body.model) setSummaryModel(body.model);
            // `enabled` IS the auto-summary schedule — the summarizer's only automatic
            // behaviour is the background timer, so the pill drives that one flag rather
            // than a second one layered over it.
            if (typeof body.enabled === 'boolean') setSummarySchedule({ enabled: body.enabled });
            // Cadence, moved here from the Summarize section. setSummarySchedule owns the
            // validation (a 10s floor, ≥1 record), so a bad value is rejected once.
            if (typeof body.auto?.intervalMs === 'number') {
              setSummarySchedule({ intervalMs: body.auto.intervalMs });
            }
            if (typeof body.auto?.minNewRecords === 'number') {
              setSummarySchedule({ minNewRecords: body.auto.minNewRecords });
            }
          } else {
            json(res, 404, { error: `unknown capability '${capId}'` });
            return true;
          }
        } catch (e) {
          json(res, 400, { error: (e as Error).message });
          return true;
        }
        json(res, 200, { ok: true });
        return true;
      }
      if (await liveConfigRoute('/vision-engine', visionEngineStatus, setVisionEngine)) return true;
      // STT ENGINE — lands on the NEXT sidecar start (one model per process, no hot-swap).
      // Restart by default: the old engine still running while the console shows the new
      // one is exactly the mislabelling this endpoint exists to avoid.
      if (await liveConfigRoute('/stt-engine', sttEngineStatus, setSttEngine,
        async (b) => { if (b.restart !== false) await sidecars.restart('speech'); })) return true;
      // AUTO-SUMMARY schedule. GET → {enabled, intervalMs, minNewRecords}; POST edits it
      // on the running timer (the cadence at which grounding's summary is refreshed).
      if (await liveConfigRoute('/summary-schedule', summarySchedule, setSummarySchedule)) return true;
      // AUDIO ENRICHER state. GET → {enabled, model, speech, nonSpeech}; POST {model?, speech?,
      // nonSpeech?} picks the live Gemini model + which trigger paths are live (no restart). The
      // enricher is always ON now, so `enabled` is retained for API back-compat only. The route is
      // '/api/perception/enricher' (no legacy aliases).
      if (req.method === 'GET' && subPath === '/enricher') {
        json(res, 200, getEnricherState());
        return true;
      }
      if (req.method === 'POST' && subPath === '/enricher') {
        const body = await parseBody<{ enabled?: boolean; model?: string; speech?: boolean; nonSpeech?: boolean }>(req);
        if (typeof body.model === 'string' && body.model) setEnricherConfig({ model: body.model });
        let pathsChanged = false;
        if (typeof body.speech === 'boolean') { setEnricherConfig({ speech: body.speech }); pathsChanged = true; }
        if (typeof body.nonSpeech === 'boolean') { setEnricherConfig({ nonSpeech: body.nonSpeech }); pathsChanged = true; }
        if (pathsChanged) applyEnrichPaths(); // push the gate change to every live detector
        json(res, 200, getEnricherState()); // `enabled` ignored — enricher is always on
        return true;
      }
      // GET /live — every ACTIVE source on the perception seam (RTP + decoded),
      // with bot + media kinds. The console unions this with /media/status so
      // decoded transports (the rover) show live, not offline.
      if (req.method === 'GET' && subPath === '/live') {
        json(res, 200, getHub()?.activeSources() ?? []);
        return true;
      }
      // DEBUG: dump the current decoded frame the face processor sees, to inspect
      // what's actually being recognized.  GET /api/perception/frame/:streamId
      if (req.method === 'GET' && subPath.startsWith('/frame/')) {
        const streamId = decodeURIComponent(subPath.slice('/frame/'.length));
        const buf = face.currentFrame(streamId);
        if (!buf) { json(res, 404, { error: 'no frame' }); return true; }
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(buf);
        return true;
      }
      // DEBUG: serve a saved enricher WAV so the Studio can PLAY the exact audio a row was made
      // from. GET /api/perception/enrich-audio/:bot/:startedAtMs → the wav (or 404 if not saved,
      // e.g. PERCEPTION_ENRICH_SAVE off or pruned). The console picks the nearest saved file to the
      // row's start, since the filename is <startedAtMs>_v<voiced%>.wav.
      {
        const am = subPath.match(/^\/enrich-audio\/([^/]+)\/(\d+)$/);
        if (am && req.method === 'GET') {
          const bot = decodeURIComponent(am[1]!); const want = Number(am[2]!);
          const dir = dataPath('enrich-audio', bot);
          try {
            const fs = await import('node:fs');
            const files = fs.readdirSync(dir).filter((f) => f.endsWith('.wav'));
            // PRIMARY: the client sends the row's enrichBatchId, which IS the WAV window's startedAtMs
            // = the filename prefix. Match it EXACTLY — this is unambiguous even when batch windows
            // OVERLAP (adjacent 16-30s windows), which the old "window containing the time" match got
            // wrong (a boundary time matched the wrong window → "play one plays both", raw STT from a
            // different clip). Exact-prefix first; the containing-window scan is only a fallback for
            // pre-batchId history that still sends a segment time.
            let best = files.find((f) => Number(f.split('_')[0]) === want);
            if (!best) {
              // FALLBACK (old rows w/o enrichBatchId): the WAV whose window CONTAINS `want`, latest
              // start. Window duration from file size: 16 kHz mono 16-bit = 32000 bytes/s (+44 hdr).
              let bestStart = -Infinity;
              for (const f of files) {
                const t = Number(f.split('_')[0]);
                if (t > want + 1000) continue;
                let durMs = 30_000;
                try { durMs = Math.round(((fs.statSync(`${dir}/${f}`).size - 44) / 32000) * 1000); } catch { /* */ }
                if (want <= t + durMs + 1000 && t > bestStart) { bestStart = t; best = f; }
              }
            }
            if (!best) { json(res, 404, { error: 'no saved audio for this row' }); return true; }
            const buf = fs.readFileSync(`${dir}/${best}`);
            res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(buf.length) });
            res.end(buf);
          } catch { json(res, 404, { error: 'enrich audio not available (PERCEPTION_ENRICH_SAVE off?)' }); }
          return true;
        }
      }
      // Gallery: list enrolled people / remove one.
      if (req.method === 'GET' && subPath === '/gallery') {
        // names (back-compat) + people [{name, samples:[{index, photo}]}] so the
        // console can show every enrolled capture and delete one by index.
        json(res, 200, { names: gallery.names(), people: gallery.people() });
        return true;
      }
      // Delete one enrolled capture (fingerprint+photo): { name, index }.
      // Removing the last one removes the person.
      if (req.method === 'POST' && subPath === '/gallery/sample/remove') {
        const body = await parseBody<{ name?: string; index?: number }>(req);
        const removed = body.name != null && typeof body.index === 'number'
          ? gallery.removeSample(body.name, body.index) : false;
        json(res, 200, { removed });
        return true;
      }
      // Enroll the face currently on screen for a bot: { streamId, name }.
      if (req.method === 'POST' && subPath === '/enroll') {
        const body = await parseBody<{ streamId?: string; name?: string }>(req);
        if (!body.streamId || !body.name) {
          json(res, 400, { error: 'enroll needs streamId + name' });
          return true;
        }
        const result = await face.enrollCurrent(body.streamId, body.name.trim());
        // broadcast so every console (this tab + any other) refreshes the gallery.
        bus.publish({ topic: 'perception', kind: 'enroll-result', payload: { name: body.name.trim(), ok: result.ok, reason: result.reason }, source: 'station' });
        json(res, result.ok ? 200 : 409, result);
        return true;
      }
      if (req.method === 'POST' && subPath === '/gallery/remove') {
        const body = await parseBody<{ name?: string }>(req);
        const removed = body.name ? gallery.remove(body.name) : false;
        json(res, 200, { removed });
        return true;
      }
      // Reassign ONE sample to another person ("this photo is actually X").
      // Enroll from a SPECIFIC frame (base64 JPEG) rather than the live stream — this is
      // what lets a snapshot row in the Studio tag the face it is actually showing, including
      // for a window that has already scrolled past. /enroll needs a live streamId and so
      // cannot answer "that person, in that row, was Shwetha".
      if (req.method === 'POST' && subPath === '/gallery/enroll-frame') {
        const body = await parseBody<{ name?: string; frameB64?: string }>(req);
        const name = body.name?.trim();
        if (!name || !body.frameB64) {
          json(res, 400, { error: 'enroll-frame needs name + frameB64' });
          return true;
        }
        try {
          const buf = Buffer.from(body.frameB64, 'base64');
          const d = await describeFace(buf);
          if (!d) {
            // The honest failure: no face was DETECTED, so there is no descriptor to store.
            // Saying so beats silently enrolling nothing (the exact confusion this UI fixes).
            json(res, 422, { ok: false, reason: 'no face detected in that frame' });
            return true;
          }
          gallery.enroll(name, d, body.frameB64, gallery.has(name));
          bus.publish({ topic: 'perception', kind: 'enroll-result', payload: { name, ok: true }, source: 'station' });
          json(res, 200, { ok: true, name });
        } catch (e) {
          json(res, 500, { ok: false, reason: (e as Error).message });
        }
        return true;
      }
      if (req.method === 'POST' && subPath === '/gallery/sample/reassign') {
        const body = await parseBody<{ from?: string; index?: number; to?: string }>(req);
        const r = body.from && body.to && typeof body.index === 'number'
          ? gallery.reassignSample(body.from, body.index, body.to)
          : { ok: false, removedSource: false };
        json(res, 200, r);
        return true;
      }
      // Rename a person (case-insensitive; merges into an existing name).
      if (req.method === 'POST' && subPath === '/gallery/rename') {
        const body = await parseBody<{ from?: string; to?: string }>(req);
        const r = body.from && body.to ? gallery.rename(body.from, body.to) : { ok: false, merged: false };
        json(res, 200, r);
        return true;
      }
      // Prune corrupt samples (bad/missing descriptors) + now-empty people. With
      // { photoless: true } also drop valid-but-photo-less samples (so every kept
      // sample is viewable — at a small cost to matching robustness).
      if (req.method === 'POST' && subPath === '/gallery/clean') {
        const body = await parseBody<{ photoless?: boolean }>(req);
        json(res, 200, gallery.clean(!!body.photoless));
        return true;
      }
      // ── VOICE gallery (fingerprints) — parallel to the face routes above. ──
      if (req.method === 'GET' && subPath === '/voice/gallery') {
        json(res, 200, { names: voiceId.gallery.names(), people: voiceId.gallery.people() });
        return true;
      }
      // Recent fingerprinted utterances for a bot — the enroll UI's pick list
      // ("speak a few lines, then select which were you"): ?bot=<botId>.
      if (req.method === 'GET' && subPath === '/voice/recent') {
        const bot = new URL(req.url ?? '', 'http://x').searchParams.get('bot') ?? '';
        json(res, 200, { recent: voiceId.recent(bot) });
        return true;
      }
      // Enroll selected recent utterances as one person: { bot, name, ids }.
      if (req.method === 'POST' && subPath === '/voice/enroll') {
        const body = await parseBody<{ bot?: string; name?: string; ids?: number[] }>(req);
        if (!body.bot || !body.name?.trim() || !Array.isArray(body.ids) || !body.ids.length) {
          json(res, 400, { error: 'voice enroll needs bot + name + ids[]' });
          return true;
        }
        // Near-identical re-enrollments dedup server-side (counted, not stored).
        const r = voiceId.enrollFromRecent(body.bot, body.name.trim(), body.ids);
        const ok = r.enrolled > 0 || r.duplicates > 0; // a dup means "already known", not a failure
        bus.publish({ topic: 'perception', kind: 'enroll-result', payload: { name: body.name.trim(), ok, voice: true }, source: 'station' });
        json(res, ok ? 200 : 409, { ok, ...r });
        return true;
      }
      if (req.method === 'POST' && subPath === '/voice/gallery/remove') {
        const body = await parseBody<{ name?: string }>(req);
        json(res, 200, { removed: body.name ? voiceId.removePerson(body.name) : false });
        return true;
      }
      if (req.method === 'POST' && subPath === '/voice/gallery/sample/remove') {
        const body = await parseBody<{ name?: string; index?: number }>(req);
        const removed = body.name != null && typeof body.index === 'number'
          ? voiceId.removeSample(body.name, body.index) : false;
        json(res, 200, { removed });
        return true;
      }
      // Serve an enrolled sample's permanent clip: GET /voice/clip/<file> (flat names only).
      {
        const cm = subPath.match(/^\/voice\/clip\/([a-z0-9-]+\.wav)$/);
        if (cm && req.method === 'GET') {
          try {
            const fs = await import('node:fs');
            const buf = fs.readFileSync(`${VOICE_CLIPS_DIR}/${cm[1]}`);
            res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(buf.length) });
            res.end(buf);
          } catch { json(res, 404, { error: 'clip not found' }); }
          return true;
        }
      }
      // Serve a speech row's utterance audio: GET /utterance-audio/:bot/:startedAtMs
      // (the bounded always-on dump speech-watch writes; exact filename match).
      // The bot segment is re-validated AFTER decoding — `[^/]+` alone admits
      // percent-encoded `../` (path traversal); bot names are plain slugs.
      {
        const um = subPath.match(/^\/utterance-audio\/([^/]+)\/(\d+)$/);
        if (um && req.method === 'GET') {
          const bot = decodeURIComponent(um[1]!);
          if (!/^[a-zA-Z0-9_-]+$/.test(bot)) { json(res, 404, { error: 'bad bot' }); return true; }
          try {
            const fs = await import('node:fs');
            const buf = fs.readFileSync(utteranceWavPath(bot, Number(um[2]!)));
            res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(buf.length) });
            res.end(buf);
          } catch { json(res, 404, { error: 'utterance audio not available (pruned?)' }); }
          return true;
        }
      }
      if (req.method === 'GET' && subPath.length > 1) {
        const botId = decodeURIComponent(subPath.slice(1));
        json(res, 200, state.get(botId) ?? { error: 'unknown bot', botId });
        return true;
      }
      // Worker/sidecar processors POST results here; we fold + fan them like any
      // in-process result (directed to the bot + broadcast for the console/state).
      if (req.method === 'POST' && subPath === '/result') {
        const body = await parseBody<PerceptionResult>(req);
        if (!body.kind || !body.botId || !body.streamId) {
          json(res, 400, { error: 'result needs kind, botId, streamId' });
          return true;
        }
        const r = makeResult({
          kind: body.kind, botId: body.botId, streamId: body.streamId,
          payload: body.payload ?? {}, confidence: body.confidence,
          source: body.source ?? 'external', ts: body.ts,
        });
        // Direct to the bot (agent re-grounds) + broadcast (state folds it in).
        fanResult(r);
        json(res, 200, { ok: true });
        return true;
      }
      return false;
    },
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

/** Read + JSON-parse a request body, tolerating an empty OR malformed body by
 *  returning {}. route() isn't wrapped in a try/catch upstream, so a raw
 *  JSON.parse throw would reject the request promise and HANG the client (no
 *  response). Every route validates required fields, so {} is handled gracefully. */
async function parseBody<T>(req: IncomingMessage): Promise<Partial<T>> {
  const raw = await readBody(req);
  if (!raw) return {};
  try { return JSON.parse(raw) as Partial<T>; } catch { return {}; }
}
