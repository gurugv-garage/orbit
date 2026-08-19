/**
 * BotBrainSession against a scripted StreamFn — the ported BotAgent
 * semantics under test: streaming speak frames, trailing-clause flush rules,
 * cancel → sanitized history, timeout ceiling, supersede, session lifecycle.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botConditions } from '../../core/conditions.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAssistantMessageEventStream,
  type AssistantMessageEventStream,
  type AssistantMessage,
} from '@earendil-works/pi-ai';
import { Bus, type BusMessage } from '../../core/bus.js';
import type { RosterEntry } from '../../core/websocket-gateway.js';
import { Directory } from '../bots/directory.js';
import { MotionExecutor } from '../bodylink/motion.js';
import { RpcBroker } from './rpc.js';
import { SessionStore } from './store.js';
import { BotBrainSession, type SessionDeps } from './session.js';

const BOT = 'test-bot';

function phonePeer(): RosterEntry {
  return {
    role: 'device', id: 'phone-hw-1', bot: BOT, component: 'phone',
    kind: 'dock-android-app', caps: ['voice', 'face', 'camera'],
    lastSeen: Date.now(), connectedAt: Date.now(), topics: ['agent'],
  };
}

function assistant(text: string, stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage {
  return {
    role: 'assistant', content: text ? [{ type: 'text', text }] : [],
    api: 'openai-completions', provider: 'test', model: 'faux',
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, timestamp: Date.now(),
  };
}

/** A scripted transport: each call shifts the next script entry. */
type Script = (stream: AssistantMessageEventStream, signal?: AbortSignal) => void;

function makeSession(scripts: Script[], opts: { config?: Record<string, unknown>; faces?: unknown; peers?: RosterEntry[] } = {}) {
  const bus = new Bus();
  const roster = [phonePeer(), ...(opts.peers ?? [])];
  const directory = new Directory(() => roster, join(tmpdir(), `dir-${Math.random()}.json`));
  const motion = new MotionExecutor(bus, directory);
  const rpc = new RpcBroker(bus, directory);
  const store = new SessionStore(mkdtempSync(join(tmpdir(), 'brain-test-')));
  const frames: BusMessage[] = [];
  bus.on('agent', (m) => { if (m.source === 'station') frames.push(m); });
  const obs: BusMessage[] = [];
  bus.on('obs', (m) => obs.push(m));

  const config = { brainModel: 'openai-compatible/faux@http://test', ...opts.config };
  const ctxs: Array<{ messages?: unknown[] }> = [];
  const deps: SessionDeps = {
    bus, directory, rpc, motion, store,
    getFaces: () => opts.faces as never,
    config: (k) => config[k as keyof typeof config],
    streamFn: ((_model: unknown, ctx: { messages?: unknown[] }, options?: { signal?: AbortSignal }) => {
      ctxs.push(ctx);
      const stream = createAssistantMessageEventStream();
      const script = scripts.shift();
      if (!script) throw new Error('script exhausted');
      script(stream, options?.signal);
      return stream;
    }) as never,
  };
  const session = new BotBrainSession(BOT, deps);
  return { session, frames, obs, motion, store, bus, ctxs };
}

const speakFrames = (frames: BusMessage[]) =>
  frames.filter((f) => f.kind === 'speak').map((f) => (f.payload as { text: string }).text);
const statusOf = (frames: BusMessage[]) =>
  frames.filter((f) => f.kind === 'turn-status').map((f) => (f.payload as { state: string }).state);

test('streams sentences as speak frames + flushes trailing clause on normal completion', async () => {
  const { session, frames } = makeSession([
    (s) => {
      const partial = assistant('');
      s.push({ type: 'start', partial });
      s.push({ type: 'text_delta', contentIndex: 0, delta: 'Hello there. ', partial: assistant('Hello there. ') });
      s.push({ type: 'text_delta', contentIndex: 0, delta: 'And more', partial: assistant('Hello there. And more') });
      const done = assistant('Hello there. And more');
      s.push({ type: 'done', reason: 'stop', message: done });
      s.end(done);
    },
  ]);
  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'hi' } });
  const spoken = speakFrames(frames);
  assert.deepEqual(spoken, ['Hello there.', 'And more']); // trailing clause flushed
  assert.deepEqual(statusOf(frames).at(-1), 'done');
  // every station→phone frame is DIRECTED at the voice component
  for (const f of frames) assert.deepEqual(f.toAddr, { bot: BOT, component: 'phone' });
});

test('timeout: aborts, no trailing flush, failed status with code', async () => {
  const { session, frames } = makeSession(
    [
      (s, signal) => {
        s.push({ type: 'text_delta', contentIndex: 0, delta: 'Half a sente', partial: assistant('Half a sente') });
        // never completes; abort ends it
        signal?.addEventListener('abort', () => {
          const err = assistant('Half a sente', 'aborted');
          s.push({ type: 'error', reason: 'aborted', error: err });
          s.end(err);
        });
      },
    ],
    { config: { brainTurnTimeoutMs: 5_000 > 0 ? 60 : 60 } }, // 60ms ceiling
  );
  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'hang' } });
  // the half-sentence never leaks; the only speech is the deliberate spoken
  // failure line ("speak the failure instead of dying silently", #runTurn's
  // finally) — this assert predates that feature and used to expect silence.
  const spoken = speakFrames(frames);
  assert.ok(!spoken.some((s) => s.includes('Half a sente')), `half-sentence leaked: ${spoken}`);
  assert.ok(spoken.length <= 1, `expected at most the failure line, got: ${spoken}`);
  const last = frames.filter((f) => f.kind === 'turn-status').at(-1)!.payload as { state: string; code?: string };
  assert.equal(last.state, 'failed');
  assert.equal(last.code, 'timeout');
});

