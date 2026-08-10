#!/usr/bin/env node
/**
 * Guard the dev port before `npm run dev` — and REFUSE to start a second server
 * on a port that is already serving.
 *
 * This used to silently kill whatever held the port. That is how you end up with
 * several stations half-running: the killed process is the station CHILD, but its
 * `tsx watch` PARENT survives with a live file watcher, so the next edit makes
 * every leftover watcher restart a child and race for the port. Found three
 * watchers from one morning that way, and the churn is not harmless — a station
 * that restarts mid-utterance loses the "the bot is speaking" state that holds
 * the mic gate up, so the bot's own voice can come back in as user speech.
 *
 * Default: if the port is serving, print who has it and EXIT NON-ZERO.
 * Takeover: `STATION_FORCE_PORT=1 npm run dev` kills the holder AND its parent
 * watcher, so no orphan is left behind. (It must be the ENV var, not a flag —
 * `npm run dev -- --force` passes args to `dev`, never to `predev`, so a flag
 * silently never arrives here.)
 *
 * Usage: node scripts/free-port.mjs [port] [--force]
 */
import { execSync } from 'node:child_process';

const argv = process.argv.slice(2);
const force = argv.includes('--force') || process.env.STATION_FORCE_PORT === '1';
const port = Number(argv.find((a) => /^\d+$/.test(a)) || process.env.PORT || 8099);

const sh = (cmd) => {
  try { return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
  catch { return ''; }
};

/** pids LISTENING on the port (never clients). */
const pidsOnPort = (p) =>
  (sh(`lsof -tiTCP:${p} -sTCP:LISTEN`) || '').split('\n').map(Number).filter(Boolean);

/** every `tsx watch … src/main.ts` in this checkout, with its child count. */
function watchers() {
  const out = sh("ps -eo pid,ppid,command | grep '[t]sx watch' | grep 'src/main.ts'");
  return out ? out.split('\n').map((l) => {
    const [pid, ppid] = l.trim().split(/\s+/);
    return { pid: Number(pid), ppid: Number(ppid) };
  }) : [];
}

const holders = pidsOnPort(port);
const wat = watchers();

// Report leftover watchers even when the port is free — an orphan with no child
// is invisible until the next edit, when it wakes up and fights for the port.
if (wat.length > 1) {
  console.log(`[port] NOTE: ${wat.length} dev watchers are running for this checkout `
    + `(pids ${wat.map((w) => w.pid).join(', ')}). More than one means every file edit `
    + 'restarts several stations at once. Use --force to clear them.');
}

if (holders.length === 0) {
  if (force && wat.length) {
    for (const w of wat) { try { process.kill(w.pid, 'SIGTERM'); } catch { /* gone */ } }
    console.log(`[port] --force: cleared ${wat.length} leftover watcher(s)`);
  }
  process.exit(0);                     // port free — the normal case
}

if (!force) {
  const who = holders.map((pid) => `${pid} (${sh(`ps -o command= -p ${pid}`).slice(0, 60) || 'unknown'})`);
  console.error('');
  console.error(`  ✗ port ${port} is already serving — refusing to start a second station.`);
  console.error(`    held by: ${who.join(', ')}`);
  console.error('');
  console.error('    That is almost always a station you already have running. Use it, or:');
  console.error(`      STATION_FORCE_PORT=1 npm run dev   # stop the running one (+ its watcher) and take over`);
  console.error('      PORT=8100 npm run dev              # run alongside it on another port');
  console.error('');
  process.exit(1);
}

// --force: take the port AND take the parent watcher with it, so the next edit
// does not wake an orphan that restarts a competing child.
const parents = new Set();
for (const pid of holders) {
  const ppid = Number(sh(`ps -o ppid= -p ${pid}`));
  if (ppid > 1) parents.add(ppid);
}
for (const w of wat) parents.add(w.pid);

console.log(`[port] takeover: stopping pid(s) ${holders.join(', ')} and watcher(s) ${[...parents].join(', ')}`);
for (const pid of [...holders, ...parents]) {
  try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
}

const deadline = Date.now() + 2_000;
while (Date.now() < deadline && pidsOnPort(port).length > 0) sh('sleep 0.1');
for (const pid of pidsOnPort(port)) {
  try { process.kill(pid, 'SIGKILL'); } catch { /* */ }
}
if (pidsOnPort(port).length > 0) {
  console.error(`[port] could not free ${port} — still held. Check manually: lsof -iTCP:${port} -sTCP:LISTEN`);
  process.exit(1);
}
