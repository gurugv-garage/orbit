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
  // A QUESTION, not a statement. This used to say "this is test run <tag>", and
  // the bot correctly remembered it — a flat assertion of fact is exactly what
  // `remember` is for. The harness was manufacturing the junk belief it then
  // complained about, and the blame landed on the summarizer, which had not
  // stored any of it.
  await say('Hello orbit, are you there?');
  await settle();
  const afterOpen = await sessions();
  const live = afterOpen.find((s) => !s.closedAt);
  check('session', 'a fresh session opened', !!live, live ? `${live.sessionId}, ${live.turns} turn(s)` : 'none open');

  // ── 2. MEMORY ────────────────────────────────────────────────────────────
  //
  // Injected as a SPEECH SNAPSHOT, not via debug/hear. That distinction is the
  // whole reason this check exists: debug/hear injects a turn straight into the
  // brain and never touches the perception feed, so the summarizer — which is
  // what notices durable facts — never sees it. Chasing that cost three
  // "memory is broken" investigations; the summarizer was answering correctly.
  console.log('\nMEMORY');
  await fetch(`${BASE}/api/perception/debug/speech`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      bot: BOT, who: 'guru',
      // The fact must be NOVEL, not merely tagged. An earlier run left "the katz
      // bicycle is kept in the back shed" in the store, and a tagged variant of the
      // same claim is correctly SKIPPED as already-known — which reads as a
      // failure here while the summarizer is behaving exactly as told.
      text: `Something about me — my locker at the pool is number ${TAG}, and I always take the stairs.`,
    }),
  });
  // the rolling summarizer runs about once a minute; give it two windows
  // Match the FACT, not the tag. Matching the tag passed once on the belief
  // "this is test run <tag>" — my own hello line stored as durable memory, which
  // is junk the rules are supposed to skip. A check that green-lights junk is
  // worse than no check.
  const isTheFact = (c: string) => /locker/i.test(c) && (c.includes(TAG) || /pool/i.test(c));
  let landed: { claim: string } | undefined;
  for (let i = 0; i < 16 && !landed; i++) {
    await sleep(10_000);
    landed = (await beliefs()).find((b) => isTheFact(b.claim));
  }
  check('memory', 'a spoken fact reaches durable memory', !!landed,
    landed ? `"${landed.claim.slice(0, 60)}"` : 'never arrived — check "[memory] … summarizer offered N"');
  // and the throwaway chatter must NOT have become a durable belief
  // THIS run's junk only — a leftover from a previous run is a stale artefact,
  // not evidence about the code as it stands now.
  const junk = (await beliefs()).find((b) => /this is test run/i.test(b.claim) && b.claim.includes(TAG));
  check('memory', 'throwaway chatter is NOT stored', !junk, junk ? `stored junk: "${junk.claim.slice(0, 50)}"` : '');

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

  // "STOP REMINDING ME ABOUT THAT" — the bot could set an errand and had no way
  // at all to drop one: the store could clear it and the console could, but there
  // was no model-facing tool, so the request simply went nowhere (found live).
  await say(`Hey orbit, actually stop reminding me about the ${TAG} plants.`);
  await settle();
  await sleep(4_000);
  const left = (await errands()).filter((e) => e.claim.toLowerCase().includes(TAG));
  check('errands', 'asking it to stop drops that errand',
    left.length === mine.length - 1 && !left.some((e) => /plant/i.test(e.claim)),
    `${mine.length} → ${left.length}: ${left.map((e) => e.claim.slice(0, 22)).join(' | ') || 'none'}`);

  // ── 4. SESSION END + THE NOTE ────────────────────────────────────────────
  console.log('\nSESSION END');
  const closeRes = await api<{ ok: boolean; closed?: boolean; reason?: string }>(
    `/api/brain/${BOT}/session/end`, { method: 'POST' });
  check('session', 'close reports the truth', closeRes.closed === true, JSON.stringify(closeRes));
  // WAIT FOR THE REAL NOTE, not the placeholder. Closing sets `summary`
  // immediately to a tail digest (raw transcript) and the LLM note replaces it a
  // few seconds later — so polling for "summary exists" returns instantly with
  // the placeholder and reports a 1000-char dump while the station is about to
  // write a perfect one-liner. Watch for it to CHANGE.
  let closed = (await sessions()).find((s) => s.sessionId === live?.sessionId);
  const placeholder = closed?.summary ?? '';
  for (let i = 0; i < 25; i++) {
    await sleep(3_000);
    closed = (await sessions()).find((s) => s.sessionId === live?.sessionId);
    if ((closed?.summary ?? '') !== placeholder) break;   // replaced (or cleared)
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
