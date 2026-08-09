/**
 * PerceptionStudio — the single console for the WebRTC perception pipeline.
 *
 * ONE path: this console publishes the laptop's mic+cam to the station SFU over
 * WebRTC; the perception processors tap that stream — vision (gemini or qwen, scene+action,
 * latency-bound windows) and speech (whisper utterances) — and emit shared-format
 * SNAPSHOT records. This panel:
 *   • publishes/stops the mic+cam stream (resolution toggle changes what the model
 *     sees, so it republishes);
 *   • steers the vision instruction live;
 *   • shows the merged snapshot feed (vision + speech, ordered by start, with IST
 *     from–to + duration).
 */
import React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStationClient, useStationEvents } from '../lib/useStation';
import { api } from '../lib/station';
import { LiveTile } from './LiveTile';

const STREAM_ID = 'console-perception'; // this console's producer peer id

// `kind` is an open string, NOT a fixed union: the view is data-driven so a NEW
// perception pipeline (battery, temperature, …) that emits snapshots in this shared
// format gets its own lane + timeline rows automatically, with no UI change. Known
// kinds get a curated icon/color/label; unknown kinds fall back to a generic style.
type StreamKind = string;
interface Snapshot {
  ts: string; tz: string;
  source: { id: string; kind: StreamKind; device: string; host: string };
  model: { name: string; endpoint?: string };
  interval: { from: string; to: string; durationMs: number };
  payload: {
    text: string; latencyMs?: number; frames?: number; faces?: unknown[];
    inferMs?: number | null; confidence?: number; // perf + match confidence (all streams)
    // speech: low-confidence flag + Whisper's own metrics (for the playground)
    lowConfidence?: boolean; avgLogprob?: number | null; noSpeechProb?: number | null; compressionRatio?: number | null;
    // wall-clock (ms epoch) the transcript committed. interval.to = speech end;
    // sttDoneAt − interval.to = the spoken-end → transcript-ready lag the user feels.
    sttDoneAt?: number;
    // audio enricher interpretation (bg-audio-summarizer.md): the acoustic event
    // fields carried by an 'enriched' record (or a standalone 'sound' snapshot).
    // audioModel is the interpreter engine (distinct from source.model, the live STT
    // engine). `speaker` is CURRENT — the enricher diarizes per batch WINDOW and the
    // index is persisted per segment; it was per-CLIP diarization that got retired.
    // bgModel is legacy: nothing writes it any more, kept so old records still render.
    bgModel?: boolean; audioModel?: string; speaker?: number;
    audioKind?: string; salience?: string; summary?: string; trigger?: string;
    // vision: the model's structured "what changed vs the previous window" field.
    change?: string;
    // audio: bot-directed intent observed in the clip + the model's self-reported
    // confidences (a vibe, not a probability — but shown so nothing is hidden).
    addressedToRobot?: boolean; directive?: string;
    // addressedP: the LIVE local classifier's P(spoken to the bot), 0..1 (observe-
    // only shadow tap — docs/findings/should-respond-gate). Distinct from the
    // enricher's boolean addressedToRobot; shown side-by-side as a fast cross-check.
    addressedP?: number;
    echo?: boolean; // model's self-flag: this segment MAY be reference-context leaking, not fresh audio
    audioKindConf?: number; salienceConf?: number; addressConf?: number;
    bgTranscript?: string; gatedProbes?: number; confTier?: string;
    // % of the clip a real VAD (silero, in the STT sidecar) calls speech. OBSERVE-ONLY —
    // nothing gates on it. Low-with-confident-text is the tell that the endpointer's
    // broadband RMS floor admitted non-speech and the engine decoded it anyway.
    vadSpeechPct?: number; vadSpeechMs?: number;
    // WHY the utterance ended. 'endpoint' = the normal silence-run close (not shown,
    // it's the boring case); anything else means the RMS state machine never reached
    // a natural conclusion and the segmentation is worth a second look.
    endReason?: 'endpoint' | 'max-utterance' | 'flush' | 'vad-close';
    // Set when the utterance was RECORDED but withheld from the brain — the value is
    // the reason ('low-confidence', 'hallucination', 'no-words', …). Rows carrying it
    // never became a turn (speech-watch's `withheld` chain).
    withheld?: string;
    // summary pulses: exact lineage (the stitched input the summarizer digested).
    inputs?: string; inputCount?: number;
    // vision: why this analysis ran (scene-change / local-change / sense-wake / heartbeat).
    gateTrigger?: string;
    // vision leak-hunt: the exact frame qwen saw + the prompt it received.
    inputImages?: string[]; inputPrompt?: string; reused?: boolean;
    // reused row: inputImages = [current probe frame, original analyzed frame]; reusedFromB64
    // names the original; reusedDist is the embedding match distance that triggered the reuse.
    reusedFromB64?: string; reusedDist?: number;
    // window-dedup: sampledFrames = frames grabbed; frames = distinct frames actually sent to
    // qwen after collapsing consecutive near-identical ones. singleFrame = collapsed to one.
    sampledFrames?: number; singleFrame?: boolean;
    // frame accounting: frameTimes[] = ms epoch of each SENT frame (parallels inputImages);
    // frameFrom/frameTo = the sampled window's true bounds. gap=true marks a COLLAPSED span row
    // (frames the VLM did NOT run): gapKind = 'no-change' (dinov2 gated) | 'self-motion'
    // (deferred while panning); gapProbes = how many probes the span covered.
    frameTimes?: number[]; frameFrom?: number; frameTo?: number;
    gap?: boolean; gapKind?: 'no-change' | 'self-motion'; gapProbes?: number;
    // the RAW STT transcript, preserved when the interpreter upgrades `text` — so the
    // 🎙 STT row shows what the live engine heard and the 🔊 audio row shows the
    // upgraded read. Absent on un-upgraded records (then the STT row uses `text`).
    sttText?: string;
    // ── AUDIO ENRICHER (merged path) ── the authoritative context-aware records. `enriched`
    // marks an enricher segment (clean transcript + diarization); `audioSource` says whether it
    // was real in-room speech, played media (a TV/video/song), or a non-speech sound. `liveOnly`
    // marks the parakeet record as superseded (kept for the live addressed-latch/console, but the
    // enricher's record is the durable truth). `armedBy` = what triggered the batch.
    enriched?: boolean; audioSource?: 'speech' | 'media' | 'sound'; liveOnly?: boolean; armedBy?: string;
    // the enricher's own confidence the transcript is what was really said (0..1). Low = the model
    // was guessing on unclear/far audio — shown but visually de-emphasised, not hidden.
    transcriptConf?: number;
    // DEBUG (enricher): voicedPct = how much of the batch window was actually voiced (low = the
    // window was mostly silence, so a full "conversation" here is a hallucination); sttWindow = the
    // raw parakeet STT that overlapped this window (compare enricher vs live STT; empty = no speech).
    voicedPct?: number; sttWindow?: string;
    // stamped by the brain when THIS addressed utterance actually WOKE the robot (a turn fired).
    wokeRobot?: boolean;
    // voice fingerprint (observe-only trial): the BEST enrolled candidate for this
    // utterance ('unknown' only on an empty gallery). match=true means the score
    // cleared VOICE_MATCH; below the bar the pill renders "name? score" (a near-miss).
    voice?: { name: string; score?: number; match?: boolean };
    // this speech row's utterance audio was saved (bounded dump) → the row gets a ▶.
    clip?: boolean;
    // ── ENRICHER CALL METADATA (the ONE Gemini call per debounced batch) ── every segment record
    // from ONE enricher call shares enrichBatchId (the batch's startedAtMs) — the GROUPING KEY that
    // lets the Studio collapse N per-utterance rows back into the single LLM call that produced them.
    // enrichModel/enrichMs/tokens/enrichPrompt describe THAT call (identical across the group).
    // Absent on pre-change history → each such record is its own single-item group; model falls back
    // to s.model.name, latency/tokens are simply omitted.
    enrichBatchId?: number; enrichModel?: string; enrichMs?: number; windowMs?: number;
    enrichPromptTokens?: number; enrichOutputTokens?: number; enrichTotalTokens?: number;
    enrichPromptChars?: number; enrichPrompt?: string;
    // ONE fused enriched record carries the call's utterances as segments[] + roll-ups.
    segments?: Array<{ fromMs?: number; toMs?: number; text?: string; speaker?: number;
      audioSource?: string; audioKind?: string; transcriptConf?: number; salience?: string;
      addressedToRobot?: boolean; addressConf?: number; directive?: string; summary?: string; echo?: boolean }>;
    hasSpeech?: boolean; maxSalience?: string;
    // the snapshot's own bus id (survives on records that carry one) — shown on the child as the
    // bus-item identity. Falls back to the row key when absent.
    id?: string;
    // ── BODY COMMAND (bodycmd) ── the servo-command audit log. `source` (who) + `priority`,
    // `outcome` (accepted/rejected/dropped) + `blockedBy` (who won the lease on a reject) are
    // EXECUTOR facts; `relative`/`reason` are SOURCE-authored (meta). base/target/delta are
    // absolute degrees per joint; pan/tilt/facing = resulting gaze.
    outcome?: 'accepted' | 'rejected-priority' | 'dropped-offline';
    // who issued the command — a string on the PAYLOAD (distinct from the snapshot's source.kind).
    source?: string;
    priority?: number; blockedBy?: { holder: string; priority: number };
    base?: { neck: number; foot: number }; target?: { neck: number; foot: number };
    delta?: { neck: number; foot: number }; relative?: boolean; reason?: string;
    pan?: number; tilt?: number; facing?: string; durationMs?: number;
  };
  id?: string;
}

/** Per-kind presentation. Add an entry to give a new pipeline a curated look;
 *  anything not listed still renders via KIND_FALLBACK (so the UI never breaks on
 *  an unknown stream). label = human name shown in the lane header. */
const KIND_META: Record<string, { icon: string; color: string; label: string }> = {
  vision:     { icon: '👁', color: '#dfe',    label: 'vision' },
  // 👂 enriched = the AUDIO ENRICHER's ONE lane — same record kind for speech / media / sound; the
  // content-type shows as an emoji badge on the row (🗣/📺/🎵/💥…). 🎙 STT = parakeet's live-only
  // reflex transcript (dimmed, superseded by the enricher). 🔊 sound = LEGACY standalone sound
  // records (pre-merge history) — new enricher sounds ride the enriched lane.
  enriched:    { icon: '👂', color: '#c9b6ff', label: 'enriched' },
  stt:         { icon: '🎙', color: '#9ecbff', label: 'STT (live)' },
  sound:       { icon: '🔊', color: '#b6d4ff', label: 'sound (legacy)' },
  identity:   { icon: '👤', color: '#ffd9a0', label: 'identity' },
  emotion:    { icon: '😮', color: '#ff9ed4', label: 'emotion' },
  bodymotion: { icon: '🤖', color: '#a0e0c0', label: 'bodymotion' },
};
const KIND_FALLBACK = { icon: '◇', color: '#bcd', label: '' };
function kindMeta(kind: string) {
  return KIND_META[kind] ?? { ...KIND_FALLBACK, label: kind };
}
/** Preferred lane/filter order; unknown (future) kinds sort after, alphabetically. */
const KIND_ORDER = ['vision', 'enriched', 'stt', 'sound', 'identity', 'emotion', 'bodymotion'];

