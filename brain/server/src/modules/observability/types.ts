/**
 * Observability types — a faithful TS mirror of agent-core's vocabulary so any
 * agent-core host (the bot app today) can ship its loop events here verbatim.
 *
 * Source of truth: docs/brain.md (at the repo root)
 *   Session ⊃ Turns ⊃ Steps ⊃ (one LLM call each)
 *   AgentEvent: bot-desk-d1/app/agent-core/.../agent/Types.kt
 *
 * A host emits a flat stream of AgentEventDto frames within a turn; the station
 * reconstructs the nested Session/Turn/Step tree from them.
 */

/** Mirrors AgentEvent (agent/Types.kt) — the events agent-core's loop emits. */
export type AgentEventKind =
  | 'TurnStart'
  | 'TurnEnd'
  | 'StepStart'
  | 'StepEnd'
  | 'MessageStart'
  | 'MessageUpdate'
  | 'MessageEnd'
  | 'ToolExecutionStart'
  | 'ToolExecutionUpdate'
  | 'ToolExecutionEnd'
  // synthetic markers the bot emits (not agent-core events):
  | 'SpeakSent'
  | 'SpeakStart'
  | 'SpeakEnd'
  // the TTS tail drained after TurnEnd → the whole user-perceived turn is over.
  | 'TurnSettled'
  // the reply's AUDIO was cut short (dismiss / barge yield / tap) — data.reason
  | 'SpeechStopped';

/**
 * One agent-core event as it crosses the wire. The host stamps it with the
 * session/turn it belongs to so the station can thread a multi-turn session.
 */
export interface AgentEventDto {
  /** which Session (shared message history) this belongs to. host-assigned. */
  sessionId: string;
  /** OPTIONAL self-declared source (the owning bot). A task process connects
   *  as its own peer (peer.id = task-<instance>), so the hub would stamp the
   *  WS source as the task, not the bot that owns it. A task sets this so its
   *  LLM spend rolls up under the bot. When absent, ingest uses the WS source. */
  source?: string;
  /** which Turn (one prompt() → complete response) within the session. */
  turnId: string;
  /** monotonically increasing within a turn; used to order steps/LLM-calls. */
  seq: number;
  kind: AgentEventKind;
  ts: number;
  /** event-specific detail (tool name + args, message text, stop reason, …). */
  data?: {
    toolCallId?: string;
    toolName?: string;
    args?: unknown;
    isError?: boolean;
    result?: string;
    text?: string;
    /** MessageEnd: the UNSTRIPPED assistant text ([face:]/[move] tags intact) —
     *  the turn-replay source; `text` stays the spoken (tag-stripped) form. */
    rawText?: string;
    trigger?: Trigger;
    state?: string;
    merges?: number;
    stopReason?: string;
    /** usage if the host reports it on StepEnd / MessageEnd. */
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cost?: number; cacheRead?: number; thinkingTokens?: number };
    /** rich per-step timings (StepEnd) — mirrors the live inspector. */
    ms?: number;
    ttftMs?: number;
    thinkingMs?: number;
    ttftTextMs?: number;
    model?: string;
    [k: string]: unknown;
  };
}

// ── reconstructed tree (what the station stores + serves to the UI) ──────────

export interface ToolCallRecord {
  toolCallId: string;
  toolName: string;
  args?: unknown;
  isError?: boolean;
  /** the tool's response text (what it returned to the model). */
  result?: string;
  startedAt: number;
  endedAt?: number;
}

/** A Step = one LLM call + the tool executions it triggered. */
export interface StepRecord {
  index: number;
  startedAt: number;
  /** when the first real output token streamed (generate→stream boundary). */
  streamStartedAt?: number;
  endedAt?: number;
  model?: string;
  stopReason?: string;
  /** the step's error message when stopReason === 'error' (provider error body
   *  etc.) — shown in the inspector even when a later step recovered the turn. */
  error?: string;
  text?: string;
  /** raw assistant text, [face:]/[move] tags intact (text is tag-stripped) —
   *  what turn-replay feeds back; recorded from 2026-07-17 on. */
  rawText?: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cost?: number; cacheRead?: number; thinkingTokens?: number };
  /** rich timings the host reports on StepEnd (mirrors the live brain-debug
   *  inspector so a resumed session renders identically). */
  ms?: number;
  ttftMs?: number;
  thinkingMs?: number;
  ttftTextMs?: number;
  tools: ToolCallRecord[];
}

/** A Turn = one prompt() → complete response, 1+ steps. */
/** A speech (TTS) window within a turn: bot was talking from startedAt→endedAt. */
export interface SpeechWindow { startedAt: number; endedAt?: number }

/**
 * The turn's BASE TIMELINE: one continuous mic recording spanning the whole turn,
 * plus the endpointer's own decisions over the same window.
 *
 * Everything else in a TurnRecord is a moment or a span on the station clock; this
 * is the one thing that says what the room actually SOUNDED like while those
 * moments happened, so the console draws every other lane against it. The audio
 * itself lives on disk (GET /api/observability/turn-audio/<bot>/<turnId>); only
 * the anchor and the trace live here, which is why they had to be small enough to
 * sit inside the turn's `detail` JSON.
 *
 * Absent on every turn recorded before this existed, and on turns whose audio the
 * ring had already dropped — the console falls back to the single trigger clip.
 */
