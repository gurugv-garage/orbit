/**
 * LIVE VALIDATION of the half that actually delivers: does the idle loop RAISE a
 * due errand, speak it, and retire it?
 *
 *     npx tsx src/dev/validate-errand-raise.ts [bot]
 *
 * The setting path (does the tool fire, does the store hold the right thing) is
 * covered by validate-errands.ts. This is the other half, and it was the last
 * thing still unproven — the first live reminder went unraised for eight hours
 * because quiet hours silenced it, and nothing caught that but a person looking
 * at the console.
 *
 * Waiting for the natural cycle is a terrible test loop: idle only runs
 * once the conductor sees five minutes of quiet, then picks every 3–8 minutes.
 * So this drives the SAME task the conductor drives, through the ordinary task
 * REST, with its intervals turned down — no special debug path, nothing that can
 * pass here and fail in production.
 */

import { loadDotEnv } from '../core/env.js';

loadDotEnv(new URL('../../../.env', import.meta.url).pathname, false);

const BOT = process.argv[2] ?? 'dock-redmi';
const BASE = 'http://localhost:8099';
const TAG = Math.random().toString(36).slice(2, 6);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const api = async <T>(path: string, init?: RequestInit): Promise<T> =>
  (await fetch(`${BASE}${path}`, init)).json() as Promise<T>;

interface Errand { id: string; claim: string; window: string; dueAt: number; due: boolean; times: number }
const errands = () => api<{ errands: Errand[] }>(`/api/perception/memory/errands?bot=${BOT}`).then((r) => r.errands);

async function say(text: string) {
  await fetch(`${BASE}/api/brain/${BOT}/debug/hear`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
  });
}

/** Did the bot actually SAY it? The errand turn is tagged `via: errand:<id>`. */
async function spokenFor(id: string): Promise<string | null> {
  const sessions = await api<Array<{ sessionId: string; source: string }>>('/api/observability/sessions');
  const sid = sessions.find((s) => s.source === BOT)?.sessionId;
  if (!sid) return null;
  const s = await api<{ turns: Array<{ trigger: { via?: string }; steps?: Array<{ text?: string }> }> }>(
    `/api/observability/sessions/${sid}`);
  const turn = s.turns.reverse().find((t) => (t.trigger.via ?? '').includes(`errand:${id.slice(0, 8)}`));
  return turn ? (turn.steps ?? []).map((x) => x.text ?? '').join(' ').trim() : null;
}