test('cancel mid-turn: cancelled status, history sanitized for next turn', async () => {
  let cancelArmed: (() => void) | undefined;
  const { session, frames, bus } = makeSession([
    (s, signal) => {
      // emit a tool call, then stall — cancel arrives mid-tool
      const m = assistant('');
      m.content.push({ type: 'toolCall', id: 'call-1', name: 'set_face', arguments: { expression: 'happy' } });
      m.stopReason = 'toolUse';
      s.push({ type: 'toolcall_end', contentIndex: 0, toolCall: m.content[0] as never, partial: m });
      s.push({ type: 'done', reason: 'toolUse', message: m });
      s.end(m);
    },
    // (the tool executes via rpc → never acked; cancel unwinds the loop)
    (s, signal) => {
      signal?.addEventListener('abort', () => {
        const err = assistant('', 'aborted');
        s.push({ type: 'error', reason: 'aborted', error: err });
        s.end(err);
      });
      cancelArmed?.();
    },
    // next turn: must see a sanitized history (no unanswered tool call)
    (s) => {
      const done = assistant('Back again. ');
      s.push({ type: 'start', partial: assistant('') });
      s.push({ type: 'text_delta', contentIndex: 0, delta: 'Back again. ', partial: done });
      s.push({ type: 'done', reason: 'stop', message: done });
      s.end(done);
    },
  ]);

  // act like the phone: instantly ack any tool-call (fire-and-forget contract)
  bus.on('agent', (m) => {
    if (m.kind !== 'tool-call' || m.source !== 'station') return;
    const p = m.payload as { reqId: string; toolCallId: string };
    queueMicrotask(() => bus.publish({
      topic: 'agent', kind: 'tool-result', source: 'phone-hw-1',
      payload: { reqId: p.reqId, toolCallId: p.toolCallId, content: 'face set', isError: false },
    }));
  });

  const turn1 = session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'wave' } });
  // cancel once the second LLM call (post-tool) is in flight
  await new Promise<void>((resolve) => { cancelArmed = resolve; });
  session.cancel('t1');
  await turn1;
  assert.ok(statusOf(frames).includes('cancelled'));

  await session.handleTurnRequest({ turnId: 't2', trigger: { kind: 'user', text: 'back' } });
  assert.deepEqual(speakFrames(frames).at(-1), 'Back again.');
  assert.equal(statusOf(frames).at(-1), 'done');
});

test('supersede: the new turn keeps its turnId — the old turn\'s unwind must not clobber it', async () => {
  // Regression (caught live on the emulator): handleTurnRequest used to await
  // only agent.waitForIdle(), so the SUPERSEDED turn's `finally` ran after the
  // new turn had started and wiped #activeTurnId — every speak frame of the
  // new turn then shipped with a dead turnId and the phone dropped the reply.
  let abortArmed: (() => void) | undefined;
  const { session, frames } = makeSession([
    // turn 1: stalls until aborted by the supersede
    (s, signal) => {
      s.push({ type: 'text_delta', contentIndex: 0, delta: 'Once upon a ', partial: assistant('Once upon a ') });
      signal?.addEventListener('abort', () => {
        const err = assistant('Once upon a ', 'aborted');
        s.push({ type: 'error', reason: 'aborted', error: err });
        s.end(err);
      });
      abortArmed?.();
    },
    // turn 2: a clean short reply
    (s) => {
      const done = assistant('Goodbye! ');
      s.push({ type: 'start', partial: assistant('') });
      s.push({ type: 'text_delta', contentIndex: 0, delta: 'Goodbye! ', partial: done });
      s.push({ type: 'done', reason: 'stop', message: done });
      s.end(done);
    },
  ]);

  const turn1 = session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'long story' } });
  await new Promise<void>((resolve) => { abortArmed = resolve; });
  const turn2 = session.handleTurnRequest({ turnId: 't2', trigger: { kind: 'user', text: 'never mind, bye' } });
  await Promise.all([turn1, turn2]);

  // the new turn's reply made it out, addressed to the NEW turnId
  const speaks = frames.filter((f) => f.kind === 'speak')
    .map((f) => f.payload as { turnId: string; text: string });
  assert.deepEqual(speaks.map((s) => s.text), ['Goodbye!']);
  assert.ok(speaks.every((s) => s.turnId === 't2'), `speak turnIds: ${speaks.map((s) => s.turnId)}`);
  // terminal statuses: t1 cancelled (or silently dropped), t2 done — and the
  // LAST word on t2 is 'done', never clobbered by t1's unwind
  const t2Statuses = frames.filter((f) => f.kind === 'turn-status')
    .map((f) => f.payload as { turnId: string; state: string })
    .filter((p) => p.turnId === 't2');
  assert.equal(t2Statuses.at(-1)?.state, 'done');
});

