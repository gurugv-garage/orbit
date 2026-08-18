/**
 * Snapshot persistence. A RUN is one model against the suite — one model, one
 * run, one file. A multi-model invocation therefore writes several run files,
 * not one file holding several models: the viewer compares runs as columns,
 * and a file with two models inside cannot be selected against one another.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Snapshot } from './types.js';

export interface IndexRow { file: string; snapshot: string; ts: string; note: string | null }

/** Split a multi-model snapshot into one run per model. */
export function splitRuns(snap: Snapshot): Array<{ file: string; snap: Snapshot }> {
  return snap.models.map((m) => {
    const id = snap.models.length === 1 ? snap.run.snapshot : `${snap.run.snapshot}--${m.name}`;
    return { file: `${id}.json`, snap: { run: { ...snap.run, snapshot: id }, models: [m] } };
  });
}

/** Write each run + refresh its index row (one row per file, newest first). */
export function persistRuns(snap: Snapshot, dir: string): string[] {
  const runs = splitRuns(snap);
  for (const r of runs) writeFileSync(join(dir, r.file), JSON.stringify(r.snap, null, 1));

  let idx: IndexRow[] = [];
  try { idx = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as IndexRow[]; } catch { /* fresh */ }
  const written = new Set(runs.map((r) => r.file));
  idx = idx.filter((e) => !written.has(e.file));
  for (const r of runs) {
    idx.unshift({ file: r.file, snapshot: r.snap.run.snapshot, ts: r.snap.run.ts, note: r.snap.run.note });
  }
  writeFileSync(join(dir, 'index.json'), JSON.stringify(idx, null, 1));
  return runs.map((r) => r.file);
}