/** Trim a model id to its recognizable short name (drops the org/quant suffix). */
function MODEL_SHORT(name: string): string {
  return name.replace(/^.*\//, '').replace(/-mlx.*$/i, '').replace(/-preview$/i, '');
}
/** Compact latency: ms under 1s, else seconds. */
function fmtMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

interface SummaryResult {
  summary: string; model: string; withKeyframes: boolean; error?: string;
  counts: { vision: number; speech: number; identity: number; emotion: number; bodymotion: number; keyframes: number };
  prompt: { system: string; transcript: string };
  window?: { from: string; to: string }; // exact IST bounds the server filtered on
}

/** One bot's on-disk perception history extent — from GET /api/perception/bots. Lets the console
 *  OFFER an offline bot as a source and bound its time-range picker (mirrors retention.ts BotHistory). */
interface BotHistory {
  bot: string;
  from: string | null; to: string | null; lastSeen: string | null;
  hasSummaries: boolean; days: number; bytes?: number; // bytes = on-disk size (vision frames dominate)
}

/** Read a param from the hash query (e.g. #perception?src=dock-redmi&hide=vision). */
function hashParam(key: string): string | null {
  const q = location.hash.split('?')[1];
  return q ? new URLSearchParams(q).get(key) : null;
}
/** Merge params into the hash query, preserving the bare view id. Empty value drops
 *  the key. Replaces history (no new entry per filter click). */
function setHashParams(patch: Record<string, string>): void {
  const [view, q] = location.hash.replace(/^#/, '').split('?');
  const params = new URLSearchParams(q ?? '');
  for (const [k, v] of Object.entries(patch)) { if (v) params.set(k, v); else params.delete(k); }
  const qs = params.toString();
  history.replaceState(null, '', `#${view}${qs ? `?${qs}` : ''}`);
}

/** now − ms, as IST ISO (+05:30) — matches the server's isoIst() exactly. */
function istIso(msAgo = 0): string {
  return new Date(Date.now() - msAgo + 5.5 * 3600_000).toISOString().replace('Z', '+05:30');
}

const WINDOWS: [number, string][] = [
  [60_000, '1m'], [300_000, '5m'], [600_000, '10m'], [1_800_000, '30m'], [3_600_000, '1h'],
];

/** A saved (frozen) snapshot bundle's metadata, for the A/B replay list. */
interface TakeMeta {
  name: string; savedAt: string;
  range: { from: string; to: string };
  counts: { vision: number; speech: number; identity: number; emotion: number; bodymotion: number; keyframes: number };
}

/** Known-faces gallery: each person has N enrolled samples (descriptor + maybe a
 *  photo). Legacy entries carry one shared photo, so most samples are photo-less. */
interface GallerySample { index: number; photo?: string }
interface GalleryPerson { name: string; samples: GallerySample[] }
/** Known-voices gallery: each person has N enrolled utterances (embedding + the
 *  transcript + audio clip it came from — the audio analog of the face sample's photo). */
interface VoicePerson { name: string; samples: { index: number; text?: string; clip?: string; addedAt: number }[] }
/** A recent fingerprinted utterance offered for enrollment ("which lines were you?"). */
interface VoiceRecent { id: number; text: string; durS: number }

/** GET /api/perception/:botId/perceive — the latest on-device MLKit face-track frame
 *  (the `perceive` stream, §7). `payload` mirrors the wire envelope; we read a glance. */
interface PerceiveFrame {
  ts: number;
  payload?: {
    faces?: Array<{ x: number; y: number; size: number; yaw?: number }>;
    zoom?: { ratio: number; min: number; max: number };
    emotion?: { kind: string; confidence: number };
    gesture?: { name: string; score: number };
    identity?: { name: string; confidence: number };
  };
}

/** GET /api/perception/sidecars — health of the two MLX apps. */
/** GET /api/perception/capabilities — the declarative "what can do this job, and what
 *  does it need" payload. The console renders engine choice ENTIRELY from this: which
 *  options exist, what each requires, and the live state of those requirements. Adding a
 *  provider (or a new requirement kind — Ollama, llama.cpp) is a server-side change. */
interface CapabilityDto {
  id: string; label: string; icon: string; purpose: string;
  order: number; switchable: boolean;
  /** a fuller explanation of what this capability does, shown under the row */
  detail?: string;
  /** false when the capability is configured but NOT running (the enricher, switched off) */
  enabled: boolean;
  toggleable: boolean;
  /** The knobs governing what this capability does ON ITS OWN — the summarizer's cadence,
   *  the enricher's trigger paths. Server-declared and rendered generically, so ONE panel
   *  owns every automatic behaviour. They used to be scattered across the page, which is
   *  how a ⏱ auto checkbox ended up far from the switch that outranked it. Posted back
   *  under the same keys. Kept open-ish for the same reason as `requires`: the server owns
   *  the vocabulary, and a kind this console cannot render is skipped, not fatal. */
  auto?: ({ key: string; kind: string; label: string; title?: string;
    value: number | boolean; options?: { value: number; label: string }[] })[];
  selected: string; effective: string; degraded?: string;
  /** the model the selected provider is loaded with, when it has a model choice */
  model?: string;
  providers: {
    id: string; label: string; note: string;
    needsProcess: boolean; sidecar?: string; ready: boolean; unmet: string[];
    costPerMonth?: string;
    models?: { id: string; label: string; note?: string }[];
    /** Kept OPEN on purpose. The server owns the requirement vocabulary, and the whole
     *  point of the registry is that a new kind (Ollama, llama.cpp, a remote box) is a
     *  server-side edit. A closed union here would silently drift from it — it already
     *  did, the first time the server grew 'inproc'. The console reads the kinds it can
     *  render and ignores the rest. */
    requires?: ({ type: string; label?: string; name?: string; keys?: string[];
      ramMb?: number; up?: boolean; healthUrl?: string; hint?: string })[];
  }[];
}

interface SidecarHealth {
  name: string; kind: string; url: string; up: boolean;
  model?: string | null; latencyMs?: number; error?: string;
}

/** GET/POST /api/perception/enricher — the live enricher control surface. `enabled` is legacy
 *  (the enricher is always on). `model` = the Gemini model. `speech`/`nonSpeech` are the two
 *  TRIGGER PATHS: speech = Path A (a parakeet speech endpoint — real in-room speech); nonSpeech =
 *  Path B (an acoustic/ambient event). Each gates whether that kind of audio reaches Gemini at
 *  all. Default speech on / nonSpeech off. */
interface EnricherState { enabled: boolean; model: string; speech: boolean; nonSpeech: boolean }
/** GET/POST /api/perception/vision-engine — which model interprets a vision window.
 *  `engine` is what was asked for; `effective` is what will actually run (they differ
 *  when gemini is selected without an API key, and `degraded` says why). */
/** What face recognition contributed to a vision window (perception/face-context.ts).
 *  Absent when the detector found nothing — which is itself the answer to "why is there
 *  no name?", so the row must say so rather than staying silent. */
interface FaceContextPayload {
  count: number;
  frames: { frame: number; faces: { name?: string; side: string; nearest?: { name: string; distance: number } }[] }[];
}

interface VisionEngineState {
  engine: 'qwen' | 'gemini'; effective: 'qwen' | 'gemini'; geminiModel: string;
  geminiKey: boolean; sidecarUrl: string; degraded?: string;
}
// (The auto-summary cadence DTO lived here. The /summary-schedule route still exists for
// API callers, but the console reads and writes the cadence through /capabilities now —
// one payload for every automatic knob, so the panel has one source of truth.)
/** GET/POST /api/perception/stt-engine — which model the speech sidecar loads.
 *  parakeet: faster, better on Indian-accented English, NO confidence metrics.
 *  whisper:  the only engine whose avg_logprob/no_speech_prob feed the gates. */

export function PerceptionStudio() {
  const client = useStationClient();
  const [publishing, setPublishing] = useState(false);
  const [base, setBase] = useState('');
  const [extra, setExtra] = useState('');
  const [saved, setSaved] = useState(false);
  const [tracks, setTracks] = useState<{ audio: boolean; video: boolean }>({ audio: false, video: false });
  const [micLevel, setMicLevel] = useState(0);
  const [resolution, setResolution] = useState<320 | 512>(512);
  const [snaps, setSnaps] = useState<Snapshot[]>([]);
  // Which SINGLE source the tab is scoped to: a bot/stream label (e.g. 'dock-redmi'
  // = a phone, 'console-perception' = this browser's cam/mic). One stream at a time —
  // to watch several at once, open multiple browser tabs with ?src=… . Empty until a
  // default is picked (first live bot, else this browser). Survives refresh via the
  // URL. The processors always run on EVERY live stream; this just focuses the view.
  const [source, setSource] = useState<string>(() => hashParam('src') ?? '');
  const [producers, setProducers] = useState<{ streamId: string; label: string; tracks: { audio: boolean; video: boolean }; decoded?: boolean }[]>([]);
  // Bots with PERSISTED history on disk (§7c) — the offline sources the console can review even
  // when nothing is live-streaming. Merged with `producers` below to build the selector, so an
  // offline bot is still selectable. Polled slowly (history changes slowly). [] until loaded.
  const [histBots, setHistBots] = useState<BotHistory[]>([]);
  // When the selected source is OFFLINE (history mode), the pinned window we're reviewing. null =
  // the bot's full retained span (the default the /history route fills in). Set by the range picker.
  const [histWindow, setHistWindow] = useState<{ from: string; to: string } | null>(null);
  // "Load earlier" for a LIVE bot: when on, the persisted history is fetched and merged BEHIND the
  // live ring, so a live bot's timeline reaches back past the ~1000-record ring into its on-disk
  // past — without leaving live mode (the video tile / enroll / flush stay). Off by default (the
  // resting live view is just "now"). Holds the fetched older records; [] when off / none.
  const [showLiveHistory, setShowLiveHistory] = useState(false);
  const [liveHistSnaps, setLiveHistSnaps] = useState<Snapshot[]>([]);

  // The SOURCE SELECTOR = live producers ∪ bots-with-history, deduped by bot label. A bot that
  // is BOTH live and has history shows once, marked live. Live-first, then history by recency.
  // (Declared before the effects that read the derived mode below.)
  const liveLabels = useMemo(
    () => new Set(producers.filter((p) => p.label !== STREAM_ID).map((p) => p.label)), [producers]);
  const sourceList = useMemo(() => {
    const live = producers.filter((p) => p.label !== STREAM_ID)
      .map((p) => ({ label: p.label, live: true, tracks: p.tracks, hist: histBots.find((h) => h.bot === p.label) }));
    const historyOnly = histBots.filter((h) => !liveLabels.has(h.bot))
      .map((h) => ({ label: h.bot, live: false, tracks: { audio: false, video: false }, hist: h }));
    return [...live, ...historyOnly];
  }, [producers, histBots, liveLabels]);
  // Is the currently-selected source LIVE (an active producer / the browser) or OFFLINE (history)?
  // Everything live-only (the video tile, enroll, flush-NOW, perceive) keys off this.
  const sourceIsLive = source === STREAM_ID || liveLabels.has(source);
  const historyMode = !!source && !sourceIsLive;
  const selectedHist = historyMode ? histBots.find((h) => h.bot === source) : undefined;
  // Timeline filter: the set of view-kinds currently HIDDEN (a checkbox per type,
  // data-driven — any kind present can be toggled, incl. future ones). Empty = all on.
  // Initialized from the URL so filters survive refreshes.
  const [hiddenKinds, setHiddenKinds] = useState<Set<string>>(
    () => new Set((hashParam('hide') ?? '').split(',').filter(Boolean)));
  // Summarize controls are collapsed by default — a compact button that expands its
  // window/model/keyframes inline, so the controls area stays small.
  const [showSummarizer, setShowSummarizer] = useState(false);
  // Audio enricher config panel (model select) — collapsed; the bar button toggles it.
  const [showEnricher, setShowEnricher] = useState(false);
  // Sidecar detail panel (model/latency + start/stop/restart) — collapsed; the bar
  // shows just status dots until opened.
  // ONE panel for every engine choice. Replaces three scattered places (a vision bar, a
  // separate stt bar, and a sidecar panel listing processes with no link to the choice
  // that needed them) — same decision, so one idiom and one location.
  const [showEngines, setShowEngines] = useState(false);
  const [caps, setCaps] = useState<CapabilityDto[]>([]);
  const [capBusy, setCapBusy] = useState<string | null>(null);
  // Vision-instruction editor — collapsed by default (the prompt is long); a bar
  // button reveals it below.
  const [showInstruction, setShowInstruction] = useState(false);
  // Known-faces gallery — collapsed; a bar button reveals it (enroll + manage).
  const [showFaces, setShowFaces] = useState(false);
  const [gallery, setGallery] = useState<GalleryPerson[]>([]);
  const [galleryOpen, setGalleryOpen] = useState<Set<string>>(new Set());
  // Known-voices gallery (voice fingerprints) — collapsed; a bar button reveals it.
  // Enrollment = naming recent fingerprinted utterances (same channel as matching).
  const [showVoices, setShowVoices] = useState(false);
  const [voiceGallery, setVoiceGallery] = useState<VoicePerson[]>([]);
  const [voiceRecent, setVoiceRecent] = useState<VoiceRecent[]>([]);
  const [voiceSel, setVoiceSel] = useState<Set<number>>(new Set());
  const [voiceEnrollName, setVoiceEnrollName] = useState('');
  const [voiceMsg, setVoiceMsg] = useState('');
  // LIVE STT — pushed on the `perception` bus the instant the STT processor emits
  // (final on VAD endpoint, + interims during a turn), so the studio shows speech in
  // REAL TIME instead of waiting for the 1.5s snapshot poll. Keyed by botId.
  const [liveStt, setLiveStt] = useState<{ botId: string; text: string; isFinal: boolean; ts: number; conf?: number } | null>(null);
  // LIVE on-device FACE-TRACK (the `perceive` stream, §7) for the selected bot — the
  // fast MLKit signal faceFollow steers on. Polled (not bus-pushed) since it's a glance,
  // not a log. Null = nothing arrived (or this source is the browser, not a bot).
  const [perceive, setPerceive] = useState<PerceiveFrame | null>(null);
  // Timeline image lightbox: the base64 frame currently viewed at original size (null = closed).
  // Any timeline thumbnail (gap sample, reused frames, filmstrip) opens it; Esc / click closes.
  const [zoomImg, setZoomImg] = useState<string | null>(null);
  // Per-row toggle: reveal the STT utterance a speech-details (audio) row rode on, inline.
  // ▶ enricher row audio: which rowKey is currently playing + one shared <audio> element.
  const [playingAudio, setPlayingAudio] = useState<string | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    if (!zoomImg) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setZoomImg(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoomImg]);
  const [autoScroll, setAutoScroll] = useState(true);
  const [limitToWindow, setLimitToWindow] = useState(false);
  // Collapse the top VIDEO + NOW block to reclaim vertical space for the snapshot timeline
  // (which then fills the remaining viewport). Persisted so the choice sticks across reloads.
  const [collapseTop, setCollapseTop] = useState<boolean>(() => localStorage.getItem('perc.collapseTop') === '1');
  useEffect(() => { localStorage.setItem('perc.collapseTop', collapseTop ? '1' : '0'); }, [collapseTop]);
  // Timeline order: newest-first (top) by default so the latest is visible without scrolling.
  // Toggle to chronological (oldest→newest). Persisted. Auto-scroll follows the "new" end.
  const [newestFirst, setNewestFirst] = useState<boolean>(() => localStorage.getItem('perc.newestFirst') !== '0');
  useEffect(() => { localStorage.setItem('perc.newestFirst', newestFirst ? '1' : '0'); }, [newestFirst]);
  const [enrollName, setEnrollName] = useState('');
  const [enrollMsg, setEnrollMsg] = useState('');
  // Frozen-take A/B replay: saved bundles + which one is loaded (null = live).
  const [takes, setTakes] = useState<TakeMeta[]>([]);
  const [activeTake, setActiveTake] = useState<string | null>(null);
  // Sidecar health (the two MLX apps — the only out-of-process pieces). Polled so
  // the studio shows up/down + model, with start/stop/restart buttons.
  const [sidecars, setSidecars] = useState<SidecarHealth[]>([]);
  const [sidecarBusy, setSidecarBusy] = useState<string | null>(null); // "<name>:<op>"
  // Background AUDIO interpreter (Gemini) — a live runtime toggle. enabled =
  // interpret significant acoustic windows online (kind/salience/summary + a cleaner
  // transcript; off = local Whisper only.
  const [enricher, setEnricher] = useState<EnricherState>({ enabled: false, model: 'gemini-2.5-flash-lite', speech: true, nonSpeech: false });
  const [enricherBusy, setEnricherBusy] = useState(false);
  // VISION ENGINE — which model interprets a window. Both are first-class; switching is
  // live (no restart). `effective` differs from `engine` when gemini is picked with no
  // API key, in which case the pipeline falls back to the sidecar rather than going blind.
  const [vision, setVision] = useState<VisionEngineState>({
    engine: 'gemini', effective: 'gemini', geminiModel: 'gemini-2.5-flash-lite', geminiKey: false, sidecarUrl: '',
  });
  // (The auto-summary cadence used to be local state here. It now rides in the
  // /capabilities payload with every other automatic knob, so there is one fetch and one
  // copy — the console holding its own copy of a server setting is what let the UI show
  // small.en while medium.en was loaded.)

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const mediaRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const meterRef = useRef<number | null>(null);
  const feedRef = useRef<HTMLDivElement>(null);

  // Load instruction + enricher state once.
  useEffect(() => {
    api.get<{ base: string; extra: string }>('/perception/instruction')
      .then((r) => { setBase(r.base); setExtra(r.extra); }).catch(() => {});
    api.get<EnricherState>('/perception/enricher')
      .then(setEnricher).catch(() => {});
    api.get<VisionEngineState>('/perception/vision-engine')
      .then(setVision).catch(() => {});
  }, []);

  // LIVE on-device face-track for the selected bot (the `perceive` stream): poll ~1 Hz
  // (it arrives ~1 Hz, deduped on the phone). Only for a real bot source — the browser
  // console stream has no on-device MLKit pass. Clears when the source changes.
  useEffect(() => {
    setPerceive(null);
    if (!source || source === STREAM_ID || !sourceIsLive) return; // no live face-track for an offline bot
    let alive = true;
    const tick = () => api.get<PerceiveFrame>(`/perception/${encodeURIComponent(source)}/perceive`)
      .then((r) => { if (alive) setPerceive(r.payload ? r : null); }).catch(() => {});
    tick();
    const t = setInterval(tick, 1000);
    return () => { alive = false; clearInterval(t); };
  }, [source, sourceIsLive]);

  // Known-faces gallery (load once + after each enroll).
  const loadGallery = useCallback(() => {
    api.get<{ people?: GalleryPerson[]; names?: string[] }>('/perception/gallery')
      .then((g) => setGallery(g.people ?? (g.names ?? []).map((name) => ({ name, samples: [] }))))
      .catch(() => {});
  }, []);
  useEffect(loadGallery, [loadGallery]);
  // Known-voices gallery + the recent fingerprinted utterances of the SELECTED bot
  // (the enroll pick-list). Recent refreshes on panel open + manual ⟳.
  const loadVoiceGallery = useCallback(() => {
    api.get<{ people?: VoicePerson[] }>('/perception/voice/gallery')
      .then((g) => setVoiceGallery(g.people ?? []))
      .catch(() => {});
  }, []);
  useEffect(loadVoiceGallery, [loadVoiceGallery]);
  const loadVoiceRecent = useCallback(() => {
    if (!source || source === STREAM_ID) { setVoiceRecent([]); return; }
    api.get<{ recent?: VoiceRecent[] }>(`/perception/voice/recent?bot=${encodeURIComponent(source)}`)
      .then((r) => setVoiceRecent(r.recent ?? []))
      .catch(() => {});
  }, [source]);
  useEffect(() => { if (showVoices) loadVoiceRecent(); }, [showVoices, loadVoiceRecent]);
  const enrollVoice = useCallback(async () => {
    const name = voiceEnrollName.trim();
    if (!name || !voiceSel.size) return;
    try {
      const r = await api.post<{ ok: boolean; enrolled: number }>('/perception/voice/enroll',
        { bot: source, name, ids: [...voiceSel] });
      setVoiceMsg(r.ok ? `✓ enrolled ${r.enrolled} utterance${r.enrolled === 1 ? '' : 's'} as ${name}` : '✗ enroll failed');
      setVoiceSel(new Set());
      loadVoiceGallery();
    } catch { setVoiceMsg('✗ enroll failed'); }
  }, [voiceEnrollName, voiceSel, source, loadVoiceGallery]);
  // Inline enroll/correct from a speech ROW's 🎙 pill: name THAT utterance's voice.
  // Works while the utterance is still in the service's enroll ring (last ~20 with
  // an embedding); older rows can't be enrolled (the embedding isn't retained).
  // Success paints the pill "name ✓ enrolled" immediately (a UI overlay — the
  // persisted record keeps what was believed at the time; the PROFILE changed).
  const [rowEnrolled, setRowEnrolled] = useState<Map<string, string>>(new Map());
  const enrollRowVoice = useCallback(async (snap: Snapshot, rowKey: string) => {
    const v = snap.payload.voice;
    const current = v && v.name !== 'unknown' ? v.name : '';
    const name = window.prompt(
      'This voice is… (name to enroll/correct — type "other" if it\'s NOT an enrolled person, e.g. a wrong Guru match):',
      current)?.trim();
    if (!name) return;
    try {
      const id = new Date(snap.interval.from).getTime();
      const r = await api.post<{ ok: boolean; enrolled: number; duplicates: number }>('/perception/voice/enroll',
        { bot: source, name, ids: [id] });
      // duplicates = this exact clip was already in the profile — honest label, not "✓ enrolled".
      if (r.ok) { setRowEnrolled((prev) => new Map(prev).set(rowKey, r.enrolled > 0 ? name : `${name} (already known)`)); loadVoiceGallery(); }
      else window.alert('Could not enroll — this utterance is no longer in the enroll buffer (only the last ~20 fingerprinted utterances can be named). Speak again and name the fresh row.');
    } catch { window.alert('Enroll failed (station unreachable?).'); }
  }, [source, loadVoiceGallery]);
  const forgetVoice = useCallback((name: string) => {
    api.post('/perception/voice/gallery/remove', { name }).then(loadVoiceGallery).catch(() => {});
  }, [loadVoiceGallery]);
  const removeVoiceSample = useCallback((name: string, index: number) => {
    api.post('/perception/voice/gallery/sample/remove', { name, index }).then(loadVoiceGallery).catch(() => {});
  }, [loadVoiceGallery]);
  const forgetFace = useCallback((name: string) => {
    api.post('/perception/gallery/remove', { name }).then(loadGallery).catch(() => {});
  }, [loadGallery]);
  const removeFaceSample = useCallback((name: string, index: number) => {
    api.post('/perception/gallery/sample/remove', { name, index }).then(loadGallery).catch(() => {});
  }, [loadGallery]);
  // Move ONE photo to another person (or a NEW name → creates them). Lets you fix
  // mislabeled captures + split a wrong photo out into the right person.
  const reassignSample = useCallback(async (from: string, index: number) => {
    const to = window.prompt(`This photo is actually… (type a name — new or existing):`)?.trim();
    if (!to) return;
    try {
      await api.post('/perception/gallery/sample/reassign', { from, index, to });
      loadGallery();
    } catch { /* */ }
  }, [loadGallery]);
  const renameFace = useCallback(async (from: string) => {
    const to = window.prompt(`Rename "${from}" to:`, from)?.trim();
    if (!to || to.toLowerCase() === from.toLowerCase()) {
      // same name, different case → still apply (canonicalizes display)
      if (to && to !== from) { await api.post('/perception/gallery/rename', { from, to }).catch(() => {}); loadGallery(); }
      return;
    }
    try {
      const r = await api.post<{ ok: boolean; merged: boolean }>('/perception/gallery/rename', { from, to });
      if (r.merged) window.alert(`Merged "${from}" into existing "${to}".`);
      loadGallery();
    } catch { /* */ }
  }, [loadGallery]);
  const toggleFace = useCallback((name: string) => setGalleryOpen((prev) => {
    const n = new Set(prev); n.has(name) ? n.delete(name) : n.add(name); return n;
  }), []);
  const cleanGallery = useCallback(async () => {
    // Drop photo-less samples too (the pre-fix descriptor-only ones) so every kept
    // sample is viewable. They still work for matching, so warn about the tradeoff.
    if (!window.confirm('Remove samples that have no photo?\n\nThey still help face matching, but can\'t be shown. Re-enrolling a person captures a photo on every angle.')) return;
    try {
      const r = await api.post<{ samples: number; people: number }>('/perception/gallery/clean', { photoless: true });
      window.alert(r.samples || r.people ? `Removed ${r.samples} photo-less/corrupt sample(s), ${r.people} now-empty person(s).` : 'Nothing to remove — every sample has a photo.');
      loadGallery();
    } catch { /* */ }
  }, [loadGallery]);

  // Persist source + timeline filters in the URL so they survive a refresh.
  useEffect(() => {
    setHashParams({
      src: source,
      hide: [...hiddenKinds].join(','),
    });
  }, [source, hiddenKinds]);

  // Flip the enricher model or its trigger-path gates (speech / non-speech) live.
  const setEnricherState = useCallback(async (patch: { enabled?: boolean; model?: string; speech?: boolean; nonSpeech?: boolean }) => {
    setEnricherBusy(true);
    try { setEnricher(await api.post<EnricherState>('/perception/enricher', patch)); }
    catch { /* leave prior state */ }
    finally { setEnricherBusy(false); }
  }, []);

  // Poll the LIVE snapshot ring (ordered by interval.from). Paused while a take is
  // loaded — then the feed holds the take's frozen records, not the live ring.
  useEffect(() => {
    if (activeTake) return; // showing frozen data; don't clobber it
    if (!source) { setSnaps([]); return; } // no source picked yet
    let alive = true;
    // OFFLINE: read the persisted timeline from disk once (history doesn't move) for the pinned
    // window (or the bot's full retained span if none picked). LIVE: poll the in-memory ring.
    if (historyMode) {
      const qs = new URLSearchParams({ bot: source });
      if (histWindow) { qs.set('from', histWindow.from); qs.set('to', histWindow.to); }
      api.get<{ records: Snapshot[] }>(`/perception/history?${qs.toString()}`)
        .then((r) => { if (alive) setSnaps(r.records ?? []); }).catch(() => { if (alive) setSnaps([]); });
      return () => { alive = false; };
    }
    const q = `limit=400&bot=${encodeURIComponent(source)}`;
    const load = () => api.get<Snapshot[]>(`/perception/snapshots?${q}`)
      .then((r) => { if (alive) setSnaps(r); }).catch(() => {});
    load();
    const t = setInterval(load, 1500);
    return () => { alive = false; clearInterval(t); };
  }, [activeTake, source, historyMode, histWindow]);

  // LIVE + "load earlier": fetch the bot's persisted history ONCE (it's the past — doesn't move)
  // when the toggle is on, to merge behind the ring below. Cleared when off / source changes / take.
  useEffect(() => {
    if (!showLiveHistory || historyMode || activeTake || !source || source === STREAM_ID) {
      setLiveHistSnaps([]); return;
    }
    let alive = true;
    api.get<{ records: Snapshot[] }>(`/perception/history?bot=${encodeURIComponent(source)}`)
      .then((r) => { if (alive) setLiveHistSnaps(r.records ?? []); }).catch(() => { if (alive) setLiveHistSnaps([]); });
    return () => { alive = false; };
  }, [showLiveHistory, historyMode, activeTake, source]);
  // Reset the live-history toggle when the source changes (a new bot, fetch afresh on demand).
  useEffect(() => { setShowLiveHistory(false); }, [source]);

  // Poll the live producers (the sources to choose from): every bot streaming +
  // this console's own browser stream if started. (perception-pipeline §1a)
  useEffect(() => {
    let alive = true;
    const load = () => Promise.all([
      api.get<{ producers?: { streamId: string; label: string; tracks: { audio: boolean; video: boolean } }[] }>('/media/status').catch(() => ({ producers: [] })),
      // decoded transports (the rover's binary ingest) aren't SFU producers —
      // union the perception seam's active sources so they show LIVE too.
      api.get<Array<{ streamId: string; botId: string; kinds: string[]; decoded: boolean }>>('/perception/live').catch(() => []),
    ]).then(([m, live]) => {
      if (!alive) return;
      const prods: { streamId: string; label: string; tracks: { audio: boolean; video: boolean }; decoded?: boolean }[] = m.producers ?? [];
      const haveId = new Set(prods.map((p) => p.streamId));
      // Collapse a decoded source into an existing SFU chip for the SAME bot (one
      // bot with both an SFU phone and a decoded node = one chip). Keyed on the
      // SFU producer LABELS only — NOT on decoded labels — so two distinct
      // decoded boards that momentarily resolve to the same botId (mid re-bind)
      // each keep their own chip (deduped by streamId, which is unique).
      const sfuLabels = new Set(prods.map((p) => p.label));
      for (const s of Array.isArray(live) ? live : []) {
        // skip: already known by stream id, unresolved bot (blank-chip sentinel),
        // or an SFU producer already representing this bot.
        if (haveId.has(s.streamId) || !s.botId || sfuLabels.has(s.botId)) continue;
        haveId.add(s.streamId);
        prods.push({
          streamId: s.streamId,
          label: s.botId,
          tracks: { audio: s.kinds.includes('audio'), video: s.kinds.includes('video') },
          decoded: true,
        });
      }
      setProducers(prods);
    }).catch(() => {});
    load();
    const t = setInterval(load, 3000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  // Poll the bots with PERSISTED history (the OFFLINE sources). Slow — history changes slowly and
  // this only gates what's selectable, not the live feed. (perception-pipeline §7c)
  useEffect(() => {
    let alive = true;
    const load = () => api.get<BotHistory[]>('/perception/bots')
      .then((r) => { if (alive) setHistBots(Array.isArray(r) ? r : []); }).catch(() => {});
    load();
    const t = setInterval(load, 15_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  // Default the source once sources are known (no ?src= in the URL): prefer the first live remote
  // bot, else this browser if it's streaming, else the most-recent bot with history. So the
  // console is useful even with nothing live right now. Single-stream view — no 'all'.
  useEffect(() => {
    if (source) return;
    const bot = producers.find((p) => p.label !== STREAM_ID);
    if (bot) setSource(bot.label);
    else if (producers.some((p) => p.label === STREAM_ID)) setSource(STREAM_ID);
    else if (histBots.length) setSource(histBots[0]!.bot); // most-recently-seen (server-sorted)
  }, [producers, histBots, source]);

  // Reset the history window when the source changes (a new bot has a different span).
  useEffect(() => { setHistWindow(null); }, [source]);

  // Poll the capability payload: it carries both the CHOICE and the live state of what
  // each choice needs, so one request keeps the whole panel honest.
  useEffect(() => {
    let alive = true;
    const load = () => api.get<CapabilityDto[]>('/perception/capabilities')
      .then((r) => { if (alive) setCaps(r); }).catch(() => {});
    load();
    const t = setInterval(load, 4000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  /** Change a capability's provider or model, then refetch so the row shows what the
   *  server RESOLVED (a no-key fallback, a restarted sidecar) rather than what we asked. */
  const setCapability = useCallback(async (
    capId: string,
    body: { provider?: string; model?: string; enabled?: boolean;
      /** automatic-behaviour knobs, keyed exactly as the GET advertised them */
      auto?: Record<string, number | boolean> },
  ) => {
    setCapBusy(capId);
    try { await api.post(`/perception/capabilities/${capId}`, body); }
    catch { /* the refetch below surfaces the real state */ }
    finally {
      setCapBusy(null);
      try { setCaps(await api.get<CapabilityDto[]>('/perception/capabilities')); } catch { /* */ }
      try { setSidecars(await api.get<SidecarHealth[]>('/perception/sidecars')); } catch { /* */ }
      // The enricher's own panel still renders trigger state (as prose now, not controls),
      // and that state is only reachable via its own route — so re-read it here rather
      // than leaving a second copy to drift until something else happens to refresh it.
      if (capId === 'enricher') {
        try { setEnricher(await api.get<EnricherState>('/perception/enricher')); } catch { /* */ }
      }
    }
  }, []);

  // Poll sidecar health (every 4s — a /health ping each; cheap).
  useEffect(() => {
    let alive = true;
    const load = () => api.get<SidecarHealth[]>('/perception/sidecars')
      .then((r) => { if (alive) setSidecars(r); }).catch(() => {});
    load();
    const t = setInterval(load, 4000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  // Start/stop/restart a sidecar, then refresh health (the new state shows after the
  // model loads — qwen ~10s; the 4s poll will catch it, this nudges it faster).
  const sidecarOp = useCallback(async (name: string, op: 'start' | 'stop' | 'restart') => {
    setSidecarBusy(`${name}:${op}`);
    try { await api.post(`/perception/sidecars/${name}/${op}`, {}); }
    catch { /* surfaced via the next health poll */ }
    finally {
      setSidecarBusy(null);
      try { setSidecars(await api.get<SidecarHealth[]>('/perception/sidecars')); } catch { /* */ }
    }
  }, []);

  // The list no longer has its own scroll — the page (<main>) scrolls. Auto-scroll follows the
  // "new" end by scrolling main: newest-first → to the top of the list; chronological → bottom.
  const scroller = () => feedRef.current?.closest('main') ?? null;
  useEffect(() => {
    if (!autoScroll) return;
    const m = scroller(); const list = feedRef.current;
    if (!m || !list) return;
    m.scrollTop = newestFirst ? 0 : m.scrollHeight;
  }, [snaps, autoScroll, hiddenKinds, newestFirst, collapseTop]);

  useEffect(() => {
    const m = scroller();
    if (!m) return;
    const onScroll = () => {
      // "at the new end?" — near the top when newest-first, near the bottom when chronological.
      const atNewEnd = newestFirst ? m.scrollTop < 40 : m.scrollHeight - m.scrollTop - m.clientHeight < 40;
      setAutoScroll(atNewEnd);
    };
    m.addEventListener('scroll', onScroll, { passive: true });
    return () => m.removeEventListener('scroll', onScroll);
  }, [newestFirst]);

  // Live mic VU meter — confirms the mic is actually capturing.
  const startMicMeter = useCallback((media: MediaStream) => {
    const aTrack = media.getAudioTracks()[0];
    if (!aTrack) return;
    const acx = new AudioContext();
    const an = acx.createAnalyser(); an.fftSize = 512;
    acx.createMediaStreamSource(new MediaStream([aTrack])).connect(an);
    const data = new Uint8Array(an.frequencyBinCount);
    const loop = () => {
      an.getByteTimeDomainData(data);
      let peak = 0; for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
      setMicLevel(peak / 128);
      meterRef.current = requestAnimationFrame(loop);
    };
    loop();
  }, []);

  // ---- publish mic+cam to the SFU (the one capture path) ----------------- //
  const start = useCallback(async () => {
    const media = await navigator.mediaDevices.getUserMedia({
      video: { width: resolution, height: Math.round(resolution * 0.75), frameRate: 15 },
      audio: { channelCount: 1, sampleRate: 48000, echoCancellation: true },
    });
    mediaRef.current = media;
    if (videoRef.current) { videoRef.current.srcObject = media; void videoRef.current.play().catch(() => {}); }
    setTracks({ audio: media.getAudioTracks().length > 0, video: media.getVideoTracks().length > 0 });
    startMicMeter(media);

    const pc = new RTCPeerConnection();
    pcRef.current = pc;
    for (const track of media.getTracks()) pc.addTrack(track, media);
    pc.onicecandidate = (e) => {
      if (e.candidate) client.publish('media', 'producer-ice', { streamId: STREAM_ID, candidate: e.candidate.toJSON() });
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    client.publish('media', 'producer-offer', { streamId: STREAM_ID, label: 'console-perception', sdp: offer.sdp });
    setPublishing(true);
  }, [client, resolution, startMicMeter]);

  const stop = useCallback(() => {
    client.publish('media', 'bye', { role: 'app', streamId: STREAM_ID });
    pcRef.current?.close(); pcRef.current = null;
    mediaRef.current?.getTracks().forEach((t) => t.stop()); mediaRef.current = null;
    if (meterRef.current) cancelAnimationFrame(meterRef.current);
    setTracks({ audio: false, video: false }); setMicLevel(0);
    setPublishing(false);
  }, [client]);

  useEffect(() => () => stop(), [stop]);

  // LIVE STT push — the perception bus emits a `transcript` result the moment STT
  // produces text (no poll wait). Show it instantly in ● Now for the selected source.
  useStationEvents('perception', useCallback((e) => {
    if (e.kind === 'enroll-result') { loadGallery(); loadVoiceGallery(); return; }
    if (e.kind !== 'transcript') return;
    const r = e.payload as { botId?: string; ts?: number; confidence?: number; payload?: { text?: string; isFinal?: boolean } } | null;
    const text = r?.payload?.text?.trim();
    if (!r?.botId || !text) return;
    setLiveStt({ botId: r.botId, text, isFinal: !!r.payload?.isFinal, ts: r.ts ?? 0, conf: r.confidence });
  }, [loadGallery, loadVoiceGallery]));

  // SFU's producer-answer/ice for our one producer PC.
  useStationEvents('media', useCallback((e) => {
    const p = e.payload as Record<string, unknown> | null;
    const pc = pcRef.current;
    if (!pc) return;
    if (e.kind === 'producer-answer' && p?.sdp) {
      void pc.setRemoteDescription({ type: 'answer', sdp: p.sdp as string }).catch(() => {});
    } else if (e.kind === 'producer-ice' && p?.candidate) {
      void pc.addIceCandidate(p.candidate as RTCIceCandidateInit).catch(() => {});
    }
  }, []));

  // Resolution change → republish so the new res reaches the model.
  const switchResolution = useCallback((res: 320 | 512) => {
    setResolution(res);
    if (publishing) { stop(); setTimeout(() => void start(), 300); }
  }, [publishing, stop, start]);

  const saveInstruction = useCallback(async () => {
    const r = await api.post<{ base: string; extra: string }>('/perception/instruction', { extra });
    setExtra(r.extra);
    setSaved(true); setTimeout(() => setSaved(false), 2000);
  }, [extra]);

  const clearSnaps = useCallback(async () => {
    setSnaps([]);
    try { await api.post('/perception/snapshots/clear', {}); } catch { /* */ }
  }, []);

  // ---- summarization playground ----------------------------------------- //
  const [sumWindow, setSumWindow] = useState(60_000); // ms
  const [sumKeyframes, setSumKeyframes] = useState(false);
  const [sumModel, setSumModel] = useState('gemini-2.5-flash');
  const [sumBusy, setSumBusy] = useState(false);
  const [sumResult, setSumResult] = useState<SummaryResult | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);
  // Progress phase shown while a Summarize is running (null when idle).
  const [sumPhase, setSumPhase] = useState<null | 'flushing' | 'thinking'>(null);
  // The window FROZEN at the last Summarize click — the log pins to this (not a
  // sliding now−w), so what you see == what the LLM got. null = follow live.
  const [pinnedWindow, setPinnedWindow] = useState<{ from: string; to: string } | null>(null);

  // A take is a FROZEN snapshot bundle. When one is loaded, Summarize runs against
  // the take (same fixed input) instead of the live window — true A/B comparison.
  const refreshTakes = useCallback(async () => {
    try { setTakes(await api.get<TakeMeta[]>('/perception/takes')); } catch { /* */ }
  }, []);
  useEffect(() => { void refreshTakes(); }, [refreshTakes]);

  // `windowMs` overrides the selected window for a one-click "summarize last N" — the
  // state setter from the same click hasn't landed yet, so we cannot read sumWindow here.
  const runSummary = useCallback(async (windowMs?: number) => {
    const win = windowMs ?? sumWindow;
    setSumBusy(true); setSumResult(null);
    try {
      let r: SummaryResult;
      if (activeTake) {
        // Frozen take: bounds are the take's own; nothing to flush or pin.
        setSumPhase('thinking');
        r = await api.post<SummaryResult>('/perception/takes/summarize',
          { name: activeTake, withKeyframes: sumKeyframes, maxKeyframes: 6, model: sumModel });
      } else if (historyMode) {
        // OFFLINE: nothing to flush (no live stream). Summarize the pinned history window (or the
        // bot's full retained span). The server's summarize route falls back to on-disk records
        // for an offline bot, so this re-narrates persisted history through the same summarizer.
        setSumPhase('thinking');
        const from = histWindow?.from ?? selectedHist?.from ?? istIso(win);
        const to = histWindow?.to ?? selectedHist?.to ?? istIso(0);
        setPinnedWindow({ from, to });
        r = await api.post<SummaryResult>('/perception/snapshots/summarize',
          { fromIso: from, toIso: to, withKeyframes: sumKeyframes, maxKeyframes: 6, model: sumModel, bot: source });
      } else {
        // 1) FLUSH the in-flight tail: force-commit the open utterance + a fresh
        //    one-shot vision analysis, so the freshest moment ("right now") is in
        //    the store. Without this, the loop's in-flight cycle (~3-6s) is missed.
        setSumPhase('flushing');
        const realStreamId = snaps[snaps.length - 1]?.source.id;
        try { await api.post('/perception/snapshots/flush', { streamId: realStreamId }); }
        catch { /* flush is best-effort; summarize what's there */ }
        // 2) Pin the window NOW (after the flush committed) and summarize that exact
        //    range — the log freezes to the same window the server filtered.
        setSumPhase('thinking');
        const to = istIso(0), from = istIso(win);
        setPinnedWindow({ from, to });
        r = await api.post<SummaryResult>('/perception/snapshots/summarize',
          { fromIso: from, toIso: to, withKeyframes: sumKeyframes, maxKeyframes: 6, model: sumModel, bot: source });
      }
      setSumResult(r);
    } catch (e) { setSumResult({ summary: '', error: String(e), model: '', withKeyframes: false,
      counts: { vision: 0, speech: 0, identity: 0, emotion: 0, bodymotion: 0, keyframes: 0 }, prompt: { system: '', transcript: '' } }); }
    setSumPhase(null); setSumBusy(false);
  }, [sumWindow, sumKeyframes, sumModel, activeTake, snaps, source, historyMode, histWindow, selectedHist]);

  // Changing the window picker (or window-only toggle off) un-pins → log follows live again.
  const pickWindow = useCallback((ms: number) => { setSumWindow(ms); setPinnedWindow(null); }, []);

  // Save the current view to a named take. If a take is loaded, save the live
  // window; otherwise freeze the selected summarize window.
  const saveTake = useCallback(async () => {
    const name = window.prompt('Name this take (e.g. "coding-session", "two-people"):');
    if (!name?.trim()) return;
    try {
      await api.post('/perception/takes/save', { name: name.trim(), windowMs: sumWindow });
      await refreshTakes();
    } catch (e) { window.alert(`save failed: ${e}`); }
  }, [sumWindow, refreshTakes]);

  // Load a take's records into the log (so the feed shows exactly the frozen data),
  // and pin Summarize to it. Click the active take again to return to live.
  const loadTake = useCallback(async (name: string) => {
    if (activeTake === name) { setActiveTake(null); return; } // toggle back to live
    try {
      const t = await api.get<{ records: Snapshot[] }>(`/perception/takes/load?name=${encodeURIComponent(name)}`);
      setSnaps(t.records); setActiveTake(name); setSumResult(null);
    } catch (e) { window.alert(`load failed: ${e}`); }
  }, [activeTake]);

  const deleteTake = useCallback(async (name: string) => {
    if (!window.confirm(`Delete take "${name}"?`)) return;
    try { await api.post('/perception/takes/delete', { name }); if (activeTake === name) setActiveTake(null); await refreshTakes(); }
    catch { /* */ }
  }, [activeTake, refreshTakes]);

  // Enroll the face in the live stream under a name (so vision says "Guru", not
  // "a person"). Uses the running WebRTC producer's current frame.
  const enroll = useCallback(async () => {
    const name = enrollName.trim();
    if (!name) return;
    // Use the REAL stream id the processors see (the WS peer id), read from the
    // latest snapshot's source — not our payload STREAM_ID, which the SFU rekeys.
    const realStreamId = snaps[snaps.length - 1]?.source.id;
    if (!realStreamId) { setEnrollMsg('✗ no live stream yet'); setTimeout(() => setEnrollMsg(''), 3000); return; }
    try {
      const r = await api.post<{ ok: boolean; reason?: string }>('/perception/enroll',
        { streamId: realStreamId, name });
      setEnrollMsg(r.ok ? `✓ enrolled ${name}` : `✗ ${r.reason ?? 'failed'}`);
      if (r.ok) { setEnrollName(''); loadGallery(); } // reflect the new face immediately
    } catch { setEnrollMsg('✗ error'); }
    setTimeout(() => setEnrollMsg(''), 3000);
  }, [enrollName, snaps, loadGallery]);

  // The remote bot currently in view (undefined for 'this browser' → local preview,
  // or if the selected source isn't producing right now). Single stream — one tile.
  const selectedProducer = source && source !== STREAM_ID
    ? producers.find((p) => p.label === source) : undefined;

  // Ordered by start; latest of each modality for the live captions. In LIVE + "load earlier" mode,
  // merge the on-disk history BEHIND the ring (older records the ring no longer holds). DEDUP the
  // whole set by content key (from|to|source.id|kind), which removes BOTH the live↔history overlap
  // (a record persisted to disk AND still in the ring) AND within-history duplicates (a crash-replay
  // can append the same span-summary twice). The live copy is seen first so it wins. Without this,
  // the boundary rows render twice and the day-divider lands on the wrong instance.
  const recKey = (r: Snapshot) => `${r.interval.from}|${r.interval.to}|${r.source.id}|${r.source.kind}`;
  const seenKeys = new Set<string>();
  const merged = (liveHistSnaps.length ? [...snaps, ...liveHistSnaps] : snaps)
    .filter((r) => { const k = recKey(r); if (seenKeys.has(k)) return false; seenKeys.add(k); return true; });
  // Per-row ORIGIN: in "load earlier" mode a live bot's timeline mixes ring rows (live) with
  // rows fetched from disk (liveHistSnaps) merged behind them. Keys that came ONLY from the disk
  // fetch mark the from-disk rows, so each row can show a small live-vs-history indicator bar.
  // (A whole offline bot is uniformly history; a live bot without "load earlier" is uniformly live.)
  const liveHistKeys = new Set(liveHistSnaps.map(recKey));
  const rowIsHistory = (r: Snapshot) => historyMode || liveHistKeys.has(recKey(r));
  const ordered = [...merged].sort((a, b) =>
    a.interval.from < b.interval.from ? -1 : a.interval.from > b.interval.from ? 1 : 0);

  // Expand snapshots into TIMELINE ROWS. STT and the background AUDIO read are
  // separate row types even though they ride one 'speech' snapshot: an upgraded
  // utterance yields BOTH a 🎙 STT row (the live engine's transcript) AND a 🔊 audio
  // row (the interpreter's kind/salience/summary + cleaner transcript). Every other
  // kind (incl. standalone 'sound' events) is one row, keyed by its own kind.
  const rows: { snap: Snapshot; viewKind: string }[] = ordered.flatMap((s) => {
    // ONE 👂 enriched lane for EVERYTHING the audio enricher emits — speech, played media, or a
    // non-speech sound. It's one record kind ('enriched'); WHAT it contains is the `audioSource`
    // field, shown as an emoji badge on the row (not a separate lane).
    if (s.source.kind === 'enriched') return [{ snap: s, viewKind: 'enriched' }];
    // parakeet's live-only record → the 🎙 STT lane (dimmed, superseded by the enricher).
    if (s.source.kind === 'speech') return [{ snap: s, viewKind: 'stt' }];
    return [{ snap: s, viewKind: s.source.kind }];
  });
  // The view-kinds actually present (for the data-driven filter checkboxes), in
  // preferred order, then any unknown kind alphabetically.
  const presentKinds = [...new Set(rows.map((r) => r.viewKind))].sort((a, b) => {
    const ia = KIND_ORDER.indexOf(a), ib = KIND_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return a.localeCompare(b);
  });
  // When "limit to window" is on, show ONLY the records the LLM would get. After a
  // Summarize, pin to the FROZEN window the server actually used (pinnedWindow /
  // sumResult.window) so the log matches the summary exactly; before that, preview
  // the sliding now−w window. Overlap-based (a record counts if any part is inside),
  // matching the server's store.inWindow — so straddling records aren't dropped.
  const win = sumResult?.window ?? pinnedWindow;
  const from = win?.from ?? istIso(sumWindow);
  const to = win?.to ?? istIso(0);
  const filteredRaw = rows
    .filter((r) => !hiddenKinds.has(r.viewKind))
    .filter((r) => !limitToWindow || (r.snap.interval.to >= from && r.snap.interval.from <= to));
  // COLLAPSE consecutive frame-accounting GAP rows of the same kind into ONE line. The server
  // flushes a static stretch every ~30s (GAP_MAX_MS), so a long quiet period lands as several
  // adjacent no-change records — but the reader wants a single "nothing from A to B" line, not
  // a stack. Merge runs of the same gapKind (broken by any inference/self-motion/other row):
  // widen the interval to [firstFrom, lastTo] and sum the probe counts.
  const filtered: typeof filteredRaw = [];
  for (const r of filteredRaw) {
    const p = r.snap.payload as { gap?: boolean; gapKind?: string; gapProbes?: number };
    const prev = filtered[filtered.length - 1];
    const pp = prev?.snap.payload as { gap?: boolean; gapKind?: string; gapProbes?: number } | undefined;
    if (p.gap && pp?.gap && pp.gapKind === p.gapKind) {
      // extend the previous merged gap row in place (clone so we don't mutate the store)
      const merged = { ...prev!, snap: { ...prev!.snap,
        interval: { ...prev!.snap.interval, to: r.snap.interval.to,
          durationMs: new Date(r.snap.interval.to).getTime() - new Date(prev!.snap.interval.from).getTime() },
        payload: { ...prev!.snap.payload, gapProbes: (pp.gapProbes ?? 0) + (p.gapProbes ?? 0) } } };
      filtered[filtered.length - 1] = merged;
    } else {
      filtered.push(r);
    }
  }
  // Reverse AFTER collapsing (collapse needs chronological adjacency) so newest is on top.
  if (newestFirst) filtered.reverse();

  // ONE enricher LLM call = ONE 'enriched' record (segments[] carried inside it) = ONE row. No
  // display-time grouping/reassembly any more — the server writes the fused record, so a row maps 1:1
  // to a call. The row renders via <EnrichedRow>, expanding into its payload.segments[] (the utterances).

  const latestVision = [...ordered].reverse().find((s) => s.source.kind === 'vision');
  const istTime = (iso: string) => iso.slice(11, 19);
  // The DAY of a row (YYYY-MM-DD). Rows show TIME only (compact); a date DIVIDER is inserted
  // wherever the day changes down the list — so a timeline that spans days (e.g. live "now" merged
  // with loaded history from days ago) is never ambiguous, without dating every single row.
  const istDay = (iso: string) => iso.slice(0, 10);
  const dayLabel = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00+05:30`)
    .toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  // For each displayed ROW index, the day-divider label to render BEFORE it (null = same day as prev).
  // The first row always gets its date, so the reader is never guessing the top of the list.
  const dividerBefore: (string | null)[] = filtered.map((r, i) =>
    (i === 0 || istDay(r.snap.interval.from) !== istDay(filtered[i - 1]!.snap.interval.from))
      ? dayLabel(r.snap.interval.from) : null);
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  // epoch ms → IST clock. `full` keeps milliseconds (HH:MM:SS.mmm) for the summary line;
  // default is HH:MM:SS for the small per-frame chips. IST because the whole console is IST
  // (matches the row timestamps, which are the server's isoIst()).
  const istClockMs = (ms: number, full = false) =>
    new Date(ms + 5.5 * 3600_000).toISOString().slice(11, full ? 23 : 19);
  // Falls back to the CONFIGURED engine, not a hardcoded model: with two switchable
  // engines, guessing 'qwen' mislabels every gemini record before the first one lands.
  const visionModel = latestVision?.model.name ?? snaps.find((s) => s.source.kind === 'vision')?.model.name
    ?? (vision.effective === 'gemini' ? vision.geminiModel : 'qwen2.5-vl');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <style>{`
        @keyframes perc-spin { to { transform: rotate(360deg); } }
        .perc-spin { animation: perc-spin 0.7s linear infinite; }
        @keyframes perc-indeterminate { 0% { left: -30px; } 100% { left: 80px; } }
        .perc-indeterminate { animation: perc-indeterminate 1s ease-in-out infinite; }
      `}</style>
      {/* ONE compact control bar. Left: SOURCE chips (the primary control — what you're
          watching). Right (secondary): Summarize, the enricher toggle, and tiny
          sidecar status dots. Everything that expands (Summarize options, takes,
          result) drops BELOW this bar, only when opened — so the resting height is one
          row, not three stacked panels. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        padding: '6px 10px', background: '#0b0e16', border: '1px solid #1c2233', borderRadius: 10 }}>
        {/* SOURCE chips — one stream at a time. LIVE producers + bots with persisted HISTORY
            (offline, reviewable). A live bot is marked ●; a history-only bot 🕓 with its span.
            (Watch several → open more tabs with ?src=… ; there is no merged 'all' view.) */}
        {sourceList.map((s) => (
          <SourceChip key={s.label} active={source === s.label} onClick={() => setSource(s.label)}
            title={s.live
              ? `live — ${s.tracks.audio ? '🎙 audio ' : ''}${s.tracks.video ? '📹 video' : ''}`
              : `offline — persisted history${s.hist?.lastSeen ? `, last seen ${s.hist.lastSeen.slice(0, 16).replace('T', ' ')}` : ''}`}>
            {s.live ? '📱' : '🕓'} {s.label}
            {s.live
              ? <>{s.tracks.video ? ' 📹' : ''}{s.tracks.audio ? ' 🎙' : ''} ●</>
              : <span style={{ opacity: 0.6 }}> history</span>}
          </SourceChip>
        ))}
        <SourceChip active={source === STREAM_ID} onClick={() => setSource(STREAM_ID)}
          title={publishing ? 'this laptop is streaming' : 'start the stream below to feed it'}>
          🖥 this browser{publishing ? ' ●' : ''}
        </SourceChip>
        {historyMode &&
          <span style={{ fontSize: 11, color: '#ffc454' }}
            title="This bot isn't streaming now — showing its persisted perception history">🕓 offline · history</span>}

        {/* secondary controls, pushed right — compact, small font, each labeled */}
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11 }}>
          {/* VISION INSTRUCTION — toggles the prompt editor below the bar */}
          <button onClick={() => setShowInstruction((v) => !v)}
            title="Steer the vision model's instruction"
            style={{ padding: '4px 10px', borderRadius: 8, fontSize: 11, cursor: 'pointer',
              background: showInstruction ? '#1e3a5f' : '#13243a', color: '#cfe', border: '1px solid #2c4a6f' }}>
            👁 vision prompt {showInstruction ? '▾' : '▸'}
          </button>
          {/* KNOWN FACES — enroll + manage the gallery, below the bar */}
          <button onClick={() => setShowFaces((v) => !v)}
            title="Enrolled faces — enroll the current source, view/forget"
            style={{ padding: '4px 10px', borderRadius: 8, fontSize: 11, cursor: 'pointer',
              background: showFaces ? '#1e3a5f' : '#13243a', color: '#cfe', border: '1px solid #2c4a6f' }}>
            👤 faces ({gallery.length}) {showFaces ? '▾' : '▸'}
          </button>
          {/* KNOWN VOICES — voice fingerprints: enroll by naming recent utterances */}
          <button onClick={() => setShowVoices((v) => !v)}
            title="Enrolled voices — speak to the bot, then name your recent utterances"
            style={{ padding: '4px 10px', borderRadius: 8, fontSize: 11, cursor: 'pointer',
              background: showVoices ? '#1e3a5f' : '#13243a', color: '#cfe', border: '1px solid #2c4a6f' }}>
            🎙 voices ({voiceGallery.length}) {showVoices ? '▾' : '▸'}
          </button>
          {/* SUMMARIZE — toggles its options/result below the bar */}
          <button onClick={() => setShowSummarizer((v) => !v)} disabled={sumBusy}
            title="Summarize the recent window (expand for window/model/keyframes)"
            style={{ padding: '4px 10px', borderRadius: 8, fontSize: 11, cursor: sumBusy ? 'default' : 'pointer',
              background: showSummarizer ? '#1e3a5f' : '#13243a', color: '#cfe', border: '1px solid #2c4a6f' }}>
            🧠 summarize {showSummarizer ? '▾' : '▸'}
          </button>
          {/* AUDIO ENRICHER — active only while a trigger path (speech/non-speech) is on;
              with both off (the default since the voice-fingerprint cutover) it makes zero
              Gemini calls and the pill reads OFF/gray. Click for the config panel. */}
          <button onClick={() => setShowEnricher((v) => !v)}
            title={(enricher.speech || enricher.nonSpeech)
              ? `audio enricher · model ${enricher.model} — click for config`
              : 'audio enricher OFF (no trigger paths — zero Gemini calls) — click for config'}
            style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 10px', borderRadius: 8, fontSize: 11, cursor: 'pointer',
              ...((enricher.speech || enricher.nonSpeech)
                ? { background: showEnricher ? '#1e3a5f' : '#13301f', color: '#7ee0a0', border: '1px solid #2c6f4a' }
                : { background: showEnricher ? '#1e3a5f' : '#10141f', color: '#7a8ca8', border: '1px solid #161c2b' }) }}>
            <span style={{ width: 7, height: 7, borderRadius: '50%', background: (enricher.speech || enricher.nonSpeech) ? '#3ad29f' : '#5a6478' }} />
            👂 enricher {enricherBusy ? '…' : (enricher.speech || enricher.nonSpeech) ? (enricher.model.includes('lite') ? '(lite)' : '(flash)') : '(off)'} {showEnricher ? '▾' : '▸'}
          </button>
          {/* ENGINES — one chip for every model choice. Summarises what is live; click
              for the panel. Replaces a vision bar, a separate stt bar, and a sidecars
              button that listed processes with no link to the choice needing them. */}
          <button onClick={() => setShowEngines((v) => !v)}
            title="which model serves each capability, and what it needs to run"
            style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '4px 10px', borderRadius: 8,
              fontSize: 11, cursor: 'pointer', background: '#10141f', color: '#9ab',
              border: `1px solid ${caps.some((c) => c.degraded) ? '#5a4020' : '#161c2b'}` }}>
            ⚙ capabilities
            {/* A COUNT, not a row of six dots. Six icons each with their own status dot
                was noise you had to decode one by one; at a glance you want "how many are
                live, and is anything wrong?" — the detail is one click away. */}
            {(() => {
              const bad = caps.filter((c) => {
                const p = c.providers.find((x) => x.id === c.effective);
                const sc = (p?.requires ?? []).find((r) => r.type === 'sidecar') as { up?: boolean } | undefined;
                return !!c.degraded || (sc && !sc.up);
              });
              const off = caps.filter((c) => !c.enabled);
              return (
                <>
                  <span style={{ color: '#cfe3ff' }}>{caps.length - off.length}/{caps.length}</span>
                  {bad.length > 0 && (
                    <span style={{ color: '#e0a03a' }}
                      title={bad.map((c) => `${c.label}: ${c.degraded ?? 'needs a sidecar that is stopped'}`).join('\n')}>
                      ⚠ {bad.length}
                    </span>
                  )}
                  {off.length > 0 && bad.length === 0 && (
                    <span style={{ color: '#6a7a8a' }} title={`off: ${off.map((c) => c.label).join(', ')}`}>
                      · {off.length} off
                    </span>
                  )}
                </>
              );
            })()}
            {showEngines ? '▾' : '▸'}
          </button>
        </div>
      </div>

      {/* SIDECAR panel — expanded on demand: model/latency + start/stop/restart. */}
      {/* ENGINES — one row per capability, everything DERIVED from /capabilities:
          which providers exist, what each needs, and the live state of those needs.
          Nothing here hardcodes that vision implies the 'vision' sidecar; adding an
          Ollama-backed provider server-side makes it appear with no change here. */}
      {showEngines && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8,
          padding: '10px 12px', background: '#0b0e16', border: '1px solid #1c2233', borderRadius: 10 }}>
          <span style={{ fontSize: 11, letterSpacing: '.12em', textTransform: 'uppercase', opacity: 0.6 }}>
            ⚙ Perception capabilities
          </span>
          <span style={{ fontSize: 10.5, color: '#6a7a8a', marginTop: -4 }}>
            What perception can do, and what implements each one. A capability with a single
            implementation still shows what runs it and what that costs.
          </span>

          {[...caps].sort((a, b) => a.order - b.order).map((c) => {
            const eff = c.providers.find((p) => p.id === c.effective);
            const busy = capBusy === c.id;
            const sel = c.providers.find((p) => p.id === c.selected);
            // From the PAYLOAD, never a local copy — a copy is what showed small.en
            // while the sidecar had medium.en loaded.
            const curModel = c.model ?? '';
            // The one requirement the console can ACT on. A missing key is the
            // operator's job; a stopped process is one click away, right here.
            const sc = (eff?.requires ?? []).find((r) => r.type === 'sidecar') as
              { type: 'sidecar'; name: string; ramMb?: number; up?: boolean; sharedWith?: string } | undefined;
            // Several capabilities can ride in ONE process (voice-id lives inside the speech
            // sidecar). Only the owner gets lifecycle buttons — two rows each
            // offering to restart "the speech sidecar" implies two processes.
            const shared = sc?.sharedWith && sc.sharedWith !== c.id ? sc.sharedWith : undefined;
            const scBusy = sidecarBusy?.startsWith(`${sc?.name}:`);

            return (
              <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
                paddingBottom: 6, borderBottom: '1px solid #131926', opacity: c.enabled ? 1 : 0.72 }}>
                <span style={{ width: 104, fontSize: 12, display: 'flex', alignItems: 'center', gap: 5,
                  color: c.enabled ? '#cfe' : '#6a7a8a' }} title={c.purpose}>
                  {/* A capability can be fully configured and still not RUNNING. Green here means
                      "doing work", not "has a provider" — the enricher read as healthy
                      while switched off because the two were conflated. */}
                  <span style={{ width: 6, height: 6, borderRadius: '50%', flex: '0 0 auto',
                    background: c.enabled ? '#3ad29f' : '#5a6478' }}
                    title={c.enabled ? 'running' : 'configured but OFF'} />
                  {c.icon} {c.label}
                </span>

                {/* ONE control listing every provider AND its models flattened together.
                    Two selects looked tidier but hid options behind a choice you had not
                    made yet: whisper's sizes only appeared once whisper was already
                    running, so "use whisper medium" meant select whisper, wait for a
                    sidecar restart, then find the size. Which model does this job is a
                    single decision, so it gets a single control. */}
                <select value={`${c.selected}${curModel && sel?.models?.some((m) => m.id === curModel) ? `::${curModel}` : ''}`}
                  disabled={busy || (!c.switchable && (sel?.models?.length ?? 0) < 2)}
                  onChange={(ev) => {
                    const [provider, model] = ev.target.value.split('::');
                    void setCapability(c.id, model ? { provider, model } : { provider });
                  }}
                  style={{ background: '#10182a', color: '#cfe3ff', border: '1px solid #2a4a72',
                    borderRadius: 6, fontSize: 11.5, padding: '3px 6px', minWidth: 150,
                    opacity: busy ? 0.5 : 1 }}>
                  {c.providers.flatMap((p) => {
                    const warn = p.unmet.length ? ' ⚠' : '';
                    const cost = p.costPerMonth ? ` · ${p.costPerMonth}/mo` : '';
                    const tip = `${p.note}${p.unmet.length ? ' — ' + p.unmet.join('; ') : ''}`;
                    // A provider with models contributes one option PER model; one
                    // without contributes itself.
                    return p.models?.length
                      ? p.models.map((m) => (
                          <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`} title={`${tip}${m.note ? ' · ' + m.note : ''}`}>
                            {p.label} · {m.label}{cost}{warn}
                          </option>
                        ))
                      : [<option key={p.id} value={p.id} title={tip}>{p.label}{cost}{warn}</option>];
                  })}
                  {/* a model pinned via env that the registry does not list still shows,
                      rather than the select silently snapping to something else */}
                  {curModel && !sel?.models?.some((m) => m.id === curModel) && sel?.models?.length ? (
                    <option value={`${c.selected}::${curModel}`}>{c.selected} · {curModel.split('/').pop()}</option>
                  ) : null}
                </select>

                {/* What this choice needs, and whether it has it. */}
                <span style={{ fontSize: 10.5, color: '#6a7a8a', display: 'flex', alignItems: 'center', gap: 6 }}>
                  {!eff?.needsProcess && (() => {
                    // Not all "no sidecar" nodes are API calls — face-api is a library
                    // inside our own process, and saying "API call" there is just wrong.
                    const ip = (eff?.requires ?? []).find((r) => r.type === 'inproc') as
                      { type: 'inproc'; label: string; ramMb?: number } | undefined;
                    if (ip) return `in-process ${ip.label}${ip.ramMb ? ` · ~${ip.ramMb}MB` : ''}`;
                    return 'API call · no local process';
                  })()}
                  {sc && (
                    <>
                      <span style={{ width: 6, height: 6, borderRadius: '50%',
                        background: sc.up ? '#3ad29f' : '#f6555a' }} />
                      {shared
                        ? <>inside the <b style={{ color: '#9ab' }}>{shared}</b> sidecar</>
                        : <>needs <b style={{ color: '#9ab' }}>{sc.name}</b> sidecar</>}
                      {sc.ramMb ? ` · ~${sc.ramMb >= 1024 ? `${(sc.ramMb / 1024).toFixed(1)}GB` : `${sc.ramMb}MB`}` : ''}
                      {shared ? null : sc.up
                        ? (['restart', 'stop'] as const).map((op) => (
                            <button key={op} disabled={!!sidecarBusy}
                              onClick={() => void sidecarOp(sc.name as 'vision' | 'speech', op)}
                              title={op} style={{ padding: '1px 6px', borderRadius: 5, fontSize: 10,
                                cursor: sidecarBusy ? 'default' : 'pointer', background: '#10182a',
                                color: op === 'stop' ? '#f88' : '#9cd', border: '1px solid #1c2233',
                                opacity: sidecarBusy ? 0.5 : 1 }}>
                              {op === 'stop' ? '■' : '↻'}
                            </button>
                          ))
                        : (
                          // The chosen provider cannot work until this is running. Say so
                          // where the choice was made, and make it one click to fix.
                          <>
                            <b style={{ color: '#e0a03a' }}>stopped</b>
                            <button disabled={!!sidecarBusy}
                              onClick={() => void sidecarOp(sc.name as 'vision' | 'speech', 'start')}
                              style={{ padding: '1px 7px', borderRadius: 5, fontSize: 10,
                                cursor: sidecarBusy ? 'default' : 'pointer', background: '#10182a',
                                color: '#6f6', border: '1px solid #1c2233', opacity: sidecarBusy ? 0.5 : 1 }}>
                              ▶ start
                            </button>
                          </>
                        )}
                      {scBusy && <span style={{ color: '#ffc454' }}>…</span>}
                    </>
                  )}
                </span>

                {/* Reporting "off" without a way to change it just moves the question
                    elsewhere. A toggleable capability gets the switch right here.
                    One switch for EVERY toggleable capability, through the generic
                    /capabilities/:id route. It used to post to /perception/enricher no
                    matter which row was clicked — correct only because the enricher was
                    the sole toggleable node, and silently wrong for voice id (and now
                    vision) the moment a second one appeared. The server owns the
                    translation into whatever that node's flags really are. */}
                {c.toggleable ? (
                  <button
                    onClick={() => void setCapability(c.id, { enabled: !c.enabled })}
                    disabled={busy}
                    title={c.enabled ? 'switch this capability off' : 'switch this capability on'}
                    style={{ fontSize: 10, padding: '1px 7px', borderRadius: 5, cursor: 'pointer',
                      color: c.enabled ? '#7ee0a0' : '#9ab',
                      background: c.enabled ? '#0f2318' : '#161c2b',
                      border: `1px solid ${c.enabled ? '#2c6f4a' : '#232c40'}`,
                      opacity: busy ? 0.5 : 1 }}>
                    {c.enabled ? 'on' : 'off'}
                  </button>
                ) : !c.enabled && (
                  <span title="this capability is switched off — configured, but not running"
                    style={{ fontSize: 10, padding: '1px 6px', borderRadius: 5, color: '#9ab',
                      background: '#161c2b', border: '1px solid #232c40' }}>off</span>
                )}

                {c.degraded && (
                  <span title={c.degraded} style={{ fontSize: 10, padding: '1px 6px', borderRadius: 5,
                    color: '#e0a03a', background: '#241c08', border: '1px solid #4a3a12' }}>
                    ⚠ running {c.effective}
                  </span>
                )}

                {/* What this node actually does. The panel should teach the pipeline, not
                    just configure it — "enricher" means nothing on its own. */}
                {c.detail && (
                  <div style={{ flexBasis: '100%', paddingLeft: 104, marginTop: -2,
                    fontSize: 10.5, lineHeight: 1.5, color: '#6a7a8a' }}>
                    {c.detail}
                  </div>
                )}

                {/* AUTOMATIC BEHAVIOUR — the summarizer's cadence, the enricher's trigger
                    paths. Rendered from the server's declaration, so this block has no
                    per-capability knowledge and a new knob is a server-side edit.
                    Dimmed and disabled while the capability is off: these describe what it
                    does on its own, and it is not doing anything on its own. That is the
                    exact state the old layout got wrong — a ⏱ auto checkbox sitting ticked
                    in another section while the switch above it said off. */}
                {!!c.auto?.length && (
                  <div style={{ flexBasis: '100%', paddingLeft: 104, marginTop: 2,
                    display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
                    fontSize: 11, color: '#7a8ca8', opacity: c.enabled ? 1 : 0.45 }}>
                    <span style={{ color: '#6a7a8a' }}>⏱ auto:</span>
                    {c.auto.map((a) => (a.kind === 'flag' ? (
                      <label key={a.key} title={a.title}
                        style={{ display: 'flex', alignItems: 'center', gap: 4,
                          cursor: c.enabled && !busy ? 'pointer' : 'default' }}>
                        <input type="checkbox" checked={!!a.value} disabled={busy || !c.enabled}
                          onChange={(ev) => void setCapability(c.id, { auto: { [a.key]: ev.target.checked } })} />
                        {a.label}
                      </label>
                    ) : a.kind === 'choice' ? (
                      <span key={a.key} title={a.title} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        {a.label}
                        <select value={String(a.value)} disabled={busy || !c.enabled}
                          onChange={(ev) => void setCapability(c.id, { auto: { [a.key]: Number(ev.target.value) } })}
                          style={{ background: '#10182a', color: '#cfe3ff', border: '1px solid #2a4a72',
                            borderRadius: 5, fontSize: 11, padding: '1px 4px' }}>
                          {a.options?.map((o) => (
                            <option key={o.value} value={o.value}>{o.label}</option>
                          ))}
                          {/* a value set outside these presets still shows, rather than the
                              select silently snapping to something else */}
                          {!a.options?.some((o) => o.value === a.value) && (
                            <option value={String(a.value)}>{String(a.value)}</option>
                          )}
                        </select>
                      </span>
                    ) : null))}
                  </div>
                )}
              </div>
            );
          })}

          {/* A process that is up but serves no chosen provider is pure cost — 3.6GB for
              vision. It used to look identical to a working engine (green dot, model
              name), so name it here, next to the decision that made it redundant. */}
          {sidecars.filter((sd) => sd.up && !caps.some((c) => {
            const eff = c.providers.find((p) => p.id === c.effective);
            return (eff?.requires ?? []).some((r) => r.type === 'sidecar' && r.name === sd.name);
          })).map((sd) => (
            <div key={sd.name} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 10.5,
              color: '#e0a03a', paddingLeft: 92 }}>
              ⚠ <b>{sd.name}</b> sidecar is running but no selected engine uses it
              <span style={{ color: '#6a7a8a' }}>({(sd.model ?? '').split('/').pop()})</span>
              <button disabled={!!sidecarBusy} onClick={() => void sidecarOp(sd.name as 'vision' | 'speech', 'stop')}
                style={{ padding: '1px 7px', borderRadius: 5, fontSize: 10, cursor: 'pointer',
                  background: '#10182a', color: '#f88', border: '1px solid #1c2233' }}>■ stop to free it</button>
            </div>
          ))}
        </div>
      )}

      {/* AUDIO ENRICHER config — model select (applied live via POST /perception/enricher). */}
      {showEnricher && (
      <div style={{ border: '1px solid #2c6f4a', borderRadius: 10, padding: '10px 12px', background: '#0a120d' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: '#7ee0a0', fontWeight: 600 }}>👂 audio enricher</span>
          <span style={{ fontSize: 11, color: '#7a8ca8' }}>
            always on — the sole authoritative audio path (context-aware transcript · diarization · acoustic read).
            Parakeet stays live-only.
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11, color: '#9ab' }}>model:</span>
            <select value={enricher.model} disabled={enricherBusy}
              onChange={(e) => void setEnricherState({ model: e.target.value })}
              style={{ background: '#0b1a12', color: '#cfe', border: '1px solid #2c6f4a', borderRadius: 6, fontSize: 11, padding: '3px 6px' }}>
              <option value="gemini-2.5-flash">gemini-2.5-flash (better transcription)</option>
              <option value="gemini-2.5-flash-lite">gemini-2.5-flash-lite (cheaper, weaker)</option>
            </select>
            {enricherBusy && <span style={{ fontSize: 11, color: '#7a8ca8' }}>saving…</span>}
          </div>
        </div>
        <div style={{ fontSize: 10.5, color: '#6a7a8a', marginTop: 6 }}>
          flash-lite is cheaper but hallucinates more (repetition loops, weaker timestamps). flash gives cleaner,
          more coherent transcripts. Changes apply to the NEXT batch (no restart).
        </div>

        {/* TRIGGER PATHS — the CONTROLS moved to the 👂 enricher row in the capabilities
            panel (they are what the enricher does on its own, and every automatic knob now
            lives in one place). What stays here is what the checkboxes could never say in
            a label: what each path actually produces, and how it shows up in the timeline
            below — read next to the rows themselves. */}
        <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid #1c3325' }}>
          <div style={{ fontSize: 11, color: '#7ee0a0', fontWeight: 600, marginBottom: 4 }}>
            enrich triggers
            <span style={{ fontWeight: 400, color: '#6a7a8a' }}> — switched on the ⚙ capabilities panel above</span>
          </div>
          <div style={{ fontSize: 11.5, color: '#cfe', marginBottom: 6 }}>
            <b>speech</b> {enricher.speech
              ? <span style={{ color: '#7ee0a0' }}>· on</span>
              : <span style={{ color: '#7a8ca8' }}>· off</span>} — a parakeet speech endpoint (real in-room words) fires a clip.
            <span style={{ color: '#7a8ca8' }}> Shows as <i>speech endpoint</i>, or <i>VAD endpoint · no speech</i> when the enricher finds no speech in a speech-armed clip.</span>
          </div>
          <div style={{ fontSize: 11.5, color: '#cfe' }}>
            <b>non-speech</b> {enricher.nonSpeech
              ? <span style={{ color: '#7ee0a0' }}>· on</span>
              : <span style={{ color: '#7a8ca8' }}>· off</span>} — an acoustic/ambient event (a clunk, hum, music, laughter) opens a ~30 s window and fires a clip.
            <span style={{ color: '#7a8ca8' }}> Shows as <i>acoustic event</i>.</span>
          </div>
          <div style={{ fontSize: 10.5, color: '#6a7a8a', marginTop: 6 }}>
            Default: speech ON, non-speech OFF — only real speech reaches Gemini. Ambient sound rarely carries value and
            each window costs a call, so it's off by default; turn it on to also enrich the room's non-speech audio.
            Applies live (no restart).
          </div>
        </div>
      </div>
      )}

      {/* SUMMARIZE options + result — only when expanded, dropping below the bar. */}
      {(showSummarizer || sumBusy || sumResult || takes.length > 0) && (
      <div style={{ border: '1px solid #1c2233', borderRadius: 10, padding: '8px 12px', background: '#0a0d14' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          {showSummarizer && <>
          {/* ONE-CLICK: pick the window AND run it. The old buttons only *selected* a
              window, so the common case ("summarize the last 5 minutes") took two clicks
              and read like a passive setting. Shift-click still selects without running,
              for when you want to change the model or add keyframes first. */}
          <div style={{ display: 'flex', gap: 2, background: '#0b0e16', borderRadius: 8, padding: 2 }}>
            {WINDOWS.map(([ms, lbl]) => (
              <button key={ms} disabled={sumBusy}
                title={`Summarize the last ${lbl} (shift-click to just select the window)`}
                onClick={(e) => { pickWindow(ms); if (!e.shiftKey) void runSummary(ms); }}
                style={{ padding: '4px 12px', borderRadius: 6, fontSize: 12, border: 'none',
                  cursor: sumBusy ? 'default' : 'pointer', opacity: sumBusy ? 0.5 : 1,
                  background: sumWindow === ms ? '#2563eb' : 'transparent', color: sumWindow === ms ? '#fff' : '#9ab' }}>
                {lbl}
              </button>
            ))}
          </div>
          <select value={sumModel} onChange={(e) => setSumModel(e.target.value)}
            style={{ background: '#0b0e16', color: '#cfe', border: '1px solid #1c2233', borderRadius: 6, padding: '4px 8px', fontSize: 12 }}>
            <option value="gemini-2.5-flash">gemini-2.5-flash</option>
            <option value="gemini-2.5-flash-lite">gemini-2.5-flash-lite</option>
            <option value="gemini-2.5-pro">gemini-2.5-pro</option>
            <option value="gemini-2.0-flash">gemini-2.0-flash</option>
          </select>
          <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' }}>
            <input type="checkbox" checked={sumKeyframes} onChange={(e) => setSumKeyframes(e.target.checked)} /> + keyframes
          </label>
          <button onClick={() => void runSummary()} disabled={sumBusy}
            style={{ padding: '6px 16px', borderRadius: 8, background: sumBusy ? '#1c2233' : '#1e3a5f', color: '#cfe', border: '1px solid #2c4a6f', cursor: sumBusy ? 'default' : 'pointer' }}>
            {sumBusy ? '…' : activeTake ? `Summarize take` : 'Summarize'}
          </button>
          <button onClick={saveTake} disabled={sumBusy} title="Freeze the selected window to disk for A/B replay"
            style={{ padding: '6px 12px', borderRadius: 8, background: 'transparent', color: '#9cb', border: '1px solid #1c3322', cursor: sumBusy ? 'default' : 'pointer', fontSize: 12, opacity: sumBusy ? 0.4 : 1 }}>
            💾 Save take
          </button>
          {/* The auto-summary SCHEDULE used to sit here. It moved to the ◇ summarizer row
              in the capabilities panel, where every other automatic behaviour now lives —
              this section is the MANUAL trigger and nothing else. Clicking Summarize is
              never gated by the auto switch: you pressed the button, that is the intent. */}
          <span style={{ marginLeft: 'auto', fontSize: 10.5, color: '#6a7a8a' }}
            title="The automatic summaries (and their cadence) are configured on the ◇ summarizer row in the ⚙ capabilities panel above">
            ⏱ auto-summary → ⚙ capabilities
          </span>
          </>}
          {/* PROGRESS indicator — which phase the summarize is in (so it's never a
              silent wait). Animated dot + label + indeterminate bar. */}
          {sumBusy && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#9ecbff' }}>
              <span className="perc-spin" style={{ width: 11, height: 11, borderRadius: '50%',
                border: '2px solid #2c4a6f', borderTopColor: '#9ecbff', display: 'inline-block' }} />
              {sumPhase === 'flushing' ? 'capturing the current moment…'
                : sumPhase === 'thinking' ? `thinking (${MODEL_SHORT(sumModel)})…`
                : 'working…'}
              <span style={{ position: 'relative', width: 80, height: 3, background: '#1c2233', borderRadius: 2, overflow: 'hidden' }}>
                <span className="perc-indeterminate" style={{ position: 'absolute', height: '100%', width: 30, background: '#9ecbff', borderRadius: 2 }} />
              </span>
            </span>
          )}
          {!sumBusy && sumResult && <span style={{ fontSize: 11, opacity: 0.6 }}>
            {sumResult.model} · 👁{sumResult.counts.vision} 🎙{sumResult.counts.speech} 👤{sumResult.counts.identity}
            {sumResult.counts.emotion > 0 ? ` 😮${sumResult.counts.emotion}` : ''}
            {sumResult.counts.bodymotion > 0 ? ` 🤖${sumResult.counts.bodymotion}` : ''}
            {sumResult.counts.keyframes > 0 ? ` · 🖼${sumResult.counts.keyframes}` : ''}
          </span>}
        </div>

        {/* Saved takes — frozen bundles for apples-to-apples A/B (same input, vary
            prompt/model/keyframes). Click to load (pins Summarize to it); click the
            active one to return to live. */}
        {takes.length > 0 && (
          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11, opacity: 0.55 }}>takes:</span>
            {activeTake && <span style={{ fontSize: 11, color: '#7ec699' }}>● replaying frozen data — Summarize/window use the take</span>}
            {takes.map((t) => {
              const on = activeTake === t.name;
              return (
                <span key={t.name} style={{ display: 'inline-flex', alignItems: 'center', gap: 4,
                  padding: '2px 4px 2px 8px', borderRadius: 6, fontSize: 12,
                  background: on ? '#13301f' : '#0b0e16', border: `1px solid ${on ? '#2c6f4a' : '#1c2233'}` }}>
                  <button onClick={() => loadTake(t.name)} title={`${t.range.from.slice(11,19)}–${t.range.to.slice(11,19)} · 👁${t.counts.vision} 🎙${t.counts.speech} 👤${t.counts.identity}`}
                    style={{ background: 'transparent', border: 'none', color: on ? '#9fe' : '#bcd', cursor: 'pointer', fontSize: 12, padding: 0 }}>
                    {on ? '▣' : '▢'} {t.name}
                  </button>
                  <button onClick={() => deleteTake(t.name)} title="delete take"
                    style={{ background: 'transparent', border: 'none', color: '#a66', cursor: 'pointer', fontSize: 11, padding: '0 2px' }}>✕</button>
                </span>
              );
            })}
          </div>
        )}

        {!sumBusy && sumResult && (
          <div style={{ marginTop: 10 }}>
            {/* WINDOW the summary covers — the exact IST range that was summarized. */}
            {sumResult.window && !sumResult.error && (
              <div style={{ fontSize: 11, color: '#8fb3d9', marginBottom: 4, fontVariantNumeric: 'tabular-nums' }}>
                🕒 window {sumResult.window.from.slice(11, 19)}–{sumResult.window.to.slice(11, 19)} IST
                <span style={{ opacity: 0.55 }}> ({secs(new Date(sumResult.window.to).getTime() - new Date(sumResult.window.from).getTime())}) · summarized {istTime(istIso(0))}</span>
              </div>
            )}
            {sumResult.error
              ? <div style={{ color: '#f88', fontSize: 13 }}>error: {sumResult.error}</div>
              : <div style={{ padding: '12px 14px', background: '#0b0e16', border: '1px solid #1c2233', borderRadius: 8,
                  fontSize: 14, lineHeight: 1.55, color: '#dfe', whiteSpace: 'pre-wrap' }}>{sumResult.summary}</div>}
            {/* TODO: facts-extracted readout — fact-extraction now runs inside the summarizer
                at trim time; when the summarize response carries the extracted facts, show them here. */}
            {/* collapsible: the exact prompt + stitched transcript that was sent */}
            <button onClick={() => setShowPrompt((v) => !v)}
              style={{ marginTop: 8, padding: '3px 10px', borderRadius: 6, background: 'transparent', color: '#9ab', border: '1px solid #1c2233', cursor: 'pointer', fontSize: 12 }}>
              {showPrompt ? '▾ hide' : '▸ show'} prompt + stitched input
            </button>
            {showPrompt && (
              <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <details open>
                  <summary style={{ cursor: 'pointer', fontSize: 12, opacity: 0.7 }}>system prompt</summary>
                  <pre style={{ margin: '4px 0', padding: 10, background: '#070a11', borderRadius: 6, fontSize: 11, color: '#9ab', whiteSpace: 'pre-wrap', overflow: 'auto', maxHeight: 200 }}>{sumResult.prompt.system}</pre>
                </details>
                <details open>
                  <summary style={{ cursor: 'pointer', fontSize: 12, opacity: 0.7 }}>stitched timeline (sent to model)</summary>
                  <pre style={{ margin: '4px 0', padding: 10, background: '#070a11', borderRadius: 6, fontSize: 11, color: '#bcd', whiteSpace: 'pre-wrap', overflow: 'auto', maxHeight: 260 }}>{sumResult.prompt.transcript}</pre>
                </details>
              </div>
            )}
          </div>
        )}
      </div>
      )}

      {/* VISION INSTRUCTION — collapsed by default (long prompt); toggled from the bar. */}
      {showInstruction && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 12px',
          background: '#0a0d14', border: '1px solid #1c2233', borderRadius: 10 }}>
          <div className="side-section-label">👁 Vision instruction</div>
          <div style={{ fontSize: 12, opacity: 0.6, lineHeight: 1.5 }}>{base}</div>
          <textarea value={extra} onChange={(e) => setExtra(e.target.value)}
            placeholder="Steer it… e.g. 'flag when he holds a cup' or 'watch the door'"
            style={{ minHeight: 56, background: '#0b0e16', color: '#cfe', border: '1px solid #1c2233', borderRadius: 8, padding: 8, fontSize: 13 }} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button onClick={saveInstruction}
              style={{ padding: '6px 12px', borderRadius: 8, background: '#13243a', color: '#cfe', border: '1px solid #1c2233' }}>
              Apply to live stream
            </button>
            {saved && <span style={{ color: '#6f6', fontSize: 13 }}>✓ Applied</span>}
            <span style={{ marginLeft: 'auto', fontSize: 12, opacity: 0.6 }}>vision model: <b style={{ color: '#cfe' }}>{visionModel}</b></span>
          </div>
        </div>
      )}

      {/* KNOWN FACES — collapsible: enroll the current source + manage the gallery. */}
      {showFaces && (
        <KnownFaces
          gallery={gallery} open={galleryOpen} onToggle={toggleFace}
          onForget={forgetFace} onRemoveSample={removeFaceSample} onClean={cleanGallery} onRename={renameFace} onReassign={reassignSample}
          enrollName={enrollName} setEnrollName={setEnrollName} onEnroll={enroll} enrollMsg={enrollMsg}
          canEnroll={!!snaps.length && sourceIsLive} />
      )}

      {/* KNOWN VOICES — collapsible: name recent fingerprinted utterances + manage. */}
      {showVoices && (
        <KnownVoices
          gallery={voiceGallery} recent={voiceRecent} sel={voiceSel} setSel={setVoiceSel}
          onRefresh={loadVoiceRecent} onForget={forgetVoice} onRemoveSample={removeVoiceSample}
          enrollName={voiceEnrollName} setEnrollName={setVoiceEnrollName} onEnroll={enrollVoice} msg={voiceMsg}
          isBot={!!source && source !== STREAM_ID} />
      )}

      {/* VIDEO + ● NOW side by side — the live tile (selected bot, or this browser's
          own publish preview) on the left; the live per-stream read on the right.
          Collapsible via the ⛶ toggle in the Snapshots header (zero extra vertical space). */}
      {!collapseTop && (
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
        {source === STREAM_ID ? (
          // this browser: the local cam/mic preview + publish controls
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: 420 }}>
            <video ref={videoRef} muted playsInline
              style={{ width: 420, aspectRatio: '4 / 3', background: '#070a11', borderRadius: 10, objectFit: 'cover', display: 'block' }} />
            <button onClick={publishing ? stop : start}
              style={{ padding: '8px 14px', borderRadius: 8, background: publishing ? '#3a1320' : '#13243a', color: '#cfe', border: '1px solid #1c2233' }}>
              {publishing ? '■ Stop stream' : '● Start stream (mic + cam over WebRTC)'}
            </button>
            {publishing && (
              <div style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 10 }}>
                <span>📹 {tracks.video ? <b style={{ color: '#6f6' }}>on</b> : <b style={{ color: '#f66' }}>off</b>}</span>
                <span>🎙 {tracks.audio ? <b style={{ color: '#6f6' }}>on</b> : <b style={{ color: '#f66' }}>off</b>}</span>
                <div style={{ flex: 1, height: 6, background: '#1c2233', borderRadius: 3, overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${Math.min(100, micLevel * 300)}%`, background: '#6f6', transition: 'width 80ms' }} />
                </div>
              </div>
            )}
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, fontSize: 12 }}>
              <Toggle label="Resolution" value={String(resolution)}
                options={[['320', '320px'], ['512', '512px']]}
                onChange={(v) => switchResolution(Number(v) as 320 | 512)} />
            </div>
            {/* enrollment moved to the 👤 faces control up top */}
          </div>
        ) : selectedProducer ? (
          // a bot: its recvonly live tile (video + per-tile audio + enroll)
          <div style={{ width: 420, maxWidth: '100%' }}>
            <LiveTile streamId={selectedProducer.streamId} label={selectedProducer.label} decoded={selectedProducer.decoded} />
          </div>
        ) : historyMode ? (
          // OFFLINE bot: no live video. Show a history card — the bot's retained span + a
          // time-range picker that pins the window the timeline + Summarize read from disk.
          <div style={{ width: 420, maxWidth: '100%', background: '#0b0e16', border: '1px solid #1c2233',
            borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontSize: 13, color: '#ffc454' }}>🕓 {source} — offline (persisted history)</div>
            <div style={{ fontSize: 11, color: '#7a8699', lineHeight: 1.5 }}>
              {selectedHist?.lastSeen
                ? <>last seen <b style={{ color: '#aeb9cc' }}>{selectedHist.lastSeen.slice(0, 16).replace('T', ' ')}</b> · {selectedHist.days} day{selectedHist.days === 1 ? '' : 's'} of records{selectedHist.hasSummaries ? ' · + hourly digests' : ''}{selectedHist.bytes != null ? <> · <span title="On-disk size of this bot's raw records + hourly digests. Vision records carry the frames qwen saw (inputImages/reusedFromB64) — ~99% of the bytes are those JPEGs. Raw is trimmed after PERCEPTION_RETAIN_MS (6h default), so this reflects the live tail, not unbounded growth.">{selectedHist.bytes >= 1e9 ? `${(selectedHist.bytes / 1e9).toFixed(1)} GB` : selectedHist.bytes >= 1e6 ? `${Math.round(selectedHist.bytes / 1e6)} MB` : `${Math.max(1, Math.round(selectedHist.bytes / 1e3))} KB`} on disk</span></> : null}</>
                : 'compressed hourly digests only (raw records aged out)'}
              <br />No live video — reviewing what this bot perceived. Older spans show as 🔊 hourly summaries.
            </div>
            <HistoryRange hist={selectedHist} value={histWindow} onChange={setHistWindow} />
          </div>
        ) : (
          <div style={{ width: 420, aspectRatio: '4 / 3', display: 'grid', placeItems: 'center',
            background: '#0b0e16', border: '1px solid #1c2233', borderRadius: 10, color: '#566', fontSize: 13 }}>
            {producers.length ? 'pick a source above' : 'no stream yet'}
          </div>
        )}

        {/* NOW — the live at-a-glance: latest result per active stream, beside the
            video. liveStt is the REAL-TIME STT push (no poll wait) for this source. */}
        <div style={{ flex: 1, minWidth: 280 }}>
          <LiveNow snaps={ordered} liveStt={liveStt && liveStt.botId === source ? liveStt : null} />
          {/* On-device face-track (the `perceive` stream, §7) — the fast MLKit signal
              faceFollow steers on. A glance: count + the primary face's pose + the
              frame-level emotion/gesture/identity/zoom. */}
          {perceive?.payload && <PerceiveGlance frame={perceive} />}
        </div>
      </div>
      )}
      {/* OUTPUT: the single snapshot timeline (vision + speech, by start, IST). */}
      <div>
        {/* The header + filter bar STICKS to the top of the page scroll (main is the scroller)
            so the controls stay visible while the list scrolls — one scrollbar, not two.
            Negative margins + padding bleed the sticky bar over main's 22/26px padding so it
            covers the full width and there's no see-through gap above it. */}
        <div style={{ position: 'sticky', top: -22, zIndex: 5, background: 'var(--bg, #0a0e1c)',
          margin: '0 -26px', padding: '10px 26px 8px',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="side-section-label">
              {/* Collapse the top stream+NOW block from HERE — inline, so the control adds no
                  vertical space of its own (the earlier standalone button defeated its purpose). */}
              <button onClick={() => setCollapseTop((v) => !v)}
                title={collapseTop ? 'Show stream + live read' : 'Hide stream + live read (more room for the timeline)'}
                style={{ background: 'none', border: 'none', color: 'inherit', font: 'inherit', cursor: 'pointer', padding: 0, marginRight: 6 }}>
                {collapseTop ? '⤢' : '⤡'}
              </button>
              Snapshots ({filtered.length}) ·{' '}
              <button onClick={() => setNewestFirst((v) => !v)} title="toggle timeline order"
                style={{ background: 'none', border: 'none', color: 'inherit', font: 'inherit', cursor: 'pointer', textDecoration: 'underline dotted', padding: 0 }}>
                {newestFirst ? 'newest first ▲' : 'oldest first ▼'}
              </button> · IST
              {source && <span style={{ opacity: 0.6 }}> · {source === STREAM_ID ? '🖥 this browser' : `📱 ${source}`}</span>}
            </div>
            {/* LOAD EARLIER — a LIVE bot's timeline is just the ring (now). Toggle to merge its
                on-disk persisted history behind the ring, so it reaches back into its past too.
                Only for a live remote bot (offline already shows history; the browser has none). */}
            {sourceIsLive && source !== STREAM_ID && (
              <button onClick={() => setShowLiveHistory((v) => !v)}
                title={showLiveHistory ? 'Hide persisted history — show just the live ring (now)' : 'Load this bot’s persisted history and merge it behind the live feed'}
                style={{ padding: '3px 9px', borderRadius: 6, fontSize: 11, cursor: 'pointer',
                  background: showLiveHistory ? '#2563eb' : '#10141f', color: showLiveHistory ? '#fff' : '#9ab',
                  border: `1px solid ${showLiveHistory ? '#2563eb' : '#1c2233'}` }}>
                🕓 {showLiveHistory ? `history on${liveHistSnaps.length ? ` (+${liveHistSnaps.length})` : ''}` : 'load earlier'}
              </button>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 12, opacity: 0.85, flexWrap: 'wrap' }}>
            {/* ONE checkbox per row type present (data-driven — STT, audio, sound,
                vision, identity, emotion, bodymotion, + any future kind). */}
            {presentKinds.map((k) => {
              const km = kindMeta(k);
              const on = !hiddenKinds.has(k);
              return (
                <span key={k} style={{ display: 'inline-flex', alignItems: 'center', border: `1px solid ${on ? km.color : '#333'}`, borderRadius: 6, overflow: 'hidden', opacity: on ? 1 : 0.45 }}>
                  {/* the chip toggles this kind on/off */}
                  <button onClick={() => setHiddenKinds((prev) => { const n = new Set(prev); on ? n.add(k) : n.delete(k); return n; })}
                    style={{ background: 'none', border: 'none', color: km.color, cursor: 'pointer', padding: '2px 7px', fontSize: 12 }}
                    title={on ? `hide ${km.label}` : `show ${km.label}`}>
                    {km.icon} {km.label}
                  </button>
                  {/* explicit ONLY — one click to solo this kind */}
                  <button onClick={() => setHiddenKinds(new Set(presentKinds.filter((x) => x !== k)))}
                    style={{ background: '#1c2634', border: 'none', borderLeft: '1px solid #333', color: '#8fa8c8', cursor: 'pointer', padding: '2px 6px', fontSize: 10 }}
                    title={`show ONLY ${km.label}`}>only</button>
                </span>
              );
            })}
            {hiddenKinds.size > 0 && (
              <button onClick={() => setHiddenKinds(new Set())}
                style={{ background: '#1c2634', border: '1px solid #333', borderRadius: 6, color: '#b8c8dc', cursor: 'pointer', padding: '2px 8px', fontSize: 11 }}
                title="show every kind">show all</button>
            )}
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
              title={win ? `Pinned to the window the last Summarize used: ${win.from.slice(11,19)}–${win.to.slice(11,19)} IST` : 'Show ONLY records inside the selected Summarize window — exactly what goes to the LLM'}>
              <input type="checkbox" checked={limitToWindow} onChange={(e) => setLimitToWindow(e.target.checked)} />
              ⏱ window only{limitToWindow
                ? win
                  ? ` 📌 ${win.from.slice(11, 19)}–${win.to.slice(11, 19)}`
                  : ` (${WINDOWS.find(([ms]) => ms === sumWindow)?.[1] ?? ''})`
                : ''}
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} /> Auto-scroll
            </label>
            <button onClick={clearSnaps}
              style={{ padding: '3px 10px', borderRadius: 6, background: '#1a1320', color: '#e9a', border: '1px solid #3a2230', cursor: 'pointer', fontSize: 12 }}>
              Clear
            </button>
          </div>
        </div>
        {/* 🧬 DEV watch panel — edits the dinov3-poc live pipeline's text watch-list.
            Self-hiding: renders only when the Brain runs with PERCEPTION_DEV_INGEST=1. */}
        <DevWatchPanel />
        {/* NO inner scroll — the list grows naturally and the PAGE (main) scrolls it, so there's
            a single scrollbar. The sticky header above keeps the controls in view. */}
        <div ref={feedRef}
          style={{ display: 'flex', flexDirection: 'column', gap: 4,
            background: '#0b0e16', borderRadius: 10, padding: 10, fontSize: 13, lineHeight: 1.5 }}>
          {filtered.length === 0
            ? <div className="empty">No snapshots yet. Start the stream — vision runs latency-bound, speech per utterance.</div>
            : filtered.map(({ snap: s, viewKind }, rowIdx) => {
              // The day-divider to render before this ROW (a new calendar day, or the list top).
              const divider = dividerBefore[rowIdx];
              const withDivider = (el: React.ReactNode, dividerKey: string) => divider
                ? <React.Fragment key={`day-${dividerKey}`}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '8px 2px 2px',
                      color: '#5f6f8a', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                      <span style={{ height: 1, flex: '0 0 14px', background: '#233048' }} />
                      <span style={{ whiteSpace: 'nowrap' }}>{divider}</span>
                      <span style={{ height: 1, flex: 1, background: '#233048' }} />
                    </div>
                    {el}
                  </React.Fragment>
                : el;
              const p = s.payload;
              const enrichedRowKey = `${s.interval.from}|${s.source.id}|enriched`;
              // ── ENRICHED = ONE record per LLM call → ONE row, expanding into payload.segments[]
              // (the utterances). All enriched-specific rendering lives in <EnrichedRow>. ──
              if (viewKind === 'enriched') {
                return withDivider(
                  <EnrichedRow key={enrichedRowKey} snap={s} source={source} rowIsHistory={rowIsHistory}
                    istTime={istTime} secs={secs} />,
                  enrichedRowKey);
              }
              // STABLE key from the snapshot's own identity (start + stream + kind), NOT the
              // array index. With newest-first, a new row is inserted at index 0, which shifts
              // every index → index keys made React re-render the whole list ("refills
              // everything"). A stable key means only the new row mounts; the rest stay put.
              const rowKey = `${s.interval.from}|${s.interval.to}|${s.source.id}|${viewKind}|${(p as { gap?: boolean }).gap ? 'gap' : ''}`;
              // ORIGIN INDICATOR: a thin left bar marks each row's source — amber = replayed from
              // DISK history, teal = LIVE (from the ring). Only meaningful when the two are mixed
              // (a live bot with "load earlier" on, or a wholly-offline bot); a plain live view is
              // all-teal and reads as no bar to speak of. Applied as a left border on the row.
              const isHistoryRow = rowIsHistory(s);
              const originBar = {
                borderLeft: `2px solid ${isHistoryRow ? '#c08a2e' : '#2f7d63'}`,
                paddingLeft: 8, marginLeft: 2,
              } as const;
              const originTitle = isHistoryRow ? 'from disk (persisted history)' : 'live (from the ring)';
              const m = kindMeta(viewKind);
              const isStt = viewKind === 'stt' || viewKind === 'enriched';
              // ENRICHER awareness: 'enriched' lane = the authoritative context-aware record
              // (clean transcript + speaker + source). A 'stt' lane speech row is parakeet's
              // live-only reflex transcript → dim it so the enriched row reads as the truth.
              const isEnriched = viewKind === 'enriched';
              // liveOnly is only meaningful while the enricher actually enriches: with its
              // triggers OFF nothing supersedes parakeet — these rows ARE the record, so
              // they render at full strength (they looked "disabled" otherwise).
              const enricherActive = enricher.speech || enricher.nonSpeech;
              const isLiveOnly = viewKind === 'stt' && p.liveOnly === true && enricherActive;
              const isMedia = p.audioSource === 'media';
              const modelName = s.model.name;
              const conf = p.confidence != null ? `${Math.round(p.confidence * 100)}%` : null;
              const sttText = p.sttText ?? p.text;
              // FRAME-ACCOUNTING GAP ROW: a collapsed span of frames the VLM did NOT run
              // (dinov2 no-change gating, or self-motion deferral). Rendered compact + dimmed
              // as a "nothing was sent here, and here's why" strip — one thumbnail + the time
              // range + probe count — so the timeline accounts for EVERY frame, no silent drops.
              if (viewKind === 'vision' && p.gap) {
                const label = p.gapKind === 'self-motion' ? 'self-motion (panning)' : 'no change (gated)';
                const thumb = p.inputImages?.[0];
                return withDivider(
                  <div key={rowKey} title={originTitle} style={{ display: 'flex', gap: 8, alignItems: 'center', opacity: 0.5,
                    color: '#7a8ca8', fontStyle: 'italic', ...originBar }}>
                    <span style={{ fontVariantNumeric: 'tabular-nums', width: 138, fontSize: 12 }}>
                      {istTime(s.interval.from)}–{istTime(s.interval.to)}<span style={{ opacity: 0.6 }}> ({secs(s.interval.durationMs)})</span>
                    </span>
                    <span style={{ width: 18 }} title="frames not sent to the VLM (accounted-for gap)">⋯</span>
                    {thumb && <img src={`data:image/jpeg;base64,${thumb}`} alt="gap sample" title="click to view original size"
                      onClick={() => setZoomImg(thumb)}
                      style={{ width: 40, height: 30, objectFit: 'cover', borderRadius: 3, border: '1px dashed #2a3550', opacity: 0.8, cursor: 'zoom-in' }} />}
                    <span style={{ flex: 1, fontSize: 12 }}>
                      {label}{p.gapProbes ? ` — ${p.gapProbes} probes, no inference` : ''}
                    </span>
                  </div>,
                  rowKey);
              }
              return withDivider(
                <div key={rowKey} title={isLiveOnly ? 'live-only (parakeet) — superseded by the audio enricher\'s record' : originTitle}
                  style={{ display: 'flex', gap: 8, color: m.color, alignItems: 'baseline',
                  ...originBar,
                  // liveOnly parakeet rows are superseded by the enricher → dim + strike.
                  ...(isLiveOnly ? { opacity: 0.4 } : {}) }}>
                  <span style={{ opacity: 0.45, fontVariantNumeric: 'tabular-nums', width: 138, fontSize: 12 }}>
                    {istTime(s.interval.from)}–{istTime(s.interval.to)}<span style={{ opacity: 0.6 }}> ({secs(s.interval.durationMs)})</span>
                  </span>
                  <span style={{ width: 18 }} title={m.label}>{m.icon}</span>
                  {/* WHAT MODEL produced this row. On a REUSED vision row the model was NOT
                      called — so we strike + dim its name and tag "· cached" to make it read at
                      a glance as "no VLM ran here" versus a fresh qwen inference. */}
                  <span title={p.reused ? `${modelName} was NOT called — description reused from a recently-analyzed near-identical view` : (s.model.endpoint ?? '')}
                    style={{ width: 116, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      ...(p.reused
                        ? { opacity: 0.7, color: '#7ee0a0' }
                        : { opacity: 0.5 }) }}>
                    <span style={p.reused ? { textDecoration: 'line-through', opacity: 0.55, fontStyle: 'italic' } : undefined}>{MODEL_SHORT(modelName)}</span>
                    {p.reused && <span style={{ opacity: 0.9 }}> · cached</span>}
                  </span>
                  <span style={{ flex: 1 }}>
                    {/* CONTENT-TYPE emoji — what this ONE 'enriched' record contains: real in-room
                        speech, played media (TV/song), or a non-speech sound (crash/laughter/…).
                        It's a field on the record, shown here (not a separate lane). */}
                    {isEnriched && (() => {
                      const src = p.audioSource ?? 'speech';
                      const k = (p.audioKind ?? '').toLowerCase();
                      const emoji = src === 'media' ? '📺' : src === 'sound'
                        ? (k.includes('music') ? '🎵' : k.includes('impact') || k.includes('crash') ? '💥'
                          : k.includes('laugh') ? '😆' : k.includes('alarm') || k.includes('bell') ? '🔔' : '🔊')
                        : '🗣';
                      const label = src === 'speech' ? 'in-room speech' : src === 'media' ? `played media${k ? ` (${k})` : ''}` : `sound${k ? ` (${k})` : ''}`;
                      return <span title={label} style={{ marginRight: 5, fontSize: 12 }}>{emoji}</span>;
                    })()}
                    {/* ENRICHER row: speaker badge (diarized). */}
                    {isEnriched && p.speaker != null && (
                      <span title="diarized speaker (audio enricher)"
                        style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: '#c9b6ff', border: '1px solid #4a3f6a', borderRadius: 4, padding: '0 5px' }}>
                        S{p.speaker}
                      </span>
                    )}
                    {/* TRANSCRIPT CONFIDENCE — the enricher's own certainty the words are real.
                        Illustrated as a color pill + a tiny bar; low-conf text is dimmed (kept, not
                        hidden — so you SEE the model was guessing on unclear/far audio). */}
                    {isEnriched && p.transcriptConf != null && (() => {
                      const c = p.transcriptConf;
                      const col = c >= 0.75 ? '#7ee0a0' : c >= 0.45 ? '#ffd9a0' : '#ff8a8a';
                      const bd = c >= 0.75 ? '#2c6f4a' : c >= 0.45 ? '#5a4a20' : '#7a2c2c';
                      return (
                        <span title={`transcript confidence ${Math.round(c * 100)}% — the enricher's own certainty the words are what was actually said`}
                          style={{ marginRight: 6, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <span style={{ fontSize: 9.5, fontWeight: 700, color: col, border: `1px solid ${bd}`, borderRadius: 4, padding: '0 4px' }}>
                            {Math.round(c * 100)}%
                          </span>
                          <span style={{ display: 'inline-block', width: 26, height: 4, borderRadius: 2, background: '#1c2233', overflow: 'hidden' }}>
                            <span style={{ display: 'block', width: `${Math.round(c * 100)}%`, height: '100%', background: col }} />
                          </span>
                        </span>
                      );
                    })()}
                    {isEnriched && isMedia && (
                      <span title="played media (a TV/video/song), NOT a person in the room"
                        style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: '#8fb0d8', border: '1px solid #34506a', borderRadius: 4, padding: '0 5px' }}>
                        📺 media
                      </span>
                    )}
                    {/* ADDRESSED-P — the LIVE local classifier's P(spoken to the bot).
                        Observe-only shadow tap (docs/findings/should-respond-gate): a
                        fast frozen-LM + linear head, NOT a gate. Green=addressed,
                        red=overheard. Sits next to the enricher's addressed badge as a
                        cross-check. */}
                    {typeof p.addressedP === 'number' && (() => {
                      const a = p.addressedP;
                      const col = a >= 0.6 ? '#7ec8ff' : a >= 0.35 ? '#ffd9a0' : '#ff8a8a';
                      const bd = a >= 0.6 ? '#2c4a6f' : a >= 0.35 ? '#5a4a20' : '#7a2c2c';
                      return (
                        <span title={`local classifier: ${Math.round(a * 100)}% addressed-to-bot (observe-only shadow tap — NOT a gate)`}
                          style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: col, border: `1px solid ${bd}`, borderRadius: 4, padding: '0 5px' }}>
                          📩 {Math.round(a * 100)}%
                        </span>
                      );
                    })()}
                    {isLiveOnly && (
                      <span title="live-only parakeet — superseded by the enricher's record"
                        style={{ marginRight: 5, fontSize: 9.5, opacity: 0.7, border: '1px solid #444', borderRadius: 4, padding: '0 4px' }}>
                        live-only
                      </span>
                    )}
                    {/* salience on an ENRICHED speech row too (not just audio/sound). */}
                    {isEnriched && (p.salience === 'notable' || p.salience === 'startling') && (
                      <span title="salience — would a head turn?"
                        style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: p.salience === 'startling' ? '#ff9e6b' : '#ffd9a0',
                          border: `1px solid ${p.salience === 'startling' ? '#7a3d20' : '#5a4a20'}`, borderRadius: 4, padding: '0 5px' }}>
                        {p.salience}{p.salience === 'startling' ? ' ⚡' : ''}
                      </span>
                    )}
                    {/* ADDRESSED TO ROBOT — the most salient thing: someone spoke TO orbit. Shows the
                        directive if the enricher captured what they want. (Observation only — the
                        brain's addressed latch is the authority on whether it becomes a turn.) */}
                    {isEnriched && p.addressedToRobot && (
                      <span title={`the enricher heard this addressed to orbit${p.addressConf != null ? ` (${Math.round(p.addressConf * 100)}% sure)` : ''} — an observation; the brain decides if it acts`}
                        style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: '#7ec8ff', border: '1px solid #2c4a6f', borderRadius: 4, padding: '0 5px' }}>
                        → orbit{p.directive ? `: ${p.directive}` : ''}
                      </span>
                    )}
                    {/* WOKE THE ROBOT — the brain stamped this record when it actually fired a turn
                        from this utterance (downstream of the record write). The 🤖 = "this is the
                        one that woke it", distinct from the enricher's softer → orbit observation. */}
                    {isEnriched && p.wokeRobot && (
                      <span title="this utterance WOKE the robot — a turn fired from it"
                        style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: '#7ee0a0', border: '1px solid #2c6f4a', borderRadius: 4, padding: '0 5px' }}>
                        🤖 woke
                      </span>
                    )}
                    {/* LEGACY SOUND row (pre-merge standalone 'sound' records): kind + salience +
                        addressed chips. New audio rides the 'enriched' lane (badges above). */}
                    {viewKind === 'sound' && p.audioKind && (
                      <span title="acoustic kind"
                        style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: '#7ee0a0', border: '1px solid #2c6f4a', borderRadius: 4, padding: '0 5px' }}>
                        {p.audioKind}
                      </span>
                    )}
                    {viewKind === 'sound' && (p.salience === 'notable' || p.salience === 'startling') && (
                      <span title="salience — would a head turn?"
                        style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: p.salience === 'startling' ? '#ff9e6b' : '#ffd9a0',
                          border: `1px solid ${p.salience === 'startling' ? '#7a3d20' : '#5a4a20'}`, borderRadius: 4, padding: '0 5px' }}>
                        {p.salience}{p.salience === 'startling' ? ' ⚡' : ''}
                      </span>
                    )}
                    {viewKind === 'sound' && p.addressedToRobot && (
                      <span title="the clip audibly addresses the robot (observation — the brain still decides)"
                        style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: '#7ec8ff', border: '1px solid #2c4a6f', borderRadius: 4, padding: '0 5px' }}>
                        → orbit{p.directive ? `: ${p.directive}` : ''}
                      </span>
                    )}
                    {/* BODYMOTION — a servo-command row. Structured Final / Cmd / Meta instead of
                        the flat text sentence (which blurs input vs result vs why). */}
                    {viewKind === 'bodymotion' && <BodyCmdRow p={p} />}
                    {/* The transcript. Low-confidence enriched text is dimmed + italic so you SEE the
                        model was unsure (kept in the stream, not hidden — the ego weights it down).
                        bodymotion renders its own structured block above — skip the flat text here. */}
                    {viewKind === 'bodymotion' ? null
                      : isEnriched && p.transcriptConf != null && p.transcriptConf < 0.45
                      ? <span style={{ opacity: 0.5, fontStyle: 'italic' }} title="low-confidence — the enricher was unsure of these words">{sttText}</span>
                      : sttText}
                    {/* LIVE STT (parakeet) row: ▶ play the exact utterance audio (saved to disk
                        as <startedAtMs>.wav → served by /utterance-audio) + the four-timestamp
                        story: spoken window (interval), how long the sidecar took (inferMs), and
                        the spoken-end → transcript-ready lag (sttDoneAt − interval.to) the user
                        actually feels. Only on the live STT lane, only when a source bot is set. */}
                    {viewKind === 'stt' && source && source !== STREAM_ID && (() => {
                      const startedMs = Date.parse(s.interval.from);
                      const spokeEndMs = Date.parse(s.interval.to);
                      const hasClip = p.clip === true;
                      const src = `/api/perception/utterance-audio/${encodeURIComponent(source)}/${startedMs}`;
                      const playing = playingAudio === rowKey;
                      // The STT WINDOW as wall-clock instants (not just a duration): the sidecar
                      // FINISHED at sttDoneAt and RAN for inferMs, so it STARTED at sttDoneAt−inferMs.
                      // We show both edges so "when did STT start / when did it finish" is answered
                      // directly, in the same clock as the spoken window above it.
                      const sttEndMs = p.sttDoneAt ?? null;
                      const sttStartMs = (sttEndMs != null && p.inferMs != null) ? sttEndMs - p.inferMs : null;
                      // spoken-end → transcript-ready: the felt latency (endpoint wait + STT + queue).
                      const readyLagMs = sttEndMs != null ? sttEndMs - spokeEndMs : null;
                      return (
                        <div style={{ marginTop: 3, fontSize: 10.5, color: '#7a8ca8', display: 'flex', flexWrap: 'wrap', gap: '2px 12px', alignItems: 'baseline', fontVariantNumeric: 'tabular-nums' }}>
                          {hasClip && <span
                            onClick={() => {
                              if (playing) { audioElRef.current?.pause(); setPlayingAudio(null); return; }
                              if (audioElRef.current) { audioElRef.current.src = src; audioElRef.current.play().then(() => setPlayingAudio(rowKey)).catch(() => setPlayingAudio(null)); }
                            }}
                            title="play the exact utterance audio this transcript came from"
                            style={{ cursor: 'pointer', color: playing ? '#7ee0a0' : '#7fa8d8', fontWeight: 700 }}>
                            {playing ? '⏸ playing' : '▶ play audio'}</span>}
                          {/* SPOKEN window — wall-clock start–end (with ms) + how long they talked. */}
                          <span title="when the audio was SPOKEN (wall clock): speech start → speech end">
                            🗣 spoke <b style={{ color: '#9db4d0' }}>{istClockMs(startedMs, true)}–{istClockMs(spokeEndMs, true)}</b> <span style={{ opacity: 0.6 }}>({secs(s.interval.durationMs)})</span>
                          </span>
                          {/* STT window — wall-clock start–end (both edges), else just the duration on
                              a pre-edit record that has inferMs but no sttDoneAt. */}
                          {sttStartMs != null && sttEndMs != null
                            ? <span title="when SPEECH-TO-TEXT ran (wall clock): STT start → STT done (finished). Width = the sidecar's transcribe time.">
                                ⚙ STT <b style={{ color: '#9db4d0' }}>{istClockMs(sttStartMs, true)}–{istClockMs(sttEndMs, true)}</b> <span style={{ opacity: 0.6 }}>({p.inferMs}ms)</span>
                              </span>
                            : p.inferMs != null
                            ? <span title="the STT sidecar's transcribe time (this record predates the wall-clock STT-done stamp, so only the duration is known)">⚙ STT {p.inferMs}ms <span style={{ opacity: 0.5 }}>(no clock)</span></span>
                            : null}
                          {/* The felt latency: you stopped talking → transcript ready. */}
                          {readyLagMs != null && <span
                            title="spoken-end → transcript-ready: the full lag the user feels (endpoint-silence wait + transcribe + queue), wider than the STT time alone"
                            style={{ color: readyLagMs > 1500 ? '#ff8a8a' : readyLagMs > 800 ? '#ffd9a0' : '#7ee0a0', fontWeight: 700 }}>
                            ⏱ heard +{(readyLagMs / 1000).toFixed(1)}s</span>}
                        </div>
                      );
                    })()}
                    {/* LEGACY SOUND: the acoustic fields as a clean KEY–VALUE list. */}
                    {viewKind === 'sound' && (() => {
                      const pct = (v: unknown) => (typeof v === 'number' ? `${Math.round(v * 100)}%` : '');
                      const kv: { k: string; v: React.ReactNode }[] = [];
                      if (p.audioKind) kv.push({ k: 'heard', v: <>{p.audioKind}{p.audioKindConf != null ? <span style={{ opacity: 0.6 }}> · {pct(p.audioKindConf)} sure</span> : null}</> });
                      if (p.salience) kv.push({ k: 'salience', v: <><span style={{ color: p.salience === 'startling' ? '#ff9e6b' : p.salience === 'notable' ? '#ffd9a0' : undefined }}>{p.salience}</span>{p.salienceConf != null ? <span style={{ opacity: 0.6 }}> · {pct(p.salienceConf)}</span> : null}</> });
                      if (p.addressedToRobot) kv.push({ k: 'addressed', v: <><b style={{ color: '#7fd0ff' }}>spoke to orbit</b>{p.directive ? ` — ${p.directive}` : ''}{p.addressConf != null ? <span style={{ opacity: 0.6 }}> · {pct(p.addressConf)}</span> : null}</> });
                      if (p.summary && p.summary !== p.text) kv.push({ k: 'in short', v: p.summary });
                      if (p.trigger) kv.push({ k: 'woken by', v: p.trigger });
                      if (p.bgTranscript && p.bgTranscript !== p.text) kv.push({ k: 'alt hearing', v: <span style={{ fontStyle: 'italic' }}>“{p.bgTranscript}”</span> });
                      if (!kv.length) return null;
                      return (
                        <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 8, rowGap: 1,
                          fontSize: 10.5, color: '#8ba0bd', marginTop: 3, lineHeight: 1.5 }}>
                          {kv.map(({ k, v }, i) => (
                            <React.Fragment key={i}>
                              <span style={{ color: '#5f728c', textAlign: 'right', opacity: 0.85, fontFamily: 'var(--mono)' }}>{k}</span>
                              <span>{v}</span>
                            </React.Fragment>
                          ))}
                        </div>
                      );
                    })()}
                    {/* ENRICHER DEBUG: trigger reason + how much of the window was voiced + the raw
                        parakeet STT for the same audio (empty STT + low voiced = a hallucination). */}
                    {isEnriched && (
                      <div style={{ marginTop: 3, fontSize: 10.5, color: '#7a8ca8', display: 'flex', flexWrap: 'wrap', gap: '2px 10px', alignItems: 'baseline' }}>
                        {/* ▶ PLAY the exact audio this row was made from (if saved). Lets you verify
                            the enricher's text against the real sound, right in the row. */}
                        {(() => {
                          const ms = Date.parse(s.interval.from);
                          const src = source && source !== STREAM_ID ? `/api/perception/enrich-audio/${encodeURIComponent(source)}/${ms}` : '';
                          if (!src) return null;
                          const playing = playingAudio === rowKey;
                          return <span
                            onClick={() => {
                              if (playing) { audioElRef.current?.pause(); setPlayingAudio(null); return; }
                              if (audioElRef.current) { audioElRef.current.src = src; audioElRef.current.play().then(() => setPlayingAudio(rowKey)).catch(() => setPlayingAudio(null)); }
                            }}
                            title="play the exact audio window this row was made from"
                            style={{ cursor: 'pointer', color: playing ? '#7ee0a0' : '#7fa8d8', fontWeight: 700 }}>
                            {playing ? '⏸ playing' : '▶ play audio'}</span>;
                        })()}
                        <span title="what triggered this batch">⚡ {p.armedBy === 'acoustic' ? 'acoustic event' : 'speech endpoint'}</span>
                        {p.voicedPct != null && (
                          <span title="how much of the batch window was actually voiced — low % + confident text = likely hallucinated"
                            style={{ color: p.voicedPct < 15 ? '#ff8a8a' : p.voicedPct < 40 ? '#ffd9a0' : '#7ee0a0' }}>
                            🔊 {p.voicedPct}% voiced{p.voicedPct < 15 ? ' ⚠ mostly silent' : ''}
                          </span>
                        )}
                        {p.sttWindow
                          ? <span style={{ opacity: 0.85 }}>🎙 raw STT: <span style={{ fontStyle: 'italic' }}>“{p.sttWindow}”</span></span>
                          : <span style={{ opacity: 0.6, fontStyle: 'italic' }}>🎙 no raw STT for this window</span>}
                      </div>
                    )}
                    {/* Expandable COMPLETE JSON (pretty-printed) for any enriched/sound row. */}
                    {(isEnriched || viewKind === 'sound') && (
                      <details style={{ marginTop: 2 }}>
                        <summary style={{ cursor: 'pointer', fontSize: 10, color: '#8fa8c8', listStyle: 'none' }}>⛓ full JSON</summary>
                        <pre style={{ fontSize: 10, whiteSpace: 'pre-wrap', color: '#9ab', margin: '3px 0 0', maxHeight: 260, overflow: 'auto', background: '#0d1420', padding: 6, borderRadius: 4, border: '1px solid #1c2233' }}>
                          {JSON.stringify({ ts: s.interval.from, to: s.interval.to, durationMs: s.interval.durationMs, model: s.model, payload: p }, null, 2)}
                        </pre>
                      </details>
                    )}
                    {(() => {
                      const bits: string[] = [];
                      if (viewKind === 'vision') {
                        if (p.reused) bits.push('REUSED a recently-seen view — no VLM call (saved ~5s)');
                        else if (p.gateTrigger) bits.push(`looked because: ${String(p.gateTrigger).replace('local-change', 'something moved locally').replace('scene-change', 'the scene changed').replace('sense-wake', 'it heard something').replace('first-look', 'first look').replace('heartbeat', 'periodic re-check')}`);
                        if (p.gatedProbes) bits.push(`${p.gatedProbes} quiet checks before this`);
                        if (!p.reused && p.inferMs) bits.push(`took ${(Number(p.inferMs) / 1000).toFixed(1)}s`);
                      } else if (viewKind === 'summary') {
                        if (p.inputCount != null) bits.push(`fused ${p.inputCount} records into this`);
                      } else if (viewKind === 'stt') {
                        if (p.confTier && p.confTier !== 'good') bits.push(`engine unsure (${p.confTier})`);
                        if (p.inferMs) bits.push(`transcribed in ${(Number(p.inferMs) / 1000).toFixed(1)}s`);
                      }
                      return bits.length ? (
                        <div style={{ fontSize: 10.5, color: '#7a8ca8', marginTop: 2, lineHeight: 1.5 }}>{bits.join('  ·  ')}</div>
                      ) : null;
                    })()}
                    {/* summary pulse: collapsible EXACT lineage — the stitched input the
                        summarizer digested (how this coherence line was built). */}
                    {viewKind === 'summary' && p.inputs && (
                      <details style={{ marginTop: 4 }}>
                        <summary style={{ cursor: 'pointer', fontSize: 10, color: '#8fa8c8' }}>
                          ⛓ digested {p.inputCount ?? '?'} records — show exact input
                        </summary>
                        <pre style={{ fontSize: 10, whiteSpace: 'pre-wrap', color: '#9ab', margin: '4px 0 0', maxHeight: 220, overflow: 'auto', background: '#0d1420', padding: 6, borderRadius: 4 }}>{p.inputs}</pre>
                      </details>
                    )}
                    {/* vision: the structured what-changed field — a distinct Δ pill. */}
                    {viewKind === 'vision' && p.change && (
                      <span title="what changed vs the previous window"
                        style={{ marginLeft: 8, fontSize: 10, color: '#ffd9a0', border: '1px solid #5a4a20', borderRadius: 4, padding: '1px 6px', whiteSpace: 'nowrap' }}>
                        Δ {p.change}
                      </span>
                    )}
                    {/* REUSED vision row: show CURRENT frame vs the ORIGINAL analyzed frame side
                        by side, so the reuse is verifiable by eye — "yes, same view, fair to reuse"
                        (or catch a bad match). inputImages = [current, original]; reusedDist is the
                        embedding match distance. */}
                    {viewKind === 'vision' && p.reused && p.inputImages && p.inputImages.length >= 2 && (
                      <details style={{ marginTop: 4 }} open>
                        <summary style={{ cursor: 'pointer', fontSize: 10, color: '#7ee0a0' }}>
                          ♻ reused view{p.reusedDist != null ? ` — match d=${p.reusedDist.toFixed(3)}` : ''} (current vs original)
                        </summary>
                        <div style={{ marginTop: 4, display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 4 }}>
                          {[
                            { img: p.inputImages[0]!, label: 'now', tint: '#2c6f4a' },
                            { img: p.inputImages[1]!, label: 'original (reused from)', tint: '#3a4a6a' },
                          ].map((f, i) => (
                            <div key={i} style={{ position: 'relative', flexShrink: 0 }}>
                              <img src={`data:image/jpeg;base64,${f.img}`} alt={f.label} title="click to view original size"
                                onClick={() => setZoomImg(f.img)}
                                style={{ width: 170, borderRadius: 5, border: `1px solid ${f.tint}`, cursor: 'zoom-in' }} />
                              <span style={{ position: 'absolute', top: 2, left: 2, fontSize: 9, background: '#000b', color: '#cfe', borderRadius: 3, padding: '1px 5px' }}>{f.label}</span>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                    {/* vision LEAK-HUNT: the EXACT frames the model saw + the prompt it got, so a
                        hallucinated description is diagnosable ("was it in the image?"). Not on
                        reused rows — those get the current-vs-original comparison above.
                        Names the ENGINE THAT RAN (from the record, not a hardcoded model): with
                        two switchable engines a fixed label would mislabel half the feed. */}
                    {viewKind === 'vision' && !p.reused && ((p.inputImages && p.inputImages.length) || p.inputPrompt) && (
                      <details style={{ marginTop: 4 }}>
                        <summary style={{ cursor: 'pointer', fontSize: 10, color: '#7a8ca8' }}>
                          🖼 what {s.model?.name ?? 'the model'} saw{p.inputImages?.length ? ` (${p.inputImages.length} frame${p.inputImages.length === 1 ? '' : 's'})` : ''} + prompt
                          {/* FACE RECOGNITION for this window — and the place to FIX it.
                              Shown even when nothing was found: "no name in the description"
                              has two very different causes (no face detected vs detected and
                              ignored), and without this they are indistinguishable. Clicking
                              tags/corrects the person from the very frame you are looking at. */}
                          <FaceChip snap={s} known={gallery.map((g) => g.name)} onChanged={loadGallery} />
                          {p.sampledFrames != null && p.sampledFrames > (p.inputImages?.length ?? p.sampledFrames) && (
                            <span title={`window dedup: sampled ${p.sampledFrames} frames, sent ${p.inputImages?.length} distinct (consecutive near-identical frames collapsed → fewer visual tokens)`}
                              style={{ marginLeft: 6, color: '#7ee0a0' }}>
                              ✂ {p.sampledFrames}→{p.inputImages?.length}{p.singleFrame ? ' (still)' : ''}
                            </span>
                          )}
                        </summary>
                        <div style={{ marginTop: 4 }}>
                          {/* PER-INFERENCE TIMELINE: window start–end, run time. So each row shows
                              exactly when the frames were grabbed and how long the VLM took. */}
                          {(p.frameFrom != null || p.inferMs != null) && (
                            <div style={{ fontSize: 10, color: '#7a8ca8', fontVariantNumeric: 'tabular-nums', marginBottom: 4 }}>
                              {p.frameFrom != null && p.frameTo != null
                                ? <>frames {istClockMs(p.frameFrom, true)} → {istClockMs(p.frameTo, true)} <span style={{ opacity: 0.6 }}>IST ({secs(p.frameTo - p.frameFrom)} span)</span></>
                                : null}
                              {p.inferMs != null && <span style={{ marginLeft: p.frameFrom != null ? 8 : 0 }}>· run {secs(Number(p.inferMs))}</span>}
                            </div>
                          )}
                          {/* the actual filmstrip qwen reasoned over — ALL window frames, in order,
                              each stamped with its own capture time (real spacing, not nominal). */}
                          {p.inputImages && p.inputImages.length > 0 && (
                            <div style={{ display: 'flex', gap: 4, overflowX: 'auto', paddingBottom: 4 }}>
                              {p.inputImages.map((img, i) => (
                                <div key={i} style={{ position: 'relative', flexShrink: 0 }}>
                                  <img src={`data:image/jpeg;base64,${img}`} alt={`qwen frame ${i + 1}`} title="click to view original size"
                                    onClick={() => setZoomImg(img)}
                                    style={{ width: 150, borderRadius: 5, border: '1px solid #223', cursor: 'zoom-in' }} />
                                  <span style={{ position: 'absolute', top: 2, left: 2, fontSize: 9, background: '#000a', color: '#9ab', borderRadius: 3, padding: '0 4px' }}>{i + 1}/{p.inputImages!.length}</span>
                                  {p.frameTimes?.[i] != null && (
                                    <span title={`${istClockMs(p.frameTimes[i]!, true)} IST`}
                                      style={{ position: 'absolute', bottom: 2, left: 2, right: 2, fontSize: 9, background: '#000b', color: '#9ab', borderRadius: 3, padding: '0 4px', textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}>{istClockMs(p.frameTimes[i]!)}</span>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                          {p.inputPrompt && (
                            <pre style={{ fontSize: 10, whiteSpace: 'pre-wrap', color: '#9ab', margin: '6px 0 0',
                              maxHeight: 220, overflow: 'auto', background: '#0d1420', padding: 8, borderRadius: 4 }}>{p.inputPrompt}</pre>
                          )}
                        </div>
                      </details>
                    )}
                    {/* DROPPED: recorded here, never handed to the brain. The row stays visible
                        on purpose — this view exists to show what the pipeline ate — but nothing
                        downstream saw it, so it could not have started a turn or reached memory. */}
                    {isStt && p.withheld && (
                      <span title={`withheld from the brain: ${p.withheld} — kept for the record, never delivered onward (it could not start a turn)`}
                        style={{ marginLeft: 6, fontSize: 10, color: '#ff9c9c', background: '#3a1414',
                          border: '1px solid #7a2b2b', borderRadius: 4, padding: '0 4px', fontWeight: 600 }}>
                        dropped · {p.withheld}
                      </span>
                    )}
                    {/* confidence tier pills — garbage = the engine itself doesn't believe these
                        words (calibrated non-transcribable tail); shaky = tagged, still usable. */}
                    {isStt && p.confTier === 'garbage' && (
                      <span title="the STT engine's own confidence puts this in the non-transcribable tail — downstream renders it as [unclear speech], it can never start a turn"
                        style={{ marginLeft: 6, fontSize: 10, color: '#ff8a8a', border: '1px solid #6f2c2c', borderRadius: 4, padding: '0 4px' }}>
                        non-transcribable
                      </span>
                    )}
                    {isStt && p.lowConfidence && p.confTier !== 'garbage' && (
                      <span title="the STT engine flagged this transcript as shaky (sent to the LLM tagged [low-confidence])"
                        style={{ marginLeft: 6, fontSize: 10, color: '#e0a060', border: '1px solid #5a3d20', borderRadius: 4, padding: '0 4px' }}>
                        low-conf
                      </span>
                    )}
                    {/* voice fingerprint: best enrolled candidate + match %. Green = cleared the
                        bar; gray "name? %" = near-miss. CLICK = enroll/correct this utterance's
                        voice under a name (recent utterances only — the enroll ring). */}
                    {/* ▶ PLAY this utterance's audio (bounded dump; 404s once pruned). */}
                    {isStt && p.clip && source && source !== STREAM_ID && (() => {
                      const src = `/api/perception/utterance-audio/${encodeURIComponent(source)}/${Date.parse(s.interval.from)}`;
                      const playing = playingAudio === rowKey;
                      return <span
                        onClick={() => {
                          if (playing) { audioElRef.current?.pause(); setPlayingAudio(null); return; }
                          if (audioElRef.current) { audioElRef.current.src = src; audioElRef.current.play().then(() => setPlayingAudio(rowKey)).catch(() => setPlayingAudio(null)); }
                        }}
                        title="play this utterance's audio"
                        style={{ marginLeft: 6, cursor: 'pointer', fontSize: 10, fontWeight: 700,
                          color: playing ? '#7ee0a0' : '#7fa8d8' }}>
                        {playing ? '⏸' : '▶'}
                      </span>;
                    })()}
                    {isStt && p.voice && (rowEnrolled.has(rowKey)
                      ? <span title="enrolled into the voice profile just now (this row keeps its original label — future utterances use the updated profile)"
                          style={{ marginLeft: 6, fontSize: 10, borderRadius: 4, padding: '0 4px',
                            color: '#7ee0a0', border: '1px solid #2c6f4a', fontWeight: 600 }}>
                          🎙 {rowEnrolled.get(rowKey)} ✓ enrolled
                        </span>
                      : <span onClick={() => enrollRowVoice(s, rowKey)}
                          title={p.voice.name === 'unknown'
                            ? 'no enrolled voice matched (or the "other" decoy caught it). Click to name this voice.'
                            : `voice fingerprint — cosine similarity to the nearest enrolled sample of ${p.voice.name}${p.voice.match ? '' : ' (below the match threshold — not acted on)'}. Click to name/correct this voice.`}
                          style={{ marginLeft: 6, fontSize: 10, borderRadius: 4, padding: '0 4px', cursor: 'pointer',
                            color: p.voice.match ? '#7ee0a0' : '#8fa8c8',
                            border: `1px solid ${p.voice.match ? '#2c6f4a' : '#31435f'}` }}>
                          {/* 'unknown' is a verdict, not a candidate — no "?" / no % (a decoy score would read as a near-person). */}
                          🎙 {p.voice.name === 'unknown' ? 'unknown' : <>{p.voice.name}{p.voice.match ? '' : '?'}{p.voice.score != null ? ` ${Math.round(p.voice.score * 100)}%` : ''}</>} ✎
                        </span>
                    )}
                  </span>
                  {/* PERF + CONFIDENCE meta, right-aligned, tabular */}
                  <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: 10, opacity: 0.5, textAlign: 'right', whiteSpace: 'nowrap', display: 'flex', gap: 8 }}>
                    {conf && <span title={isStt ? "the STT engine's own transcription confidence" : 'match/expression confidence'}
                      style={isStt && p.confidence != null
                        ? { color: p.confidence < 0.72 ? '#ff8a8a' : p.confidence < 0.85 ? '#ffd9a0' : '#7ee0a0' } : undefined}>
                      ◷ {conf}</span>}
                    {/* SPEECH TAG — how much of the clip a real VAD heard as speech. The pill
                        is the transcript's second opinion: a HIGH ◷ confidence sitting on a LOW
                        🗣 % means the engine decoded words out of audio containing little or no
                        speech (the endpointer gates on broadband RMS, so rumble gets through and
                        parakeet — a transducer with no no_speech_prob — always emits its best
                        guess). Observe-only; nothing is dropped on account of it. */}
                    {/* ENDPOINT REASON — only when it ISN'T the normal silence-run close.
                        'endpoint' is the overwhelming majority and showing it would just
                        add noise to every row; the exceptions are the whole point. */}
                    {isStt && p.endReason && p.endReason !== 'endpoint' && (() => {
                      const meta: Record<string, { icon: string; col: string; bd: string; tip: string }> = {
                        'vad-close': { icon: '⏹ vad', col: '#9fd0ff', bd: '#2c4a6f',
                          tip: 'force-closed by a real VAD: the RMS silence run never completed (repeating room noise), but silero found no speech in the tail. Segmentation is trustworthy; the cut point is the VAD\'s, not the endpointer\'s.' },
                        'max-utterance': { icon: '⏱ cap', col: '#ff8a8a', bd: '#7a2c2c',
                          tip: 'hit MAX_UTTERANCE_MS — the utterance NEVER endpointed and was cut by the hard cap. Expect a run-on transcript with several phrases merged.' },
                        flush: { icon: '⇥ flush', col: '#ffd9a0', bd: '#5a4a20',
                          tip: 'force-committed by a Summarize flush, not a real endpoint.' },
                      };
                      const m2 = meta[p.endReason];
                      if (!m2) return null;
                      return (
                        <span title={m2.tip}
                          style={{ fontSize: 10, fontWeight: 700, color: m2.col,
                            border: `1px solid ${m2.bd}`, borderRadius: 4, padding: '0 4px' }}>
                          {m2.icon}
                        </span>
                      );
                    })()}
                    {isStt && p.vadSpeechPct != null && (
                      <span title={`silero VAD heard speech in ${p.vadSpeechPct}% of this clip`
                        + (p.vadSpeechMs != null ? ` (${fmtMs(p.vadSpeechMs)})` : '')
                        + '. Observe-only — the transcript was NOT gated on this.'
                        + (p.vadSpeechPct < 20 && (p.confidence ?? 0) >= 0.85
                          ? '\n\n⚠ confident transcript over near-silent audio — suspect these words.' : '')}
                        style={{ color: p.vadSpeechPct < 20 ? '#ff8a8a' : p.vadSpeechPct < 50 ? '#ffd9a0' : '#7ee0a0',
                          ...(p.vadSpeechPct < 20 && (p.confidence ?? 0) >= 0.85
                            ? { fontWeight: 700, border: '1px solid #7a2c2c', borderRadius: 4, padding: '0 4px' } : {}) }}>
                        🗣{Math.round(p.vadSpeechPct)}%
                      </span>
                    )}
                    {p.inferMs != null && <span title="inference latency (sidecar/in-process compute)">⚡{fmtMs(p.inferMs)}</span>}
                    {viewKind === 'vision' && p.frames != null && <span title="frames sampled this window">🎞{p.frames}</span>}
                    {viewKind === 'vision' && p.reused && <span title="reused a recently-analyzed near-identical view (no VLM call)" style={{ fontSize: 10, color: '#7ee0a0', border: '1px solid #2c6f4a', borderRadius: 4, padding: '0 5px' }}>♻ reused</span>}
                    {viewKind === 'vision' && p.gateTrigger && !p.reused && <span title="why this analysis ran (the change gate's trigger)" style={{ fontSize: 10, color: '#8fa8c8' }}>⚑{p.gateTrigger}</span>}
                    {isStt && p.noSpeechProb != null && (
                      <span title="STT metrics — avg_logprob / no_speech_prob / compression_ratio">
                        lp{p.avgLogprob?.toFixed(2)} ns{p.noSpeechProb.toFixed(2)} cr{p.compressionRatio?.toFixed(1)}
                      </span>
                    )}
                  </span>
                </div>,
                rowKey);
            })}
        </div>
      </div>
      {/* TIMELINE LIGHTBOX — any frame thumbnail (gap sample, reused, filmstrip) opens here at
          ORIGINAL size. If the image is larger than the viewport the box scrolls; click the
          backdrop or press Esc to close. Natural size (no downscale) so pixels are inspectable. */}
      {/* shared audio element for the ▶ play-audio buttons on enricher rows. */}
      <audio ref={audioElRef} onEnded={() => setPlayingAudio(null)} onError={() => setPlayingAudio(null)} style={{ display: 'none' }} />
      {zoomImg && (
        <div onClick={() => setZoomImg(null)}
          style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.88)',
            display: 'grid', placeItems: 'center', overflow: 'auto', cursor: 'zoom-out' }}>
          <img src={`data:image/jpeg;base64,${zoomImg}`} alt="frame (original size)"
            onClick={(e) => e.stopPropagation()}
            style={{ display: 'block', margin: 'auto', borderRadius: 6, boxShadow: '0 8px 40px #000', cursor: 'default' }} />
        </div>
      )}
    </div>
  );
}

/** Content-type emoji for ONE enriched bus item — what the record contains (in-room speech,
 *  played media, or a non-speech sound), from audioSource + audioKind. Same logic the old
 *  single enriched row used; now shared by the child rows. */
function enrichedContentEmoji(audioSource?: string, audioKind?: string): { emoji: string; label: string } {
  const src = audioSource ?? 'speech';
  const k = (audioKind ?? '').toLowerCase();
  const emoji = src === 'media' ? '📺' : src === 'sound'
    ? (k.includes('music') ? '🎵' : k.includes('impact') || k.includes('crash') ? '💥'
      : k.includes('laugh') ? '😆' : k.includes('alarm') || k.includes('bell') ? '🔔' : '🔊')
    : '🗣';
  const label = src === 'speech' ? 'in-room speech' : src === 'media' ? `played media${k ? ` (${k})` : ''}` : `sound${k ? ` (${k})` : ''}`;
  return { emoji, label };
}

/**
 * BODY COMMAND row — a servo-command audit entry, shown as three clear lines so INPUT,
 * RESULT, and WHY don't blur into one sentence:
 *   Final  — the resulting gaze / end pose (what the body is at after this command)
 *   Cmd    — what was COMMANDED, as Actual (Implied): the value the SOURCE authored in bold,
 *            the derived counterpart in muted parens. Absolute-authored → `0→-18 (Δ-18 implied)`;
 *            relative-authored → `Δ-18 (from 0 implied)`. Per joint (neck/foot); only moved joints.
 *   Meta   — source · priority · outcome (+ blockedBy on a reject) · reason (source-authored).
 * A rejected/dropped command has no travel — Final = where the body stayed; Cmd shows the
 * attempt; Meta shows why it didn't land.
 */
function BodyCmdRow({ p }: { p: Snapshot['payload'] }) {
  const base = p.base, target = p.target, delta = p.delta;
  const rel = p.relative === true;
  const rejected = p.outcome && p.outcome !== 'accepted';
  const sgn = (n: number) => `${n > 0 ? '+' : ''}${Math.round(n)}`;
  const muted: React.CSSProperties = { opacity: 0.55, fontStyle: 'italic', marginLeft: 4 };
  const label: React.CSSProperties = { color: '#5f728c', textAlign: 'right', fontFamily: 'var(--mono)', opacity: 0.85 };

  // Per-joint "Actual (Implied)" — bold = source-authored, muted parens = derived.
  const jointCmd = (j: 'neck' | 'foot') => {
    if (!base || !target || !delta) return null;
    if (Math.round(base[j]) === Math.round(target[j])) return null; // didn't move
    const from = Math.round(base[j]), to = Math.round(target[j]), d = Math.round(delta[j]);
    return (
      <span key={j} style={{ marginRight: 12, fontFamily: 'var(--mono)' }}>
        <span style={{ opacity: 0.6 }}>{j} </span>
        {rel
          ? <><b style={{ color: '#dfe' }}>Δ{sgn(d)}→{to}</b><span style={muted}>(from {from} implied)</span></>
          : <><b style={{ color: '#dfe' }}>{from}→{to}</b><span style={muted}>(Δ{sgn(d)} implied)</span></>}
      </span>
    );
  };
  const cmdJoints = base && target && delta ? (['neck', 'foot'] as const).map(jointCmd).filter(Boolean) : [];

  const outcomeColor = p.outcome === 'accepted' ? '#7ee0a0' : p.outcome === 'rejected-priority' ? '#ff9e6b' : '#c9a0e0';

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 10, rowGap: 3, marginTop: 2,
      fontSize: 12, color: '#a8bbd4', lineHeight: 1.5 }}>
      {/* Final — the end pose / gaze */}
      <span style={label}>Final</span>
      <span style={{ fontFamily: 'var(--mono)', color: rejected ? '#8ba0bd' : '#dfe' }}>
        {p.facing ?? '—'}
        {(p.pan != null && p.tilt != null) && <span style={{ opacity: 0.5 }}>{'  '}(foot {p.pan}°, neck {p.tilt}°)</span>}
        {rejected && <span style={{ opacity: 0.6, fontStyle: 'italic' }}>{'  '}— unchanged (didn’t land)</span>}
      </span>

      {/* Cmd — Actual (Implied) per joint */}
      <span style={label}>Cmd</span>
      <span>{cmdJoints.length ? cmdJoints : <span style={{ opacity: 0.5 }}>no joint travel</span>}</span>

      {/* Meta — source-authored + arbitration outcome */}
      <span style={label}>Meta</span>
      <span style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 10px', alignItems: 'baseline', fontSize: 11 }}>
        <span title="who issued the command"><span style={{ opacity: 0.6 }}>src </span><b style={{ color: '#cfe' }}>{p.source ?? '—'}</b>
          {p.priority != null && <span style={{ opacity: 0.55 }}>({p.priority})</span>}</span>
        {p.outcome && <span style={{ color: outcomeColor, fontWeight: 600 }} title="lease arbitration outcome">{p.outcome}</span>}
        {p.blockedBy && <span style={{ color: '#ff9e6b' }} title="the holder that won the body">blocked by {p.blockedBy.holder}({p.blockedBy.priority})</span>}
        {p.reason && <span style={{ color: '#8ba0bd' }} title="source-authored reason (meta)">“{p.reason}”</span>}
        <span style={{ opacity: 0.5 }} title="relative = source authored a delta; absolute = a target">{rel ? 'relative' : 'absolute'}</span>
        {p.durationMs != null && <span style={{ opacity: 0.45 }}>{p.durationMs}ms</span>}
      </span>
    </div>
  );
}

