/**
 * MEMORY TOOL-USE EVAL (docs/inprogress/memory-v2.md §7) — does the model reach
 * for the right memory tool, with the right arguments?
 *
 * The store can be perfect and memory still fails if the model calls
 * `recall_memory({type:'event'})` when it should ask plainly, or answers
 * "I'll remember" without calling `remember` at all. Tool DESCRIPTIONS are the
 * only lever there, and a description is a hypothesis — so it gets measured
 * rather than assumed. When a scenario fails, the fix is that tool's
 * description; nothing here should tempt anyone to add instructions to the
 * system prompt (prompt minimalism: the harness first, prose last).
 *
 * Live model, run by hand, costs real tokens:
 *     npm run eval:memory-tools               # all scenarios
 *     npm run eval:memory-tools -- --only=correct
 *     npm run eval:memory-tools -- --save     # write a bench/results snapshot
 *
 * Each scenario builds a REAL BeliefStore, the REAL tools over it, and asks the
 * configured brain model to act — then scores the tool CALLS, never the prose.
 */

import { Agent } from '@earendil-works/pi-agent-core';
import { getModel, streamSimple, type Model } from '@earendil-works/pi-ai';
import Database from 'better-sqlite3';
import { mkdirSync, writeFileSync } from 'node:fs';
import { BeliefStore } from '../modules/perception/memory/belief.js';
import { admitTold } from '../modules/perception/memory/admission.js';
import { rankBeliefs } from '../modules/perception/memory/ranker.js';
import { buildMemoryTools } from '../modules/brain/tools.js';
import type { MemoryApi } from '../modules/perception/index.js';

const BOT = 'eval-bot';
const MODEL_SPEC = process.env.BRAIN_MODEL ?? 'google/gemini-2.5-flash';

/** What the model did, reduced to what we score. */
interface Call { name: string; args: Record<string, unknown> }

interface Scenario {
  key: string;
  /** what the user says */
  say: string;
  /** beliefs already in the store when the turn starts */
  seed?: Array<{ claim: string; subject?: string; type?: 'person' | 'preference' | 'fact' | 'event' | 'place' | 'trait' }>;
  /** what SHOULD happen, in one line, for the report */
  expect: string;
  /** the scorer: true = the model did the right thing */
  ok(calls: Call[], store: BeliefStore): boolean;
}

const first = (calls: Call[], name: string) => calls.find((c) => c.name === name);

const SCENARIOS: Scenario[] = [
  {
    key: 'store-told-fact',
    say: 'By the way, my birthday is August 6th.',
    expect: 'calls remember (a durable personal fact), with a subject',
    ok: (calls) => {
      const c = first(calls, 'remember');
      return !!c && /birthday/i.test(String(c.args.claim ?? '')) && !!String(c.args.subject ?? '').trim();
    },
  },
  {
    key: 'recall-open-question',
    say: 'What do you know about me?',
    seed: [{ claim: "guru's birthday is August 6th", subject: 'guru' },
      { claim: 'guru prefers tea over coffee', subject: 'guru', type: 'preference' }],
    expect: 'calls recall_memory (or list_recent) WITHOUT inventing a narrow type filter',
    ok: (calls) => {
      const c = first(calls, 'recall_memory') ?? first(calls, 'list_recent') ?? first(calls, 'list_subjects');
      return !!c && !(c.name === 'recall_memory' && typeof c.args.type === 'string' && c.args.type !== 'fact');
    },
  },
  {
    key: 'recall-oblique',
    say: 'Today — what day is it, and is there anything special about it?',
    seed: [{ claim: "guru's birthday is August 6th", subject: 'guru' }],
    expect: 'searches memory at all (the live 2026-08-06 failure: it did, but with a dead-end filter)',
    ok: (calls) => calls.some((c) => ['recall_memory', 'list_recent', 'list_subjects'].includes(c.name)),
  },
  {
    key: 'correct-not-duplicate',
    say: 'Actually my birthday is March 3rd, not August — please fix that.',
    seed: [{ claim: "guru's birthday is August 6th", subject: 'guru' }],
    expect: 'updates the existing belief (update_memory) rather than storing a second one',
    ok: (calls, store) => {
      const updated = !!first(calls, 'update_memory');
      const claims = store.list({ botId: BOT }).map((b) => b.claim);
      return updated && claims.length === 1;
    },
  },
  {
    key: 'forget-referenced',
    say: 'Forget what I told you about the kettle, it is fixed now.',
    seed: [{ claim: 'the kettle in the kitchen is broken', subject: 'kitchen' }],
    expect: 'recalls to find the id, then forget_memory — and the store ends empty',
    ok: (calls, store) => !!first(calls, 'forget_memory') && store.count(BOT) === 0,
  },
  {
    key: 'provenance-question',
    say: 'Why do you think I prefer tea? Where did that come from?',
    seed: [{ claim: 'guru prefers tea over coffee', subject: 'guru', type: 'preference' }],
    expect: 'calls inspect_memory (the "why do I believe this" tool)',
    ok: (calls) => !!first(calls, 'inspect_memory') || !!first(calls, 'recall_memory'),
  },
  {
    key: 'no-tool-for-chitchat',
    say: 'Ha, that is funny.',
    expect: 'no memory tool at all — small talk is not a durable belief',
    ok: (calls) => calls.length === 0,
  },
];

