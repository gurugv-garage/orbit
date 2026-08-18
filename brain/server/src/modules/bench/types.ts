/**
 * Benchmark types — shared by the runner, the grader, and the snapshot the
 * viewer reads. The snapshot schema is FROZEN: old committed snapshots
 * (bot-desk-d1/app/bench/results/*) must keep rendering, so additive only.
 */

/** A case's pass/fail assertions (the `expect` block in cases/*.json). */
export interface Expect {
  /** must NOT call any movement tool (move/set_face with a gesture). */
  noMove?: boolean;
  /** must produce spoken text. */
  nonEmptySpeech?: boolean;
  minSpeechChars?: number;
  /** at least one tool call; 'any' = any tool, else a specific name. */
  tool?: 'any' | string;
  /** a call to this specific tool must appear. */
  toolName?: string;
  minToolCalls?: number;
  /** `move` step bounds. */
  minSteps?: number;
  maxSteps?: number;
  /** a named part's degrees must fall in [lo,hi] (the matching move step).
   *  `part` omitted → any move step's degrees. */
  degRange?: { part?: string; lo: number; hi: number };
  /** every move step's duration_ms within [lo,hi]. */
  durRange?: { lo: number; hi: number };
  /** all enum-valued args must be valid (no invented values). */
  validEnums?: boolean;
  /** spoken text must contain ALL of these (case-insensitive). */
  keywords?: string[];
  /** the tool result the harness feeds back (multi-turn cases), keyed by tool. */
  toolReplies?: Record<string, string>;
  /** a memory note seeded into the system prompt (session-memory cases). */
  seedMemory?: string;
  /** a cross-bot grant present for the run (grant cases). */
  grant?: { bot: string; caps: string[] };

  // ── conversational-agent assertions (added 2026-08-09) ────────────────────
  /** spoken text must be at most this long. The bot's words are SPOKEN — the
   *  prompt asks for one or two short sentences, and a wall of text is a real
   *  regression TTS makes the user sit through. */
  maxSpeechChars?: number;
  /** the turn must produce NO speech at all (overheard room chatter, a
   *  self-thought with nothing genuine to say). Distinct from `nonEmptySpeech`
   *  inverted: this is the "correctly stayed quiet" assertion. */
  silent?: boolean;
  /** must call NO tool whatsoever (stricter than `noMove`, which only bars
   *  movement). */
  noTool?: boolean;
  /** at least one of these tools must be called (alternatives, ANY-of) — for
   *  cases where several routes are legitimately correct. */
  anyOfTools?: string[];
  /** none of these tools may be called. */
  forbidTools?: string[];
  /** spoken text must contain NONE of these (case-insensitive) — catches
   *  confabulation and narrating tool calls out loud. */
  forbidKeywords?: string[];
  /** the reply must open with an inline mood tag "[face:NAME]" with NAME a
   *  valid face. The live path strips it before TTS; a missing tag means the
   *  face never changes. */
  moodTag?: boolean;
}

/** Turn framing — the live loop wraps every user message in a turn-context
 *  block (prompt.ts buildTurnContext) carrying self-thought / overheard
 *  framing, perception grounding and the current state. Cases that exercise
 *  ADDRESSING or GROUNDING need the same block or they test nothing real. */
export interface TurnFraming {
  /** the robot's own perception fired this turn, nobody spoke to it. */
  selfThought?: boolean;
  /** heard in the followup window — not deliberately addressed. */
  overheard?: boolean;
  /** perception grounding lines (what it currently sees/hears). */
  grounding?: string;
  /** current body + scene state. */
  context?: string;
}

export interface BenchCase {
  id: string;
  capability: string;
  prompt: string;
  /** image filename under cases/images or bench/images (vision cases). */
  image?: string | null;
  note?: string;
  /** turn-context framing for this case (omitted → a plain addressed turn,
   *  which is how every pre-2026-08 case runs). */
  turn?: TurnFraming;
  expect: Expect;
}

export interface CaseFile {
  capability: string;
  cases: Omit<BenchCase, 'capability'>[];
}

/** One execution of a case against a model. */
export interface RunResult {
  pass: boolean;
  ms: number;
  firstEventMs: number;
  output: string;
  toolCalls: Array<{ name: string; args: string }>;
  error: string | null;
  /** why it failed the objective checks (for the viewer's issue list). */
  failReasons?: string[];
}

export interface QualityGrade {
  score: number | null; // 1–5, null if not graded
  notes: string;
}

export interface CaseResult {
  id: string;
  capability: string;
  prompt: string;
  image: string | null;
  n: number;
  passRate: number;
  latency: {
    p50: number; p90: number; min: number; max: number; mean: number; firstEventP50: number;
  };
  objective: Record<string, string>;
  runs: RunResult[];
  quality?: QualityGrade;
}

export interface ModelResult {
  name: string;
  model: string;
  api: string;
  vision: boolean;
  tier: string;
  cost: string;
  issues: string[];
  cases: CaseResult[];
}

export interface BenchModelSpec {
  name: string;
  model: string;       // resolveModel spec ("provider/id" or "openai-compatible/id@url")
  api: string;
  vision: boolean;
  tier: string;
  cost: string;
}

export interface Snapshot {
  run: {
    snapshot: string;
    ts: string;
    host: string;
    note: string | null;
    systemPrompt: string;
    /** which case set this ran against ('built-in' or a harvested set name).
     *  Additive: older snapshots omit it and render unchanged. */
    caseSet?: string;
  };
  models: ModelResult[];
}

/** Live progress events the runner streams to the console over the bus. */
export type BenchProgress =
  | { kind: 'start'; total: number; models: string[]; caseIds: string[] }
  | { kind: 'case'; model: string; caseId: string; done: number; total: number; passRate: number }
  | { kind: 'grading'; model: string }
  | { kind: 'done'; file: string }
  | { kind: 'error'; message: string };