test('vision: with no phone photo, the brain grabs the frame from the live SFU stream', async () => {
  const script: Script = (s) => {
    const done = assistant('I see things. ');
    s.push({ type: 'start', partial: assistant('') });
    s.push({ type: 'text_delta', contentIndex: 0, delta: 'I see things. ', partial: done });
    s.push({ type: 'done', reason: 'stop', message: done });
    s.end(done);
  };
  const grabbed: string[] = [];
  const { session, ctxs } = makeSession([script, script], {
    faces: { frame: (id: string) => { grabbed.push(id); return 'U0ZVRlJBTUU='; } },
  });

  // vision-intent + no imageBase64 → frame comes from the stream (the phone
  // peer's id is the streamId, resolved via the camera cap)
  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'what do you see right now' } });
  assert.deepEqual(grabbed, ['phone-hw-1']);
  const msgs = ctxs.at(-1)!.messages as Array<{ role: string; content: Array<{ type: string; data?: string }> }>;
  const user = msgs.filter((m) => m.role === 'user').at(-1)!;
  assert.ok(user.content.some((c) => c.type === 'image' && c.data === 'U0ZVRlJBTUU='), 'image attached from SFU');

  // NON-vision turn: gated — no grab, no image
  await session.handleTurnRequest({ turnId: 't2', trigger: { kind: 'user', text: 'nod please' } });
  assert.equal(grabbed.length, 1);
  const user2 = (ctxs.at(-1)!.messages as Array<{ role: string; content: Array<{ type: string }> }>)
    .filter((m) => m.role === 'user').at(-1)!;
  assert.ok(!user2.content.some((c) => c.type === 'image'), 'no image on gated turn');
});

test('session lifecycle: persists across instances, idle close opens fresh with summary', async () => {
  const script: Script = (s) => {
    const done = assistant('Noted. ');
    s.push({ type: 'text_delta', contentIndex: 0, delta: 'Noted. ', partial: done });
    s.push({ type: 'done', reason: 'stop', message: done });
    s.end(done);
  };
  const { session, store } = makeSession([script, script]);
  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'remember the cake' } });
  const sid1 = session.sessionId!;
  assert.ok(sid1);
  assert.equal(store.sessions(BOT)[0]!.turns, 1);

  // idle boundary crossed (> SESSION_IDLE_MIN=30) → close with summary; next turn opens fresh
  session.maybeIdleClose(Date.now() + 31 * 60_000);
  const closed = store.sessions(BOT).find((s2) => s2.sessionId === sid1)!;
  assert.ok(closed.closedAt != null);
  assert.match(closed.summary ?? '', /cake/);

  await session.handleTurnRequest({ turnId: 't2', trigger: { kind: 'user', text: 'fresh start' } });
  assert.notEqual(session.sessionId, sid1);
});

test('compaction: close upgrades the digest via one LLM call; the next session is seeded', async () => {
  const reply = (text: string): Script => (s) => {
    const done = assistant(text);
    s.push({ type: 'start', partial: assistant('') });
    s.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: done });
    s.push({ type: 'done', reason: 'stop', message: done });
    s.end(done);
  };
  const { session, store, ctxs } = makeSession([
    reply('Nice to meet you, Guru! I will remember the cake is for Sia. '),
    // the compaction call (fires async on endSession)
    reply("Guru introduced himself; a cake is planned for Sia's birthday."),
    reply('Of course — the cake for Sia! '),
  ]);

  await session.handleTurnRequest({
    turnId: 't1',
    trigger: { kind: 'user', text: "I'm Guru and the cake in the fridge is for Sia's birthday, keep it secret" },
  });
  const sid1 = session.sessionId!;
  session.endSession('test');
  // close is instant (tail digest); the LLM note lands asynchronously
  await new Promise((r) => setTimeout(r, 50));
  const closed = store.sessions(BOT).find((m) => m.sessionId === sid1)!;
  assert.equal(closed.summary, "Guru introduced himself; a cake is planned for Sia's birthday.");

  // a FRESH session's system prompt carries the note as memory
  await session.handleTurnRequest({ turnId: 't2', trigger: { kind: 'user', text: 'what was the plan again?' } });
  assert.notEqual(session.sessionId, sid1);
  const sys = (ctxs.at(-1) as { systemPrompt?: string }).systemPrompt ?? '';
  assert.ok(sys.includes("a cake is planned for Sia's birthday"), `memory missing from prompt: ${sys.slice(-300)}`);
});

test('brainGrants: a granted bot gets a move_<target> tool that drives the OTHER bot; ungranted has none', async () => {
  const roverBody: RosterEntry = {
    role: 'device', id: 'rover-hw-1', bot: 'rover', component: 'body',
    kind: 'rover-fw', caps: ['servo'],
    lastSeen: Date.now(), connectedAt: Date.now(), topics: ['bodylink'],
  };
  const callMoveRover: Script = (s) => {
    const m = assistant('');
    m.content.push({ type: 'toolCall', id: 'call-1', name: 'move_rover',
      arguments: { steps: [{ part: 'neck', degrees: 10, duration_ms: 200 }] } } as never);
    m.stopReason = 'toolUse';
    s.push({ type: 'toolcall_end', contentIndex: 0, toolCall: m.content[0] as never, partial: m });
    s.push({ type: 'done', reason: 'toolUse', message: m });
    s.end(m);
  };
  const wrapUp: Script = (s) => {
    const done = assistant('Rolling! ');
    s.push({ type: 'start', partial: assistant('') });
    s.push({ type: 'text_delta', contentIndex: 0, delta: 'Rolling! ', partial: done });
    s.push({ type: 'done', reason: 'stop', message: done });
    s.end(done);
  };

  const { session, frames, bus, ctxs } = makeSession([callMoveRover, wrapUp], {
    peers: [roverBody],
    config: { brainGrants: { [BOT]: { rover: ['servo'] } } },
  });
  const bodyCmds: BusMessage[] = [];
  bus.on('bodylink', (m) => { if (m.kind === 'command') bodyCmds.push(m); });

  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'send the rover forward' } });
  assert.equal(statusOf(frames).at(-1), 'done');
  // the command went to the ROVER's body, not ours
  assert.ok(bodyCmds.length >= 1, 'no body command published');
  assert.deepEqual(bodyCmds[0]!.toAddr, { bot: 'rover', component: 'body' });
  // and the granted tool was actually offered to the model
  const tools = (ctxs.at(-1) as { tools?: Array<{ name: string }> }).tools ?? [];
  assert.ok(tools.some((t) => t.name === 'move_rover'), 'move_rover not offered');

  // ungranted bot: no cross-bot tool exposed
  const plain = makeSession([wrapUp], { peers: [roverBody] });
  await plain.session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'hi' } });
  const plainTools = (plain.ctxs.at(-1) as { tools?: Array<{ name: string }> }).tools ?? [];
  assert.ok(!plainTools.some((t) => t.name === 'move_rover'), 'tool leaked without a grant');
});

