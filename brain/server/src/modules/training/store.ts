/**
 * Dataset store — `training_*` tables in orbit.db.
 *
 * Two invariants the rest of the workflow depends on:
 *
 *  - FREEZE. A frozen dataset is immutable and carries a content hash, because
 *    a training run or an eval must cite an exact version or nothing downstream
 *    is reproducible.
 *  - PROVENANCE SURVIVES REGENERATION. Items whose target a human corrected are
 *    marked `human` and are skipped by target regeneration — otherwise one
 *    click erases the most valuable labels in the set (they are the only ones
 *    that can push a student past its teacher).
 */

import { createHash } from 'node:crypto';
import { orbitDb } from '../../core/db.js';
import type { Dataset, DatasetItem, Provenance, Split } from './types.js';

let ready = false;
function db() {
  const d = orbitDb();
  if (!ready) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS training_datasets (
        id TEXT PRIMARY KEY, name TEXT, created_at INTEGER,
        frozen INTEGER DEFAULT 0, sha TEXT, targets TEXT, type_id TEXT, notes TEXT
      );
      CREATE TABLE IF NOT EXISTS training_items (
        dataset_id TEXT, id TEXT, split TEXT, tag TEXT, provenance TEXT,
        input TEXT, target TEXT, expect TEXT, expect_source TEXT, reviewed INTEGER DEFAULT 0,
        added_at INTEGER, notes TEXT,
        PRIMARY KEY (dataset_id, id)
      );
      CREATE INDEX IF NOT EXISTS training_items_ds ON training_items(dataset_id);
    `);
    // migration for datasets created before expect_source existed
    const cols = d.prepare('pragma table_info(training_items)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'expect_source')) {
      d.exec('ALTER TABLE training_items ADD COLUMN expect_source TEXT');
    }
    const dcols = d.prepare('pragma table_info(training_datasets)').all() as { name: string }[];
    if (!dcols.some((c) => c.name === 'type_id')) {
      d.exec('ALTER TABLE training_datasets ADD COLUMN type_id TEXT');
    }
    ready = true;
  }
  return d;
}

const rowToDataset = (r: Record<string, unknown>): Dataset => ({
  id: String(r.id), name: String(r.name), createdAt: Number(r.created_at),
  frozen: !!r.frozen, sha: (r.sha as string) ?? null,
  targets: JSON.parse(String(r.targets ?? '{}')) as Record<string, number>,
  typeId: (r.type_id as string) ?? null,
  notes: (r.notes as string) ?? undefined,
});

export function listDatasets(): Dataset[] {
  return (db().prepare('select * from training_datasets order by created_at desc').all() as Record<string, unknown>[])
    .map(rowToDataset);
}

export function getDataset(id: string): Dataset | null {
  const r = db().prepare('select * from training_datasets where id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? rowToDataset(r) : null;
}

export function createDataset(name: string, targets: Record<string, number> = {}, typeId?: string): Dataset {
  const id = `ds-${Date.now().toString(36)}`;
  db().prepare('insert into training_datasets (id,name,created_at,frozen,sha,targets,type_id) values (?,?,?,0,null,?,?)')
    .run(id, name, Date.now(), JSON.stringify(targets), typeId ?? null);
  return getDataset(id)!;
}

export class FrozenError extends Error {
  constructor(id: string) { super(`dataset ${id} is frozen — duplicate it to keep editing`); }
}

function assertMutable(id: string): void {
  if (getDataset(id)?.frozen) throw new FrozenError(id);
}

export function items(datasetId: string, split?: Split): DatasetItem[] {
  const sql = split
    ? 'select * from training_items where dataset_id = ? and split = ? order by added_at'
    : 'select * from training_items where dataset_id = ? order by added_at';
  const rows = (split ? db().prepare(sql).all(datasetId, split) : db().prepare(sql).all(datasetId)) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id), datasetId: String(r.dataset_id), split: r.split as Split,
    tag: String(r.tag), provenance: r.provenance as Provenance,
    input: JSON.parse(String(r.input ?? '{}')),
    target: r.target ? JSON.parse(String(r.target)) : null,
    expect: r.expect ? JSON.parse(String(r.expect)) : null,
    expectSource: (r.expect_source as 'proposed' | 'human' | null) ?? null,
    reviewed: !!r.reviewed, addedAt: Number(r.added_at),
    notes: (r.notes as string) ?? undefined,
  }));
}

export interface AddResult { added: number; skippedDuplicate: number; skippedPresent: number }

/** Add items, collapsing duplicates by a caller-supplied key. */
export function addItems(
  datasetId: string,
  incoming: Array<Omit<DatasetItem, 'datasetId' | 'addedAt'> & { dedupKey: string }>,
): AddResult {
  assertMutable(datasetId);
  const d = db();
  const existing = new Set((d.prepare('select id from training_items where dataset_id = ?').all(datasetId) as { id: string }[]).map((r) => r.id));
  const seenKeys = new Set<string>();
  for (const it of items(datasetId)) seenKeys.add(String((it.input as { prompt?: string }).prompt ?? '').toLowerCase());

  const ins = d.prepare(`insert or ignore into training_items
    (dataset_id,id,split,tag,provenance,input,target,expect,expect_source,reviewed,added_at,notes)
    values (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const res: AddResult = { added: 0, skippedDuplicate: 0, skippedPresent: 0 };
  const tx = d.transaction(() => {
    for (const it of incoming) {
      if (existing.has(it.id)) { res.skippedPresent++; continue; }
      if (seenKeys.has(it.dedupKey)) { res.skippedDuplicate++; continue; }
      seenKeys.add(it.dedupKey); existing.add(it.id);
      ins.run(datasetId, it.id, it.split, it.tag, it.provenance,
        JSON.stringify(it.input), it.target ? JSON.stringify(it.target) : null,
        it.expect ? JSON.stringify(it.expect) : null, it.expectSource ?? null,
        it.reviewed ? 1 : 0, Date.now(), it.notes ?? null);
      res.added++;
    }
  });
  tx();
  return res;
}

export function removeItems(datasetId: string, ids: string[]): number {
  assertMutable(datasetId);
  const del = db().prepare('delete from training_items where dataset_id = ? and id = ?');
  let n = 0;
  db().transaction(() => { for (const id of ids) n += del.run(datasetId, id).changes; })();
  return n;
}

/** Patch a field on items. `tag` and `split` are the harvest-time edits. */
export function patchItems(
  datasetId: string, ids: string[], patch: { tag?: string; split?: Split; provenance?: Provenance },
): number {
  assertMutable(datasetId);
  const sets: string[] = []; const args: unknown[] = [];
  if (patch.tag) { sets.push('tag = ?'); args.push(patch.tag); }
  if (patch.split) { sets.push('split = ?'); args.push(patch.split); }
  if (patch.provenance) { sets.push('provenance = ?'); args.push(patch.provenance); }
  if (!sets.length) return 0;
  const stmt = db().prepare(`update training_items set ${sets.join(', ')} where dataset_id = ? and id = ?`);
  let n = 0;
  db().transaction(() => { for (const id of ids) n += stmt.run(...args, datasetId, id).changes; })();
  return n;
}

export function setTargets(datasetId: string, targets: Record<string, number>): void {
  assertMutable(datasetId);
  db().prepare('update training_datasets set targets = ? where id = ?').run(JSON.stringify(targets), datasetId);
}

/** Freeze: hash the content and make it immutable. */
export function freeze(datasetId: string): Dataset {
  assertMutable(datasetId);
  const body = JSON.stringify(items(datasetId).map((i) => [i.id, i.split, i.tag, i.provenance, i.target, i.expect]));
  const sha = createHash('sha256').update(body).digest('hex').slice(0, 12);
  db().prepare('update training_datasets set frozen = 1, sha = ? where id = ?').run(sha, datasetId);
  return getDataset(datasetId)!;
}

/** Copy a (usually frozen) dataset back into an editable draft. */
export function duplicate(datasetId: string, name: string): Dataset {
  const src = getDataset(datasetId);
  if (!src) throw new Error(`no dataset ${datasetId}`);
  const copy = createDataset(name, src.targets);
  addItems(copy.id, items(datasetId).map((i) => ({
    ...i, dedupKey: String((i.input as { prompt?: string }).prompt ?? '').toLowerCase(),
  })));
  return getDataset(copy.id)!;
}

/** Record a review decision on one eval item. */
export function review(
  datasetId: string, id: string,
  verdict: 'accept' | 'reject',
  expect: Record<string, unknown> | null,
  edited: boolean,
): void {
  assertMutable(datasetId);
  if (verdict === 'reject') { removeItems(datasetId, [id]); return; }
  db().prepare('update training_items set expect = ?, expect_source = ?, reviewed = 1 where dataset_id = ? and id = ?')
    .run(expect ? JSON.stringify(expect) : null, edited ? 'human' : 'proposed', datasetId, id);
}

/** Eval-label health: how much of the set is still the machine's own proposal. */
export function reviewStats(datasetId: string): {
  total: number; reviewed: number; pending: number; humanEdited: number; acceptedUnedited: number;
} {
  const ev = items(datasetId, 'eval');
  const reviewed = ev.filter((i) => i.reviewed);
  return {
    total: ev.length,
    reviewed: reviewed.length,
    pending: ev.length - reviewed.length,
    humanEdited: reviewed.filter((i) => i.expectSource === 'human').length,
    acceptedUnedited: reviewed.filter((i) => i.expectSource === 'proposed').length,
  };
}

/** Delete a dataset and everything in it. Frozen sets are deletable — freezing
 *  protects the CONTENT from drifting under a run, not the row from removal. */
export function deleteDataset(datasetId: string): number {
  const d = db();
  const n = (d.prepare('select count(*) c from training_items where dataset_id = ?').get(datasetId) as { c: number }).c;
  d.transaction(() => {
    d.prepare('delete from training_items where dataset_id = ?').run(datasetId);
    d.prepare('delete from training_datasets where id = ?').run(datasetId);
  })();
  return n;
}
