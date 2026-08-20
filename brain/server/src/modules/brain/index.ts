/**
 * Brain module — the bot's LLM loop, server-side (docs/decision-traces/server-brain-impl.md).
 *
 * Owns the `agent` topic. One BotBrainSession per bot (lazy). Tenancy rule:
 * a frame's bot is resolved from the SENDER's hello via the roster — never
 * from the payload — so a device can only ever act on its own lane.
 *
 *   phone → station:  transcript (partials pre-warm), turn-request,
 *                     tool-result (handled by RpcBroker), turn-cancel,
 *                     speech-status
 *   station → phone:  tool-call, speak, turn-status, brain-status (directed)
 *
 *   GET    /api/brain/bots                lanes + open session
 *   GET    /api/brain/keystatus            which API key the current model uses
 *   GET    /api/brain/:bot/sessions       session index (incl. summaries)
 *   GET    /api/brain/:bot/history        open session transcript
 *   POST   /api/brain/:bot/session/end    close now (next turn opens fresh)
 *   GET    /api/brain/:bot/session/:id/dump  export as pi-harness v3 JSONL (download)
 *   GET    /api/brain/:bot/skills         installed skills (name+description)
 *   POST   /api/brain/:bot/skills         install a SKILL.md ({ content })
 *   DELETE /api/brain/:bot/skills/:name   remove an installed skill
 */

import type { Bus } from '../../core/bus.js';
import { json } from '../../core/http.js';
import type { WebSocketGateway } from '../../core/websocket-gateway.js';
import { botConditions } from '../../core/conditions.js';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RouteContext, StationModule } from '../../core/module.js';
import type { Directory } from '../bots/directory.js';
import type { MotionExecutor } from '../bodylink/motion.js';
import { gesturesFromConfig } from '../bodylink/motion.js';
import { startErrandRunner, errandPrompt } from '../perception/memory/errand-runner.js';
import { getFaceTools, getPerceptionGrounding, getMemoryApi, getGateApi, getTranscriptApi, getPerceiveStore, getBgAddressedApi, markSpeechAddressed, markEnrichWoke, noteSelfRemark, lastSalientAt } from '../perception/index.js';
import { getSelf } from '../ego/index.js';
import { isRecording } from '../capture/index.js';
import { recordConvEvent } from '../observability/conv-events.js';
import type { VideoRecorderApi } from '../perception/record/recorder.js';
import { RpcBroker } from './rpc.js';
import { BusyQueue, splitByAge, triggerTiming, type HeardUtterance } from './busy-queue.js';
import { classifyStopIntent } from './stop-intent.js';
import { BotBrainSession, type TurnRequest, keyStatusFor } from './session.js';
import { buildReplayScript } from './replay.js';
import { SessionStore } from './store.js';
import { installBotSkill, listBotSkills, removeBotSkill, loadBotSkills } from './skills.js';
import { buildSystemPrompt } from './prompt.js';
import { FILE_TOOLS_PROMPT } from './filetools.js';
import { TaskSupervisor, type InstanceInfo, type SignalKind } from './tasks/supervisor.js';
import { buildTaskTools } from './tasks/tools.js';
import { defaultTasksRoot, userTasksRoot, loadAllTaskDefs, findTaskDef } from './tasks/manager.js';
import { CapabilityBroker } from './tasks/capabilities.js';
import { buildCapabilityRegistry } from './tasks/register-capabilities.js';
import { validateParams } from '../../tasks/_harness/index.js';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

/** Read-only access to brain state for other modules (the feedback bundler:
 *  session meta+transcript, the live profile, the conversation probe, the active
 *  model, and recent addressed-decisions). Tenancy is the caller's concern —
 *  this is keyed by bot, not by peer. */
export interface BrainAccess {
  openSessionId(bot: string): string | undefined;
  sessionDump(bot: string, sessionId: string): { meta?: unknown; transcript?: unknown };
  profile(bot: string): Promise<unknown>;
  conversation(bot: string): unknown;
  models(bot: string): { brain?: string; thinking?: string };
  addressed(bot: string): unknown[];
  botOf(peerId: string): string | undefined;
  /** Definition name of a running task instance (e.g. 'idle-moods', 'face-follow') by its
   *  `t-xxxx` id — so a `task:<id>` body-command source can show WHICH task moved the body. */
  taskName(instanceId: string): string | undefined;
}
/**
 * Parse the phone's flat `k=v k=v` face probe (BotTools.faceProbe).
 *
 * `moodWhy` is free PROSE and contains spaces ("I'm mirroring the expression I
 * see on your face"), so a naive split(' ') shreds it into junk keys. The phone
 * emits it LAST for exactly this reason: split the fixed keys off the front,
 * then take the rest of the line verbatim. Any future prose field must also go
 * last — or come with a real encoding.
 */
function parseProbe(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!content) return out;
  const at = content.indexOf(' moodWhy=');
  const head = at >= 0 ? content.slice(0, at) : content;
  if (at >= 0) out.moodWhy = content.slice(at + ' moodWhy='.length);
  for (const kv of head.split(' ')) {
    const i = kv.indexOf('=');
    if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}

const brainRef: { current?: BrainAccess } = {};
/** The live BrainAccess (set when the brain module inits). */
export function getBrainAccess(): BrainAccess | undefined {
  return brainRef.current;
}

/** Short filler tokens STT commonly emits in place of (or mangling) the wake-phrase lead-in
 *  — "hey" gets rendered as "okay"/"k"/"hi"/etc. The NAME ("orbit") is the high-signal token;
 *  the lead-in is throwaway. We accept the name preceded by at most one of these (or nothing). */
const WAKE_FILLER = new Set(['hey', 'hay', 'hi', 'ok', 'okay', 'k', 'kay', 'yo', 'a', 'ay', 'eh', 'um', 'uh', 'hello', 'hej', 'he',
  'gay']); // 'gay' = observed STT render of "hey" (2026-08-19 rate test) — only ever consulted directly before the name

/** SOUNDALIKES of the wake NAME that STT/diarization routinely mis-render. "orbit" is two stressed
 *  syllables ("OR-bit") that ASR maps onto lots of real words — we accept these as the name so a
 *  mangled final still wakes. Whole-word only (so "orbital"/"exorbitant" still don't wake — those
 *  are handled by the caller's whole-word tokenisation). Keyed by the CANONICAL name; a wake
 *  config can extend the set per-bot via `aliases` (exposed in the conductor console).
 *  Hardware/STT-observed misses drive this list — add, don't theorise. */
const WAKE_SOUNDALIKES: Record<string, string[]> = {
  orbit: [
    'orbit', 'orbits', 'orbid', 'orbet', 'orbut', 'orbot', 'orbite', 'orbita',
    'oribit', 'oribut', 'arbit', 'arbut', 'aubert', 'obert', 'albert', 'aubrey',
    'robert', 'robit', 'orbeez', 'awbit', 'or bit', 'all bit', 'or bet',
  ],
};

/** Soundalikes accepted only with LEADING address evidence — the full wake
 *  phrase ("hey morgan …") or a filler + name opening ("okay morgan …") —
 *  never as a bare or trailing name. For renderings that are also common human
 *  NAMES: "Morgan said she'd call" / "thanks, Morgan" spoken to a person in
 *  the room must not wake the bot; a filler+name opening is the same evidence
 *  level the legacy 'robert'/'albert' aliases already accept (they match even
 *  bare, so this tier is strictly narrower). Observed 2026-08-19: "Hey
 *  Morgan" ×2, "Hey Orban", "Hey Orden", "Okay, Morgan" (live Samantha). */
const WAKE_SOUNDALIKES_PHRASE_ONLY: Record<string, string[]> = {
  orbit: ['morgan', 'orban', 'orden', 'organ'],
};

/** The accepted renderings of a phrase's NAME (last word): the canonical name + its built-in
 *  soundalikes + any per-bot `extra` aliases from the wake config. All lower-cased, deduped.
 *  Multi-word aliases ("or bit") are matched as a phrase by the caller. */
export function nameAliases(phrase: string, extra: string[] = []): string[] {
  const name = phrase.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).pop() ?? '';
  const built = WAKE_SOUNDALIKES[name] ?? [name];
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...new Set([name, ...built, ...extra.map(norm)].filter(Boolean))];
}

/** WAKE-PHRASE match (conductor's `wakeUp`): true if the utterance is a wake-from-idle call.
 *  Lenient because STT phrasing varies a lot — both the throwaway lead-in AND the name itself
 *  (ASR mis-renders "orbit" as "albert"/"robert"/… — see WAKE_SOUNDALIKES). Two ways to match,
 *  both case/punctuation-insensitive and required NEAR THE START (not buried mid-sentence):
 *   1) the FULL phrase ("hey orbit") as a whole-word run, with ≤2 filler words before it; or
 *   2) the NAME (or a soundalike) as the first real word, optionally preceded by exactly one
 *      short filler token — catches STT's "okay orbit" / "k orbit" / bare "orbit" / "hey albert";
 *   3) the NAME (or a soundalike) as the LAST real word — a trailing term of address ("good job,
 *      orbit" / "thanks orbit"), which is a strong addressed signal even though the name isn't up
 *      front. A name buried in the MIDDLE still does NOT wake (that's a mention, not an address).
 *      Whole-word only, so "orbital" does NOT wake.
 *  `aliases` extends the accepted name renderings per-bot (from the wake config / console).
 *  Hardware-observed misses that motivated (2): "Okay orbit." / "K orbit." (2026-06-26). */
export function matchesWake(text: string, phrase: string, aliases: string[] = []): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const t = norm(text); const p = norm(phrase);
  if (!t || !p) return false;
  // (1) FULL phrase near the start — the canonical phrase, plus variants with a
  // PHRASE-ONLY soundalike swapped in for the name (common-human-name renderings
  // that must not match bare, see WAKE_SOUNDALIKES_PHRASE_ONLY).
  const pName = p.split(' ').filter(Boolean).pop() ?? '';
  const phrases = [p, ...(WAKE_SOUNDALIKES_PHRASE_ONLY[pName] ?? []).map((n) => p.replace(new RegExp(`${pName}$`), n))];
  for (const ph of phrases) {
    const idx = (' ' + t + ' ').indexOf(' ' + ph + ' ');
    if (idx >= 0) {
      const before = t.slice(0, Math.max(0, idx - 1)).trim();
      if (before.split(' ').filter(Boolean).length <= 2) return true;
    }
  }
  // (2)/(3) NAME (or a soundalike) at the START or END. Names may be multi-word ("or bit") —
  // match the alias as a whole-word run. Longest aliases first so "or bit" beats a stray "or".
  const names = nameAliases(p, aliases).sort((a, b) => b.length - a.length);
  // Phrase-only names additionally match rule (2)'s FILLER+NAME form ("okay
  // morgan …") — leading address evidence — but never bare-start or trailing.
  const phraseOnly = (WAKE_SOUNDALIKES_PHRASE_ONLY[pName] ?? []);
  const words = t.split(' ').filter(Boolean);
  const runAt = (nmWords: string[], at: number) => at >= 0 && nmWords.every((w, i) => words[at + i] === w);
  for (const nm of names) {
    const nmWords = nm.split(' ').filter(Boolean);
    // (2) starts with the name…
    if (runAt(nmWords, 0)) return true;                                     // "orbit …" / "or bit …"
    // …or one short filler then the name.
    if (words.length > nmWords.length && WAKE_FILLER.has(words[0]!) && runAt(nmWords, 1)) return true; // "okay orbit …"
    // (3) ENDS with the name — a trailing term of address ("good job, orbit").
    if (runAt(nmWords, words.length - nmWords.length)) return true;         // "… orbit"
  }
  for (const nm of phraseOnly) {
    const nmWords = nm.split(' ').filter(Boolean);
    // filler + phrase-only name at the start ("okay morgan …") — never bare/trailing.
    if (words.length > nmWords.length && WAKE_FILLER.has(words[0]!) && runAt(nmWords, 1)) return true;
  }
  return false;
}

/** Strip the wake NAME from a matched utterance and return the remaining CONTENT, or '' if the
 *  utterance was a bare wake call ("hey orbit" with nothing else). Handles the name at either end:
 *   • LEADING ("hey orbit, look right")  → returns the tail after the name ("look right");
 *   • TRAILING ("good job, orbit")       → returns the head before the name ("good job") — a term
 *     of address, so the praise/callout itself is the content and gets a real reply, not "did you
 *     call me?". Original casing/punctuation is preserved; only the boundary comma/space next to
 *     the name is trimmed. Only call when matchesWake(text, phrase) is already true. */
export function stripWake(text: string, phrase: string, aliases: string[] = []): string {
  // Name (alias) runs, longest first so we consume the whole "or bit" not a stray "or".
  // PHRASE-ONLY soundalikes join the STRIP set (this only runs after a match, so
  // stripping "morgan" here is safe — it is matching bare "morgan" that is not):
  // without them, "Hey Morgan, remind me…" matches via the phrase variant but the
  // strip can't find a name to excise → the command is LOST and a bare-wake
  // "did you call me?" plays instead (live 2026-08-19 14:36).
  const pName = phrase.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim().split(/\s+/).filter(Boolean).pop() ?? '';
  const strippable = [...nameAliases(phrase, aliases), ...(WAKE_SOUNDALIKES_PHRASE_ONLY[pName] ?? [])];
  const names = strippable.map((n) => n.split(' ').filter(Boolean)).sort((a, b) => b.length - a.length);
  // Walk the raw tokens (keeping start+end offsets) so we can excise the name run without re-casing.
  const toks: { w: string; start: number; end: number }[] = [];
  const re = /[a-z0-9]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) toks.push({ w: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length });
  const runAt = (nm: string[], at: number) => at >= 0 && at + nm.length <= toks.length && nm.every((w, j) => toks[at + j]!.w === w);
  // LEADING: a name run within the first few tokens → content is everything AFTER it.
  for (let i = 0; i <= 3; i++) {
    for (const nm of names) {
      if (runAt(nm, i)) {
        const tail = text.slice(toks[i + nm.length - 1]!.end).replace(/^[\s,.:;!?—–-]+/, '').trim();
        if (tail) return tail;               // leading name + command
        // No tail here — fall through to check a TRAILING match (or bare wake) below.
      }
    }
  }
  // TRAILING: a name run at the END → content is everything BEFORE it (the term-of-address case).
  for (const nm of names) {
    if (runAt(nm, toks.length - nm.length)) {
      const head = text.slice(0, toks[toks.length - nm.length]!.start).replace(/[\s,.:;!?—–-]+$/, '').trim();
      // If the head is ONLY wake filler ("hey"/"okay"/…), this is bare wake ("hey orbit"), not
      // a praise/callout — no content. Otherwise the head IS the addressed content ("good job").
      const headWords = head.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
      if (headWords.length && headWords.every((w) => WAKE_FILLER.has(w))) return '';
      return head;
    }
  }
  return ''; // bare wake ("hey orbit") — no content either side.
}

