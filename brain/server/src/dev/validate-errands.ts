/**
 * LIVE VALIDATION of the errand path, end to end through a running Brain.
 *
 *     npx tsx src/dev/validate-errands.ts [bot]
 *
 * Drives real utterances at the station and checks what actually lands in the
 * store. Written after three false diagnoses in a row, all of them my test
 * harness rather than the product:
 *
 *  1. RE-USING A PHRASE. The session keeps its message history, so asking twice
 *     for the same reminder reads to the model as a duplicate and it correctly
 *     declines. Every case here uses a claim nobody has ever said.
 *  2. MATCHING ON A KEYWORD. "wait until an errand mentioning 'bread' exists"
 *     matched a row from a PREVIOUS run and printed it before the new write
 *     landed. Every check here waits for the expected VALUE, not for presence.
 *  3. A STALE PROCESS. Verifying against a station started before the edit.
 *     This prints the build it is talking to first.
 */

import { loadDotEnv } from '../core/env.js';

loadDotEnv(new URL('../../../.env', import.meta.url).pathname, false);

const BOT = process.argv[2] ?? 'dock-redmi';
const BASE = 'http://localhost:8099';
/** unique per run, so no case can collide with history or a previous run */
const TAG = Math.random().toString(36).slice(2, 6);

interface Errand {
  id: string; claim: string; window: string; dueAt: number; repeat: string | null;
  due: boolean; times: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function errands(): Promise<Errand[]> {
  const r = await fetch(`${BASE}/api/perception/memory/errands?bot=${encodeURIComponent(BOT)}`);
  return ((await r.json()) as { errands: Errand[] }).errands;
}

/**
 * Did any `errand` TOOL CALL fail this run?
 *
 * The reason this exists: the tool's `when` was an enum, the model sent
 * `when: "in 30 minutes"`, and the call was refused by schema validation — but
 * the deterministic utterance backstop recorded the errand anyway, so every
 * check in this file passed while the bot was telling the user out loud that it
 * could not set the reminder. An outcome-only harness cannot see that. This can.
 */
async function toolFailuresSince(startedAt: number): Promise<string[]> {
  const sessions = await fetch(`${BASE}/api/observability/sessions`).then((r) => r.json())
    .catch(() => []) as Array<{ sessionId: string; source: string }>;
  const sid = sessions.find((s) => s.source === BOT)?.sessionId;
  if (!sid) return [];
  const s = await fetch(`${BASE}/api/observability/sessions/${sid}`).then((r) => r.json())
    .catch(() => ({ turns: [] })) as { turns: Array<{ at?: number; steps?: Array<{ toolCalls?: Array<{ name?: string; result?: unknown; error?: unknown }> }> }> };
  const bad: string[] = [];
  for (const t of s.turns ?? []) {
    if (typeof t.at === 'number' && t.at < startedAt) continue;
    for (const st of t.steps ?? []) {
      for (const tc of st.toolCalls ?? []) {
        const text = String(tc.error ?? tc.result ?? '');
        if (/validation failed|not found|must be equal to one of/i.test(text)) bad.push(text.slice(0, 160));
      }
    }
  }
  return bad;
}

async function say(text: string): Promise<void> {
  await fetch(`${BASE}/api/brain/${encodeURIComponent(BOT)}/debug/hear`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
  });
}

/** Wait for a matching errand, or give up. Matches on the EXPECTED state. */
async function waitFor(pred: (e: Errand) => boolean, budgetMs = 60_000): Promise<Errand | null> {
  const until = Date.now() + budgetMs;
  while (Date.now() < until) {
    const hit = (await errands().catch(() => [])).find(pred);
    if (hit) return hit;
    await sleep(2_000);
  }
  return null;
}

interface Case {
  name: string;
  utter: (mark: string) => string;
  /** what must be true of the stored errand */
  want: (e: Errand) => boolean;
  describe: string;
}