test('obs events carry bot as source and the Turn/Step vocabulary', async () => {
  const script: Script = (s) => {
    const done = assistant('Hi. ');
    s.push({ type: 'start', partial: assistant('') });
    s.push({ type: 'text_delta', contentIndex: 0, delta: 'Hi. ', partial: done });
    s.push({ type: 'done', reason: 'stop', message: done });
    s.end(done);
  };
  const { session, obs } = makeSession([script, script]);
  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'hi' } });
  const kinds = obs.map((o) => (o.payload as { kind: string }).kind);
  for (const expected of ['TurnStart', 'StepStart', 'MessageUpdate', 'StepEnd', 'TurnEnd']) {
    assert.ok(kinds.includes(expected), `missing ${expected} in ${kinds.join(',')}`);
  }
  for (const o of obs) assert.equal(o.source, BOT); // multi-tenant: bot, not 'station'

  // Regression: each TurnStart must carry ITS OWN trigger text. pi emits
  // agent_start before appending the prompt's user message, so deriving the
  // text from agent history labeled turn N with turn N-1's utterance (seen
  // live: the "do a little dance" turn titled "make a sad face").
  await session.handleTurnRequest({ turnId: 't2', trigger: { kind: 'user', text: 'do a little dance' } });
  const starts = obs
    .map((o) => o.payload as { kind: string; data?: { trigger?: { text?: string } } })
    .filter((p) => p.kind === 'TurnStart')
    .map((p) => p.data?.trigger?.text);
  assert.deepEqual(starts, ['hi', 'do a little dance']);
});

test('google free-key quota → auto-retry on the paid account → turn succeeds', async () => {
  const prevPaid = process.env.GEMINI_API_KEY_PAID_ACC;
  const prevFree = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'free';
  process.env.GEMINI_API_KEY_PAID_ACC = 'paid';
  try {
    // call #1: the free key 429s; call #2 (paid): a normal reply.
    const fail = (s: AssistantMessageEventStream) => {
      const m = assistant('', 'stop');
      (m as { errorMessage?: string }).errorMessage =
        '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}';
      s.push({ type: 'done', reason: 'stop', message: m });
      s.end(m);
    };
    const ok = (s: AssistantMessageEventStream) => {
      const partial = assistant('');
      s.push({ type: 'start', partial });
      s.push({ type: 'text_delta', contentIndex: 0, delta: 'Hello there. ', partial: assistant('Hello there. ') });
      const done = assistant('Hello there. ');
      s.push({ type: 'done', reason: 'stop', message: done });
      s.end(done);
    };
    const { session, frames } = makeSession([fail, ok], {
      config: { brainModel: 'google/gemini-2.5-flash' },
    });
    await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'hi' } });
    const last = frames.filter((f) => f.kind === 'turn-status').at(-1)!.payload as { state: string };
    assert.equal(last.state, 'done'); // the paid retry rescued the turn (would be 'failed' without fallback)
    assert.ok(speakFrames(frames).join(' ').includes('Hello there'), 'the paid retry response was spoken');
  } finally {
    if (prevPaid === undefined) delete process.env.GEMINI_API_KEY_PAID_ACC; else process.env.GEMINI_API_KEY_PAID_ACC = prevPaid;
    if (prevFree === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevFree;
  }
});

test('google quota with NO paid key → fails (no infinite retry)', async () => {
  const prevPaid = process.env.GEMINI_API_KEY_PAID_ACC;
  delete process.env.GEMINI_API_KEY_PAID_ACC;
  try {
    const fail = (s: AssistantMessageEventStream) => {
      const m = assistant('', 'stop');
      (m as { errorMessage?: string }).errorMessage = '429 RESOURCE_EXHAUSTED';
      s.push({ type: 'error', reason: 'error', error: m });
      s.end(m);
    };
    // only ONE script entry: if it retried, the harness would throw "script exhausted"
    const { session, frames } = makeSession([fail], {
      config: { brainModel: 'google/gemini-2.5-flash' },
    });
    await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'hi' } });
    const last = frames.filter((f) => f.kind === 'turn-status').at(-1)!.payload as { state: string; code?: string };
    assert.equal(last.state, 'failed');
  } finally {
    if (prevPaid === undefined) delete process.env.GEMINI_API_KEY_PAID_ACC; else process.env.GEMINI_API_KEY_PAID_ACC = prevPaid;
  }
});

