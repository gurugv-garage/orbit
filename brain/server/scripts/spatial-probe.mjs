#!/usr/bin/env node
/**
 * spatial-probe — CLI for the DEV-ONLY spatial-memory measurement harness.
 * The Brain must be running with SPATIAL_PROBE=1 (it drives the body).
 * Plan and what the numbers mean: docs/inprogress/spatial-memory.md
 *
 *   run <bot> <runId> [--describe] ["note"]   sweep and capture
 *   list                                      captured runs
 *   find <runId> <thing> [<thing> ...]        can you get a thing back? (unknown 1)
 *   compare <runA> <runB>                     per-direction distances (unknown 2)
 *
 * `find` is the retrieval measurement: a fingerprint cannot be searched by a
 * word, so the description written at sweep time is the ONLY route from "the
 * fan" to a head angle. It reports how many named things survive into the text,
 * and prints the misses so a human can judge whether the thing is in there under
 * another name ("exercise equipment" for gym rings) or simply absent.
 */

const BASE = process.env.STATION_URL ?? process.env.BRAIN_URL ?? 'http://127.0.0.1:8099';
const API = `${BASE.replace(/\/$/, '')}/api/spatial-probe`;

const f3 = (n) => (Number.isFinite(n) ? n.toFixed(4) : '—');
const die = (msg) => { console.error(`✗ ${msg}`); process.exit(1); };

