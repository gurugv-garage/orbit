/**
 * Definitions — the declared side of the one-Brain domain model
 * (docs/inprogress/terminology.md).
 *
 * Definition/instance pairs run through the model: a BotComponent definition
 * declares what a kind of device IS (its streams, caps, config surface); a
 * Bot definition declares what a use-case NEEDS (component slots). Instances
 * fill them in at runtime (the roster / the bots directory).
 *
 * Streams: every stream on the seam is declared. Raw streams are declared by
 * the component definition that emits them; derived streams by their producer
 * (the Brain's stream-health layer — perception). An undeclared stream isn't
 * on the seam. This file is the declaration registry the station advertises
 * (GET /api/bots/defs); it is deliberately dependency-free.
 */

// ── streams ──────────────────────────────────────────────────────────────────

export interface StreamDef {
  /** stream name, unique within its declaring definition. */
  name: string;
  /** payload kind of one item. */
  payload: 'jpeg' | 'pcm-s16le-16k' | 'rtp-video' | 'rtp-audio' | 'json';
  direction: 'input';
  /** EVENT: each item is a self-contained happening. STATE: an item holds
   *  until the next one (windowing needs carry-forward). Raw feeds omit it. */
  shape?: 'event' | 'state';
  /** how the stream arrives (transport is an attachment, not identity). */
  transport?: 'webrtc-sfu' | 'binary-ws' | 'station-ws';
  /** derived streams: what they are produced from (lineage roots). */
  lineage?: string[];
  note?: string;
}

// ── BotComponent definitions ─────────────────────────────────────────────────

export interface BotComponentDef {
  /** the wire `kind` — arch-precise build identity and the OTA target key. */
  kind: string;
  /** the component TYPE (family): what the component IS, arch-free — e.g. both
   *  S3 and C3 body builds are family `dock-body`. Display + slot matching use
   *  this; only OTA needs the arch-precise `kind`. Arch may also ride the
   *  instance (device id) when useful. Defaults to `kind` when omitted. */
  family?: string;
  /** default slot/component name instances take within a bot. */
  component: string;
  /** descriptive capability tags (display only — never routing). */
  caps: string[];
  /** input streams this component emits. */
  streams: StreamDef[];
  /** command surfaces this component consumes (outputs are commands today —
   *  output STREAMS are parked, see terminology.md). */
  consumes: string[];
  note?: string;
}

export const COMPONENT_DEFS: Record<string, BotComponentDef> = {
  'dock-android-app': {
    kind: 'dock-android-app',
    family: 'dock-face',
    component: 'phone',
    caps: ['voice', 'face', 'camera'],
    streams: [
      { name: 'camera', payload: 'rtp-video', direction: 'input', transport: 'webrtc-sfu' },
      { name: 'mic', payload: 'rtp-audio', direction: 'input', transport: 'webrtc-sfu' },
      { name: 'client-facts', payload: 'json', direction: 'input', shape: 'event', transport: 'station-ws', note: 'battery, on-device vad/face facts (client topic)' },
      { name: 'face-track', payload: 'json', direction: 'input', shape: 'event', transport: 'station-ws', note: 'MLKit face boxes (perceive topic)' },
    ],
    consumes: ['speak', 'turn-status', 'config', 'ota'],
  },
  'dock-body-fw': {
    kind: 'dock-body-fw',
    family: 'dock-body',
    component: 'body',
    caps: ['servo'],
    streams: [
      { name: 'body-state', payload: 'json', direction: 'input', shape: 'event', transport: 'station-ws', note: 'applied/state/digest on the bodylink topic' },
    ],
    consumes: ['motion', 'config', 'ota'],
  },
  'dock-body-fw-c3': {
    kind: 'dock-body-fw-c3',
    family: 'dock-body',
    component: 'body',
    caps: ['servo'],
    streams: [
      { name: 'body-state', payload: 'json', direction: 'input', shape: 'event', transport: 'station-ws' },
    ],
    consumes: ['motion', 'config', 'ota'],
    note: 'C3 build of dock-body-fw (per-arch OTA kind)',
  },
  'rover-esp32-sense': {
    kind: 'rover-esp32-sense',
    family: 'rover-sense',
    component: 'sense',
    caps: ['camera', 'mic'],
    streams: [
      { name: 'camera', payload: 'jpeg', direction: 'input', transport: 'binary-ws', note: '~5fps VGA MJPEG' },
      { name: 'mic', payload: 'pcm-s16le-16k', direction: 'input', transport: 'binary-ws', note: '128ms chunks; DC-filter + gain at ingest (hygiene, visible)' },
    ],
    consumes: [],
    note: 'XIAO ESP32-S3 Sense camera+mic board (bot-rover-r1/)',
  },
};