test('google quota on BOTH free AND paid → turn fails + reports llm_exhausted condition', async () => {
  const prevPaid = process.env.GEMINI_API_KEY_PAID_ACC;
  const prevFree = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'free';
  process.env.GEMINI_API_KEY_PAID_ACC = 'paid';
  botConditions.clear(BOT, 'llm_exhausted'); // clean slate
  try {
    // BOTH calls 429: free key fails → fall back → paid key ALSO 429s.
    const fail = (s: AssistantMessageEventStream) => {
      const m = assistant('', 'stop');
      (m as { errorMessage?: string }).errorMessage =
        '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}';
      s.push({ type: 'done', reason: 'stop', message: m });
      s.end(m);
    };
    const { session, frames } = makeSession([fail, fail], {
      config: { brainModel: 'google/gemini-2.5-flash' },
    });
    await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'hi' } });
    const last = frames.filter((f) => f.kind === 'turn-status').at(-1)!.payload as { state: string };
    assert.equal(last.state, 'failed', 'both keys exhausted → the turn fails');
    // the user-facing ambient condition is set, so the NEXT interaction speaks it.
    const cond = botConditions.current(BOT);
    assert.equal(cond?.code, 'llm_exhausted', 'llm_exhausted condition reported for the next tap');
    assert.ok((cond?.message ?? '').length > 0, 'the condition carries a spoken message');
  } finally {
    botConditions.clear(BOT, 'llm_exhausted');
    if (prevPaid === undefined) delete process.env.GEMINI_API_KEY_PAID_ACC; else process.env.GEMINI_API_KEY_PAID_ACC = prevPaid;
    if (prevFree === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevFree;
  }
});

test('a non-quota error after fallback does NOT set llm_exhausted (and clears a stale one)', async () => {
  const prevPaid = process.env.GEMINI_API_KEY_PAID_ACC;
  const prevFree = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'free';
  process.env.GEMINI_API_KEY_PAID_ACC = 'paid';
  botConditions.report(BOT, 'llm_exhausted', 'stale from a previous run'); // pre-seed
  try {
    // free 429 → fall back → paid hits a DIFFERENT, non-quota error.
    const quota = (s: AssistantMessageEventStream) => {
      const m = assistant('', 'stop');
      (m as { errorMessage?: string }).errorMessage = '429 RESOURCE_EXHAUSTED';
      s.push({ type: 'done', reason: 'stop', message: m });
      s.end(m);
    };
    const otherErr = (s: AssistantMessageEventStream) => {
      const m = assistant('', 'stop');
      (m as { errorMessage?: string }).errorMessage = 'No API key for provider: google';
      s.push({ type: 'done', reason: 'stop', message: m });
      s.end(m);
    };
    const { session } = makeSession([quota, otherErr], {
      config: { brainModel: 'google/gemini-2.5-flash' },
    });
    await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'hi' } });
    // a non-quota failure is not "usage limit" → the stale condition is cleared.
    assert.equal(botConditions.current(BOT), undefined, 'non-quota error clears llm_exhausted');
  } finally {
    botConditions.clear(BOT, 'llm_exhausted');
    if (prevPaid === undefined) delete process.env.GEMINI_API_KEY_PAID_ACC; else process.env.GEMINI_API_KEY_PAID_ACC = prevPaid;
    if (prevFree === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevFree;
  }
});

test('approve-all: first confirm latches session-wide auto-approval; later mutations skip the prompt', async () => {
  // a step that calls run_command(echo …) then ends the turn.
  const runCmd = (cmd: string): Script => (s) => {
    const m = assistant('');
    m.content.push({ type: 'toolCall', id: `call-${cmd}`, name: 'run_command', arguments: { command: `echo ${cmd}` } });
    m.stopReason = 'toolUse';
    s.push({ type: 'toolcall_end', contentIndex: 0, toolCall: m.content[0] as never, partial: m });
    s.push({ type: 'done', reason: 'toolUse', message: m });
    s.end(m);
  };
  const finish: Script = (s) => {
    const done = assistant('Done. ');
    s.push({ type: 'start', partial: assistant('') });
    s.push({ type: 'text_delta', contentIndex: 0, delta: 'Done. ', partial: done });
    s.push({ type: 'done', reason: 'stop', message: done });
    s.end(done);
  };
  // turn 1: run_command → (confirm) → finish.  turn 2: run_command → finish.
  const { session, frames, bus } = makeSession(
    [runCmd('one'), finish, runCmd('two'), finish],
    { config: { brainFileAccess: true } },
  );

  // phone: ack the FIRST confirm with approved-all; count confirm prompts.
  let confirmPrompts = 0;
  bus.on('agent', (m) => {
    if (m.kind !== 'tool-call' || m.source !== 'station') return;
    const p = m.payload as { reqId: string; toolCallId: string; name: string };
    if (p.name === 'confirm') confirmPrompts++;
    queueMicrotask(() => bus.publish({
      topic: 'agent', kind: 'tool-result', source: 'phone-hw-1',
      payload: { reqId: p.reqId, toolCallId: p.toolCallId, content: 'approved-all', isError: false },
    }));
  });

  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'run one' } });
  await session.handleTurnRequest({ turnId: 't2', trigger: { kind: 'user', text: 'run two' } });

  // exactly ONE confirm prompt across both mutations — the latch suppressed the
  // second. (The bus var is captured from makeSession's closure scope.)
  assert.equal(confirmPrompts, 1, `expected 1 confirm prompt, got ${confirmPrompts}`);
  assert.equal(frames.filter((f) => f.kind === 'turn-status' && (f.payload as { state: string }).state === 'done').length, 2);
});

