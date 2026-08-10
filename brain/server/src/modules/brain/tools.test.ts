/**
 * force_get_current (docs/perception-to-brain.md 3.2) — the perception PULL tool:
 *  - offered only when the grounding facade is wired (getGrounding present);
 *  - flushes + summarizes the live moment via forceCurrent(bot, streamId);
 *  - passes the bot's live streamId from the turn context;
 *  - surfaces a summarizer error as a thrown tool error (the model narrates it).
 * No LLM, no perception module — a mock PerceptionGroundingApi.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildBotTools, buildMemoryTools, type ToolDeps } from './tools.js';
import type { PerceptionGroundingApi, MemoryApi } from '../perception/index.js';
import type { Belief } from '../perception/memory/belief.js';

const text = (r: { content: readonly unknown[] }) =>
  r.content.map((c) => (c as { text?: string }).text ?? '').join('');

/** Minimal ToolDeps — only what force_get_current touches; the rest are stubs. */
function deps(over: Partial<ToolDeps> = {}): ToolDeps {
  return {
    bot: 'desk-1',
    rpc: {} as never,
    motion: {} as never,
    getFaces: () => undefined,
    getGestures: () => ({}),
    getTurnContext: () => ({ turnId: 't1', streamId: 'cam-0' }),
    ...over,
  };
}

function toolMap(d: ToolDeps) {
  return new Map(buildBotTools(d).map((t) => [t.name, t]));
}

test('force_get_current is NOT offered without a grounding facade', () => {
  const t = toolMap(deps({ getGrounding: undefined }));
  assert.equal(t.has('force_get_current'), false);
});

test('force_get_current flushes+summarizes the live moment and reports it', async () => {
  let calledWith: { bot?: string; streamId?: string } = {};
  const grounding: PerceptionGroundingApi = {
    forBot: async () => undefined,
    async forceCurrent(bot, streamId) {
      calledWith = { bot, streamId };
      return {
        summary: 'Guru is holding a coffee mug and looking at the screen.',
        window: { from: '2026-06-16T14:30:00+05:30', to: '2026-06-16T14:31:00+05:30' },
      };
    },
  };
  const t = toolMap(deps({ getGrounding: () => grounding }));
  assert.ok(t.has('force_get_current'), 'tool offered when grounding is wired');

  const r = await t.get('force_get_current')!.execute('c1', {} as never);
  // passed the bot + the turn's live streamId
  assert.deepEqual(calledWith, { bot: 'desk-1', streamId: 'cam-0' });
  // reports the fresh summary with the IST window clock
  assert.match(text(r), /Right now \(14:30:00–14:31:00 IST\)/);
  assert.match(text(r), /coffee mug/);
});

test('force_get_current surfaces a summarizer error as a thrown tool error', async () => {
  const grounding: PerceptionGroundingApi = {
    forBot: async () => undefined,
    async forceCurrent() {
      return { summary: '', error: 'gemini 503: overloaded', window: { from: 'a', to: 'b' } };
    },
  };
  const t = toolMap(deps({ getGrounding: () => grounding }));
  await assert.rejects(
    () => t.get('force_get_current')!.execute('c1', {} as never),
    /couldn't get a fresh read: gemini 503/,
  );
});

test('force_get_current throws cleanly if perception vanished at call time', async () => {
  // facade getter present but returns undefined (perception module not inited)
  const t = toolMap(deps({ getGrounding: () => undefined }));
  // the tool IS built (getGrounding fn present) but errors when invoked
  assert.ok(t.has('force_get_current'));
  await assert.rejects(
    () => t.get('force_get_current')!.execute('c1', {} as never),
    /perception is not available/,
  );
});

// ── memory tools (memory-v2 §5.3) — a mock MemoryApi captures the calls ──────

const ID = 'abcd1234-5678-90ab-cdef-111122223333';

function mkBelief(over: Partial<Belief> = {}): Belief {
  return {
    id: ID, botId: 'desk-1', type: 'preference', subject: 'guru', claim: 'prefers tea',
    value: null, confidence: 0.8, importance: 0.6, derivation: 'observed', status: 'active',
    createdAt: 1_000, validFrom: 1_000, validTo: null, supersedes: null, lastRecalledAt: null,
    mediaRef: null, embedModel: null, embedDim: null, ...over,
  };
}
const ranked = (b: Belief) => ({ belief: b, score: 0.9,
  parts: { relevance: 0.4, importance: 0.2, recency: 0.2, observed: 0.1, hints: 0 } });

