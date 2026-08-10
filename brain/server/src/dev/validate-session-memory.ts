/**
 * FULL LIVE PASS over the things that carry state between conversations:
 * session start → memory → errands → session end (the note).
 *
 *     npx tsx src/dev/validate-session-memory.ts [bot]
 *
 * Complements the errand-specific harnesses (validate-errands = setting,
 * validate-errand-raise = delivery). This one is about the seams BETWEEN
 * sessions, which is where the worst bugs of 2026-08-10 lived: a note that
 * carried "my reminder tool is not working" into every later prompt, and a
 * session/end that reported success while closing nothing.
 *
 * Every check asserts an OBSERVABLE, not an internal — and, having been burned,
 * it also checks that no tool call FAILED while the outcome looked right.
 */

import { loadDotEnv } from '../core/env.js';

loadDotEnv(new URL('../../../.env', import.meta.url).pathname, false);

const BOT = process.argv[2] ?? 'dock-redmi';
const BASE = 'http://localhost:8099';
const TAG = Math.random().toString(36).slice(2, 6);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const api = async <T>(p: string, init?: RequestInit): Promise<T> =>
  (await fetch(`${BASE}${p}`, init)).json() as Promise<T>;

interface SessionMeta { sessionId: string; turns: number; closedAt?: number; closedBy?: string; summary?: string }
const sessions = () => api<SessionMeta[]>(`/api/brain/${BOT}/sessions`);
const errands = () => api<{ errands: Array<{ id: string; claim: string; window: string; repeat: string | null }> }>(
  `/api/perception/memory/errands?bot=${BOT}`).then((r) => r.errands);
const beliefs = () => api<{ beliefs: Array<{ id: string; claim: string }> }>(
  `/api/perception/memory?bot=${BOT}&limit=500`).then((r) => r.beliefs);

async function say(text: string): Promise<void> {
  await fetch(`${BASE}/api/brain/${BOT}/debug/hear`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
  });
}
/** wait for the bot to finish talking, so turns don't trample each other */
async function settle(budgetMs = 90_000): Promise<void> {
  const until = Date.now() + budgetMs;
  while (Date.now() < until) {
    const p = await api<{ state?: string }>(`/api/brain/${BOT}/profile`).catch(() => ({ state: undefined }));
    if (p.state === 'idle') return;
    await sleep(2_000);
  }
}