/** WakeApi — the conductor's `wakeUp` behaviour governs the wake check through this:
 *  enable/disable + the phrase/prompt, per bot. */
export interface WakeApi {
  setWakeConfig(bot: string, cfg: WakeConfig | null): void;
}
/** Wake config, governed by the conductor's `wakeUp` behaviour (enable/phrase/prompt) plus
 *  `aliases` — extra accepted renderings of the wake NAME (STT soundalikes), tunable in the
 *  conductor console on top of the built-in WAKE_SOUNDALIKES set. */
export interface WakeConfig { enabled: boolean; phrase: string; prompt: string; aliases?: string[] }
const wakeApiRef: { current?: WakeApi } = {};
/** The live WakeApi (set when the brain module inits) — for the conductor. */
export function getWakeApi(): WakeApi | undefined { return wakeApiRef.current; }

/** ConductorAccess — the narrow surface the conductor needs from the brain: the bot's
 *  conversation mode + start/stop/list of background tasks (keeps the supervisor encapsulated).
 *  faceFollow starts under the open session; if it closes, the task dies and the conductor's
 *  idempotent reconcile simply restarts it next tick — that's how a session-scoped task becomes
 *  a session-INDEPENDENT behaviour (design §4.1) without new task-lifecycle machinery. */
export interface ConductorAccess {
  convMode(bot: string): string | null;
  listTasks(bot: string): Array<{ name: string; instanceId: string; parentSessionId?: string; startedAt: number; state: string; status: string }>;
  /** start a packaged task by name under the bot's open session; returns instanceId | null
   *  (null if no open session / unknown task). `params` are handed to the task verbatim
   *  (the conductor passes a conducted thing's tunings — snapshot at start). */
  startTask(bot: string, taskName: string, params?: Record<string, unknown>): string | null;
  stopTask(bot: string, instanceId: string): void;
}
const condAccessRef: { current?: ConductorAccess } = {};
/** The live ConductorAccess (set when the brain module inits) — for the conductor. */
export function getConductorAccess(): ConductorAccess | undefined { return condAccessRef.current; }

const IDLE_SWEEP_MS = 60_000;
/** How often to re-push the task-digest to live bots so the app HUD self-corrects
 *  even if a per-change push was missed (failproof running-tasks view). */
const DIGEST_SWEEP_MS = 3_000;
/** A face arriving after at least this long with no presence triggers a PROACTIVE
 *  greeting ("haven't seen you in a while") — not on every walk-up, only after a
 *  real absence. Tune via CONV_GREET_ABSENCE_MS. */
const GREET_ABSENCE_MS = Number(process.env.CONV_GREET_ABSENCE_MS ?? 60 * 60_000);

export interface BrainWiring {
  directory: Directory;
  motion: MotionExecutor;
  getHub: () => WebSocketGateway;
  /** effective config value by key (the shared ConfigStore). */
  config: (key: string) => unknown;
  /** live video recorder (record_video tool). Optional — undefined disables it. */
  recordVideo?: VideoRecorderApi;
  /** snapshot per-session context onto observability on each turn end (the
   *  "instrument everything per session" hook). Undefined → no enrichment. */
  enrichSession?: (bot: string, sessionId: string, span?: { from: number; to: number }) => Promise<void> | void;
  /** the shared session-context composer sources — also handed to the
   *  inspect_observability tool so the agent can pull structured self-knowledge. */
  sessionContext?: import('../observability/context.js').ContextSources;
  /** feedback capture entrypoint (record_feedback tool). Undefined → tool off. */
  feedbackCapture?: import('./tools.js').FeedbackCaptureFn;
  /** observability read access (inspect_observability tool). Undefined → tool off. */
  obs?: import('./tools.js').ObsToolApi;
  /** record the exact request an LLM step sent (obs request ring). Undefined → off. */
  recordRequest?: (sessionId: string, turnId: string, stepIndex: number, json: string) => void;
}