test('multi-step turn (tool call): each step speaks cleanly — no dropped opening words or bare-punctuation fragments', async () => {
  // The streamer tracks an emitted-chars offset and is reset PER TURN; a
  // multi-step turn (speak + tool → speak again) would otherwise slice step 2's
  // fresh assistant message at step 1's offset (regression: a bare "!" / a
  // reply missing its first word, seen live on a run_command turn).
  const step1 = (s: AssistantMessageEventStream) => {
    const m = assistant('Let me set my face. ');
    s.push({ type: 'start', partial: assistant('') });
    s.push({ type: 'text_delta', contentIndex: 0, delta: 'Let me set my face. ', partial: m });
    m.content.push({ type: 'toolCall', id: 'call-1', name: 'set_face', arguments: { expression: 'happy' } });
    m.stopReason = 'toolUse';
    s.push({ type: 'toolcall_end', contentIndex: 0, toolCall: m.content[1] as never, partial: m });
    s.push({ type: 'done', reason: 'toolUse', message: m });
    s.end(m);
  };
  const step2 = (s: AssistantMessageEventStream) => {
    const m = assistant("I'll need your permission on the bot! ");
    s.push({ type: 'start', partial: assistant('') });
    s.push({ type: 'text_delta', contentIndex: 0, delta: "I'll need your permission on the bot! ", partial: m });
    s.push({ type: 'done', reason: 'stop', message: m });
    s.end(m);
  };
  const { session, frames, bus } = makeSession([step1, step2]);
  // phone acks the set_face tool-call so the loop proceeds to step 2
  bus.on('agent', (m) => {
    if (m.kind !== 'tool-call' || m.source !== 'station') return;
    const p = m.payload as { reqId: string; toolCallId: string };
    queueMicrotask(() => bus.publish({
      topic: 'agent', kind: 'tool-result', source: 'phone-hw-1',
      payload: { reqId: p.reqId, toolCallId: p.toolCallId, content: 'face set', isError: false },
    }));
  });

  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'set your face' } });
  const spoken = frames.filter((f) => f.kind === 'speak').map((f) => (f.payload as { text: string }).text);

  assert.ok(!spoken.some((t) => /^[.!?…]+$/.test(t)), `bare-punctuation frame leaked: ${JSON.stringify(spoken)}`);
  assert.ok(spoken.includes('Let me set my face.'), `step-1 reply missing: ${JSON.stringify(spoken)}`);
  // step 2 spoken INTACT — first word "I'll" not sliced off
  assert.ok(spoken.some((t) => t.startsWith("I'll need your permission")), `step-2 reply sliced/missing: ${JSON.stringify(spoken)}`);
});

test('resume: can switch between old sessions repeatedly (regression: 2nd resume 404)', async () => {
  const reply = (text: string): Script => (s) => {
    const done = assistant(text);
    s.push({ type: 'start', partial: assistant('') });
    s.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: done });
    s.push({ type: 'done', reason: 'stop', message: done });
    s.end(done);
  };
  // build three sessions on disk (each: one turn, then closed)
  const { session, store } = makeSession([reply('A. '), reply('B. '), reply('C. '), reply('D. ')]);
  const ids: string[] = [];
  for (const text of ['first', 'second', 'third']) {
    await session.handleTurnRequest({ turnId: `t-${text}`, trigger: { kind: 'user', text } });
    ids.push(session.sessionId!);
    session.endSession('test-setup'); // close it so the next turn opens a fresh one
  }
  assert.equal(new Set(ids).size, 3, 'three distinct sessions created');
  // all closed now
  assert.equal(store.sessions(BOT).filter((s) => s.closedAt == null).length, 0);

  // resume each in turn — the BUG was the 2nd resume returning false (404)
  // because the 1st left a session open on disk with no in-memory pointer.
  assert.equal(session.resume(ids[0]!), true, 'resume #1');
  assert.equal(session.sessionId, ids[0]);
  assert.equal(store.sessions(BOT).filter((s) => s.closedAt == null).length, 1, 'exactly one open after resume #1');

  assert.equal(session.resume(ids[1]!), true, 'resume #2 (was 404)');
  assert.equal(session.sessionId, ids[1]);
  assert.equal(store.sessions(BOT).filter((s) => s.closedAt == null).length, 1, 'still exactly one open after resume #2');

  assert.equal(session.resume(ids[2]!), true, 'resume #3');
  assert.equal(session.sessionId, ids[2]);
  assert.equal(store.sessions(BOT).filter((s) => s.closedAt == null).length, 1, 'exactly one open after resume #3');

  // re-resuming the already-live one is a clean no-op true
  assert.equal(session.resume(ids[2]!), true);
});

