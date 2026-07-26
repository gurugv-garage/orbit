/**
 * Client-side mirror of the station wire protocol.
 * Source of truth: server/src/core/protocol.ts — keep in sync.
 */

export type Topic = 'obs' | 'config' | 'bodylink' | 'station' | 'ota' | 'media' | 'client' | 'agent' | 'perception' | 'feedback';
export type PeerRole = 'browser' | 'device' | 'fake';

export interface EventFrame {
  t: 'event';
  topic: Topic;
  kind: string;
  payload: unknown;
  ts: number;
}
export interface WelcomeFrame { t: 'welcome'; id: string; serverTime: number; }
export interface ErrorFrame { t: 'error'; message: string; }
export type OutboundFrame = EventFrame | WelcomeFrame | ErrorFrame;

// agent-core observability (mirror of server/.../observability/types.ts) ──────
export type AgentEventKind =
  | 'TurnStart' | 'TurnEnd' | 'StepStart' | 'StepEnd'
  | 'MessageStart' | 'MessageUpdate' | 'MessageEnd'
  | 'ToolExecutionStart' | 'ToolExecutionUpdate' | 'ToolExecutionEnd'
  | 'SpeakStart' | 'SpeakEnd'
  // the reply's audio was cut short (dismiss / barge yield / tap) — data.reason
  | 'SpeechStopped';

export interface AgentEventDto {
  sessionId: string;
  turnId: string;
  seq: number;
  kind: AgentEventKind;
  ts: number;
  data?: {
    toolCallId?: string;
    toolName?: string;
    args?: unknown;
    isError?: boolean;
    text?: string;
    stopReason?: string;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cost?: number; cacheRead?: number; thinkingTokens?: number };
    thinkingMs?: number;
    model?: string;
    [k: string]: unknown;
  };
}

export interface PeerInfo {
  role: PeerRole; id: string; label?: string; bot?: string;
  component?: string; kind?: string; caps?: string[];
  ip?: string; lastSeen: number; connectedAt: number; build?: number; links?: Record<string, boolean>; topics: Topic[];
}

// bot directory (mirror of server/.../core/protocol.ts) ──────────────────────
// A bot is a composition of COMPONENTS (hello v2): address = (bot, component).
export interface PeerHealth {
  rssi?: number; heap_free?: number; reconnects?: number; ts?: number;
}
export interface BotComponent {
  component: string; kind?: string;
  /** arch-free component type (family), e.g. dock-body for S3+C3 builds. */
  family?: string; caps?: string[]; id: string; label?: string;
  online: boolean; ip?: string; lastSeen?: number;
  build?: number; links?: Record<string, boolean>; health?: PeerHealth;
}
export interface BotInfo {
  name: string;
  manifest: string[];
  components: BotComponent[];
  /** matched Bot definition (bot type), e.g. "bot-desk-d1" — inferred
   *  server-side from the component kinds (core/definitions.ts). */
  definition?: string;
}

// background tasks (docs/tasks.md) — a running instance of a task definition.
// Mirror of server/.../tasks/supervisor.ts InstanceInfo.
export type TaskState = 'running' | 'stuck' | 'done' | 'errored' | 'stopped';
export interface TaskInstance {
  instanceId: string;
  bot: string;
  name: string;                 // definition name
  params: Record<string, unknown>;
  parentSessionId: string;
  state: TaskState;
  startedAt: number;            // epoch ms first started (survives respawns)
  runCount: number;
  spawnedAt: number;            // epoch ms of the current process's spawn
  lastSignal?: string;
  filePath: string;
}