/** ONE enriched record = ONE enricher LLM call = ONE row. The call took one audio clip (this
 *  record's interval) and produced N utterance SEGMENTS, carried in payload.segments[]. The row
 *  headline is the CALL: model · latency · tokens · voiced% · trigger · N segs · ▶ the exact clip
 *  WAV · stitched transcript. It EXPANDS into the per-utterance segments (the detail). No grouping /
 *  reassembly — the server writes the fused record, so the row maps 1:1 to the call. */
type EnrichSeg = NonNullable<Snapshot['payload']['segments']>[number];
function EnrichedRow({ snap, source, rowIsHistory, istTime, secs }: {
  snap: Snapshot;
  source: string;
  rowIsHistory: (r: Snapshot) => boolean;
  istTime: (iso: string) => string;
  secs: (ms: number) => string;
}) {
  const [open, setOpen] = useState(false);
  const [showPlayer, setShowPlayer] = useState(false);
  const [wavDur, setWavDur] = useState<number | null>(null); // real clip-WAV length, filled on load
  const [playSec, setPlaySec] = useState(0);                 // live playhead (s) from the audio element
  const rowAudioRef = useRef<HTMLAudioElement | null>(null); // this row's own player (for click-to-seek)
  const p = snap.payload as typeof snap.payload & { segments?: EnrichSeg[]; wokeRobot?: boolean };
  const segments = p.segments ?? [];
  const isHistoryRow = rowIsHistory(snap);
  const originBar = { borderLeft: `2px solid ${isHistoryRow ? '#c08a2e' : '#2f7d63'}`, paddingLeft: 8, marginLeft: 2 } as const;

  // The CLIP window = the record's interval (the real batch window the call ran on).
  const clipFrom = snap.interval.from; const clipTo = snap.interval.to;
  const clipMs = snap.interval.durationMs ?? Math.max(0, new Date(clipTo).getTime() - new Date(clipFrom).getTime());

  // CALL METADATA. enrichModel/enrichMs/tokens absent on pre-change history → fall back / omit.
  const model = MODEL_SHORT(p.enrichModel ?? snap.model.name);
  const latency = p.enrichMs != null ? fmtMs(p.enrichMs) : null;
  const tokens = p.enrichTotalTokens != null
    ? `${p.enrichTotalTokens} tok`
    : (p.enrichPromptTokens != null && p.enrichOutputTokens != null)
      ? `${p.enrichPromptTokens}→${p.enrichOutputTokens} tok`
      : null;
  const voicedPct = p.voicedPct;
  // WHAT ARMED THE BATCH (dual-path — see vad-endpoint.ts). armedBy:'acoustic' = Path B: an ambient
  // acoustic event (impulse/sustained) opened the window. armedBy:'speech' = Path A: parakeet reported
  // real words and fired a speech endpoint. When the speech path armed but the enricher found NO speech
  // (hasSpeech false), it's a parakeet-vs-enricher mismatch (parakeet heard words, Gemini disagreed) —
  // label it "VAD endpoint · no speech" so the badge doesn't claim speech that isn't in the clip.
  const armedLabel = p.armedBy === 'acoustic'
    ? 'acoustic event'
    : p.hasSpeech === false ? 'VAD endpoint · no speech' : 'speech endpoint';
  const armedTitle = p.armedBy === 'acoustic'
    ? 'an impulse/sustained acoustic event armed this batch (Path B — ambient)'
    : p.hasSpeech === false
      ? 'parakeet armed the speech path (Path A) but the enricher found NO speech here — a parakeet-vs-enricher mismatch, not a VAD event'
      : 'a parakeet speech endpoint (real words) armed this batch (Path A)';
  const n = segments.length;

  // ── APPROXIMATE SEGMENT TIMELINE ──────────────────────────────────────────────────────────────
  // THESE TIMES ARE NOT RELIABLE. Gemini is not a forced aligner — its per-segment start/end seconds
  // are guesses, and when they're degenerate the SERVER already discards them and spreads segments
  // evenly across the window (audio-enricher.ts coalesceSegments). So `fromMs/toMs` here are, at best,
  // an ordering hint and, at worst, an even division. We render a timeline + click-to-seek + a live
  // playhead ANYWAY — deliberately inaccurate, clearly labelled — because SEEING the (wrong) mapping
  // may itself reveal how far off it is and motivate a real aligner later. Do NOT treat these offsets
  // as truth; the whole-clip ▶ audio is the only trustworthy playback.
  const timelineDurS = (wavDur ?? clipMs / 1000) || 1; // real WAV length once loaded, else the window
  const segTimes = useMemo(() => {
    // Prefer the model's own fromMs/toMs (clamped to the clip). If the whole set looks degenerate
    // (all zero / collapsed / out of range), fall back to an EVEN spread — mirroring the server so
    // the picture matches the data, not a second invented layout.
    const durMs = timelineDurS * 1000;
    const raw = segments.map((s) => ({
      from: typeof s.fromMs === 'number' ? s.fromMs : NaN,
      to: typeof s.toMs === 'number' ? s.toMs : NaN,
    }));
    const spanOk = raw.some((r) => Number.isFinite(r.from))
      && Math.max(...raw.map((r) => (Number.isFinite(r.to) ? r.to : 0)))
         - Math.min(...raw.map((r) => (Number.isFinite(r.from) ? r.from : 0))) > durMs * 0.15;
    if (spanOk) {
      return raw.map((r, i) => {
        const from = Math.max(0, Math.min(durMs, Number.isFinite(r.from) ? r.from : (i * durMs) / n));
        const to = Math.max(from + 200, Math.min(durMs, Number.isFinite(r.to) ? r.to : from + durMs / n));
        return { fromS: from / 1000, toS: to / 1000, spread: false };
      });
    }
    const slot = durMs / Math.max(1, n); // even spread (the honest fallback)
    return segments.map((_s, i) => ({ fromS: (i * slot) / 1000, toS: ((i + 1) * slot) / 1000, spread: true }));
  }, [segments, timelineDurS, n]);
  const anySpread = segTimes.some((t) => t.spread);
  // which segment the playhead is currently inside (by the approximate times) — for highlight sync.
  const activeSeg = segTimes.findIndex((t) => playSec >= t.fromS && playSec < t.toS);
  const seekTo = (sec: number) => {
    setShowPlayer(true); // clicking the timeline loads the player if it wasn't open yet
    const el = rowAudioRef.current;
    if (el) { try { el.currentTime = sec; void el.play(); } catch { /* not ready yet */ } }
  };

  // ▶ THE EXACT CLIP WAV — server matches by enrichBatchId (the WAV's startedAtMs), so this is the
  // precise audio this call ran on. No window-guessing, no overlap with a neighbouring batch.
  const bid = p.enrichBatchId;
  const wavId = (bid != null && bid > 1e12) ? bid : Date.parse(clipFrom);
  const audioSrc = source && source !== STREAM_ID ? `/api/perception/enrich-audio/${encodeURIComponent(source)}/${wavId}` : '';

  // Stitched headline transcript. We format BY SEGMENT: real speech reads as plain prose, but a
  // non-speech segment (source 'sound'/'media') is a DESCRIPTION of a noise, not something anyone
  // said — so we set it as a dimmed bracketed caption ([mechanical whirring]) instead of stitching it
  // inline as if it were speech. (The flat server roll-up p.text runs them together — "Mechanical
  // whirring Oh! Mechanical whirring" — which misreads sound as words; segments let us separate them.)
  // Fall back to the flat roll-up only when there are no segments (pre-change history).
  const headlineParts: Array<{ text: string; speech: boolean }> = segments.length
    ? segments.map((s) => ({ text: (s.text ?? '').trim(), speech: (s.audioSource ?? 'speech') === 'speech' })).filter((x) => x.text)
    : (p.text?.trim() ? [{ text: p.text.trim(), speech: true }] : []);
  // char-budget the headline (~240) across parts so a long clip stays one line.
  let hbudget = 240;
  const headline = headlineParts.map((part) => {
    if (hbudget <= 0) return null;
    const t = part.text.length > hbudget ? `${part.text.slice(0, hbudget)}…` : part.text;
    hbudget -= part.text.length + 1;
    return { text: t, speech: part.speech };
  }).filter(Boolean) as Array<{ text: string; speech: boolean }>;

  const pill = (bg: string, bd: string, col: string, title: string, children: React.ReactNode) => (
    <span title={title} style={{ fontSize: 10, fontWeight: 700, color: col, background: bg, border: `1px solid ${bd}`, borderRadius: 4, padding: '0 6px' }}>{children}</span>
  );

  return (
    <div style={{ ...originBar, display: 'flex', flexDirection: 'column', gap: 4, color: '#c9b6ff',
      borderTop: '1px solid #1a1830', paddingTop: 4, marginTop: 2 }}>
      {/* HEADER — this row IS the one LLM call. Click to expand its per-utterance segments. */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
        <span style={{ opacity: 0.45, fontVariantNumeric: 'tabular-nums', width: 138, fontSize: 12 }}>
          {istTime(clipFrom)}–{istTime(clipTo)}<span style={{ opacity: 0.6 }}> ({secs(clipMs)})</span>
        </span>
        <span style={{ width: 18, cursor: 'pointer' }} onClick={() => setOpen((v) => !v)} title={kindMeta('enriched').label}>{kindMeta('enriched').icon}</span>
        <span style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 3 }}>
          {/* CALL METADATA — the headline facts about the inference. */}
          <span style={{ display: 'flex', flexWrap: 'wrap', gap: '3px 8px', alignItems: 'center', fontSize: 11 }}>
            {n > 0 && <span onClick={() => setOpen((v) => !v)} title="expand into this call's per-utterance segments"
              style={{ cursor: 'pointer', color: '#c9b6ff', fontWeight: 700 }}>{open ? '▾' : '▸'}</span>}
            <span title="the model this enricher call used" style={{ color: '#b9a6ef', fontWeight: 600 }}>{model}</span>
            {latency && <span style={{ opacity: 0.55 }} title="enricher call latency">· ⚡{latency}</span>}
            {tokens && <span style={{ opacity: 0.55 }} title="token usage (prompt→output, or total)">· {tokens}</span>}
            {voicedPct != null && pill(
              'transparent',
              voicedPct < 15 ? '#7a2c2c' : voicedPct < 40 ? '#5a4a20' : '#2c6f4a',
              voicedPct < 15 ? '#ff8a8a' : voicedPct < 40 ? '#ffd9a0' : '#7ee0a0',
              'how much of the clip window was actually voiced — low % + confident text = likely hallucinated',
              <>🔊 {voicedPct}%{voicedPct < 15 ? ' ⚠' : ''}</>)}
            <span title={armedTitle} style={{ opacity: 0.7 }}>· ⚡ {armedLabel}</span>
            {n > 1 && pill('#171430', '#4a3f6a', '#c9b6ff', `${n} utterance segments in this one call`, <>{n} segs</>)}
            {audioSrc && !showPlayer && (
              <span onClick={() => setShowPlayer(true)}
                title="load the exact clip audio this call ran on (a scrubber with a progress bar)"
                style={{ cursor: 'pointer', color: '#7fa8d8', fontWeight: 700 }}>▶ load audio</span>
            )}
            {/* CLIP length: the record's window; the real WAV length (once loaded) is authoritative. */}
            <span style={{ opacity: 0.6, fontSize: 10.5 }}
              title={`clip window ${istTime(clipFrom)}–${istTime(clipTo)}${wavDur != null ? `; full audio ${wavDur.toFixed(1)}s` : ''}`}>
              {wavDur != null ? `clip ${wavDur.toFixed(1)}s` : `clip ${secs(clipMs)}`}
            </span>
          </span>
          {/* AUDIO WIDGET — a native player with a progress/scrubber so you SEE where playback is.
              Lazy: only mounts (and fetches the WAV) after "▶ load audio". Each row has its OWN element
              pointed at its EXACT clip WAV (server matches by enrichBatchId), so rows never share audio. */}
          {audioSrc && showPlayer && (
            <audio ref={rowAudioRef} src={audioSrc} controls autoPlay preload="metadata"
              onLoadedMetadata={(e) => { const d = e.currentTarget.duration; if (Number.isFinite(d)) setWavDur(d); }}
              onTimeUpdate={(e) => setPlaySec(e.currentTarget.currentTime)}
              onEnded={() => setPlaySec(0)}
              style={{ height: 30, width: 320, maxWidth: '100%', marginTop: 2 }} />
          )}
          {/* APPROXIMATE SEGMENT TIMELINE — click a block to seek there; the playhead tracks playback.
              DELIBERATELY INACCURATE (see segTimes above): the offsets are the model's guesses (or an
              even spread), NOT a real alignment. Speech vs non-speech blocks are styled differently. */}
          {n > 0 && (
            <div style={{ marginTop: 3 }}>
              <div title="click a block to seek the clip to that segment's APPROXIMATE position"
                style={{ position: 'relative', height: 16, width: 320, maxWidth: '100%', background: '#0d1420',
                  border: '1px solid #1c2233', borderRadius: 4, overflow: 'hidden', cursor: 'pointer' }}>
                {segTimes.map((t, i) => {
                  const s = segments[i]!;
                  const left = `${(t.fromS / timelineDurS) * 100}%`;
                  const width = `${Math.max(1.5, ((t.toS - t.fromS) / timelineDurS) * 100)}%`;
                  const speech = (s.audioSource ?? 'speech') === 'speech';
                  const active = i === activeSeg;
                  // speech = green-ish solid; non-speech (media/sound) = amber hatched — visually distinct.
                  const bg = speech ? (active ? '#2f7d63' : '#1d5342') : (active ? '#7a5a20' : '#4a3a18');
                  const bd = speech ? '#3fa07f' : '#a07a30';
                  return (
                    <div key={`tl-${i}`} title={`segment ${i + 1} — ${speech ? 'speech' : 'non-speech'} · ~${t.fromS.toFixed(1)}–${t.toS.toFixed(1)}s (approx)`}
                      onClick={(e) => { e.stopPropagation(); seekTo(t.fromS); }}
                      style={{ position: 'absolute', left, width, top: 0, bottom: 0, background: bg,
                        borderLeft: `1px solid ${bd}`, boxSizing: 'border-box',
                        backgroundImage: speech ? undefined : 'repeating-linear-gradient(45deg, transparent, transparent 3px, rgba(255,255,255,0.08) 3px, rgba(255,255,255,0.08) 6px)' }} />
                  );
                })}
                {/* live playhead */}
                {showPlayer && (
                  <div style={{ position: 'absolute', left: `${Math.min(100, (playSec / timelineDurS) * 100)}%`,
                    top: 0, bottom: 0, width: 2, background: '#e8f0ff', boxShadow: '0 0 3px #cfe' }} />
                )}
              </div>
              <div style={{ fontSize: 9, color: '#6a7a8a', marginTop: 1 }}>
                ⚠ approximate — segment positions are the model's guesses{anySpread ? ' (evenly spread; the model gave no usable times)' : ''}, not a real alignment.
                <span style={{ color: '#3fa07f', marginLeft: 6 }}>▮ speech</span>
                <span style={{ color: '#a07a30', marginLeft: 6 }}>▨ non-speech</span>
              </div>
            </div>
          )}
          {/* STITCHED headline — speech as prose, non-speech sounds as dimmed [captions] so a noise
              description never reads as something that was said. */}
          {headline.length > 0 && (
            <span style={{ fontSize: 13, lineHeight: 1.45 }}>
              {headline.map((part, i) => (
                <React.Fragment key={`hl-${i}`}>
                  {i > 0 && ' '}
                  {part.speech
                    ? <span style={{ color: '#dfe' }}>{part.text}</span>
                    : <span title="a non-speech sound the enricher described — not spoken words"
                        style={{ color: '#a07a30', fontStyle: 'italic' }}>[{part.text}]</span>}
                </React.Fragment>
              ))}
            </span>
          )}
          {/* 🎙 raw parakeet STT for the clip (call-level) — shown once. */}
          {p.sttWindow
            ? <span style={{ fontSize: 10.5, color: '#7a8ca8' }}>🎙 raw STT: <span style={{ fontStyle: 'italic' }}>“{p.sttWindow}”</span></span>
            : <span style={{ fontSize: 10.5, color: '#7a8ca8', opacity: 0.6, fontStyle: 'italic' }}>🎙 no raw STT for this clip</span>}
          {/* ⛓ full JSON of the record. */}
          <details style={{ marginTop: 1 }}>
            <summary style={{ cursor: 'pointer', fontSize: 10, color: '#8fa8c8', listStyle: 'none' }}>⛓ full JSON</summary>
            <pre style={{ fontSize: 10, whiteSpace: 'pre-wrap', color: '#9ab', margin: '3px 0 0', maxHeight: 300, overflow: 'auto', background: '#0d1420', padding: 6, borderRadius: 4, border: '1px solid #1c2233' }}>
              {JSON.stringify({ ts: snap.interval.from, to: snap.interval.to, durationMs: snap.interval.durationMs, model: snap.model, payload: snap.payload }, null, 2)}
            </pre>
          </details>
        </span>
      </div>

      {/* EXPAND → the per-utterance SEGMENTS (this call's diarized utterances). Segment fromMs/toMs
          are the model's APPROXIMATE ordering hints, NOT reliable audio offsets — so no per-segment
          seek; the whole clip (▶ above) is the audio you can trust. */}
      {open && n > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginLeft: 26, marginTop: 2,
          borderLeft: '1px solid #2a2648', paddingLeft: 10 }}>
          {segments.map((s, i) => {
            const { emoji, label } = enrichedContentEmoji(s.audioSource, s.audioKind);
            const isMedia = s.audioSource === 'media';
            const isSpeech = (s.audioSource ?? 'speech') === 'speech';
            const text = s.text ?? '';
            const t = segTimes[i];
            const active = i === activeSeg;
            // Non-speech (media/sound) reads differently from speech: a warm-amber left rule + tint,
            // vs speech's neutral look. The active (currently-playing, approx) segment gets a highlight.
            return (
              <div key={`seg-${i}`} style={{ display: 'flex', gap: 8, alignItems: 'baseline',
                color: '#c9b6ff', borderRadius: 4, paddingLeft: 4, marginLeft: -4,
                borderLeft: isSpeech ? '2px solid transparent' : '2px solid #a07a30',
                background: active ? 'rgba(120,150,255,0.12)' : (isSpeech ? 'transparent' : 'rgba(160,122,48,0.06)') }}>
                <span onClick={() => t && seekTo(t.fromS)}
                  style={{ opacity: 0.5, fontVariantNumeric: 'tabular-nums', width: 42, fontSize: 10.5,
                    cursor: t ? 'pointer' : 'default', color: active ? '#e8f0ff' : undefined, textDecoration: t ? 'underline dotted' : undefined }}
                  title="APPROXIMATE offset within the clip (the model's guess, not a real alignment) — click to seek playback here">
                  ~{t ? `${t.fromS.toFixed(0)}s` : (s.fromMs != null ? `${(s.fromMs / 1000).toFixed(0)}s` : '·')}
                </span>
                <span style={{ flex: 1 }}>
                  <span title={label} style={{ marginRight: 5, fontSize: 12 }}>{emoji}</span>
                  {s.speaker != null && (
                    <span title="diarized speaker (audio enricher)"
                      style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: '#c9b6ff', border: '1px solid #4a3f6a', borderRadius: 4, padding: '0 5px' }}>
                      S{s.speaker}
                    </span>
                  )}
                  {s.transcriptConf != null && (() => {
                    const c = s.transcriptConf;
                    const col = c >= 0.75 ? '#7ee0a0' : c >= 0.45 ? '#ffd9a0' : '#ff8a8a';
                    const bd = c >= 0.75 ? '#2c6f4a' : c >= 0.45 ? '#5a4a20' : '#7a2c2c';
                    return (
                      <span title={`transcript confidence ${Math.round(c * 100)}% — the enricher's own certainty the words are what was actually said`}
                        style={{ marginRight: 6, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <span style={{ fontSize: 9.5, fontWeight: 700, color: col, border: `1px solid ${bd}`, borderRadius: 4, padding: '0 4px' }}>{Math.round(c * 100)}%</span>
                        <span style={{ display: 'inline-block', width: 26, height: 4, borderRadius: 2, background: '#1c2233', overflow: 'hidden' }}>
                          <span style={{ display: 'block', width: `${Math.round(c * 100)}%`, height: '100%', background: col }} />
                        </span>
                      </span>
                    );
                  })()}
                  {isMedia && (
                    <span title="played media (a TV/video/song), NOT a person in the room"
                      style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: '#8fb0d8', border: '1px solid #34506a', borderRadius: 4, padding: '0 5px' }}>📺 media</span>
                  )}
                  {(s.salience === 'notable' || s.salience === 'startling') && (
                    <span title="salience — would a head turn?"
                      style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: s.salience === 'startling' ? '#ff9e6b' : '#ffd9a0',
                        border: `1px solid ${s.salience === 'startling' ? '#7a3d20' : '#5a4a20'}`, borderRadius: 4, padding: '0 5px' }}>
                      {s.salience}{s.salience === 'startling' ? ' ⚡' : ''}
                    </span>
                  )}
                  {s.addressedToRobot && (
                    <span title={`the enricher heard this addressed to orbit${s.addressConf != null ? ` (${Math.round(s.addressConf * 100)}% sure)` : ''} — an observation; the brain decides if it acts`}
                      style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: '#7ec8ff', border: '1px solid #2c4a6f', borderRadius: 4, padding: '0 5px' }}>
                      → orbit{s.directive ? `: ${s.directive}` : ''}
                    </span>
                  )}
                  {s.echo && (
                    <span title="the enricher flagged this as a POSSIBLE echo of recent context (not sure it's fresh audio) — kept for review, not dropped"
                      style={{ marginRight: 5, fontSize: 10, fontWeight: 700, color: '#c8a86b', border: '1px solid #6a5320', borderRadius: 4, padding: '0 5px' }}>⤴ echo?</span>
                  )}
                  {!isSpeech
                    ? <span title="a non-speech sound the enricher described — not spoken words"
                        style={{ color: '#a07a30', fontStyle: 'italic' }}>[{text}]</span>
                    : (s.transcriptConf != null && s.transcriptConf < 0.45) || s.echo
                      ? <span style={{ opacity: 0.5, fontStyle: 'italic' }} title={s.echo ? 'possible context echo — review' : 'low-confidence — the enricher was unsure of these words'}>{text}</span>
                      : <span style={{ color: '#dfe' }}>{text}</span>}
                </span>
              </div>
            );
          })}
          {/* the 🤖 woke marker rides the record (the brain stamps it after a wake). */}
          {p.wokeRobot && (
            <div style={{ fontSize: 10, color: '#7ee0a0', marginTop: 1 }} title="an utterance in this call WOKE the robot — a turn fired from it">🤖 woke the robot</div>
          )}
          {/* BUS IDENTITY — what this record put on the ring (one record = one bus item now). */}
          <div style={{ marginTop: 2, fontSize: 9.5, color: '#5f728c', fontFamily: 'var(--mono)' }}>
            topic: perception · kind: enriched · stream: {snap.source.id}
          </div>
        </div>
      )}
    </div>
  );
}

