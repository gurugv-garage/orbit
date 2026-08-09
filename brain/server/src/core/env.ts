/**
 * `.env` loading — one copy.
 *
 * LLM provider keys live in the station's environment (never in device builds —
 * docs/decision-traces/server-brain-impl.md §3.1). For dev convenience they load
 * from a gitignored `brain/.env` (KEY=VALUE lines; a real environment variable
 * always wins).
 *
 * This lived privately in main.ts and was copy-pasted into the dev scripts that
 * needed it, so a standalone script that forgot the copy would silently run
 * without any provider key — which is exactly how an embedder A/B once reported
 * a remote model as "instant" when it was really returning null every time.
 */

import { readFileSync } from 'node:fs';

export function loadDotEnv(path: string, log = true): void {
  // Boot-visible either way: a missing/late-created .env once cost a debugging
  // session (the watcher doesn't watch .env — touch main.ts to reload it).
  try {
    let n = 0;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      if (process.env[m[1]!] == null) process.env[m[1]!] = m[2]!;
      n++;
    }
    if (log) console.log(`  .env: ${n} key(s) loaded`);
  } catch {
    if (log) console.log('  .env: none (provider keys must come from the environment)');
  }
}