export interface TurnAudio {
  /** epoch ms of sample 0 — the anchor every offset in the console is relative to. */
  t0: number;
  durationMs: number;
  /** which audio stream it was cut from (a bot can have more than one). */
  streamId?: string;
  /** stretches where NO audio was retained (stalled stream / lost RTP), zero-filled
   *  in the WAV so alignment holds. Rendered as holes, never as a quiet room. */
  gaps?: { atMs: number; ms: number }[];
  /** the ring no longer reached back to t0 — the recording starts late. */
  truncated?: boolean;
  /** What the ENDPOINTER did, as it ran. Not recomputed from the audio: the floor
   *  moves under `isSpeaking` and under per-source overrides, so a reconstruction
   *  would disagree with the live run — and that disagreement is the bug worth
   *  seeing, not something to paper over. `voicedRle` is a run-length-encoded
   *  per-frame voiced bitmap starting from NOT-voiced, in `frameMs` frames. */
  vad?: {
    frameMs: number;
    voicedRle: number[];
    /** effective silence floor, recorded only where it CHANGED. */
    floors: { atMs: number; v: number }[];
    /** state-machine edges: speech-on | onset | endpoint-arm | blip | endpoint |
     *  eou-hint | max-utterance | flush | vad-close | min-utterance. `vad-close` is the odd one
     *  out: it is NOT an RMS decision, so the voiced bitmap around it still reads
     *  "in speech" — a real VAD closed the utterance because the tail held no
     *  speech (see the VAD FORCE-CLOSE note in speech-watch.ts). */
    marks: { atMs: number; k: string; v?: number }[];
    /** thresholds actually in force — NOT the globals: a `sense-` stream rebinds
     *  all three, so a reader assuming defaults would mis-draw every rover turn. */
    cfg?: { endpointMs: number; blipMs: number; floor: number };
  };
}

/**
 * What started a turn. A turn is trigger-agnostic (brain.md): today the
 * only `kind` is "user" (speaks/types), `text` = the utterance. Future kinds —
 * "heartbeat", "schedule", "node" (another orbit node), etc. — set a different
 * kind and carry their own payload in `text`. The UI badges on `kind`.
 */
export interface Trigger {
  kind: string;
  text?: string;
  /** the raising/admitting source ('followup-window', 'busy-drain', 'gate:<key>',
   *  'mood:<bit>', 'wake+command', 'phone:turn-request', …). */
  via?: string;
  /** for addressed user turns: the ConversationState admit verdict — which rule +
   *  which window let the utterance in (brain/conversation-state.ts AdmitTrace). */
  window?: {
    admitted?: boolean; rule?: string; mode?: string; windowSrc?: string;
    openedBy?: string; openedAt?: number; msToExpiry?: number;
  };
  /** segmentation-minted id of the admitting utterance (`<botId>:<audioStartMs>`)
   *  — joins the turn to its conv_events / perception rows on the timeline. */
  utteranceId?: string;
  /** epoch ms the person's voice actually STOPPED (endpoint close minus the
   *  trailing-silence run) — the felt mouth-stop moment. turn.startedAt minus
   *  this = everything the user waited BEFORE the turn even began (endpoint
   *  wait + STT + admit + any busy-queue hold): health mouthToTurnMs. */
  speechEndAt?: number;
  /** epoch ms the endpointer COMMITTED the utterance (speechEndAt + the
   *  endpoint-silence wait — 1300ms by default, longer under TTS overlap). */
  audioEndAt?: number;
  /** epoch ms the transcript landed (audioEndAt + the STT round-trip). */
  sttFinalAt?: number;
}