async function call(path, init) {
  let res;
  try { res = await fetch(`${API}${path}`, init); }
  catch { return die(`cannot reach the Brain at ${BASE} — is it running?`); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return die(body.error ?? `HTTP ${res.status}`);
  return body;
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'run') {
  const rest = args.filter((a) => a !== '--describe');
  const describe = args.includes('--describe');
  const [bot, runId, note] = rest;
  if (!bot || !runId) die('usage: run <bot> <runId> [--describe] ["note"]');
  console.log(`▸ sweeping ${bot} as run '${runId}' — drives the body for ~90s${describe ? ', plus one vision call per direction' : ''}. Keep out of frame.`);
  const m = await call('/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bot, runId, describe, ...(note ? { note } : {}) }),
  });
  const ok = m.sectors.length - m.skipped;
  console.log(`✓ ${runId}: ${ok}/${m.sectors.length} sectors captured${m.skipped ? `, ${m.skipped} skipped` : ''}`);
  for (const s of m.sectors.filter((x) => x.error)) console.log(`  skip ${s.pan}x${s.tilt}: ${s.error}`);

} else if (cmd === 'list') {
  const runs = await call('/runs');
  if (!runs.length) console.log('(no runs yet)');
  for (const r of runs) {
    console.log(`${r.runId.padEnd(12)} ${r.bot.padEnd(14)} ${r.startedAt.slice(0, 19)}  ${r.sectors} sectors${r.skipped ? ` (${r.skipped} skipped)` : ''}${r.note ? `  — ${r.note}` : ''}`);
  }

} else if (cmd === 'find') {
  const [runId, ...things] = args;
  if (!runId || !things.length) die('usage: find <runId> <thing> [<thing> ...]\n  e.g. find desk "fan" "gym rings" "monitor"');
  const m = await call(`/run/${runId}`);
  if (!m.described) die(`run '${runId}' has no descriptions — re-run with --describe`);

  const norm = (t) => String(t ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const withText = m.sectors.filter((s) => s.text);
  if (!withText.length) die('no direction has a description — every vision call failed?');

  const results = things.map((thing) => {
    const q = norm(thing);
    const words = q.split(' ').filter(Boolean);
    const hits = withText
      .map((s) => {
        const t = norm(s.text);
        if (t.includes(q)) return { s, how: 'phrase' };
        if (words.length > 1 && words.every((w) => t.includes(w))) return { s, how: 'words' };
        return null;
      })
      .filter(Boolean);
    return { thing, hits };
  });

  console.log(`Run '${runId}' — ${withText.length}/${m.sectors.length} directions described\n`);
  for (const r of results) {
    if (!r.hits.length) { console.log(`  ✗ ${r.thing}`); continue; }
    const where = r.hits.map((h) => `${h.s.pan}x${h.s.tilt}`).join(', ');
    const loose = r.hits.every((h) => h.how === 'words') ? '  (words apart, not the phrase)' : '';
    console.log(`  ✓ ${r.thing.padEnd(22)} ${where}${loose}`);
  }

  const found = results.filter((r) => r.hits.length).length;
  const multi = results.filter((r) => r.hits.length > 1).length;
  console.log(`\n  findable: ${found}/${results.length}`);
  if (multi) console.log(`  ${multi} matched more than one direction — expected where views overlap, ambiguous otherwise.`);

  const missed = results.filter((r) => !r.hits.length);
  if (missed.length) {
    console.log(`\n  ${missed.length} not found by name. They may still be described in other words —`);
    console.log('  read the descriptions below and judge. That judgement is the measurement:');
    console.log('  a thing described as something else is a partial win; a thing simply absent is not.\n');
    for (const s of withText) console.log(`  ${String(s.pan).padStart(4)}x${String(s.tilt).padStart(3)}  ${s.text}`);
  }
  console.log('\n  Next: for the ones found, does that direction actually put the thing in frame?');
  console.log(`  Frames are in .data/spatial-probe/${runId}/frames/`);

} else if (cmd === 'compare') {
  const [a, b] = args;
  if (!a || !b) die('usage: compare <runA> <runB>');
  const c = await call(`/compare?a=${a}&b=${b}&top=8`);
  console.log(`${a} vs ${b} — ${c.compared} sectors compared${c.missing.length ? `, ${c.missing.length} missing` : ''}`);
  const s = c.stats;
  console.log(`  min ${f3(s.min)}  p50 ${f3(s.p50)}  p90 ${f3(s.p90)}  p95 ${f3(s.p95)}  max ${f3(s.max)}  mean ${f3(s.mean)}`);
  console.log('  loudest sectors:');
  for (const r of c.top) console.log(`    ${String(r.pan).padStart(4)}x${String(r.tilt).padStart(3)}  ${f3(r.d)}`);

} else if (cmd === 'verdict') {
  const [A, B, ...rungs] = args;
  if (!A || !B || !rungs.length) {
    die('usage: verdict <baseline> <drift> <rung:panXtilt> [<rung:panXtilt> ...]\n' +
        '  e.g. verdict A B L1:40x0 L2:40x0 L3:-20x0 L4:40x0');
  }

  // No single threshold is reported, deliberately. What a false alarm costs
  // versus what a miss costs depends on what is being asked -- "mention it if
  // you notice something" and "tell me if the place catches fire" want opposite
  // ends of this dial. So the output is the whole trade-off; a feature picks
  // its own point on it.
  const noise = await call(`/compare?a=${A}&b=${B}&top=5`);
  const noiseD = noise.all.map((r) => r.d);
  if (!noiseD.length) die('the untouched run has no comparable directions -- check both runs captured');

  const ladder = [];
  for (const spec of rungs) {
    const [name, sector] = spec.split(':');
    if (!sector) die(`'${spec}' should look like L2:40x0 -- a run id, a colon, then the staged direction`);
    const c = await call(`/compare?a=${A}&b=${name}&top=5`);
    const hit = c.all.find((r) => `${r.pan}x${r.tilt}` === sector);
    if (!hit) die(`direction '${sector}' not found comparing ${A} to ${name}`);
    ladder.push({ name, sector, d: hit.d });
  }

  console.log(`Untouched room (${A} vs ${B}) -- ${noise.compared} directions, only the light changed`);
  console.log(`  median ${f3(noise.stats.p50)}   worst ${f3(noise.stats.max)}\n`);
  console.log('Staged changes, distance at the staged direction:');
  for (const r of ladder) console.log(`  ${r.name.padEnd(4)} ${r.sector.padEnd(7)} ${f3(r.d)}`);

  // Sweep the dial across everything either distribution reaches.
  const lo = Math.min(...noiseD, ...ladder.map((r) => r.d));
  const hi = Math.max(...noiseD, ...ladder.map((r) => r.d));
  const STEPS = 12;
  console.log('\nThe dial -- pick the row your use case can live with:');
  console.log(`  ${'sensitivity'.padEnd(12)} ${'false alarms'.padEnd(13)} catches`);
  const seen = new Set();
  for (let i = 0; i <= STEPS; i++) {
    const t = lo + ((hi - lo) * i) / STEPS;
    const fa = noiseD.filter((d) => d >= t).length;
    const caught = ladder.filter((r) => r.d >= t).map((r) => r.name);
    const key = `${fa}|${caught.join(',')}`;
    if (seen.has(key)) continue;          // collapse identical rows
    seen.add(key);
    const faTxt = `${fa}/${noiseD.length}`;
    console.log(`  ${f3(t).padEnd(12)} ${faTxt.padEnd(13)} ${caught.length ? caught.join(' ') : '(nothing)'}`);
  }
  console.log('\n  false alarms = directions in the untouched room that would have fired,');
  console.log('  per sweep. Multiply by your scan cadence to get a rate.');

} else {
  console.log(`spatial-probe — measurement harness for spatial memory

  run <bot> <runId> [--describe] ["note"]
                                 sweep the grid and capture. --describe also asks
                                 the vision model what is in each direction
  list                           show captured runs
  find <runId> <thing> ...       can you get a named thing back out?
  compare <runA> <runB>          per-direction distances between two runs
  verdict <baseline> <drift> <rung:panXtilt> ...
                                 change sensitivity, per setting

UNKNOWN 1 — can you get a thing back by asking for it?
  run <bot> desk --describe "the study"
  find desk "fan" "gym rings" "monitor" "water bottle" "door"
  Counts how many named things survived into the descriptions, and prints the
  misses so you can judge whether they are in there under another name.

UNKNOWN 2 — does it know the desk after a real put-back?
  run <bot> desk           # then carry the dock off and set it back down
  run <bot> putback1
  compare desk putback1    # repeat x5, then x3 into a different room

Brain must run with SPATIAL_PROBE=1.  Base URL: ${BASE}
Full plan: docs/inprogress/spatial-memory.md`);
}