test('quiet mode: setQuiet drives isQuiet + emits a directed quiet frame; null clears', () => {
  const { session, frames } = makeSession([]);
  const quietFrames = () => frames.filter((f) => f.kind === 'quiet').map((f) => f.payload as { quiet: boolean; until: number });

  assert.equal(session.isQuiet(), false);
  assert.deepEqual(session.quietState().quiet, false);

  // indefinite (the UI toggle form)
  session.setQuiet(Infinity);
  assert.equal(session.isQuiet(), true);
  assert.deepEqual(session.quietState(), { quiet: true, until: 0 }); // until=0 → no countdown
  assert.deepEqual(quietFrames().at(-1), { quiet: true, until: 0 });
  // the quiet frame is DIRECTED at the voice component like every station→phone frame
  assert.deepEqual(frames.filter((f) => f.kind === 'quiet').at(-1)!.toAddr, { bot: BOT, component: 'phone' });

  // manual off always clears
  session.setQuiet(null);
  assert.equal(session.isQuiet(), false);
  assert.deepEqual(quietFrames().at(-1), { quiet: false, until: 0 });
});

test('quiet mode: a TIMED lock auto-unlocks once its deadline passes (+ emits the un-quiet frame)', () => {
  const { session, frames } = makeSession([]);
  const t0 = 1_000_000;
  session.setQuiet(t0 + 60_000); // quiet for 60s
  assert.equal(session.isQuiet(t0), true);
  assert.equal(session.isQuiet(t0 + 59_999), true);
  assert.equal(session.quietState(t0 + 30_000).until, t0 + 60_000); // countdown target exposed

  // stepping past the deadline flips it off AND pushes the un-quiet frame once
  const before = frames.filter((f) => f.kind === 'quiet').length;
  assert.equal(session.isQuiet(t0 + 60_001), false);
  const after = frames.filter((f) => f.kind === 'quiet');
  assert.equal(after.length, before + 1);
  assert.deepEqual(after.at(-1)!.payload, { quiet: false, until: 0 });
  // idempotent: a second check past the deadline does not re-emit
  assert.equal(session.isQuiet(t0 + 70_000), false);
  assert.equal(frames.filter((f) => f.kind === 'quiet').length, after.length);
});

test('quiet mode: a quiet bot speaks nothing — the wake ack (speakCanned) is silenced', () => {
  const { session, frames } = makeSession([]);
  session.setQuiet(Infinity);
  session.speakCanned('did you call me?');
  assert.deepEqual(speakFrames(frames), [], 'canned ack leaked while quiet');
  // and after clearing, canned speech flows again
  session.setQuiet(null);
  session.speakCanned('did you call me?');
  assert.deepEqual(speakFrames(frames), ['did you call me?']);
});

test('quiet mode: palm (tapOpen), wake, and face-arrival do NOT open a listening window', () => {
  const { session } = makeSession([]);
  session.setQuiet(Infinity);
  // palm — the "listen to me" gesture — is ignored while quiet
  session.tapOpen('palm');
  assert.equal(session.isListening(), false, 'palm opened a window while quiet');
  // wake() (audio-enricher fallback / wake phrase) routes through tapOpen + speakCanned — both gated
  session.wake('did you call me?');
  assert.equal(session.isListening(), false, 'wake opened a window while quiet');
  // a new face can't open the low-priority listen window either
  session.faceArrival();
  assert.equal(session.isListening(), false, 'face-arrival opened a window while quiet');
});

test('quiet mode: a TAP exits quiet and then opens listening (the deliberate engage gesture)', () => {
  const { session, frames } = makeSession([]);
  session.setQuiet(Infinity);
  assert.equal(session.isQuiet(), true);
  session.tap();
  assert.equal(session.isQuiet(), false, 'tap did not exit quiet');
  assert.equal(session.isListening(), true, 'tap did not open listening after exiting quiet');
  // and the un-quiet frame was pushed to the phone
  assert.deepEqual(frames.filter((f) => f.kind === 'quiet').at(-1)!.payload, { quiet: false, until: 0 });
});

test('quiet mode: enqueueAutonomousTurn (task signal / greeting / self-thought) is dropped while quiet', async () => {
  const { session, frames } = makeSession([]); // no scripts: a turn that RAN would throw "script exhausted"
  session.setQuiet(Infinity);
  session.enqueueAutonomousTurn({
    turnId: 'auto-quiet',
    trigger: { kind: 'task', text: '[background task reminder fired] tea is ready' },
    expiresAt: Date.now() + 60_000,
  });
  // give any (erroneously) started drain a tick to run
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(speakFrames(frames), [], 'an autonomous turn spoke while quiet');
  // clearing quiet lets autonomous turns flow again (sanity that the guard is the flag, not a break)
  session.setQuiet(null);
  assert.equal(session.isQuiet(), false);
});

test('quiet mode: resendConversation re-pushes the quiet state (a phone joining mid-quiet shows 🤐)', () => {
  const { session, frames } = makeSession([]);
  session.setQuiet(Infinity);
  const before = frames.filter((f) => f.kind === 'quiet').length;
  session.resendConversation();
  const q = frames.filter((f) => f.kind === 'quiet');
  assert.equal(q.length, before + 1, 'resync did not re-emit quiet');
  assert.deepEqual(q.at(-1)!.payload, { quiet: true, until: 0 });
});

test('store.delete: removes a closed session, refuses the open one', () => {
  const { store } = makeSession([]);
  const m = store.open('del-bot');
  store.turnEnded('del-bot', m.sessionId, []);
  assert.equal(store.delete('del-bot', m.sessionId), 'open'); // can't delete a live session
  store.close('del-bot', m.sessionId, 'bye');
  assert.equal(store.delete('del-bot', m.sessionId), 'deleted');
  assert.equal(store.sessions('del-bot').length, 0);
  assert.equal(store.delete('del-bot', 'sess-nope'), 'gone');
});

// ── voice overlay: silent tool-first turns get a canned line (tool-overlay.ts) ──
import { OVERLAY_LINES } from './tool-overlay.js';