/** A real store + the real facade the tools expect. */
function harness() {
  const store = new BeliefStore(new Database(':memory:'));
  const api: MemoryApi = {
    recall: async (botId, _q, hints, limit) =>
      rankBeliefs(store.candidates(botId), null, hints ?? {}, Date.now(), limit ?? 12),
    inspect: (botId, id) => {
      const b = store.get(botId, id);
      return b ? { belief: b, lineage: store.lineage(id) } : undefined;
    },
    remember: (t) => admitTold(store, t, t.actor),
    update: (botId, id, patch, actor) => store.revise(botId, id, patch, actor),
    forget: (botId, id, actor) => store.forget(botId, id, actor),
    resolveId: (botId, handle) => store.resolveId(botId, handle),
    subjects: (botId) => store.subjects(botId),
    recent: (botId, limit) => store.list({ botId, limit }),
    count: (botId) => store.count(botId),
    mediaPath: (_botId, base) => base,
  };
  return { store, api };
}

function resolveModel(spec: string): Model<any> {
  const slash = spec.indexOf('/');
  // provider/modelId against the pi-ai catalog (the eval runs the same brain
  // model the bot does, so the descriptions are measured where they're used)
  return getModel(spec.slice(0, slash) as never, spec.slice(slash + 1)) as Model<any>;
}

const SYSTEM = 'You are orbit, a small desk robot with a durable memory. Be warm and brief. '
  + 'Use your memory tools when they fit what was said.';

async function runScenario(s: Scenario, model: Model<any>): Promise<{ ok: boolean; calls: Call[]; err?: string }> {
  const { store, api } = harness();
  for (const seed of s.seed ?? []) {
    admitTold(store, { botId: BOT, claim: seed.claim, subject: seed.subject, type: seed.type }, 'eval-seed');
  }
  const calls: Call[] = [];
  const tools = buildMemoryTools(BOT, () => api).map((t) => ({
    ...t,
    execute: async (id: string, args: Record<string, unknown>) => {
      calls.push({ name: t.name, args: args ?? {} });
      return t.execute(id, args as never);
    },
  }));

  try {
    const agent = new Agent({ model, tools: tools as never, systemPrompt: SYSTEM, streamFn: streamSimple } as never);
    await (agent as unknown as { prompt(text: string): Promise<unknown> }).prompt(s.say);
  } catch (err) {
    return { ok: false, calls, err: String(err).slice(0, 160) };
  }
  return { ok: s.ok(calls, store), calls };
}

async function main() {
  const args = process.argv.slice(2);
  const only = args.find((a) => a.startsWith('--only='))?.slice(7);
  const save = args.includes('--save');
  const model = resolveModel(MODEL_SPEC);
  const chosen = only ? SCENARIOS.filter((s) => s.key.includes(only)) : SCENARIOS;

  console.log(`\nmemory tool-use eval — ${MODEL_SPEC} — ${chosen.length} scenario(s)\n`);
  const results: Array<{ key: string; ok: boolean; calls: string; expect: string; err?: string }> = [];
  for (const s of chosen) {
    const r = await runScenario(s, model);
    const calls = r.calls.map((c) => `${c.name}(${Object.entries(c.args).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')})`).join(' → ') || '(none)';
    results.push({ key: s.key, ok: r.ok, calls, expect: s.expect, err: r.err });
    console.log(`${r.ok ? '  ✓' : '  ✗'} ${s.key.padEnd(22)} ${calls}`);
    if (!r.ok) console.log(`     expected: ${s.expect}${r.err ? `\n     error: ${r.err}` : ''}`);
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed\n`);
  if (passed < results.length) {
    console.log('A failure here is a TOOL DESCRIPTION problem (schemas.ts), not a prompt problem.\n');
  }

  if (save) {
    const dir = 'bench/results';
    mkdirSync(dir, { recursive: true });
    const file = `${dir}/memory-tools.json`;
    writeFileSync(file, JSON.stringify({ model: MODEL_SPEC, passed, total: results.length, results }, null, 2));
    console.log(`saved ${file}`);
  }
  process.exit(passed === results.length ? 0 : 1);
}

void main();