function mockMemory(over: Partial<MemoryApi> = {}): { api: MemoryApi; calls: any } {
  const calls: any = {};
  const api: MemoryApi = {
    recall: async (botId, query, hints, limit) => { calls.recall = { botId, query, hints, limit }; return [ranked(mkBelief())]; },
    inspect: (botId, id) => { calls.inspect = { botId, id }; return { belief: mkBelief(), lineage: [{ sourceKind: 'snapshot', sourceId: 'vision-1' }] }; },
    remember: (t) => { calls.remember = t; return { action: 'stored', id: 'new-id-0000-0000' }; },
    update: (botId, id, patch, actor) => { calls.update = { botId, id, patch, actor }; return 'rev-id-1111-2222'; },
    forget: (botId, id) => { calls.forget = { botId, id }; return true; },
    resolveId: (_botId, handle) => { calls.resolveId = handle; return handle.length >= 32 ? handle : ID; },
    subjects: () => ['guru', 'kitchen'],
    recent: () => [mkBelief()],
    count: () => 1,
    mediaPath: (_botId, base) => `/tmp/nonexistent/${base}`,
    setErrand: (r) => { calls.errand = r; return { id: 'errand-0000-0000', dueAt: 1, updated: false }; },
    dueErrands: () => [],
    deliverErrand: () => 'gone' as const,
    listErrands: () => [],
    cancelErrand: () => true,
    errandFromTurn: async () => null,
    ...over,
  };
  return { api, calls };
}

const memTools = (api?: MemoryApi, utterance?: string) =>
  new Map(buildMemoryTools('desk-1', () => api, () => utterance).map((t) => [t.name, t]));

test('errand: a `when` outside the window list is accepted, never refused', async () => {
  // `when` was an enum, and the model sends what people say — {when: "in 30
  // minutes"} — which failed schema validation, so the call errored and the bot
  // told the user it could not set the reminder. Anything unrecognised now
  // records a vague errand instead; the post-turn judge fixes the timing in
  // place moments later. A promise written down imprecisely beats one refused.
  const a = mockMemory();
  await memTools(a.api).get('errand')!.execute('c', { claim: 'rotate the tyres', when: 'in 30 minutes' } as never);
  assert.equal(a.calls.errand.window, 'soon');

  const b = mockMemory();
  await memTools(b.api).get('errand')!.execute('c', { claim: 'post the letter', when: 'tomorrow morning' } as never);
  assert.equal(b.calls.errand.window, 'tomorrow morning', 'a real window label is kept');

  // a clock time is mechanics, not phrasing — still read
  const c = mockMemory();
  await memTools(c.api).get('errand')!.execute('c', { claim: 'stretch', at: '19:20' } as never);
  assert.ok((c.calls.errand.minutes ?? 0) > 0, 'resolved to a delay');
});
test('errand: with no spoken delay the coarse window is used as-is', async () => {
  const { api, calls } = mockMemory();
  await memTools(api, 'remind me tomorrow morning to call mum')
    .get('errand')!.execute('c', { claim: 'call mum', when: 'tomorrow morning' } as never);
  assert.equal(calls.errand.minutes, undefined);
  assert.equal(calls.errand.window, 'tomorrow morning');
});

test('recall_memory passes the query + hints and renders beliefs with ids', async () => {
  const { api, calls } = mockMemory();
  const r = await memTools(api).get('recall_memory')!.execute('c', { query: 'about guru', type: 'preference' } as never);
  assert.equal(calls.recall.botId, 'desk-1');
  assert.equal(calls.recall.query, 'about guru');
  assert.equal(calls.recall.hints.type, 'preference');
  assert.match(text(r), /prefers tea/);
  assert.match(text(r), /\[abcd1234\]/);            // the handle follow-up tools need
  assert.match(text(r), /conf 0\.80, matters 0\.60/); // BOTH axes, so the model can hedge
});

