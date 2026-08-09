/**
 * BeliefStore (memory-v2 §3, §4) against in-memory sqlite. No network anywhere
 * — the store never embeds (insert-first), so these are plain synchronous
 * assertions.
 *
 * The bulk of this file is REGRESSION COVERAGE for the v1 failures the rewrite
 * exists to kill: id handles that stopped resolving after an update, mutators
 * that crossed bots, a revise race that forked beliefs, dedup that downgraded
 * a told fact, and a corrupt row that bricked every read.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { BeliefStore, cosine, normSubject, sameClaim } from './belief.js';

const BOT = 'desk-1';
const OTHER = 'desk-2';
const store = () => new BeliefStore(new Database(':memory:'));

/** A told belief (Lane A defaults, §4.1). */
const told = (s: BeliefStore, claim: string, subject = 'guru', bot = BOT) =>
  s.remember({ botId: bot, type: 'fact', subject, claim, confidence: 0.95, importance: 0.8, derivation: 'observed' },
    'tool:remember');

test('primitives: cosine, normSubject, sameClaim', () => {
  assert.equal(cosine(new Float32Array([1, 0]), new Float32Array([1, 0])), 1);
  assert.equal(cosine(new Float32Array([1, 0]), new Float32Array([0, 1])), 0);
  assert.equal(cosine(new Float32Array([1, 1]), new Float32Array([1])), 0, 'dimension mismatch = 0, never partial');
  assert.equal(normSubject('  Guru  GV '), 'guru gv');
  assert.ok(sameClaim('prefers tea over coffee', 'prefers tea, not coffee'));
  // the v1 bug: 0.6 overlap let a vague party claim capture a dated birthday fact
  assert.ok(!sameClaim("guru's birthday is March 3", "guru's birthday party was fun"),
    'a vague restatement must NOT count as the same claim');
});

test('remember: stores both axes, defaults active, logs the op', () => {
  const s = store();
  const id = told(s, 'prefers tea');
  const b = s.get(BOT, id)!;
  assert.equal(b.claim, 'prefers tea');
  assert.equal(b.confidence, 0.95);
  assert.equal(b.importance, 0.8);
  assert.equal(b.derivation, 'observed');
  assert.equal(b.status, 'active');
  assert.equal(b.subject, 'guru');
  const ops = s.ops(BOT);
  assert.equal(ops.length, 1);
  assert.equal(ops[0]!.op, 'remember');
  assert.equal(ops[0]!.actor, 'tool:remember');
  assert.equal(ops[0]!.confAfter, 0.95);
});

test('derived beliefs REQUIRE lineage (v1 wrote them bare → inspect lied)', () => {
  const s = store();
  assert.throws(() => s.remember(
    { botId: BOT, type: 'fact', claim: 'there is a pull-up bar', confidence: 0.5, importance: 0.6, derivation: 'derived' },
    'extractor'), /lineage/);
  const id = s.remember(
    { botId: BOT, type: 'fact', claim: 'there is a pull-up bar', confidence: 0.5, importance: 0.6,
      derivation: 'derived', lineage: [{ sourceKind: 'snapshot', sourceId: 'vision@1' }] }, 'extractor');
  assert.deepEqual(s.lineage(id), [{ sourceKind: 'snapshot', sourceId: 'vision@1' }]);
});

test('revise: supersede chain, history kept, op records the delta', () => {
  const s = store();
  const id = told(s, "guru's birthday is March 3");
  const newId = s.revise(BOT, id, { claim: "guru's birthday is August 6" }, 'tool:update_memory')!;
  assert.ok(newId && newId !== id);
  assert.equal(s.get(BOT, id)!.status, 'revised');
  const head = s.get(BOT, newId)!;
  assert.equal(head.status, 'active');
  assert.equal(head.supersedes, id);
  assert.equal(head.confidence, 0.95, 'axes carry over when not patched');
  const op = s.ops(BOT, { op: 'revise' })[0]!;
  assert.match(op.note, /March 3/, 'the op log keeps what it used to say');
});