/** NOW — compact live read: the latest result per active stream. STT and the audio
 *  read shown separately (audio shows the acoustic kind). Data-driven: any present kind
 *  (incl. future ones) gets a line; nothing present → a waiting hint. */
/** A glance at the bot's latest on-device face-track (the `perceive` stream, §7) — the
 *  fast MLKit signal faceFollow steers on: face count + the primary face's NDC pose, and
 *  the frame-level emotion/gesture/identity/zoom. Live state, not the snapshot log. */
function PerceiveGlance({ frame }: { frame: PerceiveFrame }) {
  const p = frame.payload!;
  const faces = p.faces ?? [];
  const primary = faces[0];
  const ageS = ((Date.now() - frame.ts) / 1000).toFixed(1);
  const line = (label: string, value: string) => (
    <div style={{ display: 'flex', gap: 8, fontSize: 13 }}>
      <span style={{ width: 64, opacity: 0.6 }}>{label}</span>
      <span style={{ flex: 1, color: '#cfe' }}>{value}</span>
    </div>
  );
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, padding: '8px 10px', marginTop: 8,
      background: '#0b0e16', border: '1px solid #1c2233', borderRadius: 10 }}>
      <div className="side-section-label" style={{ marginBottom: 2 }}>👤 Face-track (on-device · {ageS}s ago)</div>
      {line('faces', String(faces.length))}
      {primary && line('primary', `x ${primary.x.toFixed(2)} · y ${primary.y.toFixed(2)} · size ${primary.size.toFixed(2)}`
        + (primary.yaw != null ? ` · yaw ${primary.yaw.toFixed(0)}°` : ''))}
      {p.identity && line('identity', `${p.identity.name} (${p.identity.confidence.toFixed(2)})`)}
      {p.emotion && line('emotion', `${p.emotion.kind} (${p.emotion.confidence.toFixed(2)})`)}
      {p.gesture && line('gesture', `${p.gesture.name} (${p.gesture.score.toFixed(2)})`)}
      {p.zoom && line('zoom', `${p.zoom.ratio.toFixed(1)}× (${p.zoom.min.toFixed(1)}–${p.zoom.max.toFixed(1)})`)}
    </div>
  );
}