test('recall_memory: an empty ANSWER never reads as an empty memory', async () => {
  // The v1 dead end: a narrow filter returned nothing and the bot said it had no
  // memories at all — while holding a birthday it had been told. With hints as
  // boosts, reaching zero means the store really is empty of that subject, so the
  // reply must say what DOES exist rather than deny everything.
  const { api } = mockMemory({ recall: async () => [] });
  const r = await memTools(api).get('recall_memory')!.execute('c', { type: 'event' } as never);
  assert.match(text(r), /Nothing came up for that/);
  assert.match(text(r), /about: guru, kitchen/);
  const empty = mockMemory({ recall: async () => [], subjects: () => [], count: () => 0 });
  assert.match(text(await memTools(empty.api).get('recall_memory')!.execute('c', {} as never)),
    /don't have any memories yet/);
});

test('list_subjects + list_recent orient the agent', async () => {
  const t = memTools(mockMemory().api);
  assert.match(text(await t.get('list_subjects')!.execute('c', {} as never)), /guru, kitchen/);
  assert.match(text(await t.get('list_recent')!.execute('c', { limit: 5 } as never)), /prefers tea/);
});

test('inspect_memory tells the truth about provenance', async () => {
  const { api, calls } = mockMemory();
  const r = await memTools(api).get('inspect_memory')!.execute('c', { id: ID } as never);
  assert.equal(calls.inspect.id, ID);
  assert.match(text(r), /someone told you this/);
  assert.match(text(r), /Confidence 0\.80, importance 0\.60/);
  // a DERIVED belief must name what it was worked out from, never claim it was told
  const derived = mockMemory({
    inspect: () => ({ belief: mkBelief({ derivation: 'derived' }), lineage: [{ sourceKind: 'snapshot', sourceId: 'vision@10:00' }] }),
  });
  const d = text(await memTools(derived.api).get('inspect_memory')!.execute('c', { id: ID } as never));
  assert.match(d, /worked it out from 1 thing you perceived \(vision@10:00\)/);
  assert.doesNotMatch(d, /told you/);
});

test('handles resolve through the STORE, and a bad one says what to do', async () => {
  const { api, calls } = mockMemory();
  await memTools(api).get('forget_memory')!.execute('c', { id: 'abcd1234' } as never);
  assert.equal(calls.resolveId, 'abcd1234');
  assert.equal(calls.forget.id, ID);
  const missing = mockMemory({ resolveId: () => undefined });
  await assert.rejects(
    () => memTools(missing.api).get('forget_memory')!.execute('c', { id: 'nope1234' } as never),
    /recall it first/);
});

test('remember stores a told belief; a duplicate reads as already-known', async () => {
  const { api, calls } = mockMemory();
  const r = await memTools(api).get('remember')!.execute('c', { claim: 'likes hiking', subject: 'guru', type: 'preference' } as never);
  assert.equal(calls.remember.claim, 'likes hiking');
  assert.equal(calls.remember.subject, 'guru');
  assert.equal(calls.remember.actor, 'tool:remember');
  assert.match(text(r), /remember that about guru/);
  const dup = mockMemory({ remember: () => ({ action: 'reinforced', id: ID }) });
  assert.match(text(await memTools(dup.api).get('remember')!.execute('c', { claim: 'prefers tea' } as never)),
    /already knew that/);
});

test('update_memory returns the NEW id (v1 left the model holding a dead handle)', async () => {
  const { api, calls } = mockMemory();
  const r = await memTools(api).get('update_memory')!.execute('c', { id: ID, claim: 'now prefers coffee' } as never);
  assert.equal(calls.update.patch.claim, 'now prefers coffee');
  assert.match(text(r), /Updated \[rev-id-1\]/);
});

test('memory tools throw cleanly when the facade is unavailable', async () => {
  const t = memTools(undefined); // getMemory returns undefined
  await assert.rejects(() => t.get('recall_memory')!.execute('c', {} as never), /memory is not available/);
});

// ── move tool timing (docs/decision-traces/motion-speech-timing.md) ─────────
// A fake motion + a scripted speech facade; asserts WHEN dispatch happens
// relative to the gates, and that the tool awaits `done`.

function fakeMotion(log: string[]) {
  return {
    runStepsAwaited(_bot: string, _steps: unknown, _source: string) {
      log.push('dispatch');
      return { status: 'moving: foot→30°', done: Promise.resolve().then(() => { log.push('done'); }) };
    },
  } as never;
}

function speech(log: string[], over: Partial<NonNullable<ToolDeps['speech']>> = {}): NonNullable<ToolDeps['speech']> {
  return {
    textThisStep: () => false,
    takeAnchor: () => undefined,
    waitQuiet: async () => { log.push('waited-quiet'); return 'quiet'; },
    waitAnchor: async (seq: number) => { log.push(`waited-anchor-${seq}`); return 'spoken'; },
    ...over,
  };
}

test('move: tool-call-first (no text this step) dispatches immediately', async () => {
  const log: string[] = [];
  const t = toolMap(deps({ motion: fakeMotion(log), speech: speech(log) }));
  const r = await t.get('move')!.execute('c1', { steps: [{ part: 'foot', degrees: 30 }] } as never);
  assert.deepEqual(log, ['dispatch', 'done']); // no gate consulted
  assert.match(text(r), /moved:/); // past tense — travel completed
});

test('move: text-before-call gates on quiet (announce → then act)', async () => {
  const log: string[] = [];
  const t = toolMap(deps({ motion: fakeMotion(log), speech: speech(log, { textThisStep: () => true }) }));
  await t.get('move')!.execute('c1', { steps: [{ part: 'foot', degrees: 30 }] } as never);
  assert.deepEqual(log, ['waited-quiet', 'dispatch', 'done']);
});

test('move: timing:"now" skips the gate even when text preceded it', async () => {
  const log: string[] = [];
  const t = toolMap(deps({ motion: fakeMotion(log), speech: speech(log, { textThisStep: () => true }) }));
  await t.get('move')!.execute('c1', { steps: [{ part: 'foot', degrees: 30 }], timing: 'now' } as never);
  assert.deepEqual(log, ['dispatch', 'done']);
});

test('move: a [move] anchor wins — gates on that sentence, not on quiet', async () => {
  const log: string[] = [];
  const t = toolMap(deps({
    motion: fakeMotion(log),
    speech: speech(log, { textThisStep: () => true, takeAnchor: () => 4 }),
  }));
  await t.get('move')!.execute('c1', { steps: [{ part: 'foot', degrees: 30 }], timing: 'at_tag' } as never);
  assert.deepEqual(log, ['waited-anchor-4', 'dispatch', 'done']);
});

test('move: timing:"at_tag" with no tag falls back to the quiet gate', async () => {
  const log: string[] = [];
  const t = toolMap(deps({ motion: fakeMotion(log), speech: speech(log) }));
  await t.get('move')!.execute('c1', { steps: [{ part: 'foot', degrees: 30 }], timing: 'at_tag' } as never);
  assert.deepEqual(log, ['waited-quiet', 'dispatch', 'done']);
});

test('move: a cancelled gate skips the motion entirely', async () => {
  const log: string[] = [];
  const t = toolMap(deps({
    motion: fakeMotion(log),
    speech: speech(log, { textThisStep: () => true, waitQuiet: async () => 'cancelled' }),
  }));
  const r = await t.get('move')!.execute('c1', { steps: [{ part: 'foot', degrees: 30 }] } as never);
  assert.equal(log.includes('dispatch'), false);
  assert.match(text(r), /skipped/);
});

test('move: no speech facade (bare harness) keeps the old immediate behavior', async () => {
  const log: string[] = [];
  const t = toolMap(deps({ motion: fakeMotion(log) }));
  const r = await t.get('move')!.execute('c1', { steps: [{ part: 'foot', degrees: 30 }] } as never);
  assert.deepEqual(log, ['dispatch', 'done']);
  assert.match(text(r), /moved:/);
});

test('errands can be listed and cancelled — "stop reminding me about that"', async () => {
  // Found live: the bot could SET an errand and had no way whatsoever to drop
  // one. "Actually stop reminding me about the orchids" left it in place, and
  // there was no tool to call — the store could clear it, the console could,
  // nothing model-facing could.
  const rows = [
    { id: 'aaaaaaaa-1111-2222-3333-444444444444', claim: 'water the orchids', window: 'this evening', repeat: 'daily' },
    { id: 'bbbbbbbb-1111-2222-3333-444444444444', claim: 'call mum', window: 'tomorrow', repeat: null },
  ];
  const cancelled: string[] = [];
  const { api } = mockMemory({
    listErrands: () => rows,
    cancelErrand: (_b, id) => { cancelled.push(id); return true; },
  });
  const tools = memTools(api);

  const listed = await tools.get('list_errands')!.execute('c', {} as never);
  const text = (listed.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('');
  assert.match(text, /water the orchids/);
  assert.match(text, /aaaaaaaa/, 'the handle is offered so it can be cancelled');

  await tools.get('cancel_errand')!.execute('c', { id: 'aaaaaaaa' } as never);
  assert.deepEqual(cancelled, [rows[0]!.id], 'the 8-char handle resolves to the full id');

  // a wrong handle must NOT guess — it says which ones exist
  await assert.rejects(
    () => tools.get('cancel_errand')!.execute('c', { id: 'zzzzzzzz' } as never),
    /no errand with handle/);
});

test('cancelling when nothing is pending says so plainly', async () => {
  const { api } = mockMemory({ listErrands: () => [] });
  await assert.rejects(
    () => memTools(api).get('cancel_errand')!.execute('c', { id: 'abc' } as never),
    /no errands to cancel/);
});