export interface TurnRecord {
  turnId: string;
  sessionId: string;
  /** what started this turn (user utterance today; see Trigger). */
  trigger?: Trigger;
  /** TTS speaking windows (the bot may speak in multiple chunks). */
  speech?: SpeechWindow[];
  /** epoch ms the turn's FIRST speak frame was published to the voice component.
   *  speech[0].startedAt − this = transit + phone TTS spin-up (speakToSoundMs) —
   *  the "text visible but not yet audible" gap. Server clock both ends. */
  firstSpeakSentAt?: number;
  startedAt: number;
  endedAt?: number;
  /** terminal state from TurnEnd ('done' | 'failed' | 'cancelled') — a merge-
   *  superseded or interrupted turn must be distinguishable from a completed one. */
  state?: string;
  /** merge-supersedes this turn carried (speech folded in mid-thinking). */
  merges?: number;
  /** when the TTS tail finished after endedAt — the real end of the UX turn. */
  settledAt?: number;
  /** the turn's base timeline: continuous mic audio over the whole turn + the
   *  endpointer's decisions. Written once the turn settles (see TurnAudio). */
  audio?: TurnAudio;
  steps: StepRecord[];
  /** llm calls = steps that emitted tool calls + 1 (per brain.md). */
  llmCalls: number;
  /** ref of the saved input frame the model saw on a vision turn
   *  (`<bot>/<turnId>.jpg`, served by GET /api/observability/turn-image?f=). */
  image?: string;
  /** Why this turn's speech was cut short, when it was (SpeechStopReason:
   *  voice-stop | voice-pause | barge-yield | tap-interrupt | superseded).
   *  Absent ⇒ the reply finished on its own. */
  speechStopped?: string;
  /** How much of the cut reply had actually been HEARD: sentences whose audio the
   *  phone reported finished playing (tts-spoken) vs sentences sent to TTS, plus
   *  the last one that fully played. Absent on turns that finished on their own
   *  or replies that never produced a sentence. */
  speechCut?: { spoken: number; total: number; lastSpoken?: string };
  /** STT evidence for the admitting utterance (heard turns): the engine's own
   *  confidence tier/metrics + the voice fingerprint. The clip itself is at
   *  GET /api/perception/utterance-audio/<bot>/<audioStartMs> (audioStartMs =
   *  the trigger.utteranceId suffix). */
  stt?: { confTier?: string; avgLogprob?: number | null; noSpeechProb?: number | null;
    compressionRatio?: number | null; voice?: { name: string; score?: number; match?: boolean };
    /** authoritative provenance — "by whom" — voice+face fused (who.ts). */
    who?: { name: string | null; confidence: number; via: string[] } };
}

// ── cost aggregation (the Cost console tab) ─────────────────────────────────

/** How a cost rollup is sliced. `kind` = the turn's trigger kind (user vs task);
 *  `source` = the bot; `model` = the LLM each step ran on; `day` = UTC date;
 *  `usecase` = the role each call plays — brain: Conversation / Background tasks;
 *  perception: the raw role tag from code (audio-enricher, summary, mem-embed, …). */
export type CostGroupBy = 'source' | 'kind' | 'model' | 'day' | 'usecase';

/** Summed usage for one group (or the grand total when `group` is absent). */
export interface CostBucket {
  /** the group's value (bot name / 'user'|'task' / model id / 'YYYY-MM-DD').
   *  Absent on the grand total. */
  group?: string;
  /** spend in US DOLLARS (see the `currency` field on the response). A bare
   *  number here read as "units" is a bug — it is always USD. */
  cost: number;
  inputTokens: number;
  outputTokens: number;
  /** LLM calls = steps that carried usage. */
  calls: number;
}

export interface CostSummary {
  /** window actually covered (epoch ms), echoed back for the UI. */
  from: number;
  to: number;
  /** unit of every `cost` field below — always 'USD'. Present so any reader
   *  (the model, the console, a future tool) knows the number is dollars
   *  without being told out of band. */
  currency: 'USD';
  total: CostBucket;
  groupBy: CostGroupBy;
  groups: CostBucket[];
}

/** A time-bucketed series: one row per day, each split by `groupBy` value. */
export interface CostSeriesPoint {
  /** UTC day, 'YYYY-MM-DD'. */
  day: string;
  /** group value → summed cost (US DOLLARS) for that day. */
  byGroup: Record<string, number>;
}

/**
 * Per-session ENRICHMENT — the station-side context that isn't in the agent
 * event stream but belongs to the session for debugging: build/version
 * provenance, the effective config snapshot, the active models, and a windowed
 * slice of perception (with STT/vision confidences + raw payloads).
 *
 * This is the "instrument everything per session" surface: captured for EVERY
 * session (refreshed on turn end), persisted alongside the trace, so the
 * console and the feedback flow read ONE source of truth. The feedback flow
 * then only adds the user's words + a fresh static snapshot on top.
 */
export interface SessionEnrichment {
  /** when this enrichment was last refreshed (epoch ms). */
  updatedAt: number;
  /** build/version provenance (station git/version/node; app/firmware when known). */
  provenance?: unknown;
  /** the bot's effective brain config at capture (model, thinking, persona flags…). */
  config?: Record<string, unknown>;
  /** active models: brain model + thinking, perception sidecar models. */
  models?: { brain?: string; thinking?: string; perception?: Array<{ name: string; endpoint: string }> };
  /** the live system prompt / composition snapshot (the bot profile). */
  profile?: unknown;
  /** perception snapshots overlapping the session window (confidences + payloads). */
  perception?: unknown[];
  /** recent attention-gate decisions during the session. */
  gateDecisions?: unknown[];
  /** recent addressed-decisions for the bot. */
  addressed?: unknown[];
  /** the world-state / grounding block text at capture. */
  grounding?: string | null;
}

/** A Session = turns sharing one message history. */
export interface SessionRecord {
  sessionId: string;
  /** the peer (bot id) that owns this session. */
  source: string;
  firstSeen: number;
  lastSeen: number;
  turns: TurnRecord[];
  /** station-side per-session context (see SessionEnrichment). Optional: older
   *  sessions + sessions whose bot never enriched simply omit it. */
  enrichment?: SessionEnrichment;
}