function LiveNow({ snaps, liveStt }: {
  snaps: Snapshot[];
  liveStt?: { text: string; isFinal: boolean; conf?: number } | null;
}) {
  // latest snapshot per view-kind (speech → both stt + its interpreted audio form).
  const latest = new Map<string, Snapshot>();
  for (const s of snaps) {
    if (s.source.kind === 'speech') {
      latest.set('stt', s);
      if (s.payload.bgModel) latest.set('audio', s);
    } else latest.set(s.source.kind, s);
  }
  const kinds = [...latest.keys()].sort((a, b) => {
    const ia = KIND_ORDER.indexOf(a), ib = KIND_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return a.localeCompare(b);
  });
  // The STT line prefers the LIVE push (instant) over the polled snapshot (≤1.5s old).
  const sttMeta = kindMeta('stt');
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px',
      background: '#0b0e16', border: '1px solid #1c2233', borderRadius: 10 }}>
      <div className="side-section-label" style={{ marginBottom: 2 }}>● Now</div>
      {/* Real-time STT line — shown the instant the bus pushes it (even before the
          poll). A non-final (interim) transcript is dimmed + marked '…'. */}
      {liveStt && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', color: sttMeta.color, fontSize: 14, lineHeight: 1.35 }}>
          <span title="live STT" style={{ width: 20 }}>{sttMeta.icon}</span>
          <span style={{ flex: 1, opacity: liveStt.isFinal ? 1 : 0.7, fontStyle: liveStt.isFinal ? 'normal' : 'italic' }}>
            {liveStt.text}{!liveStt.isFinal && ' …'}
          </span>
          {liveStt.isFinal && liveStt.conf != null && (
            <span title="the STT engine's own transcription confidence for this utterance"
              style={{ fontSize: 10, fontVariantNumeric: 'tabular-nums',
                color: liveStt.conf < 0.72 ? '#ff8a8a' : liveStt.conf < 0.85 ? '#ffd9a0' : '#7ee0a0' }}>
              ◷ {Math.round(liveStt.conf * 100)}%
            </span>
          )}
          <span style={{ fontSize: 9, opacity: 0.5, color: '#7ee0a0' }}>live</span>
        </div>
      )}
      {kinds.length === 0 && !liveStt
        ? <div style={{ fontSize: 13, color: '#566' }}>waiting for the stream…</div>
        : kinds.map((k) => {
          // the live push already covers STT — skip the (staler) polled STT line.
          if (k === 'stt' && liveStt) return null;
          const s = latest.get(k)!;
          const m = kindMeta(k);
          const p = s.payload;
          const text = k === 'stt' ? (p.sttText ?? p.text) : p.text;
          return (
            <div key={k} style={{ display: 'flex', gap: 8, alignItems: 'baseline', color: m.color, fontSize: 14, lineHeight: 1.35 }}>
              <span title={m.label} style={{ width: 20 }}>{m.icon}</span>
              <span style={{ flex: 1 }}>
                {(k === 'audio' || k === 'sound') && p.audioKind && <b style={{ marginRight: 5, color: p.salience === 'startling' ? '#ff9e6b' : '#7ee0a0' }}>{p.audioKind}</b>}
                {text || <span style={{ opacity: 0.4 }}>…</span>}
              </span>
              <span style={{ fontSize: 10, opacity: 0.35, fontVariantNumeric: 'tabular-nums' }}>{s.interval.from.slice(11, 19)}</span>
            </div>
          );
        })}
    </div>
  );
}