export function brainModule(w: BrainWiring): StationModule {
  const store = new SessionStore();
  const sessions = new Map<string, BotBrainSession>();
  // Per-bot wall-clock of the last face-presence arrival, for the long-absence
  // proactive greeting (GREET_ABSENCE_MS). Only a gap longer than that greets.
  const lastFaceArrival = new Map<string, number>();
  // TEMP DIAGNOSTIC: ring of recent addressed-utterance decisions (GET /:bot/debug/addressed).
  // Captures text + the mode/window at decision time + the decision, so a live repro of
  // "replied after listening went off" shows EXACTLY which gate let it through.
  const addrTrace: Array<Record<string, unknown>> = [];
  // WAKE (conductor's `wakeUp` behaviour): per-bot wake config, set by the conductor via
  // the exported WakeApi. Absent/disabled → no wake check (the default). The match runs in
  // onAddressedFinal (the single point every final transcript lands).
  const wakeCfg = new Map<string, WakeConfig>();
  // Set in init(): simulate a tapped addressed utterance (debug self-test seam).
  let injectAddressed: (bot: string, text: string, source?: string) => void = () => {};
  // Set in init(): feed a HEARD final into onAddressedFinal with NO tap — the
  // mid-turn seam (WI-0, docs/findings/2026-07-13-busy-queue-black-hole.md
  // Addendum 3). debug/say's tap would INTERRUPT a busy turn, so the busy-queue
  // path is unreachable through it; this drives the exact same entrypoint the
  // live STT final uses.
  let injectHeard: (t: { botId: string; text: string; startedAt: number; endedAt: number; confTier?: string }) => void = () => {};
  // Set in init(): the busy-queue drain, invoked by each session's onSettled
  // (declared here because the session factory below wires it before init runs).
  let drainBusy: (bot: string) => void = () => {};
  const tasksRoot = defaultTasksRoot();
  const userTasks = userTasksRoot();
  const taskRoots = [
    { root: tasksRoot, source: 'packaged' as const }, // packaged first: curated beats generated
    { root: userTasks, source: 'generated' as const },
  ];
  // Task defs the CONDUCTOR may start (resolved in init so ConductorAccess.startTask is
  // synchronous). Currently just idle-moods.
  const condTaskDefs = new Map<string, { name: string; filePath: string; manifest: { model?: string; bgTask?: boolean } }>();
  let bus: Bus;
  let rpc: RpcBroker;

  // The ONE recording-guarded entry for a SELF-THOUGHT turn. The gate raise, the task
  // `think` capability, the long-absence greeting, and the console think-poke all funnel
  // here — the isRecording guard is a privacy invariant ("recording → bot stays silent")
  // and must never be copy-pasted per call site (a copy that forgets it speaks during a
  // recording). `session()` is the factory, so a cold bot is safe.
  const raiseSelfThought = (bot: string, text: string, opts: { key?: string; ttlMs?: number; idPrefix?: string; via?: string; frame?: string } = {}) => {
    if (isRecording(bot)) return;
    // QUIET MODE (🤐): a quiet bot makes NO unprompted remarks — this suppresses
    // self-thought (gate raises, greetings, console poke) AND idle-moods' spoken
    // bits (they funnel here via the `think` capability). Body motion is separate
    // (gesture/move never route through here), so moods keep moving, just silent.
    // sessions.get (not the factory): a cold bot can't be quiet, and we mustn't
    // spin up a session just to drop the thought.
    if (sessions.get(bot)?.isQuiet()) return;
    // No anti-repeat quote-list, no style scaffolding: the self-thought prompt is ONE
    // plain instruction (idle-moods thoughtPrompt), and we trust the model to vary its
    // own remarks from the real inputs — the camera frame + grounding + its own history
    // in the session. The old quoted-recent-lines tail bloated the prompt AND, by echoing
    // prior lines verbatim into the context, actively poisoned it (2026-07-13 root-cause:
    // a quoted code-failure line kept the model on a stale thread). Over-instructing was
    // the disease; the fix is to instruct less and let the model do its job.
    // Attach the CURRENT camera frame (when live) so the model authors the line while
    // LOOKING at the scene, not just reading vision's one-line text description —
    // speech is the bot's one channel that reaches people who aren't watching it,
    // so the words carry the visual grounding (2026-07-06 direction: rely on speech
    // + keyframes; screen/motion are garnish nobody is usually looking at).
    // opts.frame = a frame the CALLER already grabbed (greet-arrival ran recognition on
    // it) — reuse it so the attached image is the exact frame the prompt's claims were
    // formed from, rather than a fresh grab a few hundred ms later.
    const streamId = opts.frame ? undefined : w.directory.resolveFunction(bot, 'camera')?.id;
    const frame = opts.frame ?? (streamId ? getFaceTools()?.frame(streamId) : undefined);
    const agent = conversableAgentFor(bot);
    if (!agent) return; // no agent / listener-only: self-thoughts have no mouth
    agent.enqueueAutonomousTurn({
      turnId: `${opts.idPrefix ?? 'self'}-${randomUUID()}`,
      // `via` = WHICH source raised this (mood bit / gate key / greet / console) —
      // surfaced in the observability trace so a self turn is attributable at a glance.
      trigger: { kind: 'self', text, ...(opts.via ? { via: opts.via } : {}) },
      ...(frame ? { imageBase64: frame } : {}),
      expiresAt: Date.now() + (opts.ttlMs ?? 60_000),
      ...(opts.key ? { coalesceKey: opts.key } : {}),
    });
  };

  /**
   * The long-absence proactive greeting (`face-arrival` after GREET_ABSENCE_MS).
   *
   * Runs recognition on the arrival frame BEFORE raising the thought, and puts the
   * verdict in the prompt as a settled fact. The model is told who arrived (or that
   * it can't tell) instead of being asked to name someone it hasn't identified yet —
   * which is what produced the greet-then-retract in turn-f10772f5.
   *
   * The frame is grabbed once and reused for BOTH recognition and the attached image,
   * so the verdict and the picture the model reasons over are the same instant (no
   * provenance drift). Recognition failing is non-fatal: we fall back to the
   * can't-tell wording and still greet.
   */
  const greetArrival = async (bot: string) => {
    const streamId = w.directory.resolveFunction(bot, 'camera')?.id;
    const frame = streamId ? getFaceTools()?.frame(streamId) : undefined;
    let verdict = '';
    if (frame) {
      try {
        const r = await getFaceTools()?.recognize({ photo: frame });
        if (r) {
          if (r.noFace) {
            // Motion tripped the arrival but no usable face is in the frame — the
            // honest state, and the one the bot must NOT paper over with a name.
            verdict = 'You sensed someone arrive, but you cannot make out a face in your view '
              + 'right now — they may be moving past or turned away. Do NOT guess who it is or '
              + 'use a name, and do NOT apologise for your vision or call it broken (nothing is '
              + 'wrong — a person can simply be out of frame).';
          } else if (r.name) {
            verdict = `You can see ${r.name} — recognised with confidence. Greet them warmly BY NAME `
              + 'and note it has been a while.';
          } else if (r.tentative) {
            verdict = `You can see someone who might be ${r.tentative}, but you are NOT sure. `
              + 'Greet them warmly without committing to the name — you may ask if it is them.';
          } else {
            verdict = 'You can see someone, but you do not recognise them. Give a friendly hello '
              + 'without using any name.';
          }
        }
      } catch (err) {
        // best-effort: an unavailable recognizer must not swallow the greeting.
        console.log(`[brain] ${bot}: greet-arrival recognition failed (ignored): ${String(err)}`);
      }
    }
    if (!verdict) {
      verdict = 'You sensed someone arrive but could not check who it is. Give a friendly hello '
        + 'without using any name.';
    }
    raiseSelfThought(bot,
      `[Someone just came into view after a long absence. ${verdict} Keep it to one short sentence.]`,
      { key: 'greet-arrival', ttlMs: 30_000, idPrefix: 'greet', via: 'greet-arrival', frame });
  };

  // A task's parent signal (notify / finish / errored / stuck) → an autonomous
  // turn in that bot's conversational session (tasks §7a).
  const onTaskSignal = (bot: string, info: InstanceInfo, kind: SignalKind, ev: { text: string; image?: string }) => {
    // A CONDUCTOR-standing task (idle-moods) that errors is auto-restarted by
    // the conductor's idempotent reconcile — do NOT speak the failure. With a body offline
    // this was a crash loop of spoken apologies ("my servo is taking a nap…" ×3 in 4 min,
    // seen in observability 2026-07-05); the conductor card + logs already surface it.
    if (kind === 'errored' && condTaskDefs.has(info.name)) {
      console.log(`[brain] ${bot}: standing task ${info.name} (${info.instanceId}) errored — not spoken (conductor restarts it): ${ev.text.slice(0, 140)}`);
      pushTaskDigest(bot);
      return;
    }
    // Use the session FACTORY, not sessions.get: after a station restart the
    // in-memory BotBrainSession may not exist yet (it's created lazily on the
    // first turn), but the bot has running tasks + an open session in the store.
    // Without this the task notify was silently dropped → "the reminder didn't
    // speak". The factory creates/returns the live session so the turn injects.
    const s = conversableAgentFor(bot);
    if (!s) return; // no agent / listener-only: nothing can voice the notify
    const label = kind === 'finish' ? 'finished' : kind === 'errored' ? 'failed' : kind === 'stuck' ? 'needs input' : 'update';
    const text = `[background task ${info.name} (${info.instanceId}) ${label}] ${ev.text}`
      + (kind === 'stuck' ? ` — call provide_input("${info.instanceId}", <answer>) once the user answers.` : '');
    s.enqueueAutonomousTurn({
      turnId: `auto-${randomUUID()}`,
      trigger: { kind: 'task', text, via: `${info.name}:${kind}` },
      ...(ev.image ? { imageBase64: ev.image } : {}),
      expiresAt: Date.now() + 120_000,
      // coalesce back-to-back signals from the SAME instance (notify+finish) into
      // one turn — keeps both messages, avoids the 2nd superseding the 1st's TTS.
      coalesceKey: info.instanceId,
    });
    pushTaskDigest(bot); // refresh the app's running-tasks view on every change
  };

  // push a directed frame DOWN to a task peer, addressed by (bot, component).
  const sendToTask = (bot: string, instanceId: string, kind: string, payload: Record<string, unknown>) => {
    bus.publish({
      topic: 'tasks', kind, payload: { instanceId, ...payload },
      source: 'station', toAddr: { bot, component: `task:${instanceId}` },
    });
  };

  const supervisor = new TaskSupervisor({
    root: store.root,
    stationWsUrl: process.env.STATION_WS ?? `ws://127.0.0.1:${process.env.PORT ?? 8099}/ws`,
    runner: () => (w.config('brainTaskRunner') === 'tmux' ? 'tmux' : 'child'),
    // give every task the bot's model (for the harness vision helper) + the keys
    // already inherited from process.env (.env). No token — local processes.
    extraEnv: () => {
      const m = w.config('brainModel');
      const env: Record<string, string> = {};
      if (typeof m === 'string' && m) env.BRAIN_MODEL = m;
      return env;
    },
    onSignal: onTaskSignal,
    sendToTask,
  });

  // STATION CAPABILITIES a task can invoke over the wire (frame/recognize/move —
  // things needing the station's live in-process state) — a registry of named
  // handlers + a broker that serves `request` frames.
  const capabilities = buildCapabilityRegistry({
    directory: w.directory, motion: w.motion, getFaces: getFaceTools,
    getPerceive: getPerceiveStore,
    msSinceSalient: (bot) => {
      const at = lastSalientAt(bot);
      return at == null ? null : Date.now() - at;
    },
    getGestures: () => gesturesFromConfig(w.config('faceGestures')),
    // task `think` → the same self-thought lane as the attention gate (recording-guarded).
    enqueueThought: (bot, text, coalesceKey, via) => raiseSelfThought(bot, text, { key: coalesceKey, via }),
  });

  // ── THE ERRAND CLOCK (errand-runner.ts) ────────────────────────────────────
  // Checking whether an errand is due is one indexed sqlite read, so it runs on
  // its own short timer rather than inside the idle task, where it used to be:
  // there it inherited the idle window (five minutes of quiet to start, killed
  // the moment anyone speaks, 3–8 minutes between cycles) and a due errand could
  // sit unraised indefinitely. Quietness still GATES delivery — it just no
  // longer schedules it.
  startErrandRunner({
    bots: () => [...sessions.keys()],
    due: (bot, now) => getMemoryApi()?.dueErrands(bot, now) ?? [],
    policy: (bot) => {
      const cfg = (w.config('conductor') ?? {}) as Record<string, { idle?: Record<string, unknown> }>;
      const t = cfg[bot]?.idle ?? {};
      const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
      return {
        quietStartHour: n(t.quietStartHour, 22), quietEndHour: n(t.quietEndHour, 7),
        errandAwakeMs: n(t.errandAwakeMs, 45 * 60_000),
      };
    },
    // mid-conversation is not the moment — and it dates "someone is awake",
    // which is what lets a night-time errand through during quiet hours.
    conversing: (bot) => sessions.get(bot)?.state() !== 'idle',
    raise: (bot, e) => {
      const agent = conversableAgentFor(bot);
      if (!agent) return false;              // no mouth: it stays due
      raiseSelfThought(bot, errandPrompt(e), { key: 'errand', via: `errand:${e.id.slice(0, 8)}`, idPrefix: 'errand' });
      return true;
    },
    delivered: (bot, id) => { getMemoryApi()?.deliverErrand(bot, id); },
    log: (m) => console.log(m),
  });
  const capBroker = new CapabilityBroker(capabilities, sendToTask);

  // Push a compact TASK DIGEST to a bot's phone (debug surface): the open
  // sessionId + the running task instances. Sent on hello and whenever tasks
  // change (onTaskSignal), so the app can show "what's running" + the session id.
  const pushTaskDigest = (bot: string) => {
    const sessionId = store.openSession(bot)?.sessionId ?? null;
    const tasks = supervisor.list(bot)
      .filter((i) => i.state === 'running' || i.state === 'stuck')
      .map((i) => ({
        instanceId: i.instanceId, name: i.name, state: i.state, lastSignal: i.lastSignal ?? null,
        // surface an optional task `target` label if a task set one (no current task does;
        // kept as a generic digest field).
        ...(typeof i.params?.target === 'string' && i.params.target ? { target: i.params.target as string } : {}),
      }));
    bus.publish({
      topic: 'agent', kind: 'task-digest',
      payload: { sessionId, tasks },
      source: 'station', toAddr: { bot, component: 'phone' },
    });
  };

  /** Bot pipeline layers (terminology.md): the AGENT layer is Bot config —
   *  a Bot may have no agent at all. THE semantic is a lookup: `agentFor(bot)`
   *  returns the Bot's agent or NULL (nothing to skip, nothing to gate — there
   *  simply is no agent). Config: `BRAIN_AGENT_<BOT>=off` (uppercased, - → _);
   *  default on. Senses + enrichment flow regardless. Distinct from
   *  listener-only (agent present, wake gated on the voice surface). */
  function agentFor(bot: string): BotBrainSession | null {
    if (process.env[`BRAIN_AGENT_${bot.toUpperCase().replace(/-/g, '_')}`] === 'off') return null;
    return session(bot);
  }

  /** The bot's agent, only if it can CONVERSE (speak): agent layer on AND a
   *  declared voice surface (listener-only bots return null). Every lane that
   *  ends in a spoken turn — wake (in-band + enricher fallback), self-thoughts,
   *  task notifies, replay — must resolve through this, not session(). */
  function conversableAgentFor(bot: string): BotBrainSession | null {
    const agent = agentFor(bot);
    if (!agent) return null;
    if (!w.directory.resolveFunction(bot, 'voice')
        && process.env.BRAIN_MUTE_BOTS_CONVERSE !== '1') return null;
    return agent;
  }

  function session(bot: string): BotBrainSession {
    let s = sessions.get(bot);
    if (!s) {
      s = new BotBrainSession(bot, {
        bus, directory: w.directory, rpc, motion: w.motion, store,
        getFaces: getFaceTools, getGrounding: getPerceptionGrounding,
        getMemory: getMemoryApi, getSelf,
        recordVideo: w.recordVideo, config: w.config,
        enrichSession: w.enrichSession,
      onSelfRemark: (bot, text) => noteSelfRemark(bot, text),
        feedbackCapture: w.feedbackCapture,
        obs: w.obs,
        recordRequest: w.recordRequest,
        log: (line) => console.log(line),
        // the busy-queue drain (WI-1): fires when THIS bot's speech lane goes
        // quiet, for every turn kind. Late-bound — the drain closure is
        // assigned in init() where the queue + addressed trace live.
        onSettled: (d) => drainBusy(d),
        stopTasksForParent: (d, parentSessionId) => { supervisor.stopForParent(d, parentSessionId); },
        hasRunningTasks: (d, parentSessionId) => supervisor.hasRunningUnder(d, parentSessionId),
        getTaskTools: (d, parentSessionId) => buildTaskTools({
          bot: d, supervisor, tasksRoot, userTasksRoot: userTasks, parentSessionId, config: w.config,
          capabilityAd: capabilities.advertiseFor(d),
          knowsPerson: (name) => getFaceTools()?.knowsPerson(name) ?? false,
          knownNames: () => getFaceTools()?.knownNames() ?? [],
        }),
      });
      sessions.set(bot, s);
    }
    return s;
  }

  /** TENANT RESOLUTION: the sender's bot, from its hello — never the payload. */
  function botOf(peerId: string): string | undefined {
    return w.getHub().roster().find((p) => p.id === peerId)?.bot;
  }

  // Expose read-only brain state to the feedback bundler (and any later reader).
  brainRef.current = {
    // Prefer the OPEN session; else fall back to the most-recent (just-closed)
    // one — feedback is usually flagged right AFTER a conversation, by which
    // point the session may have idle-closed. Without the fallback the dump
    // loses its trace link (sessions are newest-first).
    openSessionId: (bot) => store.openSession(bot)?.sessionId ?? store.sessions(bot)[0]?.sessionId,
    sessionDump: (bot, sessionId) => ({
      meta: store.sessions(bot).find((s) => s.sessionId === sessionId),
      transcript: store.messages(bot, sessionId),
    }),
    profile: (bot) => buildBotProfile(bot, w, store),
    conversation: (bot) => sessions.get(bot)?.conversation(),
    models: (bot) => {
      void bot;
      const brain = typeof w.config('brainModel') === 'string' ? (w.config('brainModel') as string) : undefined;
      const thinking = typeof w.config('brainThinkingLevel') === 'string' ? (w.config('brainThinkingLevel') as string) : undefined;
      return { brain, thinking };
    },
    addressed: (bot) => addrTrace.filter((e) => e.bot === bot),
    botOf,
    taskName: (instanceId) => supervisor.get(instanceId)?.name,
  };

  // WakeApi for the conductor's `wakeUp` behaviour — set/clear the per-bot wake config.
  wakeApiRef.current = {
    setWakeConfig: (bot, cfg) => { if (cfg) wakeCfg.set(bot, cfg); else wakeCfg.delete(bot); },
  };

  // ConductorAccess — conversation mode + task start/stop/list for the per-bot conductor.
  condAccessRef.current = {
    convMode: (bot) => sessions.get(bot)?.conversation().mode ?? null,
    listTasks: (bot) => supervisor.list(bot).map((i) => ({
      name: i.name, instanceId: i.instanceId, parentSessionId: i.parentSessionId,
      startedAt: i.startedAt, state: i.state, status: supervisor.status(i.instanceId),
    })),
    startTask: (bot, taskName, params) => {
      // brainTaskMax=0 means "tasks fully disabled" — that must include the conductor's
      // standing tasks, or an operator who quieted a bot still gets body motion + idle
      // speech (review finding 2026-07-05). Non-zero values only cap the brain's run_task
      // tool; standing tasks don't compete for those slots.
      if (Number(w.config('brainTaskMax') ?? 1) === 0) return null;
      // agent layer off ⇒ no tasks under this bot — checked BEFORE the persisted
      // parent shortcut (a disk-open session survives restarts and would bypass).
      if (agentFor(bot) == null) return null;
      let parent = store.openSession(bot)?.sessionId;
      if (!parent) {
        // The session idle-CLOSED while the phone stayed connected — ensurePresenceSession
        // only fires on peer-join, so nothing would ever reopen one and conducted tasks
        // stalled in ARMING forever (seen live 2026-07-05, session s-gpet). The design
        // intent (§3.0) is "a connected app always has a session for startTask to nest
        // under": complete it here — presence (an online voice peer) + a conducted start
        // is a legitimate reopen. The bot must still be genuinely present.
        if (!w.directory.resolveFunction(bot, 'voice')) return null;
        const agent = agentFor(bot);
        if (!agent) return null; // this bot has no agent layer
        agent.ensurePresenceSession();
        parent = store.openSession(bot)?.sessionId;
        if (!parent) return null; // still nothing (shouldn't happen); reconcile retries
      }
      const def = condTaskDefs.get(taskName);
      if (!def) return null;
      return supervisor.start({ bot, name: def.name, filePath: def.filePath, params: params ?? {}, parentSessionId: parent, model: def.manifest.model, bgTask: def.manifest.bgTask });
    },
    stopTask: (_bot, instanceId) => { supervisor.stop(instanceId); },
  };

  return {
    name: 'brain',
    topic: 'agent',
    description: 'the bot brain: per-bot pi agent sessions; transcripts up, tool-calls/speak down',

    init(b) {
      bus = b;
      rpc = new RpcBroker(bus, w.directory);

      // Resolve the task defs the conductor may start (so ConductorAccess.startTask is
      // sync). Fire-and-forget — populated well before the first ~1Hz conductor tick.
      void (async () => {
        for (const name of ['idle-moods']) {
          try { const d = await findTaskDef(taskRoots, name); condTaskDefs.set(name, { name: d.name, filePath: d.filePath, manifest: d.manifest }); }
          catch { /* def missing → conductor startTask returns null, reconcile retries */ }
        }
      })();

      // PROACTIVE GATE (docs/perception-to-brain.md Phase 5): a raised attention thought
      // becomes a self-thought turn on the bot's session — the SAME autonomous-turn
      // lane as tasks (user turns still win; it defers while listening/speaking). This
      // is the auto-raise replacement for the console's manual think-poke.
      // BG-AUDIO WAKE FALLBACK: the online interpreter heard someone address the robot
      // (calling "orbit", telling it something) where the LOCAL STT mis-rendered the
      // name (Parakeet: "orbit" → "alright"/"hey now" — seen live 2026-07-05), so the
      // local wake matcher never fired. The observation arrives ~2-4 s late (Gemini
      // RTT); we act on it ONLY when the wake behaviour is armed, the bot is fully
      // idle (a local wake/turn already engaging = natural dedupe), confidence is
      // decent, and we're not recording. The BRAIN decides — perception only observed.
      getBgAddressedApi().onAddressed((e) => {
        const cfg = wakeCfg.get(e.botId);
        if (!cfg?.enabled || e.conf < 0.6 || isRecording(e.botId)) return;
        // NAME REQUIRED (Addendum 5.1): the enricher judged meeting chatter
        // ("tell me something", conf 0.95) as addressed and IGNITED followup
        // chains. An out-of-band wake must contain the robot's actual name —
        // the same renderings the local matcher accepts (incl. soundalikes).
        const heard = `${e.transcript ?? ''} ${e.directive ?? ''}`.toLowerCase();
        if (!nameAliases(cfg.phrase, cfg.aliases).some((n) => heard.includes(n))) {
          console.log(`[wake] enricher fallback SKIPPED, no name (conf ${e.conf.toFixed(2)}): ${e.directive || e.transcript}`);
          return;
        }
        const s2 = conversableAgentFor(e.botId);
        if (!s2) return; // no agent / listener-only bot — fallback wake has no mouth
        if (s2.conversation().mode !== 'idle') return; // already engaged
        console.log(`[wake] audio-enricher fallback FIRED (conf ${e.conf.toFixed(2)}): ${e.directive || e.transcript}`);
        s2.wake(cfg.prompt);
        // stamp the enricher record that triggered this wake so its row shows 🤖 woke-the-robot.
        markEnrichWoke(e.botId, e.transcript);
      });

      getGateApi()?.onRaise((t) => {
        // dedup same-kind raises via t.key (e.g. 'arrival:guru'); recording guard inside.
        raiseSelfThought(t.botId, t.text, { key: t.key, ttlMs: 30_000, via: `gate:${t.key}` });
      });

      // ADDRESSED TRANSCRIPT → TURN (A1.2, always-on-mic shift). The server STT
      // hears EVERY utterance; a bot tap marks intent ("talking TO me"). Per bot
      // we hold an addressed latch (tapped by the `addressed` agent frame below);
      // when a final utterance qualifies (overlaps/follows the tap), it becomes a
      // user turn-request. The latch clears at sentence-end (one tap → one turn).
      // Overheard (un-tapped) speech is ignored here — only the attention gate may
      // act on it (A1.5). See addressed.ts for the pure correlation + tests.
      // BUSY QUEUE: addressed utterances that arrive while the bot is mid-turn
      // (THINKING/SPEAKING) are NOT auto-superseded (that let ambient speech abort the
      // bot's own reply — see the guard below). Instead we ACCUMULATE every utterance
      // heard during the reply and run them TOGETHER as one combined turn when the
      // bot's speech lane SETTLES (the session's onSettled hook — fires for EVERY
      // turn kind, including wake/task/self; the old per-branch `.then(drain)` missed
      // all but one and its re-entry design could never answer anything — the
      // busy-queue black hole, docs/findings/2026-07-13-busy-queue-black-hole.md).
      // Contract (WI-1): every queued utterance either runs at the next settle or is
      // traced `skip:stale` — zero silent outcomes. Staleness is judged PER ITEM
      // (its own endedAt), so an old ghost can't poison a fresh follow-up.
      type AddressedFinal = HeardUtterance;
      const busyQueue = new BusyQueue();
      const BUSY_QUEUE_MAX_AGE_MS = 20_000; // per-ITEM age cap at drain time
      const MERGE_MAX = 2; // merge-supersedes per turn; overflow queues (Addendum 10)
      // drain-side trace: same ring as the addressed decisions, so a queued
      // utterance's TERMINAL outcome (drain:ran / skip:stale) is always visible.
      const pushAddrTrace = (u: AddressedFinal, decision: string, mode: string) => {
        addrTrace.push({ at: Date.now(), bot: u.botId, text: u.text, tier: u.confTier ?? '?',
          avgLogprob: u.avgLogprob, noSpeechProb: u.noSpeechProb, compressionRatio: u.compressionRatio,
          decision, mode, startedAt: u.startedAt, endedAt: u.endedAt });
        if (addrTrace.length > 50) addrTrace.shift();
        // DURABLE twin of the in-memory ring: every brain verdict also lands on the
        // conversation timeline (conv_events) — the ring is cap-50 and dies with the
        // process; the timeline is what incident reconstruction reads.
        recordConvEvent({
          botId: u.botId, lane: 'brain', type: 'addr', verdict: decision, text: u.text,
          utteranceId: u.utteranceId, audioStartAt: u.startedAt, audioEndAt: u.endedAt,
          sttFinalAt: u.sttFinalAt, detail: { mode, tier: u.confTier ?? '?' },
        });
      };
      // ── BARGE-IN v2: DUCK → CONFIRM → STOP (2026-07-30, replaces the "polite
      // pause" hold machine — five outcomes, two timers, a cooldown and a
      // words-heard split, all of it scaffolding for a pause that could be wrong).
      // The redesign makes the wrong case CHEAP instead of managed:
      //
      //   onset (~240ms voice)  → DUCK the reply's volume (a taper, not a pause —
      //                           playback keeps moving under it)
      //   sustained (~700ms of  → confirmed real interruption → CUT the reply
      //     cumulative loud       outright + open listening; the final then runs
      //     audio, vad-endpoint    as a normal turn against a history that says
      //     SUSTAIN_MS)            exactly how much of the reply was spoken
      //   neither               → the release timer fades the volume back up.
      //                           A cough now costs a 1.5s volume dip — nothing
      //                           to resolve, so no cooldown, no yield, no
      //                           timeout split. Noise can no longer stop a
      //                           reply because nothing stops on noise.
      //
      // Stop-intent stays as the CHEAP gate on the final (classifyStopIntent);
      // an under-floor "stop" (<STT_MIN_CONFIDENCE) is withheld upstream and the
      // sustain path stops the reply anyway — accepted 2026-07-30.
      // Kill-switch: brainBargeHold=false (name kept — console/config churn is
      // not worth it; code names lag domain names on purpose).
      const ducked = new Map<string, { at: number; release: NodeJS.Timeout }>();
      const DUCK_RELEASE_MS = Number(process.env.BARGE_DUCK_RELEASE_MS ?? 1_500);
      // Confirm recency for classifyStopIntent's relaxed matching: the final that
      // CAUSED a confirm lands seconds after it (endpoint + STT lag), so "during a
      // barge" must outlive the duck entry itself.
      const lastBargeConfirmAt = new Map<string, number>();
      const unduck = (bot: string, why: string) => {
        const d = ducked.get(bot);
        if (!d) return;
        clearTimeout(d.release);
        ducked.delete(bot);
        session(bot).ttsDuck(false);
        pushAddrTrace({ botId: bot, text: `(ducked ${Date.now() - d.at}ms)`, startedAt: d.at, endedAt: Date.now() },
          `barge:duck-release:${why}`, session(bot).conversation().mode);
      };
      // The drain: called from the session's onSettled (lane quiet, any turn kind).
      // Runs the survivors DIRECTLY via handleTurnRequest — never back through
      // onAddressedFinal: the addressed/grace window check would reject a by-now-
      // seconds-old batch (Addendum 2's second kill mechanism) and mis-stamp it
      // as overheard.
      drainBusy = (bot) => {
        const items = busyQueue.take(bot);
        if (items.length === 0) return;
        const s = session(bot);
        const mode = s.conversation().mode;
        // RECORDING re-check (code review): the skip:recording gate only ran at
        // ENQUEUE time — a capture that started while the reply played must not
        // get a spoken drained turn. Drop WITH trace (recording wants silence,
        // not a deferred answer).
        if (isRecording(bot)) {
          for (const u of items) pushAddrTrace(u, 'skip:recording', mode);
          return;
        }
        // HOLD: 'listening' = the user is mid-exchange (e.g. tap-interrupt — their
        // next utterance wins; the queue joins the turn after); an active turn
        // (thinking/speaking or turnActive) = draining now would supersede it.
        // Items go back intact and re-evaluate at the next settle — where the
        // per-item staleness below still bounds their lifetime, WITH a trace.
        if (s.turnActive || mode !== 'idle' && mode !== 'followup') {
          busyQueue.putBack(bot, items);
          return;
        }
        const { fresh, stale } = splitByAge(items, Date.now(), BUSY_QUEUE_MAX_AGE_MS);
        for (const u of stale) pushAddrTrace(u, 'skip:stale', mode);
        if (fresh.length === 0) return;
        for (const u of fresh) {
          pushAddrTrace(u, 'drain:ran', mode);
          // queued speech that runs WAS addressed — stamp it for the recall record.
          markSpeechAddressed(bot, u.endedAt, true, 'drain:ran');
        }
        const newest = fresh[fresh.length - 1]!;
        void s.handleTurnRequest({
          turnId: `addr-${randomUUID()}`,
          // via 'busy-drain': heard DURING the reply, not deliberately addressed
          // — same possibly-overheard framing as the followup window.
          trigger: { kind: 'user', text: fresh.map((u) => u.text).join(' '), via: 'busy-drain', utteranceId: newest.utteranceId,
            ...triggerTiming(newest) }, // in order, nothing lost
          stationOriginated: true,
          stt: { confTier: newest.confTier, avgLogprob: newest.avgLogprob,
            noSpeechProb: newest.noSpeechProb, compressionRatio: newest.compressionRatio,
            voice: newest.voice },
        }).catch((err) => console.error(`[brain] ${bot}: drained busy-queue turn crashed`, err));
      };
      // A finalized utterance → ask the bot's conversation state if it's ADDRESSED
      // (an open listening/followup window); if so, run it as a turn. The addressed
      // decision now lives in the session's ConversationState (single owner) — no
      // separate latch Map. Overheard utterances are ignored here (still transcribed
      // upstream; the attention gate may act on them later).
      const onAddressedFinal = (t: AddressedFinal) => {
        // DIAG (kept, disabled): confirms a transcript reached the brain. Re-enable
        // if "STT shown but no turn" recurs.
        // DIAG (kept, disabled): confirms a transcript reached the brain. Re-enable
        // if "STT shown but no turn" recurs.
        // console.log(`[brain] onAddressedFinal RECEIVED: bot=${t.botId} text="${t.text.slice(0,40)}" started=${t.startedAt} ended=${t.endedAt}`);
        // snapshot the conversation state BEFORE any decision consumes the window.
        const preLastWin = session(t.botId).convLastWindowUntil(); // BEFORE snapshot prunes
        const pre = session(t.botId).conversation();
        const trace = (decision: string, extra?: Record<string, unknown>) => {
          addrTrace.push({ at: Date.now(), bot: t.botId, text: t.text, tier: t.confTier ?? '?',
            avgLogprob: t.avgLogprob, noSpeechProb: t.noSpeechProb, compressionRatio: t.compressionRatio,
            decision, mode: pre.mode, windowUntil: pre.windowUntil, msToExpiry: pre.msToExpiry,
            lastWindowUntil: preLastWin, startedAt: t.startedAt, endedAt: t.endedAt, ...extra });
          if (addrTrace.length > 50) addrTrace.shift();
          // durable twin on the conversation timeline (see pushAddrTrace).
          recordConvEvent({
            botId: t.botId, lane: 'brain', type: 'addr', verdict: decision, text: t.text,
            utteranceId: t.utteranceId, audioStartAt: t.startedAt, audioEndAt: t.endedAt,
            sttFinalAt: t.sttFinalAt,
            detail: { mode: pre.mode, tier: t.confTier ?? '?', msToExpiry: pre.msToExpiry, ...extra },
          });
          // A live duck resolves on this bot's next final: the utterance ended
          // below the sustain bar (or the confirm would have cut the reply
          // already), so whatever the decision, the reply's volume comes back.
          // Cancelling decisions (stop/dismiss/supersede) kill the audio via
          // their own `cancelled` frame — the unduck under them is a no-op-safe
          // reset, not a resume.
          if (ducked.has(t.botId)) unduck(t.botId, decision);
          // STAMP the addressed decision onto the speech snapshot (docs/TODO.md §3.0), so the
          // summarizer / fact-extraction / ego can tell "said to the bot" from room chatter.
          // ran-a-turn / wake ⇒ addressed; explicitly not-addressed ⇒ overheard. Ambiguous skips
          // (garbage/no-words/recording/busy-queue) are left unstamped — not a clean signal.
          if (decision === 'RAN-TURN' || decision === 'wake' || decision === 'wake+command'
              || decision === 'stop:cancel') {
            markSpeechAddressed(t.botId, t.endedAt, true, decision);
          } else if (decision === 'skip:not-addressed') {
            markSpeechAddressed(t.botId, t.endedAt, false, decision);
          } else {
            // Ambiguous for the addressed bit (barge/queue/merge/garbage) — but the
            // Studio row still shows WHAT the conversation did with the utterance.
            markSpeechAddressed(t.botId, t.endedAt, undefined, decision);
          }
        };
        // RECORDING MODE: while this bot is being recorded for the capture harness,
        // the bot must NOT respond (we want clean ambient perception). The mic/cam
        // keep capturing + transcribing upstream; we just don't turn it into a reply.
        if (isRecording(t.botId)) { trace('skip:recording'); return; }
        // QUIET MODE (🤐): a quiet bot does NOT reply — skip the turn WHOLE (no
        // LLM call, no wake ack), before wake/stop/merge. The mic/cam keep
        // capturing + transcribing upstream (snapshots still land, tagged); we
        // just don't turn any of it into a reply. Placed above wake so a wake
        // phrase can't crack quiet either — the UI toggle / timed expiry / a
        // fresh keep_quiet is the only way in and out.
        if (session(t.botId).isQuiet()) { trace('skip:quiet'); return; }
        // AGENT LAYER IS BOT CONFIG (terminology.md, Bot pipeline layers):
        // a bot may have NO agent at all — the lookup says so, nothing else to
        // decide. Senses/enrichment keep flowing upstream regardless.
        if (agentFor(t.botId) == null) { trace('no-agent'); return; }
        // LISTENER-ONLY bots (single-brain refactor): a bot with NO declared
        // voice surface (e.g. the rover — camera+mic, no speaker) does not run
        // conversation turns off its mic. Its speech still lands in records/
        // grounding upstream; it just never answers into the void — which also
        // stops duplicate turns when two bots' mics hear the SAME utterance.
        // Escape hatch: set BRAIN_MUTE_BOTS_CONVERSE=1 to let voiceless bots
        // converse anyway (e.g. testing tools on a speakerless rig).
        if (!w.directory.resolveFunction(t.botId, 'voice')
            && process.env.BRAIN_MUTE_BOTS_CONVERSE !== '1') {
          trace('skip:no-voice-surface');
          return;
        }
        // WAKE (conductor's `wakeUp` behaviour): when the bot is NOT in a listening window
        // and this utterance matches the wake phrase, WAKE — open listening + speak the prompt
        // — and consume the utterance (it was just "hey orbit", not a turn). Governed by the
        // conductor via setWakeConfig (enabled/phrase/prompt); off by default until armed.
        if (wakeCfg.get(t.botId)?.enabled && !session(t.botId).isListening()) {
          const w = wakeCfg.get(t.botId)!;
          if (matchesWake(t.text, w.phrase, w.aliases)) {
            // WAKE + COMMAND in one breath ("hey orbit, look to your right"): strip the wake
            // phrase and run the REMAINDER as a real addressed turn — no "did you call me?"
            // deflection (which would drop the command). Bare wake ("hey orbit") → command is
            // empty → fall through to wake()'s ack + open-window. Reuse the <2-alphanumerics
            // content check so a trailing "!" / "orbit?" doesn't count as a command.
            const command = stripWake(t.text, w.phrase, w.aliases);
            if (command.replace(/[^a-z0-9]/gi, '').length >= 2) {
              console.log(`[wake] ${t.botId} FIRED-WITH-COMMAND on "${t.text}" → turn "${command}" (phrase="${w.phrase}", tier=${t.confTier ?? '?'})`);
              trace('wake+command');
              session(t.botId).tapOpen('wake'); // open the listening window (adopt), same as wake()
              void session(t.botId).handleTurnRequest({
                turnId: `addr-${randomUUID()}`,
                trigger: { kind: 'user', text: command, via: 'wake+command', utteranceId: t.utteranceId,
                  ...triggerTiming(t) },
                stationOriginated: true,
                stt: { confTier: t.confTier, avgLogprob: t.avgLogprob, noSpeechProb: t.noSpeechProb,
                  compressionRatio: t.compressionRatio, voice: t.voice, who: t.who },
              }).catch((err) => console.error(`[brain] ${t.botId}: wake+command turn crashed`, err));
              return;
            }
            console.log(`[wake] ${t.botId} FIRED on "${t.text}" (phrase="${w.phrase}", tier=${t.confTier ?? '?'})`);
            trace('wake');
            session(t.botId).wake(w.prompt);
            return;
          }
          // INSTRUMENT near-misses: an idle utterance whose first few words CONTAIN an accepted
          // name/soundalike (or the bare name anywhere) but didn't wake — so renderings we don't
          // yet accept, or that landed buried mid-sentence, are visible (observe, don't theorize).
          const lc = t.text.toLowerCase();
          const near = nameAliases(w.phrase, w.aliases).find((n) => lc.includes(n));
          if (near) {
            console.log(`[wake] ${t.botId} near-miss (no wake, saw "${near}") on "${t.text}" (phrase="${w.phrase}", tier=${t.confTier ?? '?'})`);
          }
        }
        // GARBAGE STT: a far-field-mush / repetition-loop transcript must not become a
        // confident agent turn (we'd reply to words that were never said). The snapshot
        // is still kept (tagged) upstream; we just don't act on it. Shaky still runs —
        // a quiet "yes"/"ok" you addressed should work.
        if (t.confTier === 'garbage') { trace('skip:garbage'); return; }
        // CONTENT-FREE backstop: a transcript with no real words ("!", ".", "?!") must
        // never run a turn even if it slips the upstream filter (observed: a lone "!"
        // → the bot replied). <2 alphanumerics = no words.
        if (t.text.replace(/[^a-z0-9]/gi, '').length < 2) { trace('skip:no-words'); return; }
        // REFLEX VOICE-STOP / DISMISSAL (WI-2 + Addendum 5.1): a bare "stop" /
        // "never mind" / "shut up" / "I'm not talking to you" heard in ANY
        // engaged mode stands the bot DOWN: aborts the active turn (the only
        // voice path that can stop a move), closes every window — NO listening
        // window (dismissed ≠ tap-interrupt: leave me alone), clears the busy
        // queue (traced skip:dismissed so nothing drains after), → idle.
        // Re-engage via tap/palm/wake. Deliberately narrow (stop-intent.ts):
        // content sentences are handled normally. Kill-switch: brainVoiceStop=false.
        if (pre.mode !== 'idle' && w.config('brainVoiceStop') !== false) {
          // duringBarge: a duck is live or a confirm just fired → the user
          // demonstrably interrupted, so classifyStopIntent relaxes (trailing
          // "…stop" with leading STT garbage from the bot's own TTS tail still
          // dismisses — RCA barge-stop-continues).
          const duringBarge = ducked.has(t.botId)
            || Date.now() - (lastBargeConfirmAt.get(t.botId) ?? 0) < 5_000;
          const stop = classifyStopIntent(t.text, duringBarge);
          if (stop === 'dismiss') {
            trace('stop:dismiss');
            for (const u of busyQueue.take(t.botId)) pushAddrTrace(u, 'skip:dismissed', pre.mode);
            session(t.botId).dismiss();
            return;
          }
          // PAUSE ("wait" / "hold on"): shut up and LISTEN — abort the reply and
          // open a listening window (the spoken tap-interrupt); the busy queue is
          // KEPT (they're mid-exchange; it drains at the next settle).
          if (stop === 'pause') {
            trace('stop:pause');
            session(t.botId).tapOpen('voice-pause');
            return;
          }
        }
        // BUSY QUEUE: don't let a heard utterance auto-start a turn while the bot is
        // already mid-turn (THINKING/SPEAKING). handleTurnRequest has supersede
        // semantics — a new addressed turn ABORTS the active reply and runs the new one.
        // That's the right behaviour for a deliberate barge-in (a TAP, which routes
        // through tap()/tapWouldInterrupt and explicitly cancels), but NOT for ambient
        // speech: observed live (docs trace) the bot interrupted its OWN reply with
        // stray room audio — "look around" then "I don't know" each superseded the last,
        // and a bare "And" ran a turn. So we ACCUMULATE everything heard during the reply
        // and run it as one combined turn when the reply finishes (below). A tap can still
        // interrupt. Use the PRE snapshot (mode before utteranceAddressed() consumes it).
        // MERGE-SUPERSEDE (Addendum 10): speech heard while THINKING — nothing
        // audible yet — cancels the in-flight call and re-asks with the addition
        // folded in. One merged answer instead of "wrong answer, then the
        // correction as a follow-up"; a REPEATED question dedupes to one reply.
        // Guards: user-triggered turns only (speech never merges into a task/
        // self trigger); MERGE_MAX bounds the abort-restart loop under
        // continuous room chatter (overflow queues as before, where the
        // overheard framing judges it). The model itself judges relevance —
        // the folded note says ignore it if it's unrelated room talk. During
        // SPEAKING the reply is audible: queue (never abort the bot's own
        // speech on heard content — stop/wait/tap are the aborts).
        // ADDRESSED-GATE the merge-supersede: only speech ADDRESSED to the bot (a
        // listening/followup window open) may abort the in-flight turn. Overheard ROOM
        // chatter while thinking must NOT kill a running turn/tool — that's what let two
        // people talking near the bot repeatedly abort a visual_search ("interrupted —
        // looked at 4 of 18 poses"). Stop-intent ("wait"/"stop") already aborted above;
        // everything else unaddressed falls through to the busy queue and the running turn
        // finishes. (docs: speech-addressed-vs-overheard; user 2026-07-21.)
        // NOTE: utteranceAddressed() MUTATES (consumes the window → mode 'thinking') on a
        // true result, so it must be called EXACTLY ONCE per final. Only the thinking
        // branch (which returns) calls it here; the idle/listening path at the bottom is
        // reached only when pre.mode is NOT thinking/speaking, and calls it there.
        if (pre.mode === 'thinking' && w.config('brainThinkingMerge') !== false
            && session(t.botId).utteranceAddressed(t.endedAt, Date.now(), t.startedAt)) {
          const info = session(t.botId).activeTurn;
          if (info && info.kind === 'user' && info.merges < MERGE_MAX) {
            trace('merge:supersede');
            session(t.botId).notifyHeardDuringTurn('merge'); // flash the heard cue
            void session(t.botId).handleTurnRequest({
              turnId: `addr-${randomUUID()}`,
              trigger: {
                kind: 'user',
                text: `${info.text}\n[While you were thinking, they also said: "${t.text}" — if it belongs to the request (a correction, addition, or a repeat of it), fold it in and answer ONCE; if it is unrelated room talk, ignore it.]`,
                via: 'merge',
                utteranceId: t.utteranceId,
                ...triggerTiming(t),
              },
              stationOriginated: true,
              merges: info.merges + 1,
              stt: { confTier: t.confTier, avgLogprob: t.avgLogprob,
                noSpeechProb: t.noSpeechProb, compressionRatio: t.compressionRatio,
                voice: t.voice, who: t.who },
            }).catch((err) => console.error(`[brain] ${t.botId}: merged turn crashed`, err));
            return;
          }
        }
        if (pre.mode === 'thinking' || pre.mode === 'speaking') {
          // SELF-ECHO REJECT (2026-07-23, docs/rca/2026-07-23-self-echo-loop.md):
          // audio captured while the bot's OWN TTS is playing is, in this room's
          // measurements, overwhelmingly AEC residue that parakeet fabricated words
          // from ("And even if it's mine, I end up" — 8 words, 1.2s voiced, DURING
          // the reply). Queuing those ran them as turns at settle, which fed the
          // bot its own voice and drove two self-conversation loops.
          //
          // STOP WORDS ARE UNAFFECTED: classifyStopIntent runs ABOVE this branch,
          // so "stop"/"wait"/"hold on" still abort the reply. What this removes is
          // CONTENT barge-in (talk over the bot, get answered afterwards) while
          // SPEAKING — deliberately, because it cannot be told from residue.
          // During THINKING nothing is playing, so there is no echo to reject.
          if (pre.mode === 'speaking' && w.config('brainEchoReject') !== false) {
            trace('skip:self-echo');
            return;
          }
          busyQueue.add(t);
          session(t.botId).notifyHeardDuringTurn('queued'); // flash the heard cue
          trace('queue:busy');
          return;
        }
        if (!session(t.botId).utteranceAddressed(t.endedAt, Date.now(), t.startedAt)) {
          // Attach the REJECT verdict too — "why did it NOT respond" must explain
          // itself exactly like RAN-TURN does (rule + which window existed last +
          // when it closed), or the ✕ row on the timeline is a dead end.
          const rej = session(t.botId).lastAdmit();
          trace('skip:not-addressed', rej ? {
            admitRule: rej.rule, windowOpenedBy: rej.openedBy, windowOpenedAt: rej.openedAt,
            lastWindowUntil: preLastWin,
          } : {});
          return;
        }
        // The admit verdict: WHICH window/rule let this utterance in. Rides the
        // trigger into observability so an admitted turn always explains itself
        // (seen 2026-07-22: a turn ran at mode=idle with no provenance at all —
        // the grace path was invisible; a video chained 5 turns before anyone
        // could tell why).
        const admit = session(t.botId).lastAdmit();
        // via names the ADMITTING window. 'followup-window' (auto re-listen —
        // NOT a deliberate signal) keeps its special meaning: the brain frames
        // those as possibly-overheard and may stay silent, which mechanically
        // ends the followup chain (no reply → no window). Deliberate openers
        // (tap/palm/wake → src 'tap', face-arrival → 'face') name themselves.
        // NOTE this keys on the admitting WINDOW (admit.windowSrc), not pre.mode
        // as before — so a followup-window utterance admitted via the GRACE path
        // (pre.mode already idle) is now correctly framed possibly-overheard too.
        // via names the ADMITTING window by WHO OPENED IT. openedBy is the truth
        // (ConversationState stamps it); 'tap-window' is the fallback for a real
        // tap. NB the palm-prefix test must stay LAST of the openedBy checks —
        // before 2026-07-23 tapOpen hardcoded 'palm-*' for every caller, so a
        // barge-yield/wake/voice-pause window claimed a palm that never happened
        // (turn-fe004678). Those callers now stamp themselves.
        const openedBy = admit?.openedBy ?? '';
        const via = admit?.windowSrc === 'followup' ? 'followup-window'
          : admit?.windowSrc === 'face' ? 'face-window'
          : openedBy === 'barge-yield' ? 'barge-yield'
          : openedBy === 'voice-pause' ? 'voice-pause'
          : openedBy === 'wake' ? 'wake-window'
          : openedBy.startsWith('palm') ? 'palm-window'
          : 'tap-window';
        trace('RAN-TURN', { via, admitRule: admit?.rule, windowOpenedBy: admit?.openedBy });
        void session(t.botId).handleTurnRequest({
          turnId: `addr-${randomUUID()}`,
          trigger: { kind: 'user', text: t.text, via, utteranceId: t.utteranceId,
            ...triggerTiming(t),
            ...(admit ? { window: admit } : {}) },
          stationOriginated: true, // A1.2: the phone must ADOPT this (it didn't start it)
          // STT confidence → observability turn trace (why this heard utterance ran).
          stt: { confTier: t.confTier, avgLogprob: t.avgLogprob, noSpeechProb: t.noSpeechProb,
            compressionRatio: t.compressionRatio, voice: t.voice, who: t.who },
        }).catch((err) => console.error(`[brain] ${t.botId}: addressed turn crashed`, err));
        // (busy-queue drain: no longer here — the session's onSettled hook drains
        // for EVERY turn kind when the speech lane goes quiet; see drainBusy above.)
      };
      // Debug self-test: tap (open the window) then feed a final utterance → a turn
      // always fires. Drives the REAL addressed→turn→adopt path with NO live mic.
      injectAddressed = (bot, text, source) => {
        session(bot).tap();
        // utteranceId prefix names WHERE the injected utterance came from —
        // injected utterances have NO audio/perception row, and an unmarked one
        // reads as a mystery on the timeline ("who said this?" — user,
        // 2026-07-23). 'agent-console:' = typed in the console's Agents Talk
        // panel; 'debug:' = the raw debug REST API.
        onAddressedFinal({ botId: bot, text, startedAt: Date.now(), endedAt: Date.now(),
          utteranceId: `${source ?? 'debug'}:${Date.now()}` });
      };
      // No tap: exactly what a live mic final looks like to the brain.
      injectHeard = (t) => { onAddressedFinal({ utteranceId: `debug:${Date.now()}`, ...t }); };
      getTranscriptApi()?.onFinal((t) => { onAddressedFinal(t); });
      // LIVE INTERIMS (caption UI): the gate — produce interims ONLY while the bot is
      // in a listening/followup turn (bounds GPU cost to active turns, not ambient
      // speech). The handler forwards each partial as a directed caption frame. Both
      // are cosmetic: interims never start or alter a turn (that's onAddressedFinal).
      getTranscriptApi()?.setListeningResolver((bot) => session(bot).isListening());
      getTranscriptApi()?.onInterim((t) => { session(t.botId).sendInterim(t.text, t.seq); });
      // SPEECH ONSET → the barge-in DUCK (see the barge v2 block above).
      // SELF-MOTION MUTE: the bot's own servos are loud enough (structure-borne
      // into the mic) to read as a voice onset — with Fix 5 gesturing mid-story,
      // every mood beat paused the reply it was choreographing. The station
      // ISSUES the moves, so no acoustic cleverness: while the body moved
      // recently (any mover — gesture, brain move, faceFollow, console; every
      // step send stamps lastMotionAt), ignore onsets. Window = longest gesture
      // step (1100ms) + settle + the VAD's ~240ms onset lag. A real barge during
      // a gesture loses only the pause — the STT final + stop-intent still work.
      const BARGE_MOTION_MUTE_MS = 1_800;
      getTranscriptApi()?.onSpeechStart(({ botId }) => {
        if (w.config('brainBargeHold') === false) return; // kill-switch (name predates the duck)
        if (ducked.has(botId)) return;
        if (session(botId).conversation().mode !== 'speaking') return; // nothing audible to duck
        // NO self-motion gate here (moved to the CONFIRM, 2026-07-31): with the
        // bot gesturing through its replies, the 1.8s mute blanked the whole
        // reflex for much of every animated reply — measured over a day of live
        // use: 11 of 28 in-reply onsets ate barge:skip:self-motion, and ~5 of
        // those had a real user utterance behind them (the "sometimes it just
        // doesn't kick in" complaint). A false DUCK costs a 1.5s volume dip, so
        // it no longer needs the protection; the CUT still does — servo noise
        // measurably reaches the sustain bar (4 of 6 servo onsets hit 720ms+).
        session(botId).ttsDuck(true);
        // The release timer is a FADE-BACK, not a decision: if the confirm never
        // comes, the dip simply ends. No cooldown — a re-onset just dips again,
        // which is the correct behaviour in a noisy room (fragments were a
        // pause-machine problem; a volume dip doesn't fragment anything).
        const release = setTimeout(() => unduck(botId, 'timeout'), DUCK_RELEASE_MS);
        ducked.set(botId, { at: Date.now(), release });
        pushAddrTrace({ botId, text: '(speech onset during reply)', startedAt: Date.now(), endedAt: Date.now() },
          'barge:duck', 'speaking');
      });
      // BARGE CONFIRM: sustained loud voice inside one utterance — a real
      // interruption. Cut the reply outright (no waiting for the final): the
      // session records how much was actually spoken and opens listening; the
      // final then runs as a normal turn against an honest history. The LLM
      // handles "stop" content itself if stop-intent's cheap gate misses it.
      getTranscriptApi()?.onSpeechSustained(({ botId, loudMs }) => {
        const d = ducked.get(botId);
        if (!d) return; // never confirmed what never ducked (mode gate / no onset)
        // SELF-MOTION gate — HERE, not at the duck: the cut is the expensive
        // mistake, and servo noise measurably reaches this bar. Leave the duck
        // in place (the release timer will fade it back); a real barge that
        // rides through a gesture still gets its dip + the normal final path.
        if (w.motion.recentlyMoved(botId, BARGE_MOTION_MUTE_MS)) {
          pushAddrTrace({ botId, text: `(sustained voice ${loudMs}ms during reply)`,
            startedAt: d.at, endedAt: Date.now() }, 'barge:skip:self-motion', 'speaking');
          return;
        }
        clearTimeout(d.release);
        ducked.delete(botId);
        if (session(botId).conversation().mode !== 'speaking') {
          session(botId).ttsDuck(false); // reply ended under the duck — just restore
          return;
        }
        lastBargeConfirmAt.set(botId, Date.now());
        pushAddrTrace({ botId, text: `(sustained voice ${loudMs}ms during reply)`,
          startedAt: d.at, endedAt: Date.now() }, 'barge:confirmed', 'speaking');
        session(botId).bargeStop();
      });

      bus.on('agent', (msg) => {
        if (msg.source === 'station') return;
        const bot = botOf(msg.source);
        if (!bot) {
          bus.publish({
            topic: 'agent', kind: 'error',
            payload: { message: 'agent frames need a bot identity (hello.bot)' },
            source: 'station', to: msg.source,
          });
          return;
        }
        const p = msg.payload as Record<string, unknown> | null;
        switch (msg.kind) {
          case 'hello':
            // A (re)connecting phone → reconcile conversation state to idle (clears
            // anything a frame lost across a disconnect would have wedged), then
            // re-send the current mode so the phone (a pure renderer with no state
            // of its own) shows the right thing immediately.
            session(bot).notePhoneConnected();
            session(bot).resendConversation();
            // The deterministic half of the resync handshake: the peer-joined
            // push below can RACE the peer's subscribe frame (both arrive
            // back-to-back; the directed reply fans out before the topic
            // registration lands) — so the phone also says hello on the agent
            // topic AFTER subscribing, and this reply can't miss.
            bus.publish({
              topic: 'agent', kind: 'brain-status',
              payload: { ready: true, activeTurnId: null, sessionId: store.openSession(bot)?.sessionId ?? null },
              source: 'station', to: msg.source,
            });
            pushTaskDigest(bot); // seed the app's running-tasks view on connect
            break;
          case 'transcript':
            if (p?.isFinal !== true) session(bot).preWarm();
            break;
          case 'client-evt': {
            // Phone-side instrumentation (RemoteBrain.clientEvt): tts-pause/resume,
            // face-state flips, speak edges, state heals… Lossy by design. Lands on
            // the conversation timeline with BOTH clocks: deviceTs (the phone's) and
            // ts (station arrival) — their difference ≈ skew + transit, enough to
            // align phone events against station events per incident.
            const { event, deviceTs, ...detail } = (p ?? {}) as { event?: string; deviceTs?: number } & Record<string, unknown>;
            // TTS PLAYBACK PROGRESS (barge v2): the phone reports each sentence
            // whose audio FINISHED playing (turnId+seq echo the speak frame). The
            // session tracks it so a barge-cut reply's history says exactly what
            // was spoken — not what the LLM wrote. Also lands as a conv event below.
            if (event === 'tts-spoken' && typeof detail.seq === 'number') {
              session(bot).noteTtsSpoken(String(detail.turnId ?? ''), detail.seq);
            }
            if (typeof event === 'string') {
              recordConvEvent({
                botId: bot, lane: 'phone', type: `phone:${event}`,
                ...(typeof deviceTs === 'number' ? { deviceTs } : {}),
                ...(Object.keys(detail).length ? { detail } : {}),
              });
            }
            break;
          }
          case 'turn-request': {
            // Provenance backstop: a phone-originated turn (typed in the debug
            // console / DebugTestReceiver / legacy tap-to-talk) that carries no
            // via gets one, so NO turn ever reaches obs unexplained.
            const treq = p as unknown as TurnRequest;
            if (treq?.trigger && !treq.trigger.via) treq.trigger.via = 'phone:turn-request';
            const agent = agentFor(bot);
            if (!agent) { console.log(`[brain] ${bot}: turn-request dropped — no agent layer`); break; }
            void agent.handleTurnRequest(treq).catch((err) => {
              console.error(`[brain] ${bot}: turn crashed`, err);
            });
            break;
          }
          case 'addressed': {
            // A tap — TOGGLE the bot's addressed listening window (D1). Stamped
            // with the STATION clock so the utterance correlation (also station
            // clock) is skew-free. Tap on = open window; tap again = close it.
            // EXCEPT openOnly (the PALM gesture): address open-only, never toggle
            // off — a palm always means "listen to me". Fixes palm-during-speaking
            // racing speaking→followup and landing as tap-off → idle → dropped.
            if ((p as { openOnly?: boolean } | null)?.openOnly) session(bot).tapOpen('palm');
            else session(bot).tap();
            // TRANSPARENCY: the user is trying to talk. If the bot is in a known
            // broken condition (e.g. the STT sidecar is down so it's deaf), tell
            // it the real reason now so it can speak it — instead of silently
            // failing to hear (core/conditions.ts, generic ambient-error channel).
            const cond = botConditions.current(bot);
            if (cond) {
              bus.publish({
                topic: 'agent', kind: 'bot-error',
                payload: { code: cond.code, message: cond.message },
                source: 'station', toAddr: { bot, component: 'phone' },
              });
            }
            break;
          }
          case 'vad':
            // IGNORED (Addendum 8): the phone's Silero VAD no longer shapes the
            // listening window — its independent clock closed windows UNDER
            // in-flight utterances (the "listening but ignored" class). The
            // parakeet pipeline holds the window now (speechInFlight via
            // interims), so the transcriber can't be contradicted by a second
            // ear. Silero stays app-side as a UX sensor (face perk-up, screen
            // wake); current app builds still send these frames — dropped here.
            break;
          case 'face-arrival': {
            // a NEW face in view → low-priority listen (station decides; yields to
            // an active tap/followup).
            session(bot).faceArrival();
            // LONG-ABSENCE GREETING: if it's been a while since anyone was last in
            // front of this bot, proactively greet (a self-thought turn; the LLM
            // uses its perception grounding/identity to name them if known). Not on
            // every walk-up — only after a real gap. Coalesced so a flicker of
            // arrivals doesn't stack greetings.
            const nowMs = Date.now();
            const prev = lastFaceArrival.get(bot);
            lastFaceArrival.set(bot, nowMs);
            if (prev != null && nowMs - prev >= GREET_ABSENCE_MS) {
              // IDENTIFY FIRST, THEN GREET (live turn-f10772f5). The old prompt asked the
              // model to "greet them warmly BY NAME if you recognise them" while giving it
              // no verdict — so it named the person from durable beliefs + session history
              // (every prior message was Guru) in the SAME step as its recollect_face call.
              // The tool then answered "No one is in front of you right now" (a body crossing
              // the frame is not a frontal face), and the next step had to retract a greeting
              // it had already spoken: "Oh, wait! … My vision is still being a bit shifty" —
              // the bot apologising for a pipeline that worked correctly. Resolve the face on
              // the ARRIVAL frame first and state the verdict as a fact, so there is nothing
              // left to guess and no tool call needed to confirm it.
              void greetArrival(bot).catch((err) => {
                console.error(`[brain] ${bot}: greet-arrival failed`, err);
              });
            }
            break;
          }
          case 'face-left':
            // a face left → release ONLY a face listen window (never a tap/followup).
            session(bot).faceLeft();
            break;
          case 'turn-cancel':
            session(bot).cancel(typeof p?.turnId === 'string' ? p.turnId : undefined);
            break;
          case 'quiet': {
            // QUIET MODE (🤐) toggled from the BOT FACE (the big on-face button).
            // Same setter the UI toggle + keep_quiet tool use. on=true → quiet
            // (minutes → timed, else indefinite); on=false → OFF NOW (manual,
            // always wins over a timed/agent lock). The setter re-emits the quiet
            // frame so the face reflects it immediately.
            const on = p?.on === true;
            const mins = typeof p?.minutes === 'number' && p.minutes > 0 ? p.minutes : undefined;
            session(bot).setQuiet(on ? (mins != null ? Date.now() + mins * 60_000 : Infinity) : null);
            break;
          }
          case 'mood-active':
            // Fix 5: the phone applied a sentence's mood at playback start —
            // play the paired body gesture + trace it into the turn.
            session(bot).moodActive((p ?? {}) as { turnId?: unknown; seq?: unknown; expression?: unknown });
            break;
          case 'utterance-active':
            // Motion-speech timing: an ack:true sentence started PLAYING —
            // releases a move gated on its [move] anchor.
            session(bot).utteranceActive((p ?? {}) as { turnId?: unknown; seq?: unknown });
            break;
          case 'speech-status':
            session(bot).noteSpeech(p?.speaking === true, p?.keepalive === true);
            // A1.2 echo-gate: tell the STT processor to drop audio while our TTS
            // plays, so the station doesn't transcribe the bot's own voice.
            getTranscriptApi()?.setSpeaking(bot, p?.speaking === true);
            break;
          // 'tool-result' is consumed by the RpcBroker's own subscription
          default:
            break;
        }
      });

      // task processes publish on the `tasks` topic; route each frame to the
      // supervisor (scoped to the sender's bot via its hello, never the payload).
      bus.on('tasks', (msg) => {
        if (msg.source === 'station') return; // our own init/input/stop frames
        const bot = botOf(msg.source);
        if (!bot) return;
        const p = (msg.payload ?? {}) as Record<string, unknown>;
        const instanceId = typeof p.instanceId === 'string' ? p.instanceId : '';
        if (!instanceId) return;
        // capability requests are served by the broker (dispatch + reply); all other
        // frames (status/notify/finish/…) go to the supervisor.
        if (msg.kind === 'request') { void capBroker.handle(bot, instanceId, p); return; }
        supervisor.onFrame(bot, { instanceId, kind: msg.kind, payload: p });
      });

      // resync handshake + turn-abort on voice-component connectivity
      bus.on('station', (msg) => {
        if (msg.source !== 'station') return;
        const p = msg.payload as { id?: string; bot?: string; caps?: string[]; component?: string } | null;
        if (!p?.bot) return;
        if (msg.kind === 'peer-joined' && (p.caps ?? []).includes('voice')) {
          // PRESENCE session (§3.0): the phone (voice component) appearing IS the
          // session boundary — open/resume one now so self-initiated things (the
          // conductor's faceFollow task, future proactive turns) have a session to
          // attach to without waiting for the user to speak. Gated on the `voice`
          // cap so the ESP32 body / browser joining does NOT open a session.
          agentFor(p.bot)?.ensurePresenceSession();
          // best-effort (may race the peer's subscribe — the agent/hello
          // handler above is the guaranteed path)
          bus.publish({
            topic: 'agent', kind: 'brain-status',
            payload: { ready: true, activeTurnId: null },
            source: 'station', to: p.id,
          });
        }
        if (msg.kind === 'peer-left') {
          const s = sessions.get(p.bot);
          if (!s) return;
          // A TASK peer (component "task:<id>") leaving is NOT the bot going
          // offline — a reminder's own task process disconnecting must NOT cancel
          // the autonomous turn it just triggered (this silently killed every
          // reminder: TURNEND cancelled, empty reply). Only a real bot component
          // (phone/body) loss matters here.
          if (p.component?.startsWith('task:')) return;
          // any component loss aborts in-flight tool RPCs for safety; voice
          // loss kills the turn itself (the conversation has no mouth).
          rpc.rejectAllForBot(p.bot, 'bot component went offline');
          s.onBotOffline();
          // PHONE (face) offline → STAND DOWN: kill every running task on the bot except
          // bgTask ones (reminders survive so they still fire after you walk away). Without
          // this the body kept moving with the phone gone — a conductor task (idle-moods)
          // animating an empty room, since the body stayed online and nothing
          // tore the tasks down. Conductor tasks ALSO get force-off via reconcile's
          // phone-presence gate; this catches brain/user-launched ones too, immediately.
          if (p.component === 'phone') {
            const killed = supervisor.stopAllForBot(p.bot);
            if (killed.length) console.log(`[brain] ${p.bot}: phone offline → stopped ${killed.length} task(s): ${killed.join(', ')}`);
          }
        }
      });

      const sweep = setInterval(() => {
        for (const s of sessions.values()) s.maybeIdleClose();
      }, IDLE_SWEEP_MS);
      sweep.unref?.();

      // FAILPROOF task-digest: re-push the running-tasks view to every live bot on
      // a short cadence, so the app HUD self-corrects if any single push was missed
      // (a task that started/stopped without a signal, a dropped frame, etc.). Cheap
      // (a small directed frame per active bot; skipped when nothing's running and
      // nothing changed is not worth tracking — just send it).
      const digestSweep = setInterval(() => {
        for (const bot of sessions.keys()) pushTaskDigest(bot);
      }, DIGEST_SWEEP_MS);
      digestSweep.unref?.();
    },

    async route(ctx: RouteContext) {
      const { req, res, subPath } = ctx;
      if (req.method === 'GET' && subPath === '/bots') {
        const lanes = [...sessions.values()].map((s) => ({
          bot: s.bot, sessionId: s.sessionId ?? null,
          turnActive: s.turnActive, lastTurnEndedAt: s.lastTurnEndedAt,
          state: s.state(), // 2c: attention state (idle/listening/speaking/thinking)
          inflightToolCalls: rpc.inflight(s.bot),
          // The Bot's agent posture (v2 pipeline layers). Two distinct facts:
          //  • agentEnabled — the agent layer exists at all (agentFor ≠ null;
          //    BRAIN_AGENT_<BOT>=off removes it).
          //  • converses — it actually answers spoken input (needs a voice
          //    surface; a listener-only Bot like the rover has an agent for
          //    tasks/injected turns but never wakes on its mic).
          agentEnabled: agentFor(s.bot) != null,
          converses: agentFor(s.bot) != null && w.directory.resolveFunction(s.bot, 'voice') != null,
          // one-word posture for the console: 'conversational' | 'listener-only' | 'no-agent'.
          posture: agentFor(s.bot) == null ? 'no-agent'
            : w.directory.resolveFunction(s.bot, 'voice') != null ? 'conversational'
            : 'listener-only',
        }));
        json(res, 200, lanes);
        return true;
      }
      // which API key the brain will use for the current model (name + set/unset
      // + the paid fallback) — surfaced in the console so the active key is
      // never a mystery.
      if (req.method === 'GET' && subPath === '/keystatus') {
        const model = typeof w.config('brainModel') === 'string' ? (w.config('brainModel') as string) : '';
        json(res, 200, keyStatusFor(model, w.config('brainAlwaysPaid') === true));
        return true;
      }
      // the bot's full brain CONTEXT in one call: effective config, key status,
      // live composition, memory (latest summary), skills, and the system
      // prompt the brain would actually send right now. Powers the Brain view's
      // "bot console" — everything about THIS bot's brain in context.
      const pm = subPath.match(/^\/([^/]+)\/profile$/);
      if (pm && req.method === 'GET') {
        const bot = decodeURIComponent(pm[1]!);
        // enrich with the LIVE session's attention state (idle/listening/speaking/
        // thinking) + the grounding block, for the console's 2c test surface. The
        // session may not exist yet (lazy) → 'idle' + whatever grounding exists.
        const live = sessions.get(bot);
        // forBot is async (the belief slice ranks against the utterance) — an
        // un-awaited promise here serialized as {} and blanked the profile's
        // grounding.
        void (async () => {
          const p = await buildBotProfile(bot, w, store);
          json(res, 200, {
            ...p,
            state: live?.state() ?? 'idle',
            listening: live?.isListening() ?? false,
            grounding: (await getPerceptionGrounding()?.forBot(bot)) ?? null,
          });
        })();
        return true;
      }
      // ── 2c DEBUG: toggle the stubbed `listening` state (user mid-utterance) so the
      // console can exercise the thought-defer path by hand. No real mic signal yet
      // (Phase A1); this is the test seam. POST /:bot/listening {listening:bool}
      const lm = subPath.match(/^\/([^/]+)\/listening$/);
      if (lm && req.method === 'POST') {
        const bot = decodeURIComponent(lm[1]!);
        const body = JSON.parse((await readBody(req)) || '{}') as { listening?: boolean };
        session(bot).setListening(body.listening === true);
        json(res, 200, { ok: true, listening: body.listening === true });
        return true;
      }
      // QUIET MODE (🤐). GET /:bot/quiet → { quiet, until } (until=0 unless a
      // timed lock). POST /:bot/quiet {on:bool, minutes?:number}: on=true →
      // quiet (minutes → timed auto-unlock, else indefinite until toggled off);
      // on=false → OFF NOW (manual, always wins over a timed lock). The UI toggle
      // is always the indefinite form; the timed form is the keep_quiet tool's.
      const qm = subPath.match(/^\/([^/]+)\/quiet$/);
      if (qm) {
        const bot = decodeURIComponent(qm[1]!);
        if (req.method === 'GET') { json(res, 200, session(bot).quietState()); return true; }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)) || '{}') as { on?: boolean; minutes?: number };
          if (body.on === true) {
            const mins = typeof body.minutes === 'number' && body.minutes > 0 ? body.minutes : undefined;
            session(bot).setQuiet(mins != null ? Date.now() + mins * 60_000 : Infinity);
          } else {
            session(bot).setQuiet(null);
          }
          json(res, 200, { ok: true, ...session(bot).quietState() });
          return true;
        }
      }
      // GET /:bot/conversation — the live conversation state probe (the primary
      // testability hook: { mode, windowUntil, speakUntil, msToExpiry }).
      const cm = subPath.match(/^\/([^/]+)\/conversation$/);
      if (cm && req.method === 'GET') {
        json(res, 200, session(decodeURIComponent(cm[1]!)).conversation());
        return true;
      }
      // DEBUG: hold/release the bot's TTS mid-reply (the barge-in "polite pause"
      // verification lever). POST /:bot/debug/tts-hold {hold:bool} — sends the
      // tts-hold frame; playback pauses sample-exact (hold) / continues (release).
      const hm = subPath.match(/^\/([^/]+)\/debug\/tts-hold$/);
      if (hm && req.method === 'POST') {
        const bot = decodeURIComponent(hm[1]!);
        const body = JSON.parse((await readBody(req)) || '{}') as { hold?: boolean };
        session(bot).ttsHold(body.hold === true);
        json(res, 200, { ok: true, hold: body.hold === true });
        return true;
      }
      // TEMP DIAGNOSTIC: GET /:bot/debug/addressed — recent addressed-decisions ring.
      const am = subPath.match(/^\/([^/]+)\/debug\/addressed$/);
      if (am && req.method === 'GET') {
        const bot = decodeURIComponent(am[1]!);
        json(res, 200, addrTrace.filter((e) => e.bot === bot));
        return true;
      }
      let m = subPath.match(/^\/([^/]+)\/sessions$/);
      if (m && req.method === 'GET') {
        json(res, 200, store.sessions(decodeURIComponent(m[1]!)));
        return true;
      }
      m = subPath.match(/^\/([^/]+)\/history$/);
      if (m && req.method === 'GET') {
        const bot = decodeURIComponent(m[1]!);
        const open = store.openSession(bot);
        json(res, 200, open ? store.messages(bot, open.sessionId) : []);
        return true;
      }
      m = subPath.match(/^\/([^/]+)\/session\/end$/);
      if (m && req.method === 'POST') {
        const bot = decodeURIComponent(m[1]!);
        // ANSWER HONESTLY. This used to return {ok:true} unconditionally, so a
        // close that hit no live session (the object is created lazily on the
        // first turn, and endSession no-ops without one) looked identical to a
        // real one. That cost a debugging session: the session stayed open,
        // kept accruing turns, and the caller had been told it was closed.
        const live = sessions.get(bot);
        const had = !!live?.sessionId;
        live?.endSession('console');
        const closed = had && !live?.sessionId;
        json(res, closed ? 200 : 409, closed
          ? { ok: true, closed: true }
          : { ok: false, closed: false, reason: had ? 'session did not close' : 'no open session for this bot' });
        return true;
      }
      // ── ▶ REPLAY a recorded turn (obs console) — re-run its recorded assistant
      // responses through the LIVE pipeline with no LLM calls (brain/replay.ts).
      // POST /:bot/replay { sessionId, turnId, paced? } — paced (default) also
      // reproduces the recorded TTFT/stream/tool timings.
      m = subPath.match(/^\/([^/]+)\/replay$/);
      if (m && req.method === 'POST') {
        const bot = decodeURIComponent(m[1]!);
        const body = JSON.parse((await readBody(req)) || '{}') as { sessionId?: string; turnId?: string; paced?: boolean };
        const rec = body.sessionId ? w.obs?.session(body.sessionId) : undefined;
        // tenancy: the recording must belong to THIS bot's lane
        const turn = rec && rec.source === bot ? rec.turns.find((t) => t.turnId === body.turnId) : undefined;
        if (!turn) {
          json(res, 404, { error: 'no recorded turn matched that sessionId/turnId for this bot' });
          return true;
        }
        // no replays of replays: a replay's own trace has no transcript slice
        // (nothing persisted) and stacking copies makes bugs unreproducible —
        // always replay the ORIGINAL turn.
        if (turn.trigger?.kind === 'replay') {
          const srcVia = (turn.trigger as { via?: string }).via;
          json(res, 400, { error: `this turn is itself a replay — replay the original instead (${srcVia ?? 'see its via tag'})` });
          return true;
        }
        if (!w.directory.resolveFunction(bot, 'voice')) {
          json(res, 409, { error: 'bot voice offline — connect the phone (or run the fake phone: SMOKE_HOLD=1 npm run smoke)' });
          return true;
        }
        if (agentFor(bot) == null) { json(res, 409, { error: 'this bot has no agent layer (BRAIN_AGENT off)' }); return true; }
        const script = buildReplayScript(turn, store.messages(bot, body.sessionId!), body.paced !== false);
        const replayTurnId = `replay-${randomUUID().slice(0, 8)}`;
        // fire and forget — a paced replay runs as long as the original turn did
        void session(bot).handleTurnRequest({
          turnId: replayTurnId,
          // via `<sessionId>:<turnId>` — the obs badge shows the part before ':'
          trigger: { kind: 'replay', text: script.triggerText, via: `${body.sessionId}:${body.turnId}` },
          stationOriginated: true, // the phone must ADOPT it so speak frames play
          replay: script,
        }).catch((err) => console.log(`[brain] ${bot}: replay failed: ${String(err)}`));
        json(res, 200, { ok: true, replayTurnId, degraded: script.degraded ?? false, steps: script.steps.length });
        return true;
      }
      // ── internal THOUGHT poke (docs/perception-to-brain.md Phase 1) ──────────
      // Inject a self-originated thought into the bot's session — the test seam
      // for internal-thought routing before the real attention gate exists. The
      // thought runs the SAME autonomous-turn lane as a task (user turns still
      // win), but with trigger.kind:'self' so the prompt frames it as the robot's
      // own observation. `text` is the thought; later this comes from the live
      // perception summary instead of the request body.
      m = subPath.match(/^\/([^/]+)\/think$/);
      if (m && req.method === 'POST') {
        const bot = decodeURIComponent(m[1]!);
        const body = JSON.parse((await readBody(req)) || '{}') as { text?: string; ttlMs?: number; kind?: string };
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) { json(res, 400, { error: 'body.text (the thought) is required' }); return true; }
        const ttl = typeof body.ttlMs === 'number' && body.ttlMs > 0 ? body.ttlMs : 30_000;
        // coalesce by thought KIND (default 'self:test') so a newer thought of the
        // same kind replaces a stale pending one, but different kinds don't clobber.
        const kind = typeof body.kind === 'string' && body.kind ? body.kind : 'test';
        // recording guard rides in raiseSelfThought (a test poke must not speak mid-recording).
        raiseSelfThought(bot, text, { key: `self:${kind}`, ttlMs: ttl, via: `console:${kind}` });
        json(res, 200, { ok: true });
        return true;
      }
      // ── debug: simulate an ADDRESSED utterance (A1.2 self-test, no live mic) ──
      // POST /:bot/debug/say {text} → taps the latch + feeds `text` as a final
      // transcript, driving the real addressed→turn→adopt path. Lets the loop be
      // tested end-to-end (incl. the phone adopting the station-originated turn)
      // without anyone speaking. The bot will reply through BotTts as usual.
      m = subPath.match(/^\/([^/]+)\/debug\/say$/);
      if (m && req.method === 'POST') {
        const bot = decodeURIComponent(m[1]!);
        const body = JSON.parse((await readBody(req)) || '{}') as { text?: string; source?: string };
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) { json(res, 400, { error: 'body.text (the utterance) is required' }); return true; }
        // `source` names the injector for the timeline badge (e.g.
        // 'webagent-console' = the console's Agents Talk panel); default 'debug'.
        const src = typeof body.source === 'string' && /^[a-z-]{1,24}$/.test(body.source) ? body.source : undefined;
        injectAddressed(bot, text, src);
        json(res, 200, { ok: true, injected: text });
        return true;
      }
      // ── debug: FACE probe/force (face-behavior-spec harness) ───────────────
      // The phone's face was unobservable off-device: this bot has no adb, and
      // the phone reported no state up. Two bugs shipped past review because of
      // it (a wake regression; a "sweat bead" that still drew a tear). These two
      // give the face an EYE and a HAND over the existing `face` cap:
      //
      //   GET  /:bot/debug/face          → what the phone is ACTUALLY showing
      //   POST /:bot/debug/face {expression} → force a mood, no LLM involved
      //
      // Read/actuate only, no turn, no session — usable while the bot is idle,
      // mid-turn, or offline (offline → isError, never a hang). See
      // docs/testing/face-harness.md.
      m = subPath.match(/^\/([^/]+)\/debug\/face$/);
      if (m && req.method === 'GET') {
        const bot = decodeURIComponent(m[1]!);
        const r = await rpc.call({
          bot, cap: 'face', turnId: `probe-${Date.now()}`,
          toolCallId: `probe-${Date.now()}`, name: 'face_probe', args: {},
        });
        // Flat "k=v k=v" from the phone → an object, so a driver can assert on
        // fields instead of regexing a string.
        json(res, 200, { ok: !r.isError, raw: r.content, face: parseProbe(r.isError ? '' : r.content) });
        return true;
      }
      m = subPath.match(/^\/([^/]+)\/debug\/face$/);
      if (m && req.method === 'POST') {
        const bot = decodeURIComponent(m[1]!);
        const b = JSON.parse((await readBody(req)) || '{}') as { expression?: string };
        const expression = typeof b.expression === 'string' ? b.expression.trim() : '';
        if (!expression) { json(res, 400, { error: 'body.expression is required' }); return true; }
        const r = await rpc.call({
          bot, cap: 'face', turnId: `force-${Date.now()}`,
          toolCallId: `force-${Date.now()}`, name: 'face_force', args: { expression },
        });
        json(res, 200, { ok: !r.isError, result: r.content });
        return true;
      }
      // (the /debug/face/emotion inject route was removed with on-device FER —
      // the station reads emotion from the SFU stream now; see
      // docs/decision-traces/thin-client-consolidation.md.)
      // ── debug: FACE FILMSTRIP — sample the face over TIME ──────────────────
      // POST /:bot/debug/face/film {count=5, everyMs=1000, [maxWidth], [quality]}
      //   → writes JPEGs + a state line per sample to var/debug/face/<runId>/
      //
      // A single probe shows a moment; the bugs here are all about TIME (a mood
      // that won't decay, a face that won't wake, a transition that flickers).
      // One shot cannot see a transition. This films it.
      //
      // Samples are SEQUENTIAL, not a burst: each waits for the previous result,
      // so `everyMs` is a floor (a slow RTT stretches it) and the phone is never
      // asked for two screenshots at once. Timestamps are recorded per sample —
      // trust those, not the nominal interval.
      m = subPath.match(/^\/([^/]+)\/debug\/face\/film$/);
      if (m && req.method === 'POST') {
        const bot = decodeURIComponent(m[1]!);
        const b = JSON.parse((await readBody(req)) || '{}') as
          { count?: number; everyMs?: number; maxWidth?: number; quality?: number; label?: string };
        const count = Math.min(Math.max(Number(b.count) || 5, 1), 60);
        const everyMs = Math.min(Math.max(Number(b.everyMs) || 1_000, 200), 60_000);
        const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}${b.label ? `-${b.label}` : ''}`;
        const dir = join(process.cwd(), 'var', 'debug', 'face', runId);
        await mkdir(dir, { recursive: true });
        const t0 = Date.now();
        const samples: Array<Record<string, unknown>> = [];
        for (let i = 0; i < count; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, everyMs));
          const at = Date.now();
          const r = await rpc.call({
            bot, cap: 'face', turnId: `film-${runId}`, toolCallId: `film-${i}`,
            name: 'face_shot',
            args: { maxWidth: String(b.maxWidth ?? 480), quality: String(b.quality ?? 70) },
          });
          const file = `${String(i).padStart(2, '0')}.jpg`;
          if (r.imageBase64) await writeFile(join(dir, file), Buffer.from(r.imageBase64, 'base64'));
          const parsed = parseProbe(r.isError ? '' : r.content);
          samples.push({ i, tMs: at - t0, file: r.imageBase64 ? file : null, ok: !r.isError, ...parsed });
        }
        await writeFile(join(dir, 'film.json'), JSON.stringify({ bot, runId, count, everyMs, samples }, null, 2));
        json(res, 200, { ok: true, runId, dir, samples });
        return true;
      }
      // ── debug: simulate a HEARD utterance, NO tap (WI-0 mid-turn harness) ──
      // POST /:bot/debug/hear {text, [startedAt], [endedAt], [confTier]} → feeds
      // the final straight into the addressed decision, exactly like a live STT
      // final. While the bot is busy this exercises the busy queue (which
      // debug/say cannot: its tap interrupts). Response echoes the decision
      // context so a scenario driver can assert without a second round-trip.
      m = subPath.match(/^\/([^/]+)\/debug\/hear$/);
      if (m && req.method === 'POST') {
        const bot = decodeURIComponent(m[1]!);
        const b = JSON.parse((await readBody(req)) || '{}') as
          { text?: string; startedAt?: number; endedAt?: number; confTier?: string };
        const text = typeof b.text === 'string' ? b.text.trim() : '';
        if (!text) { json(res, 400, { error: 'body.text (the utterance) is required' }); return true; }
        const endedAt = typeof b.endedAt === 'number' ? b.endedAt : Date.now();
        const startedAt = typeof b.startedAt === 'number' ? b.startedAt : endedAt - 1_500;
        injectHeard({ botId: bot, text, startedAt, endedAt, confTier: b.confTier });
        json(res, 200, { ok: true, injected: text, conversation: session(bot).conversation() });
        return true;
      }
      // POST /:bot/debug/event {event, [endedAt], [text]} — inject a RAW
      // conversation event to drive any flow headless (no mic):
      //   tap | vad | tts-start | tts-end | connected | utterance{text,endedAt}
      // utterance runs the addressed path (→ a turn if a window is open).
      m = subPath.match(/^\/([^/]+)\/debug\/event$/);
      if (m && req.method === 'POST') {
        const bot = decodeURIComponent(m[1]!);
        const b = JSON.parse((await readBody(req)) || '{}') as { event?: string; text?: string; endedAt?: number };
        const s = agentFor(bot);
        if (!s) { json(res, 409, { error: 'this bot has no agent layer (BRAIN_AGENT off)' }); return true; }
        switch (b.event) {
          case 'tap': s.tap(); break;
          case 'vad': s.vadActivity(); break;
          case 'face-arrival': s.faceArrival(); break;
          case 'face-left': s.faceLeft(); break;
          case 'tts-start': s.noteSpeech(true); break;
          case 'tts-end': s.noteSpeech(false); break;
          case 'connected': s.notePhoneConnected(); break;
          case 'utterance': {
            const endedAt = typeof b.endedAt === 'number' ? b.endedAt : Date.now();
            const addressed = s.utteranceAddressed(endedAt);
            if (addressed && b.text) {
              void s.handleTurnRequest({ turnId: `addr-${randomUUID()}`, trigger: { kind: 'user', text: b.text.trim() }, stationOriginated: true })
                .catch((err) => console.error(`[brain] ${bot}: debug utterance turn crashed`, err));
            }
            json(res, 200, { ok: true, addressed, conversation: s.conversation() });
            return true;
          }
          default: json(res, 400, { error: 'event must be tap|vad|face-arrival|face-left|tts-start|tts-end|connected|utterance' }); return true;
        }
        json(res, 200, { ok: true, conversation: s.conversation() });
        return true;
      }
      // delete a specific session (transcript + index entry). Refuses the
      // currently-open one; the obs trace is dropped via the obs DELETE route.
      m = subPath.match(/^\/([^/]+)\/session\/([^/]+)$/);
      if (m && req.method === 'DELETE') {
        const bot = decodeURIComponent(m[1]!);
        const sid = decodeURIComponent(m[2]!);
        const r = store.delete(bot, sid);
        json(res, r === 'deleted' ? 200 : r === 'open' ? 409 : 404, { ok: r === 'deleted', reason: r });
        return true;
      }
      // Export a session as pi-harness-compatible v3 JSONL (openable with
      // `pi --session <file>`). Downloads as <sessionId>.jsonl.
      m = subPath.match(/^\/([^/]+)\/session\/([^/]+)\/dump$/);
      if (m && req.method === 'GET') {
        const bot = decodeURIComponent(m[1]!);
        const sid = decodeURIComponent(m[2]!);
        const jsonl = store.dumpJsonl(bot, sid);
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': `attachment; filename="${sid}.jsonl"`,
        });
        res.end(jsonl);
        return true;
      }
      m = subPath.match(/^\/([^/]+)\/session\/([^/]+)\/resume$/);
      if (m && req.method === 'POST') {
        // session(bot) (not sessions.get): the lane may not exist yet after
        // a station restart — resuming must still work.
        const ok = session(decodeURIComponent(m[1]!)).resume(decodeURIComponent(m[2]!));
        json(res, ok ? 200 : 404, { ok });
        return true;
      }
      // ── skills (docs/decision-traces/server-brain-selfmod.md §1a) — per-bot install/list/remove.
      // The bot's NEXT session picks up an installed skill (loaded per turn).
      m = subPath.match(/^\/([^/]+)\/skills$/);
      if (m && req.method === 'GET') {
        json(res, 200, await listBotSkills(store.root, decodeURIComponent(m[1]!)));
        return true;
      }
      if (m && req.method === 'POST') {
        const bot = decodeURIComponent(m[1]!);
        try {
          const body = JSON.parse(await readBody(req)) as { content?: string };
          if (typeof body.content !== 'string' || body.content.trim().length === 0) {
            json(res, 400, { error: 'body.content (the SKILL.md text) is required' });
            return true;
          }
          const name = await installBotSkill(store.root, bot, body.content);
          json(res, 200, { ok: true, name });
        } catch (err) {
          json(res, 400, { error: String(err instanceof Error ? err.message : err) });
        }
        return true;
      }
      m = subPath.match(/^\/([^/]+)\/skills\/([^/]+)$/);
      if (m && req.method === 'DELETE') {
        const ok = await removeBotSkill(store.root, decodeURIComponent(m[1]!), decodeURIComponent(m[2]!));
        json(res, ok ? 200 : 404, { ok });
        return true;
      }

      // ── tasks (docs/tasks.md §8) ───────────────────────────────────────
      // definitions (shared, by name)
      if (req.method === 'GET' && subPath === '/tasks') {
        const defs = await loadAllTaskDefs(taskRoots);
        json(res, 200, defs.map((d) => ({ name: d.name, description: d.description, params: d.manifest.params ?? [], goal: d.goal, source: d.source })));
        return true;
      }
      m = subPath.match(/^\/tasks\/([^/]+)$/);
      if (m && req.method === 'GET') {
        try {
          const def = await findTaskDef(taskRoots, decodeURIComponent(m[1]!));
          json(res, 200, { name: def.name, description: def.description, manifest: def.manifest, goal: def.goal, source: def.source });
        } catch (err) { json(res, 404, { error: String(err) }); }
        return true;
      }
      // instances (bot-scoped, by id)
      m = subPath.match(/^\/([^/]+)\/instances$/);
      if (m && req.method === 'GET') {
        json(res, 200, supervisor.list(decodeURIComponent(m[1]!)));
        return true;
      }
      if (m && req.method === 'POST') {
        const bot = decodeURIComponent(m[1]!);
        const body = JSON.parse((await readBody(req)) || '{}') as { name?: string; params?: Record<string, unknown> };
        try {
          const parent = store.openSession(bot)?.sessionId;
          if (!parent) { json(res, 409, { error: 'no open session for this bot' }); return true; }
          const def = await findTaskDef(taskRoots, body.name ?? '');
          const v = validateParams(def.manifest, body.params ?? {});
          if (!v.ok) { json(res, 400, { error: v.errors.join('; ') }); return true; }
          const id = supervisor.start({ bot, name: def.name, filePath: def.filePath, params: v.values, parentSessionId: parent });
          pushTaskDigest(bot); // immediate HUD update on start (the sweep is the backstop)
          json(res, 200, { instanceId: id });
        } catch (err) { json(res, 400, { error: String(err) }); }
        return true;
      }
      // resolve an instance ONLY if it belongs to the bot in the path — REST is
      // bot-scoped like the WS path, so botA can't touch botB's tasks by id.
      const inBot = (pathBot: string, id: string) => {
        const info = supervisor.get(id);
        return info && info.bot === decodeURIComponent(pathBot) ? info : undefined;
      };
      m = subPath.match(/^\/([^/]+)\/instances\/([^/]+)$/);
      if (m && req.method === 'GET') {
        const id = decodeURIComponent(m[2]!);
        const info = inBot(m[1]!, id);
        if (!info) { json(res, 404, { error: 'no such instance' }); return true; }
        json(res, 200, { ...info, status: supervisor.status(id), log: supervisor.logTail(id) });
        return true;
      }
      m = subPath.match(/^\/([^/]+)\/instances\/([^/]+)\/(status|logs)$/);
      if (m && req.method === 'GET') {
        const id = decodeURIComponent(m[2]!);
        if (!inBot(m[1]!, id)) { json(res, 404, { error: 'no such instance' }); return true; }
        json(res, 200, m[3] === 'status' ? { status: supervisor.status(id) } : { log: supervisor.logTail(id) });
        return true;
      }
      // the task's OWN source (read-only) — so the console can inspect how a
      // running instance actually works. Path comes from the supervisor's record
      // of THIS instance (never the request), so it can't read arbitrary files.
      m = subPath.match(/^\/([^/]+)\/instances\/([^/]+)\/source$/);
      if (m && req.method === 'GET') {
        const id = decodeURIComponent(m[2]!);
        const info = inBot(m[1]!, id);
        if (!info) { json(res, 404, { error: 'no such instance' }); return true; }
        try { json(res, 200, { filePath: info.filePath, source: readFileSync(info.filePath, 'utf8') }); }
        catch (err) { json(res, 404, { error: String(err) }); }
        return true;
      }
      m = subPath.match(/^\/([^/]+)\/instances\/([^/]+)\/(pause|resume|stop|restart)$/);
      if (m && req.method === 'POST') {
        const id = decodeURIComponent(m[2]!);
        if (!inBot(m[1]!, id)) { json(res, 404, { ok: false }); return true; }
        const op = m[3]!;
        const ok = op === 'restart' ? !!(await supervisor.restart(id)) : supervisor[op as 'pause' | 'resume' | 'stop'](id);
        json(res, ok ? 200 : 404, { ok });
        return true;
      }
      m = subPath.match(/^\/([^/]+)\/instances\/([^/]+)\/input$/);
      if (m && req.method === 'POST') {
        const id = decodeURIComponent(m[2]!);
        if (!inBot(m[1]!, id)) { json(res, 404, { ok: false }); return true; }
        const body = JSON.parse((await readBody(req)) || '{}') as { answer?: string };
        const ok = supervisor.provideInput(id, body.answer ?? '');
        json(res, ok ? 200 : 404, { ok });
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

/**
 * The bot's full brain context in one payload — the "bot console" data:
 * effective config, key status, live composition, memory (latest closed
 * session's summary), skills, and the SYSTEM PROMPT the brain would send right
 * now (assembled exactly as a turn would, minus the live per-turn perception).
 */
async function buildBotProfile(bot: string, w: BrainWiring, store: SessionStore) {
  const cfg = (k: string) => w.config(k);
  const str = (k: string) => (typeof cfg(k) === 'string' ? (cfg(k) as string) : '');
  const model = str('brainModel');

  // skills (per-bot folder) + the prompt block they contribute
  let skills: Awaited<ReturnType<typeof loadBotSkills>> = { skills: [], promptBlock: '' };
  try { skills = await loadBotSkills(store.root, bot); } catch { /* none */ }

  // memory = the latest CLOSED session's summary (what seeds a fresh session)
  const sessions = store.sessions(bot);
  const memory = sessions.find((s) => s.closedAt != null && s.summary)?.summary;

  // live composition (voice/face/camera/servo presence)
  const info = w.directory.botInfo(bot);
  const fileAccess = cfg('brainFileAccess') === true;
  const bodyLine = w.directory.resolveFunction(bot, 'servo') != null
    ? 'Body: CONNECTED. Parts you can move — neck (head tilt), foot (base swivel); use the move tool.'
    : 'Body: NOT connected (movement requests will be ignored).';

  // the effective system prompt, assembled as a real turn would (sans the live
  // perception snapshot, which only exists mid-turn).
  const systemPrompt = buildSystemPrompt({
    persona: str('brainPersona') || undefined,
    memory,
    skills: [skills.promptBlock, fileAccess ? FILE_TOOLS_PROMPT : ''].filter(Boolean).join('\n\n') || undefined,
    context: bodyLine,
    // the live grounding the bot would inject right now (so the console preview
    // matches a real turn). Best-effort — undefined on a cold bot. No query: a
    // preview has no utterance, so the belief slice ranks without relevance.
    grounding: await getPerceptionGrounding()?.forBot(bot),
  });

  const grantsAll = cfg('brainGrants') as Record<string, unknown> | undefined;

  return {
    bot,
    config: {
      brainModel: model,
      brainPersona: str('brainPersona'),
      brainThinkingLevel: str('brainThinkingLevel') || 'off',
      brainTurnTimeoutMs: typeof cfg('brainTurnTimeoutMs') === 'number' ? cfg('brainTurnTimeoutMs') : 60_000,
      brainSkills: cfg('brainSkills') !== false,
      brainFileAccess: fileAccess,
      brainAlwaysPaid: cfg('brainAlwaysPaid') === true,
      brainGrants: (grantsAll && typeof grantsAll === 'object' ? (grantsAll as Record<string, unknown>)[bot] : undefined) ?? {},
    },
    key: keyStatusFor(model, cfg('brainAlwaysPaid') === true),
    composition: {
      components: info.components.map((c) => ({
        component: c.component, kind: c.kind, caps: c.caps, online: c.online, build: c.build,
      })),
    },
    memory: memory ?? null,
    skills: skills.skills.map((s) => ({ name: s.name, description: s.description })),
    sessionCount: sessions.length,
    openSession: sessions.find((s) => s.closedAt == null)?.sessionId ?? null,
    systemPrompt,
  };
}