test('revise LOSES the race rather than forking (the v1 fork/resurrect bug)', () => {
  const s = store();
  const id = told(s, 'prefers tea');
  const first = s.revise(BOT, id, { claim: 'prefers coffee' }, 'curator');
  assert.ok(first);
  // a second revise of the SAME (now superseded) id must not commit anything
  const second = s.revise(BOT, id, { claim: 'prefers juice' }, 'extractor');
  assert.equal(second, null);
  const actives = s.list({ botId: BOT });
  assert.equal(actives.length, 1, 'exactly one active belief survives');
  assert.equal(actives[0]!.claim, 'prefers coffee');
});

test('forget then revise: a forgotten belief is never resurrected', () => {
  const s = store();
  const id = told(s, 'prefers tea');
  assert.ok(s.forget(BOT, id, 'tool:forget_memory'));
  assert.equal(s.revise(BOT, id, { claim: 'prefers coffee' }, 'extractor'), null);
  assert.equal(s.get(BOT, id)!.status, 'forgotten');
  assert.equal(s.list({ botId: BOT }).length, 0);
});

test('reinforce: confidence never drops, importance creeps, validFrom is untouched', () => {
  const s = store();
  const id = s.remember({ botId: BOT, type: 'fact', subject: 'guru', claim: 'prefers tea',
    confidence: 0.7, importance: 0.5, derivation: 'observed' }, 'tool:remember');
  const before = s.get(BOT, id)!;
  assert.ok(s.reinforce(BOT, id, { confidence: 0.4 }, 'extractor'), 'a weaker observation still reinforces');
  const after = s.get(BOT, id)!;
  assert.equal(after.confidence, 0.7, 'a weak re-observation must NOT lower a told fact (the v1 bug)');
  assert.ok(Math.abs(after.importance - 0.55) < 1e-9);
  assert.equal(after.validFrom, before.validFrom, 'reinforcement must not shove it up the recency window');
  assert.equal(s.get(BOT, id)!.id, id, 'in place: no new version');
});

test('resolveId: 8-char prefix, brackets, case, full uuid, ambiguity', () => {
  const s = store();
  const id = told(s, 'prefers tea');
  const prefix = id.slice(0, 8);
  assert.equal(s.resolveId(BOT, prefix), id);
  assert.equal(s.resolveId(BOT, `[${prefix}]`), id, 'the model SEES brackets — it may copy them');
  assert.equal(s.resolveId(BOT, prefix.toUpperCase()), id);
  assert.equal(s.resolveId(BOT, id), id);
  assert.equal(s.resolveId(BOT, 'nope1234'), undefined);
});

test('resolveId follows a revised handle FORWARD to the active head (v1: dead handle)', () => {
  const s = store();
  const id = told(s, "guru's birthday is March 3");
  const prefix = id.slice(0, 8);
  const newId = s.revise(BOT, id, { claim: "guru's birthday is August 6" }, 'tool:update_memory')!;
  // the model still holds the OLD prefix from the earlier list — "forget that"
  assert.equal(s.resolveId(BOT, prefix), newId);
  assert.ok(s.forget(BOT, s.resolveId(BOT, prefix)!, 'tool:forget_memory'));
  assert.equal(s.list({ botId: BOT }).length, 0, 'the CURRENT version is what gets forgotten');
});

test('resolveId follows a MERGE forward via the belief lineage edge', () => {
  const s = store();
  const a = told(s, 'guru drinks tea in the morning');
  const b = told(s, 'guru drinks tea after lunch');
  // a curator merge: one new belief, lineage edges to both folded rows
  const merged = s.remember({ botId: BOT, type: 'trait', subject: 'guru', claim: 'guru drinks tea through the day',
    confidence: 0.95, importance: 0.85, derivation: 'observed',
    lineage: [{ sourceKind: 'belief', sourceId: a }, { sourceKind: 'belief', sourceId: b }] }, 'curator');
  s.forget(BOT, a, 'curator', 'merged'); s.forget(BOT, b, 'curator', 'merged');
  assert.equal(s.resolveId(BOT, b.slice(0, 8)), merged, 'the second folded row still resolves');
});