const CASES: Case[] = [
  {
    name: 'minutes',
    utter: (m) => `Hey orbit, remind me in 7 minutes to rinse the ${m} jar.`,
    want: (e) => /in 7 minutes/.test(e.window),
    describe: 'a spoken "in 7 minutes" survives as 7, not a vague bucket',
  },
  {
    name: 'hours',
    utter: (m) => `Hey orbit, remind me in 2 hours to move the ${m} box.`,
    want: (e) => /in 2 hours/.test(e.window),
    describe: '"in 2 hours" becomes 120 minutes',
  },
  {
    name: 'worded delay',
    utter: (m) => `Hey orbit, remind me in an hour to fold the ${m} sheets.`,
    want: (e) => /in 1 hours|in 60 minutes/.test(e.window),
    describe: '"in an hour" is a number too',
  },
  {
    name: 'coarse window',
    utter: (m) => `Hey orbit, remind me tomorrow morning to post the ${m} letter.`,
    want: (e) => e.window === 'tomorrow morning',
    describe: 'no number spoken → the coarse window is kept',
  },
  {
    name: 'recurring',
    utter: (m) => `Hey orbit, every night remind me to wind the ${m} clock.`,
    want: (e) => e.repeat === 'daily',
    describe: 'a repeating errand is marked daily and never expires',
  },
];

async function main() {
  const health = await fetch(`${BASE}/api/bots`).then((r) => r.ok).catch(() => false);
  if (!health) { console.error(`no station at ${BASE} — start it first`); process.exit(1); }
  console.log(`\nvalidating errands on ${BOT} · run tag "${TAG}"\n`);
  const startedAt = Date.now();

  const results: Array<{ name: string; ok: boolean; detail: string }> = [];
  for (const c of CASES) {
    const mark = `${TAG}-${c.name.replace(/\s+/g, '')}`;
    await say(c.utter(mark));
    const hit = await waitFor((e) => e.claim.toLowerCase().includes(mark.toLowerCase()) && c.want(e));
    const any = hit ?? (await errands()).find((e) => e.claim.toLowerCase().includes(mark.toLowerCase()));
    results.push({
      name: c.name,
      ok: !!hit,
      detail: hit ? `window=${hit.window} repeat=${hit.repeat}`
        : any ? `WRONG STATE: window=${any.window} repeat=${any.repeat}`
        : 'no errand stored at all (the tool was not called)',
    });
    console.log(`  ${hit ? '✓' : '✗'} ${c.name.padEnd(15)} ${results.at(-1)!.detail}`);
    if (!hit) console.log(`      expected: ${c.describe}`);
    await sleep(1_500);
  }

  // UPDATE: the same errand asked for again must MOVE, never duplicate.
  const mark = `${TAG}-update`;
  await say(`Hey orbit, remind me in 30 minutes to test the ${mark} alarm.`);
  const first = await waitFor((e) => e.claim.toLowerCase().includes(mark.toLowerCase()));
  await sleep(2_000);
  await say(`Hey orbit, actually remind me in 5 minutes to test the ${mark} alarm instead.`);
  const moved = await waitFor((e) => e.claim.toLowerCase().includes(mark.toLowerCase()) && /in 5 minutes/.test(e.window));
  const all = (await errands()).filter((e) => e.claim.toLowerCase().includes(mark.toLowerCase()));
  const updateOk = !!moved && !!first && moved.id === first.id && all.length === 1;
  results.push({ name: 'update-in-place', ok: updateOk,
    detail: updateOk ? `moved to ${moved!.window}, still one row`
      : `rows=${all.length} ${all.map((e) => e.window).join(' | ')}` });
  console.log(`  ${updateOk ? '✓' : '✗'} ${'update-in-place'.padEnd(15)} ${results.at(-1)!.detail}`);

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed\n`);

  // A GREEN RUN WITH A BROKEN TOOL IS NOT GREEN.
  const failures = await toolFailuresSince(startedAt);
  if (failures.length > 0) {
    console.log(`✗ ${failures.length} tool call(s) FAILED during this run — the backstop hid it:`);
    for (const f of [...new Set(failures)].slice(0, 4)) console.log(`    ${f}`);
    console.log('');
  } else {
    console.log('✓ no tool-call failures during this run\n');
  }
  // leave the store as we found it
  for (const e of await errands()) {
    if (e.claim.toLowerCase().includes(TAG.toLowerCase())) {
      await fetch(`${BASE}/api/perception/memory/errands/${e.id}?bot=${encodeURIComponent(BOT)}`, { method: 'DELETE' });
    }
  }
  console.log('cleaned up this run\'s errands');
  process.exit(passed === results.length && failures.length === 0 ? 0 : 1);
}

void main();