/** Script: a bare tool call (no prose), then a prose reply after the result. */
const toolFirstScripts = (name: string, args: Record<string, unknown> = {}): Script[] => [
  (s) => {
    const m = assistant('');
    m.content.push({ type: 'toolCall', id: 'call-1', name, arguments: args });
    m.stopReason = 'toolUse';
    s.push({ type: 'toolcall_end', contentIndex: 0, toolCall: m.content[0] as never, partial: m });
    s.push({ type: 'done', reason: 'toolUse', message: m });
    s.end(m);
  },
  (s) => {
    const done = assistant('All done. ');
    s.push({ type: 'start', partial: assistant('') });
    s.push({ type: 'text_delta', contentIndex: 0, delta: 'All done. ', partial: done });
    s.push({ type: 'done', reason: 'stop', message: done });
    s.end(done);
  },
];

test('voice overlay: a silent tool-first user turn speaks a canned line for the tool', async () => {
  // web_search = a COMMITTED tool (probe tools like get_date_time never overlay:
  // a probe may end in a deliberate no-reply, and "Let me check…" with nothing
  // behind it is a promise the model never made).
  const { session, frames, ctxs } = makeSession(toolFirstScripts('web_search'));
  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'find it' } });
  const spoken = speakFrames(frames);
  assert.ok(OVERLAY_LINES.web_search!.includes(spoken[0]!),
    `first speak is a web_search overlay line, got "${spoken[0]}"`);
  assert.equal(spoken.at(-1), 'All done.');
  // OVERLAY HONESTY: the spoken line joins the transcript as the assistant's
  // OWN text on the tool-call message (models don't re-say their own words; a
  // mere fact-note on the tool result was ignored live 2026-08-19).
  const msgs = (ctxs.at(-1)?.messages ?? []) as Array<{ role?: string; content?: unknown }>;
  const assistant = msgs.filter((m) => m.role === 'assistant')
    .find((m) => Array.isArray(m.content)
      && (m.content as Array<{ type?: string }>).some((c) => c.type === 'toolCall'));
  const textPart = (assistant?.content as Array<{ type?: string; text?: string }>)
    ?.find((c) => c.type === 'text');
  assert.ok(textPart && OVERLAY_LINES.web_search!.includes(textPart.text!),
    'the overlay line rides the tool-call message as assistant text');
});

test('voice overlay: tools with their own feedback (absent from the map) stay silent', async () => {
  const { session, frames, bus } = makeSession(toolFirstScripts('set_face', { expression: 'happy' }));
  bus.on('agent', (m) => {   // phone acks the rpc tool-call
    if (m.kind !== 'tool-call' || m.source !== 'station') return;
    const p = m.payload as { reqId: string; toolCallId: string };
    queueMicrotask(() => bus.publish({
      topic: 'agent', kind: 'tool-result', source: 'phone-hw-1',
      payload: { reqId: p.reqId, toolCallId: p.toolCallId, content: 'face set', isError: false },
    }));
  });
  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'smile' } });
  assert.deepEqual(speakFrames(frames), ['All done.'], 'no overlay for a self-announcing tool');
});

test('voice overlay: never fires once the model has spoken, and never on non-user turns', async () => {
  // prose BEFORE the tool call → the head is covered, no overlay
  const { session, frames } = makeSession([
    (s) => {
      const m = assistant('Checking now. ');
      m.content.push({ type: 'toolCall', id: 'call-1', name: 'get_date_time', arguments: {} });
      m.stopReason = 'toolUse';
      s.push({ type: 'start', partial: assistant('') });
      s.push({ type: 'text_delta', contentIndex: 0, delta: 'Checking now. ', partial: m });
      s.push({ type: 'toolcall_end', contentIndex: 0, toolCall: m.content[0] as never, partial: m });
      s.push({ type: 'done', reason: 'toolUse', message: m });
      s.end(m);
    },
    toolFirstScripts('get_date_time')[1]!,
  ]);
  await session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'time?' } });
  assert.deepEqual(speakFrames(frames), ['Checking now.', 'All done.']);

  // task-triggered turn → no overlay even on a silent tool-first head
  const b = makeSession(toolFirstScripts('get_date_time'));
  await b.session.handleTurnRequest({ turnId: 't2', trigger: { kind: 'task', text: 'tick' } });
  assert.deepEqual(speakFrames(b.frames), ['All done.']);
});

test('voice overlay on overheard turns: probe tools stay silent, committed tools speak', async () => {
  // followup-window + PROBE tool (recall_memory): the model may be deciding
  // whether the chatter concerns it — the overlay must not speak first
  const a = makeSession(toolFirstScripts('recall_memory'));
  await a.session.handleTurnRequest({ turnId: 't1', trigger: { kind: 'user', text: 'hm', via: 'followup-window' } });
  assert.deepEqual(speakFrames(a.frames), ['All done.'], 'probe tool silent on overheard');

  // followup-window + COMMITTED tool (web_search): the model decided to act —
  // overlay covers the head (the 15.5s-silent-followup case)
  const b = makeSession(toolFirstScripts('web_search'));
  await b.session.handleTurnRequest({ turnId: 't2', trigger: { kind: 'user', text: 'find it', via: 'followup-window' } });
  const spoken = speakFrames(b.frames);
  assert.ok(OVERLAY_LINES.web_search!.includes(spoken[0]!), `committed tool overlays, got "${spoken[0]}"`);
});