/** KNOWN FACES — enroll the current source + manage the gallery. Photo-less samples
 *  (valid descriptors with no captured image — from "yes that's me" confirmations)
 *  are NOT shown as empty 👤 boxes; they're summarized as a "+N no photo" note. */
function KnownFaces({ gallery, open, onToggle, onForget, onRemoveSample, onClean, onRename, onReassign, enrollName, setEnrollName, onEnroll, enrollMsg, canEnroll }: {
  gallery: GalleryPerson[]; open: Set<string>; onToggle: (n: string) => void;
  onForget: (n: string) => void; onRemoveSample: (n: string, i: number) => void; onClean: () => void;
  onRename: (n: string) => void; onReassign: (n: string, i: number) => void;
  enrollName: string; setEnrollName: (s: string) => void; onEnroll: () => void; enrollMsg: string;
  canEnroll: boolean;
}) {
  // Lightbox: the base64 photo currently zoomed (null = closed). Esc closes it.
  const [zoom, setZoom] = useState<string | null>(null);
  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setZoom(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoom]);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '10px 12px',
      background: '#0a0d14', border: '1px solid #1c2233', borderRadius: 10 }}>
      {/* Enroll the face currently on the selected source. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div className="side-section-label">👤 Known faces ({gallery.length})</div>
        <input value={enrollName} onChange={(e) => setEnrollName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') onEnroll(); }}
          placeholder={canEnroll ? 'name the face on screen…' : 'start/select a stream first'}
          disabled={!canEnroll}
          style={{ width: 200, background: '#0b0e16', color: '#cfe', border: '1px solid #1c2233', borderRadius: 6, padding: '4px 8px', fontSize: 12, opacity: canEnroll ? 1 : 0.5 }} />
        <button onClick={onEnroll} disabled={!canEnroll || !enrollName.trim()}
          style={{ padding: '4px 12px', borderRadius: 6, fontSize: 12, background: '#13243a', color: '#cfe', border: '1px solid #1c2233',
            cursor: canEnroll && enrollName.trim() ? 'pointer' : 'default', opacity: canEnroll && enrollName.trim() ? 1 : 0.5 }}>
          🪪 Enroll
        </button>
        {enrollMsg && <span style={{ fontSize: 12, color: enrollMsg.startsWith('✓') ? '#6f6' : '#f88' }}>{enrollMsg}</span>}
        {gallery.length > 0 && (
          <button onClick={onClean} title="Prune corrupt samples (bad descriptors) + empty people"
            style={{ marginLeft: 'auto', padding: '4px 10px', borderRadius: 6, fontSize: 11, background: 'transparent', color: '#9ab', border: '1px solid #1c2233', cursor: 'pointer' }}>
            🧹 clean
          </button>
        )}
      </div>

      {gallery.length === 0
        ? <div className="empty">No one enrolled yet. Name the face on screen above, or tell the bot "remember I'm &lt;name&gt;".</div>
        : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          {gallery.map((p) => {
            const withPhoto = p.samples.filter((s) => s.photo);
            const noPhoto = p.samples.length - withPhoto.length;
            const cover = withPhoto[0];
            const isOpen = open.has(p.name);
            return (
              <div key={p.name} style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8, borderRadius: 12, background: '#0b0e16', alignItems: 'center' }}>
                {/* cover photo — click to ZOOM (lightbox). */}
                {cover?.photo
                  ? <img src={`data:image/jpeg;base64,${cover.photo}`} alt={p.name} onClick={() => setZoom(cover.photo!)}
                      title="Click to zoom"
                      style={{ width: 72, height: 72, borderRadius: 10, objectFit: 'cover', background: '#070a11', cursor: 'zoom-in' }} />
                  : <div style={{ width: 72, height: 72, borderRadius: 10, background: '#070a11', display: 'grid', placeItems: 'center', fontSize: 28 }}>👤</div>}
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <span className="mono" style={{ fontSize: 12 }}>{p.name}</span>
                  {/* ×N also expands/collapses the per-sample photos. */}
                  <button onClick={() => onToggle(p.name)} title={isOpen ? 'Collapse' : `Show all ${withPhoto.length} photo${withPhoto.length === 1 ? '' : 's'}`}
                    style={{ fontSize: 11, opacity: 0.6, background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0 }}>
                    ×{p.samples.length} {withPhoto.length > 1 ? (isOpen ? '▾' : '▸') : ''}
                  </button>
                  <button onClick={() => onRename(p.name)} title={`Rename ${p.name}`} style={{ padding: '0 4px' }}>✎</button>
                  <button onClick={() => onForget(p.name)} title={`Forget ${p.name} entirely`} style={{ padding: '0 4px' }}>✕</button>
                </div>

                {/* Expanded: each photo sample — click to ZOOM; ✎ reassign, ✕ delete. */}
                {isOpen && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxWidth: 168, justifyContent: 'center', borderTop: '1px solid #1c2233', paddingTop: 6 }}>
                    {withPhoto.map((s) => (
                      <div key={s.index} style={{ position: 'relative' }}>
                        <img src={`data:image/jpeg;base64,${s.photo}`} alt={`${p.name} #${s.index}`} onClick={() => setZoom(s.photo!)}
                          title="Click to zoom"
                          style={{ width: 48, height: 48, borderRadius: 8, objectFit: 'cover', background: '#070a11', cursor: 'zoom-in' }} />
                        <button onClick={() => onReassign(p.name, s.index)} title="This photo is actually someone else → move it"
                          style={{ position: 'absolute', top: -4, left: -4, width: 18, height: 18, lineHeight: '14px', padding: 0, borderRadius: 9, fontSize: 10 }}>✎</button>
                        <button onClick={() => onRemoveSample(p.name, s.index)} title="Delete this face"
                          style={{ position: 'absolute', top: -4, right: -4, width: 18, height: 18, lineHeight: '14px', padding: 0, borderRadius: 9, fontSize: 11 }}>✕</button>
                      </div>
                    ))}
                    {noPhoto > 0 && (
                      <span style={{ fontSize: 10, opacity: 0.5, alignSelf: 'center' }}
                        title="extra fingerprints captured without a photo (still used for matching)">+{noPhoto} no photo</span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* LIGHTBOX — click any photo to zoom; click the backdrop (or Esc) to close. */}
      {zoom && (
        <div onClick={() => setZoom(null)}
          style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.85)',
            display: 'grid', placeItems: 'center', cursor: 'zoom-out' }}>
          <img src={`data:image/jpeg;base64,${zoom}`} alt="zoomed face"
            style={{ maxWidth: '90vw', maxHeight: '90vh', borderRadius: 12, boxShadow: '0 8px 40px #000' }} />
        </div>
      )}
    </div>
  );
}

