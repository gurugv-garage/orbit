/**
 * Headless bench runner — the same runSuite the REST `/api/bench/run` mount
 * drives, without needing the Brain server up. Written so a long run can sit in
 * tmux and be checked later: every case prints a line as it finishes, and the
 * snapshot lands in results/ exactly like a console-triggered run.
 *
 *   npm run bench:cli -- --models gemini-2.5-flash,local-qwen35 --runs 2 --no-grade
 *
 * Model names come from bench/models.json (the `model` field is a resolveModel
 * spec, so "openai-compatible/<id>@<url>" points at a local llama-server).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadCases } from './cases.js';
import { runSuite } from './runner.js';
import type { BenchModelSpec, Snapshot } from './types.js';

const DIR = dirname(fileURLToPath(import.meta.url));
const RESULTS = join(DIR, 'results');
const MODELS_FILE = join(DIR, 'models.json');

/** Provider keys live in brain/.env, which only main.ts reads — a standalone
 *  run must load it too or every cloud model fails with "No API key". Same
 *  rule as main.ts: a real environment variable wins. */
function loadDotEnv(): void {
  try {
    const path = new URL('../../../../.env', import.meta.url).pathname;
    let n = 0;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (line.trim().startsWith('#')) continue;
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      if (process.env[m[1]!] == null) process.env[m[1]!] = m[2]!;
      n++;
    }
    console.log(`[bench] .env: ${n} key(s) loaded`);
  } catch {
    console.log('[bench] .env: none (provider keys must come from the environment)');
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string): boolean => process.argv.includes(`--${name}`);

async function main(): Promise<void> {
  loadDotEnv();
  const all = JSON.parse(readFileSync(MODELS_FILE, 'utf8')) as BenchModelSpec[];
  const want = arg('models')?.split(',').map((s) => s.trim()).filter(Boolean);
  const models = want?.length ? all.filter((m) => want.includes(m.name)) : all;
  if (!models.length) {
    console.error(`no models matched. available: ${all.map((m) => m.name).join(', ')}`);
    process.exit(1);
  }

  let cases = loadCases();
  const caps = arg('caps')?.split(',').map((s) => s.trim()).filter(Boolean);
  if (caps?.length) cases = cases.filter((c) => caps.includes(c.capability));

  const runs = Number(arg('runs') ?? 3);
  const snapshot = arg('snapshot')
    ?? `run-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;

  console.log(`[bench] ${models.length} model(s) × ${cases.length} case(s) × ${runs} run(s)`);
  console.log(`[bench] models: ${models.map((m) => m.name).join(', ')}`);
  console.log(`[bench] snapshot: ${snapshot}\n`);

  const t0 = Date.now();
  let done = 0;
  const total = models.length * cases.length;
  const snap: Snapshot = await runSuite({
    snapshot, models, cases, note: arg('note'),
    hooks: {
      runsPerCase: runs,
      noGrade: has('no-grade'),
      onCase: (model, caseId, passRate) => {
        done += 1;
        const mark = passRate === 1 ? 'PASS' : passRate === 0 ? 'FAIL' : 'FLAKY';
        const el = Math.round((Date.now() - t0) / 1000);
        console.log(`[${String(done).padStart(3)}/${total}] ${mark.padEnd(5)} ${model} · ${caseId} (${Math.round(passRate * 100)}%) ${el}s`);
      },
      onGrading: (model) => console.log(`[bench] grading ${model} …`),
    },
  });

  const file = `${snapshot}.json`;
  writeFileSync(join(RESULTS, file), JSON.stringify(snap, null, 1));

  // append to the index the console viewer reads. Re-running a snapshot NAME
  // overwrites its file, so drop any existing row for it first — otherwise the
  // console shows one row per attempt, all pointing at the same (newest) file
  // while displaying the older attempts' notes.
  let idx: Array<Record<string, unknown>> = [];
  try { idx = JSON.parse(readFileSync(join(RESULTS, 'index.json'), 'utf8')); } catch { /* fresh */ }
  idx = idx.filter((e) => e.file !== file);
  idx.unshift({ file, snapshot, ts: snap.run.ts, note: snap.run.note });
  writeFileSync(join(RESULTS, 'index.json'), JSON.stringify(idx, null, 1));

  console.log(`\n[bench] wrote ${join(RESULTS, file)}`);
  for (const m of snap.models) {
    const flat = m.cases.flatMap((c) => c.runs);
    const passed = flat.filter((r) => r.pass).length;
    console.log(`[bench] ${m.name}: ${passed}/${flat.length} = ${Math.round((100 * passed) / Math.max(flat.length, 1))}%`);
    for (const i of m.issues) console.log(`[bench]   issue: ${i}`);
  }
  console.log('[bench] DONE');
}

main().catch((err) => { console.error('[bench] FAILED', err); process.exit(1); });