/** Legacy kind aliases still sent by deployed firmware → canonical def. */
export const KIND_ALIASES: Record<string, string> = {
  'sense-node-poc': 'rover-esp32-sense',
};

export function componentDefFor(kind?: string): BotComponentDef | undefined {
  if (!kind) return undefined;
  return COMPONENT_DEFS[kind] ?? COMPONENT_DEFS[KIND_ALIASES[kind] ?? ''];
}

// ── derived streams (Brain stream-health) ────────────────────────────────────

/** The Brain's stream-health layer enriches raw feeds into these declared
 *  derived streams (perception snapshot kinds; lineage roots per item). */
export const DERIVED_STREAM_DEFS: Array<StreamDef & { producer: string }> = [
  { name: 'vision', payload: 'json', direction: 'input', shape: 'event', lineage: ['camera'], producer: 'brain/stream-health' },
  { name: 'speech', payload: 'json', direction: 'input', shape: 'event', lineage: ['mic'], producer: 'brain/stream-health' },
  { name: 'enriched', payload: 'json', direction: 'input', shape: 'event', lineage: ['mic', 'speech'], producer: 'brain/stream-health', note: 'diarized re-transcribe (level 2)' },
  { name: 'sound', payload: 'json', direction: 'input', shape: 'event', lineage: ['mic'], producer: 'brain/stream-health', note: 'non-speech acoustic events (level 2)' },
  { name: 'identity', payload: 'json', direction: 'input', shape: 'state', lineage: ['camera'], producer: 'brain/stream-health' },
  { name: 'emotion', payload: 'json', direction: 'input', shape: 'event', lineage: ['camera'], producer: 'brain/stream-health' },
  { name: 'bodymotion', payload: 'json', direction: 'input', shape: 'event', lineage: [], producer: 'brain/motion-executor', note: 'proprioception: one item per servo command' },
  { name: 'summary', payload: 'json', direction: 'input', shape: 'event', lineage: ['vision', 'speech', 'enriched', 'sound', 'identity', 'emotion', 'bodymotion'], producer: 'brain/stream-health' },
];

// ── Bot definitions ──────────────────────────────────────────────────────────

export interface BotSlotDef {
  /** slot name within the bot (component address part). */
  name: string;
  /** accepted component kinds for the slot. */
  kinds: string[];
  required: boolean;
}

export interface BotDef {
  /** the Bot type, e.g. "bot-desk-d1" — matches the hardware-model folder. */
  name: string;
  description: string;
  slots: BotSlotDef[];
}

export const BOT_DEFS: Record<string, BotDef> = {
  'bot-desk-d1': {
    name: 'bot-desk-d1',
    description: 'stationary desk companion: phone face + optional servo body',
    slots: [
      { name: 'phone', kinds: ['dock-android-app'], required: true },
      { name: 'body', kinds: ['dock-body-fw', 'dock-body-fw-c3'], required: false },
    ],
  },
  'bot-rover-r1': {
    name: 'bot-rover-r1',
    description: 'sensory rover, model r1: camera+mic board (no drive yet)',
    slots: [
      { name: 'sense', kinds: ['rover-esp32-sense', 'sense-node-poc'], required: true },
    ],
  },
};

/** Infer which Bot definition an instance matches from its live/known
 *  component kinds — best effort (most required slots filled wins). */
export function botDefFor(componentKinds: Array<string | undefined>): BotDef | undefined {
  const kinds = componentKinds.filter((k): k is string => !!k);
  let best: BotDef | undefined;
  let bestScore = 0;
  for (const def of Object.values(BOT_DEFS)) {
    const score = def.slots.filter((s) => kinds.some((k) => s.kinds.includes(k))).length;
    const required = def.slots.filter((s) => s.required);
    const requiredMet = required.every((s) => kinds.some((k) => s.kinds.includes(k)));
    if (requiredMet && score > bestScore) { best = def; bestScore = score; }
  }
  return best;
}

/** The component's TYPE (family) for a wire kind — arch-free display/matching. */
export function familyFor(kind?: string): string | undefined {
  const def = componentDefFor(kind);
  return def ? (def.family ?? def.kind) : kind;
}