test('tenancy: another bot\'s id is a miss on every path (v1 crossed tenants)', () => {
  const s = store();
  const mine = told(s, 'prefers tea', 'guru', OTHER);   // belongs to desk-2
  assert.equal(s.get(BOT, mine), undefined);
  assert.equal(s.resolveId(BOT, mine), undefined);
  assert.equal(s.forget(BOT, mine, 'tool:forget_memory'), false);
  assert.equal(s.revise(BOT, mine, { claim: 'x' }, 'console'), null);
  assert.equal(s.get(OTHER, mine)!.status, 'active', 'the owner\'s belief is untouched');
});

test('a corrupt value_json degrades one row, never bricks the read (v1 threw)', () => {
  const db = new Database(':memory:');
  const s = new BeliefStore(db);
  const id = told(s, 'prefers tea');
  db.prepare(`UPDATE belief SET value_json='{not json' WHERE id=?`).run(id);
  const rows = s.list({ botId: BOT });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.value, null);
  assert.equal(s.get(BOT, id)!.claim, 'prefers tea');
});

test('embedding: insert-first, backfill queue, versioned stamp, coverage', () => {
  const s = store();
  const id = told(s, 'prefers tea');
  assert.equal(s.get(BOT, id)!.embedModel, null, 'writes never embed inline');
  assert.equal(s.needsEmbedding(BOT, 'model-a', 10).length, 1);
  s.applyEmbedding(BOT, id, new Float32Array([1, 0, 0]), 'model-a');
  assert.equal(s.needsEmbedding(BOT, 'model-a', 10).length, 0);
  assert.deepEqual(s.embedCoverage(BOT, 'model-a'), { embedded: 1, total: 1 });
  // a model swap re-queues instead of silently scoring every old row 0
  assert.equal(s.needsEmbedding(BOT, 'model-b', 10).length, 1);
  assert.deepEqual(s.embedCoverage(BOT, 'model-b'), { embedded: 0, total: 1 });
  assert.equal(s.candidates(BOT)[0]!.vector!.length, 3, 'candidates carry the vector for the ranker');
});

test('purge: keeps one-hop history, drops the rest, returns media to delete', () => {
  const s = store();
  const kept = told(s, 'prefers tea');
  const head = s.revise(BOT, kept, { claim: 'prefers coffee' }, 'console')!;
  const gone = told(s, 'a passing remark');
  s.setMediaRef(BOT, gone, `${gone}.jpg`);
  s.forget(BOT, gone, 'curator');
  const later = Date.now() + 91 * 24 * 3600_000;
  const { purged, media } = s.purge(BOT, later);
  assert.equal(purged, 1, 'only the forgotten standalone row is purged');
  assert.deepEqual(media, [`${gone}.jpg`], 'its evidence image is handed back for deletion');
  assert.equal(s.get(BOT, kept)!.status, 'revised', 'one-hop history survives (the console chain shows it)');
  assert.equal(s.get(BOT, head)!.status, 'active');
});

test('ops log: filters, and trimOps keeps the newest even past the age floor', () => {
  const s = store();
  const id = told(s, 'prefers tea');
  s.reinforce(BOT, id, { confidence: 0.95 }, 'extractor');
  assert.equal(s.ops(BOT, { op: 'reinforce' }).length, 1);
  assert.equal(s.ops(BOT, { actor: 'tool:remember' }).length, 1);
  assert.equal(s.ops(BOT, { beliefId: id }).length, 2);
  assert.equal(s.trimOps(BOT, Date.now() + 31 * 24 * 3600_000), 0, 'newest rows are kept regardless of age');
});

test('list/subjects/count are bot-scoped and active-only by default', () => {
  const s = store();
  told(s, 'prefers tea', 'guru');
  told(s, 'likes the balcony', 'shwetha');
  const gone = told(s, 'temporary', 'guru');
  s.forget(BOT, gone, 'curator');
  told(s, 'other bot belief', 'guru', OTHER);
  assert.equal(s.count(BOT), 2);
  assert.deepEqual(s.subjects(BOT), ['guru', 'shwetha']);
  assert.equal(s.list({ botId: BOT, includeInactive: true }).length, 3);
  assert.equal(s.list({ botId: BOT, subject: 'Guru' }).length, 1, 'subject compares normalized');
  assert.deepEqual(s.bots().sort(), [BOT, OTHER]);
});