/** KNOWN VOICES — voice fingerprints. Enrollment = NAMING recent utterances the bot
 *  already fingerprinted (speak a few lines, tick the ones that were you, name them) —
 *  same channel as matching, so the profile matches how it'll be used. */
function KnownVoices({ gallery, recent, sel, setSel, onRefresh, onForget, onRemoveSample, enrollName, setEnrollName, onEnroll, msg, isBot }: {
  gallery: VoicePerson[]; recent: VoiceRecent[]; sel: Set<number>; setSel: (s: Set<number>) => void;
  onRefresh: () => void; onForget: (n: string) => void; onRemoveSample: (n: string, i: number) => void;
  enrollName: string; setEnrollName: (s: string) => void; onEnroll: () => void; msg: string;
  isBot: boolean;
}) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  // ▶ enrolled-sample clips: which clip is playing + one shared <audio>.
  const [playingClip, setPlayingClip] = useState<string | null>(null);
  const clipAudioRef = useRef<HTMLAudioElement | null>(null);
  const playClip = (clip: string) => {
    if (playingClip === clip) { clipAudioRef.current?.pause(); setPlayingClip(null); return; }
    if (clipAudioRef.current) {
      clipAudioRef.current.src = `/api/perception/voice/clip/${clip}`;
      clipAudioRef.current.play().then(() => setPlayingClip(clip)).catch(() => setPlayingClip(null));
    }
  };
  const toggle = (name: string) => setOpen((prev) => {
    const next = new Set(prev); if (next.has(name)) next.delete(name); else next.add(name); return next;
  });
  const tick = (id: number) => {
    const next = new Set(sel); if (next.has(id)) next.delete(id); else next.add(id); setSel(next);
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '10px 12px',
      background: '#0a0d14', border: '1px solid #1c2233', borderRadius: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div className="side-section-label">🎙 Known voices ({gallery.length})</div>
        <input value={enrollName} onChange={(e) => setEnrollName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') onEnroll(); }}
          placeholder={isBot ? 'whose voice are the ticked lines?' : 'select a bot first'}
          disabled={!isBot}
          style={{ width: 220, background: '#0b0e16', color: '#cfe', border: '1px solid #1c2233', borderRadius: 6, padding: '4px 8px', fontSize: 12, opacity: isBot ? 1 : 0.5 }} />
        <button onClick={onEnroll} disabled={!isBot || !enrollName.trim() || !sel.size}
          style={{ padding: '4px 12px', borderRadius: 6, fontSize: 12, background: '#13243a', color: '#cfe', border: '1px solid #1c2233',
            cursor: isBot && enrollName.trim() && sel.size ? 'pointer' : 'default', opacity: isBot && enrollName.trim() && sel.size ? 1 : 0.5 }}>
          🪪 Enroll {sel.size ? `(${sel.size})` : ''}
        </button>
        <button onClick={onRefresh} title="Refresh the recent-utterances list"
          style={{ padding: '4px 10px', borderRadius: 6, fontSize: 12, background: 'transparent', color: '#9ab', border: '1px solid #1c2233', cursor: 'pointer' }}>⟳</button>
        {msg && <span style={{ fontSize: 12, color: msg.startsWith('✓') ? '#6f6' : '#f88' }}>{msg}</span>}
      </div>

      {/* the pick-list: recent fingerprinted utterances of the selected bot. */}
      {isBot && (
        recent.length === 0
          ? <div className="empty">No fingerprinted utterances yet — speak a few full sentences near the bot, then ⟳.</div>
          : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 180, overflow: 'auto' }}>
            {recent.map((u) => (
              <label key={u.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                <input type="checkbox" checked={sel.has(u.id)} onChange={() => tick(u.id)} />
                <span style={{ opacity: 0.5, fontVariantNumeric: 'tabular-nums' }}>{new Date(u.id).toLocaleTimeString()}</span>
                <span style={{ opacity: 0.5 }}>{u.durS.toFixed(1)}s</span>
                <span className="mono" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{u.text}</span>
              </label>
            ))}
          </div>
        )
      )}

      <audio ref={clipAudioRef} onEnded={() => setPlayingClip(null)} onError={() => setPlayingClip(null)} style={{ display: 'none' }} />
      {gallery.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, borderTop: '1px solid #1c2233', paddingTop: 8 }}>
          {gallery.map((p) => (
            <div key={p.name} style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: 8, borderRadius: 12, background: '#0b0e16' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ fontSize: 16 }}>🎙</span>
                <span className="mono" style={{ fontSize: 12 }}>{p.name}</span>
                <button onClick={() => toggle(p.name)} title={open.has(p.name) ? 'Collapse' : 'Show enrolled utterances'}
                  style={{ fontSize: 11, opacity: 0.6, background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0 }}>
                  ×{p.samples.length} {open.has(p.name) ? '▾' : '▸'}
                </button>
                <button onClick={() => onForget(p.name)} title={`Forget ${p.name}'s voice entirely`} style={{ padding: '0 4px' }}>✕</button>
              </div>
              {open.has(p.name) && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxWidth: 320, borderTop: '1px solid #1c2233', paddingTop: 4 }}>
                  {p.samples.map((s) => (
                    <div key={s.index} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                      {s.clip && (
                        <span onClick={() => playClip(s.clip!)} title="play this enrolled clip"
                          style={{ cursor: 'pointer', fontWeight: 700, color: playingClip === s.clip ? '#7ee0a0' : '#7fa8d8' }}>
                          {playingClip === s.clip ? '⏸' : '▶'}
                        </span>
                      )}
                      <span style={{ opacity: 0.7, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                        title={s.text}>{s.text || '(no transcript)'}</span>
                      <button onClick={() => onRemoveSample(p.name, s.index)} title="Delete this voice sample (and its stored clip)"
                        style={{ padding: '0 4px', fontSize: 10 }}>✕</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** A source-selector pill (the top bot chips). */
function SourceChip({ active, onClick, title, children }: {
  active: boolean; onClick: () => void; title?: string; children: React.ReactNode;
}) {
  return (
    <button onClick={onClick} title={title}
      style={{ padding: '5px 12px', borderRadius: 999, fontSize: 13, cursor: 'pointer',
        background: active ? '#2563eb' : '#10141f', color: active ? '#fff' : '#9ab',
        border: `1px solid ${active ? '#2563eb' : '#1c2233'}`, fontWeight: active ? 600 : 400 }}>
      {children}
    </button>
  );
}

/** OFFLINE history time-range picker. Presets bounded by the bot's retained span (`hist.from/to`).
 *  `null` value = the full span (the /history default). Emits explicit {from,to} for narrower picks. */
function HistoryRange({ hist, value, onChange }: {
  hist?: BotHistory; value: { from: string; to: string } | null;
  onChange: (w: { from: string; to: string } | null) => void;
}) {
  const to = hist?.to ?? istIso(0);
  // A preset's `from` is clamped to the bot's earliest retained record — asking for "last 6h" on a
  // bot with only 2h of history just shows those 2h, never an empty window.
  const clampFrom = (msBack: number): string => {
    const want = new Date(new Date(to.replace('+05:30', 'Z')).getTime() - msBack).toISOString().replace('Z', '+05:30');
    return hist?.from && want < hist.from ? hist.from : want;
  };
  const presets: [string, string | null][] = [
    ['Full span', null], ['Last 6h', clampFrom(6 * 3600_000)], ['Last 1h', clampFrom(3600_000)],
  ];
  const activeFrom = value?.from ?? null;
  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
      <span style={{ fontSize: 11, color: '#7a8699' }}>window</span>
      {presets.map(([lbl, from]) => {
        const active = from === activeFrom || (from === null && value === null);
        return (
          <button key={lbl} onClick={() => onChange(from === null ? null : { from, to })}
            style={{ padding: '3px 9px', borderRadius: 6, fontSize: 11, cursor: 'pointer',
              background: active ? '#2563eb' : '#10141f', color: active ? '#fff' : '#9ab',
              border: `1px solid ${active ? '#2563eb' : '#1c2233'}` }}>
            {lbl}
          </button>
        );
      })}
    </div>
  );
}

/** A small segmented toggle (label + pill buttons). */
function Toggle({ label, value, options, onChange }: {
  label: string; value: string; options: [string, string][]; onChange: (v: string) => void;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <span style={{ fontSize: 12, opacity: 0.6 }}>{label}</span>
      <div style={{ display: 'flex', gap: 2, background: '#0b0e16', borderRadius: 8, padding: 2 }}>
        {options.map(([val, lbl]) => (
          <button key={val} onClick={() => onChange(val)}
            style={{ padding: '4px 10px', borderRadius: 6, fontSize: 12, border: 'none', cursor: 'pointer',
              background: value === val ? '#2563eb' : 'transparent', color: value === val ? '#fff' : '#9ab' }}>
            {lbl}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * FaceChip — what face recognition found for a vision window, and the place to correct it.
 *
 * The diagnostic value is in showing the EMPTY case too: a description that says "a person"
 * instead of a name has two very different causes — the detector found no face at all, or it
 * found one and the model ignored the name — and from the row alone they look identical.
 *
 * Clicking opens the fix: tag an unrecognised face, or rename/remove a wrong one, enrolling
 * from the exact frame on screen (POST /perception/gallery/enroll-frame) rather than from the
 * live camera, so it works on a window that has already scrolled past.
 */
function FaceChip({ snap, known, onChanged }: {
  snap: Snapshot; known: string[]; onChanged: () => void;
}) {
  const p = snap.payload as { faceContext?: FaceContextPayload; inputImages?: string[] };
  const fc = p.faceContext;
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const named = [...new Set(fc?.frames.flatMap((f) => f.faces.map((x) => x.name).filter(Boolean)) ?? [])] as string[];
  const unknown = fc?.frames.flatMap((f) => f.faces.filter((x) => !x.name)).length ?? 0;
  // Enrol from the frame the recognition actually fired on, not just the first in the window.
  const frameIdx = (fc?.frames.find((f) => f.faces.length)?.frame ?? 1) - 1;
  const frameB64 = p.inputImages?.[frameIdx] ?? p.inputImages?.[0];

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setMsg('');
    try { await fn(); setMsg(ok); onChanged(); setTimeout(() => setOpen(false), 900); }
    catch (e) { setMsg((e as Error).message || 'failed'); }
    finally { setBusy(false); }
  };

  const label = fc?.count
    ? `👤 ${named.join(', ')}${unknown ? `${named.length ? ' + ' : ''}${unknown} unrecognised` : ''}`
    : '👤 no face';

  return (
    <span style={{ marginLeft: 6, position: 'relative' }} onClick={(e) => e.preventDefault()}>
      <span onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
        title={fc?.count
          ? `${fc.frames.map((f) => `frame ${f.frame}: ${f.faces.map((x) => x.name
            ?? `unrecognised${x.nearest ? ` (nearest ${x.nearest.name} d=${x.nearest.distance})` : ''}`).join(', ')}`).join('\n')}\n\nclick to correct`
          : 'face recognition detected NO face in these frames, so no name could be given to the model.\nUsual causes: the face is cut off by the frame edge, or backlit.\nclick to tag it anyway'}
        style={{ cursor: 'pointer', color: fc?.count ? '#7ee0a0' : '#6a7a8a', borderBottom: '1px dotted currentColor' }}>
        {label}
      </span>
      {open && (
        <span onClick={(e) => e.stopPropagation()} style={{ position: 'absolute', top: 18, left: 0, zIndex: 20,
          background: '#0b0e16', border: '1px solid #1c2233', borderRadius: 8, padding: 8, minWidth: 250,
          display: 'flex', flexDirection: 'column', gap: 6, boxShadow: '0 6px 20px #0008' }}>
          {named.length === 1 && (
            <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <span style={{ color: '#9ab', fontSize: 11 }}>{named[0]} —</span>
              <button disabled={busy} onClick={() => void act(() =>
                api.post('/perception/gallery/rename', { from: named[0], to: name.trim() }), 'renamed')}
                style={btnS} title="rename this person everywhere in the gallery">rename→</button>
              <button disabled={busy} onClick={() => void act(() =>
                api.post('/perception/gallery/remove', { name: named[0] }), 'removed')}
                style={{ ...btnS, color: '#f6959a' }} title="forget this person entirely">forget</button>
            </div>
          )}
          <div style={{ display: 'flex', gap: 4 }}>
            <input value={name} onChange={(e) => setName(e.target.value)} list="face-known-names"
              placeholder={named.length ? 'correct name…' : 'who is this?'}
              style={{ flex: 1, background: '#10182a', color: '#cfe', border: '1px solid #1c2233',
                borderRadius: 6, padding: '3px 6px', fontSize: 11 }} />
            <datalist id="face-known-names">{known.map((n) => <option key={n} value={n} />)}</datalist>
            <button disabled={busy || !name.trim() || !frameB64} style={btnS}
              title="enrol this frame under that name"
              onClick={() => void act(() =>
                api.post('/perception/gallery/enroll-frame', { name: name.trim(), frameB64 }), 'tagged')}>
              {busy ? '…' : 'tag'}
            </button>
          </div>
          {msg && <span style={{ fontSize: 10.5, color: /fail|no face/i.test(msg) ? '#f6959a' : '#7ee0a0' }}>{msg}</span>}
          {!fc?.count && <span style={{ fontSize: 10, color: '#6a7a8a' }}>
            No face was detected here — tagging will only work if the face is actually detectable in this frame.
          </span>}
        </span>
      )}
    </span>
  );
}

const btnS: React.CSSProperties = {
  padding: '2px 8px', borderRadius: 6, fontSize: 11, cursor: 'pointer',
  background: '#10182a', color: '#9cb', border: '1px solid #1c2233',
};

/** 🧬 DEV watch panel — edit the text watch-list the dinov3-poc live pipeline scores on
 *  every frame (brain/server/scripts/dinov3-poc/live.py). Chips = standing queries
 *  (events fire on a z-score spike, so "always true in this room" never alarms);
 *  auto-pick additionally scores a built-in household vocabulary and promotes spikers.
 *  Self-hiding: GET /perception/dev/watch 403s unless the Brain runs with
 *  PERCEPTION_DEV_INGEST=1, and a 403 renders nothing at all. */
function DevWatchPanel() {
  const [w, setW] = useState<{ queries: string[]; auto: boolean } | null>(null);
  const [txt, setTxt] = useState('');
  const load = useCallback(() => {
    api.get<{ queries: string[]; auto: boolean }>('/perception/dev/watch')
      .then(setW).catch(() => setW(null));
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);
  if (!w) return null;
  const save = (patch: { queries?: string[]; auto?: boolean }) =>
    api.post<{ queries: string[]; auto: boolean }>('/perception/dev/watch', patch)
      .then(setW).catch(() => {});
  const add = () => { const q = txt.trim(); if (q && !w.queries.includes(q)) save({ queries: [...w.queries, q] }); setTxt(''); };
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '2px 0 8px',
      padding: '6px 10px', background: '#0d1220', border: '1px solid #1c2233', borderRadius: 8, fontSize: 12 }}>
      <span style={{ color: '#8fa8c8' }} title="scored per frame by the dinov3 live pipeline; a row lands in the timeline when one spikes">
        🧬 watch
      </span>
      {w.queries.map((q) => (
        <span key={q} style={{ display: 'inline-flex', alignItems: 'center', gap: 5,
          border: '1px solid #2a3450', borderRadius: 6, padding: '1px 7px', color: '#b8c8dc' }}>
          {q}
          <button onClick={() => save({ queries: w.queries.filter((x) => x !== q) })} title="stop watching"
            style={{ background: 'none', border: 'none', color: '#e9a', cursor: 'pointer', padding: 0, fontSize: 12 }}>×</button>
        </span>
      ))}
      <input value={txt} onChange={(e) => setTxt(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()}
        placeholder="watch for… e.g. laundry hanging"
        style={{ background: '#10141f', border: '1px solid #1c2233', borderRadius: 6, color: '#dde',
          padding: '2px 8px', fontSize: 12, width: 190 }} />
      <button onClick={add} style={btnS}>add</button>
      <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer', marginLeft: 'auto', color: '#9ab' }}
        title="also score a built-in household vocabulary every frame and report terms that spike">
        <input type="checkbox" checked={w.auto} onChange={(e) => save({ auto: e.target.checked })} /> auto-pick
      </label>
    </div>
  );
}