const results: Array<{ area: string; name: string; ok: boolean; detail: string }> = [];
function check(area: string, name: string, ok: boolean, detail = ''): void {
  results.push({ area, name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** Any tool call that errored since `since` — an outcome can look right while the tool failed. */
async function toolFailures(since: number): Promise<string[]> {
  const list = await api<Array<{ sessionId: string; source: string }>>('/api/observability/sessions').catch(() => []);
  const sid = list.find((s) => s.source === BOT)?.sessionId;
  if (!sid) return [];
  const s = await api<{ turns: Array<{ at?: number; steps?: Array<{ toolCalls?: Array<{ result?: unknown; error?: unknown }> }> }> }>(
    `/api/observability/sessions/${sid}`).catch(() => ({ turns: [] }));
  const bad: string[] = [];
  for (const t of s.turns ?? []) {
    if (typeof t.at === 'number' && t.at < since) continue;
    for (const st of t.steps ?? []) {
      for (const tc of st.toolCalls ?? []) {
        const text = String(tc.error ?? tc.result ?? '');
        if (/validation failed|not found|must be equal to one of/i.test(text)) bad.push(text.slice(0, 120));
      }
    }
  }
  return bad;
}

async function main(): Promise<void> {
  if (!(await fetch(`${BASE}/api/bots`).then((r) => r.ok).catch(() => false))) {
    console.error(`no station at ${BASE}`); process.exit(1);
  }
  console.log(`\nfull session+memory pass on ${BOT} · run tag "${TAG}"\n`);
  const startedAt = Date.now();

  // ── 1. SESSION START ─────────────────────────────────────────────────────
  console.log('SESSION START');
  await fetch(`${BASE}/api/brain/${BOT}/session/end`, { method: 'POST' }).catch(() => {});
  await sleep(2_000);
  await say(`Hello orbit, this is test run ${TAG}.`);
  await settle();
  const afterOpen = await sessions();
  const live = afterOpen.find((s) => !s.closedAt);
  check('session', 'a fresh session opened', !!live, live ? `${live.sessionId}, ${live.turns} turn(s)` : 'none open');

  // ── 2. MEMORY ────────────────────────────────────────────────────────────
  console.log('\nMEMORY');
  await say(`Hey orbit, remember that my ${TAG} bicycle is kept in the back shed.`);
  await settle();
  await sleep(3_000);
  const stored = (await beliefs()).find((b) => b.claim.toLowerCase().includes(TAG));
  // KNOWN GAP, and a real one: "remember that X" should land immediately via the
  // `remember` tool, and the conversing model often does not call it — the same
  // failure that errands had before a judge was put behind them. Nothing is lost
  // forever (extractBeliefsFromSpan mines the speech on the hourly retention
  // pass), but "immediately" is what the tool is for, so this stays a FAILURE
  // rather than being relaxed to match current behaviour.
  check('memory', 'a told fact is stored immediately (the `remember` tool)', !!stored,
    stored ? `"${stored.claim.slice(0, 50)}"` : 'not in the store — hourly extraction is the only backstop');

  await say(`Hey orbit, where do I keep my ${TAG} bicycle?`);
  await settle();
  const recalled = await api<{ turns: Array<{ steps?: Array<{ text?: string }> }> }>(
    `/api/observability/sessions/${(await api<Array<{ sessionId: string; source: string }>>('/api/observability/sessions'))
      .find((s) => s.source === BOT)!.sessionId}`);
  const lastSaid = (recalled.turns.at(-1)?.steps ?? []).map((s) => s.text ?? '').join(' ');
  // NB: passing here does NOT prove memory — within one session the fact is still
  // in the conversation history. It proves the bot answers correctly, no more.
  check('memory', 'and it is answered correctly (history or memory)', /shed/i.test(lastSaid), `"${lastSaid.slice(0, 70)}"`);

  // ── 3. ERRANDS ───────────────────────────────────────────────────────────
  console.log('\nERRANDS');
  await say(`Hey orbit, remind me in 12 minutes to check the ${TAG} oven.`);
  await settle();
  await say(`Hey orbit, the ${TAG} plants need watering this evening — set that up.`);
  await settle();
  await say(`Hey orbit, every morning ask me about the ${TAG} plan.`);
  await settle();
  await say('Hey orbit, what can you see right now?');   // NOT an errand
  await settle();
  await sleep(5_000);

  const mine = (await errands()).filter((e) => e.claim.toLowerCase().includes(TAG));
  check('errands', 'a spoken delay is kept as a number',
    mine.some((e) => /12 minutes/.test(e.window)), mine.map((e) => e.window).join(' | ') || 'none');
  check('errands', 'a plain request with no "remind me" is caught',
    mine.some((e) => /plant/i.test(e.claim)), 'the phrasing the old regex dropped');
  check('errands', 'a recurring one repeats', mine.some((e) => e.repeat === 'daily'));
  check('errands', 'a question creates no errand', mine.length === 3, `${mine.length} errand(s) for this run`);

  // ── 4. SESSION END + THE NOTE ────────────────────────────────────────────
  console.log('\nSESSION END');
  const closeRes = await api<{ ok: boolean; closed?: boolean; reason?: string }>(
    `/api/brain/${BOT}/session/end`, { method: 'POST' });
  check('session', 'close reports the truth', closeRes.closed === true, JSON.stringify(closeRes));
  // the note is written by two async model calls
  let closed: SessionMeta | undefined;
  for (let i = 0; i < 20 && !closed?.summary; i++) {
    await sleep(3_000);
    closed = (await sessions()).find((s) => s.sessionId === live?.sessionId);
  }
  check('session', 'the closed session got a note', !!closed?.summary,
    closed?.summary ? `"${closed.summary.slice(0, 80)}"` : 'none written');
  const note = closed?.summary ?? '';
  check('session', 'the note says nothing about orbit\'s own condition',
    !/orbit('s)?\s+(reminder|vision|camera|tool|system|internal)|not working|persistent issue/i.test(note),
    note ? '' : '(no note to check)');
  check('session', 'the note is a thread, not a memory dump', note.length <= 400, `${note.length} chars`);

  // ── 5. NOTHING FAILED QUIETLY ────────────────────────────────────────────
  console.log('\nTOOL HEALTH');
  const failures = await toolFailures(startedAt);
  check('tools', 'no tool call failed during the run', failures.length === 0,
    failures.length ? [...new Set(failures)].slice(0, 2).join(' / ') : '');

  // ── cleanup ──────────────────────────────────────────────────────────────
  for (const e of (await errands()).filter((x) => x.claim.toLowerCase().includes(TAG))) {
    await fetch(`${BASE}/api/perception/memory/errands/${e.id}?bot=${BOT}`, { method: 'DELETE' }).catch(() => {});
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  if (passed < results.length) {
    console.log('failed:');
    for (const r of results.filter((x) => !x.ok)) console.log(`  ✗ [${r.area}] ${r.name} — ${r.detail}`);
  }
  console.log('');
  process.exit(passed === results.length ? 0 : 1);
}

void main();