async function main() {
  if (!(await fetch(`${BASE}/api/bots`).then((r) => r.ok).catch(() => false))) {
    console.error(`no station at ${BASE}`); process.exit(1);
  }
  console.log(`\nvalidating errand DELIVERY on ${BOT} · run tag "${TAG}"\n`);

  // 1. set one the ordinary way, then bring its window forward so it is due now.
  //    (Backdating is the only shortcut here — the alternative is waiting.)
  await say(`Hey orbit, remind me in 30 minutes to rotate the ${TAG} tyres.`);
  let errand: Errand | undefined;
  for (let i = 0; i < 30 && !errand; i++) {
    errand = (await errands()).find((e) => e.claim.toLowerCase().includes(TAG));
    if (!errand) await sleep(2_000);
  }
  if (!errand) { console.error('✗ the errand was never set — the setting path is broken, not delivery'); process.exit(1); }
  console.log(`  set: "${errand.claim}" (${errand.window})`);

  // LET THE TURN FINISH FIRST. An errand is written TWICE for one utterance: the
  // deterministic backstop records it as the turn starts, and the model's own
  // `remind` call dedups into it seconds later. The poll above sees the backstop's
  // row almost immediately, so backdating here raced the model — the tool call
  // landed after, rescheduled the window to +30 min, and the task then reported
  // "none due" forever. That read as a delivery bug for two runs; it was this.
  //
  // So wait for the schedule to STOP MOVING before touching it.
  let stable = 0, lastDueAt = errand.dueAt;
  for (let i = 0; i < 40 && stable < 3; i++) {
    await sleep(2_000);
    const cur = (await errands()).find((e) => e.id === errand!.id);
    if (!cur) { console.error('✗ the errand vanished while settling'); process.exit(1); }
    stable = cur.dueAt === lastDueAt ? stable + 1 : 0;
    lastDueAt = cur.dueAt;
  }
  console.log(`  schedule settled (dueAt stable at ${new Date(lastDueAt).toLocaleTimeString()})`);

  // BACKDATE, THEN HOLD IT THERE. Settling above makes the second write unlikely,
  // not impossible: a slow turn can land the model's tool call after the schedule
  // looked stable, which silently pushes the window back out and the errand then
  // never comes due. Re-assert rather than trusting one POST.
  let due: Errand | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    await api(`/api/perception/memory/errands/${errand.id}/due-now?bot=${BOT}`, { method: 'POST' });
    await sleep(2_000);
    due = (await errands()).find((e) => e.id === errand!.id);
    if (due?.due) break;
    console.log(`  (the schedule moved again — re-applying, attempt ${attempt + 2})`);
  }
  if (!due?.due) { console.error('✗ could not bring the window forward'); process.exit(1); }
  console.log('  window brought forward — it is due now');

  // 2. Let the CONDUCTOR run it, impatiently.
  //
  //    Starting the task by hand does not work and the reason matters: the
  //    conductor owns idle, and the moment a turn is active its rule says
  //    'off', so it kills any instance it finds — including one a test started
  //    ten seconds earlier ([exit] code=null). So the test tunes the conductor
  //    instead of fighting it. That is also the more faithful path: the task
  //    ends up started the same way it is in real life.
  const before = await api<{ entries: Array<{ key: string; value: unknown }> }>('/api/config');
  const prior = before.entries.find((e) => e.key === 'conductor')?.value ?? {};
  const tuned = {
    ...(prior as Record<string, unknown>),
    [BOT]: {
      ...(((prior as Record<string, unknown>)[BOT] as Record<string, unknown>) ?? {}),
      idle: {
        enabled: true, activateAfterMs: 0,       // no five-minute wait for the idle window
        bitMinMs: 3_000, bitMaxMs: 5_000,        // cycle in seconds, not minutes
        quietStartHour: 0, quietEndHour: 0,      // quiet hours are tested in picker.ts
      },
    },
  };
  const restore = async () => {
    await fetch(`${BASE}/api/config`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conductor: prior }),
    }).catch(() => {});
  };
  await fetch(`${BASE}/api/config`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conductor: tuned }),
  });
  console.log('  conductor tuned — it will start idle as soon as the turn settles');

  // WAIT FOR QUIET before starting the clock. The conductor stops idle
  // whenever a turn is active, so a run begun while the bot is still speaking
  // (the previous run's reminder, say) watches its task get killed on spawn and
  // reports a failure that is entirely the harness's own doing.
  for (let i = 0; i < 40; i++) {
    const p = await api<{ state?: string }>(`/api/brain/${BOT}/profile`).catch(() => ({ state: undefined }));
    if (p.state === 'idle') break;
    await sleep(3_000);
  }

  // 3. it should raise it, speak it, and retire it (a one-shot is done once told)
  //
  //    The errand clock defers while the bot is mid-conversation, which is
  //    correct — and means a run started on the heels of the previous one can
  //    spend its first stretch waiting for `followup` to lapse. Report what is
  //    actually blocking rather than just timing out, so a slow pass is
  //    distinguishable from a broken one.
  let raised = false;
  let stillDue = 0;
  for (let i = 0; i < 70 && !raised; i++) {
    await sleep(3_000);
    const rows = await errands();
    raised = !rows.some((e) => e.id === errand!.id);
    if (!raised && i > 0 && i % 20 === 0) {
      const state = await api<{ state?: string }>(`/api/brain/${BOT}/profile`).catch(() => ({ state: '?' }));
      stillDue = rows.filter((e) => e.id === errand!.id && e.due).length;
      console.log(`  … ${i * 3}s: still pending (due=${stillDue > 0}, bot=${state.state})`);
    }
  }
  // The turn is enqueued when the errand is marked raised, but the LLM takes a
  // few seconds more — checking immediately reports a failure that isn't one.
  let said: string | null = null;
  for (let i = 0; i < 15 && !said; i++) { said = await spokenFor(errand.id); if (!said) await sleep(3_000); }

  console.log('');
  console.log(`  ${raised ? '✓' : '✗'} the errand was raised and retired`);
  console.log(`  ${said ? '✓' : '✗'} the bot actually said it${said ? `: "${said.slice(0, 90)}"` : ''}`);

  // 4. clean up: put the conductor back exactly as it was, clear our errand
  await restore();
  for (const e of await errands()) {
    if (e.claim.toLowerCase().includes(TAG)) {
      await fetch(`${BASE}/api/perception/memory/errands/${e.id}?bot=${BOT}`, { method: 'DELETE' }).catch(() => {});
    }
  }
  console.log('  cleaned up\n');
  process.exit(raised && said ? 0 : 1);
}

void main();
