/**
 * Admission (§4.1–§4.4) + the curator's guards (§4.8) + the maintenance tick
 * (§4.10). No network: the extractor/curator LLM calls are injected, so these
 * assert the CODE around the model's judgment — which is the half that has to
 * be right when the model is wrong.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { BeliefStore } from './belief.js';
import {
  admit, admitTold, admitExtracted, parseExtraction, IMPORTANCE_GATE, DERIVED_CONF_MAX, TOLD_CONFIDENCE,
} from './admission.js';
import { plan, apply, parseCuratorReply, renderForCurator, FORGET_CAP_RATIO } from './curator.js';
import { MemoryMaintenance } from './maintenance.js';
import { nullEmbedder } from './local-embedder.js';

const BOT = 'desk-1';
const store = () => new BeliefStore(new Database(':memory:'));
const SPAN = [{ sourceKind: 'snapshot', sourceId: 'speech@2026-08-06T10:00:00+05:30' }];

// ── admission ──────────────────────────────────────────────────────────────

test('told beliefs are always admitted, at the told defaults', () => {
  const s = store();
  const out = admitTold(s, { botId: BOT, subject: 'guru', claim: "guru's birthday is August 6th" }, 'tool:remember');
  assert.equal(out.action, 'stored');
  const b = s.get(BOT, (out as { id: string }).id)!;
  assert.equal(b.confidence, TOLD_CONFIDENCE);
  assert.equal(b.derivation, 'observed');
});

test('the importance gate drops ephemera BEFORE it becomes a belief', () => {
  const s = store();
  const out = admit(s, { botId: BOT, type: 'event', subject: 'guru', claim: 'guru asked what time it is',
    confidence: 0.95, importance: 0.2, derivation: 'derived', lineage: SPAN }, 'extractor');
  assert.equal(out.action, 'rejected');
  assert.match((out as { reason: string }).reason, /importance/);
  assert.equal(s.count(BOT), 0, 'certain-but-worthless is exactly what must NOT be stored');
  // the same claim at real importance is admitted
  const kept = admit(s, { botId: BOT, type: 'fact', subject: 'guru', claim: 'guru works as a robotics engineer',
    confidence: 0.6, importance: 0.8, derivation: 'derived', lineage: SPAN }, 'extractor');
  assert.equal(kept.action, 'stored');
});

test('derived confidence is clamped — an extractor is never as sure as a person', () => {
  const s = store();
  const out = admit(s, { botId: BOT, type: 'fact', subject: 'guru', claim: 'guru has a sister',
    confidence: 1, importance: 0.9, derivation: 'derived', lineage: SPAN }, 'extractor');
  assert.equal(s.get(BOT, (out as { id: string }).id)!.confidence, DERIVED_CONF_MAX);
});

test('DIRECTION: a weak derived re-observation reinforces a told fact, never rewrites it', () => {
  const s = store();
  const told = admitTold(s, { botId: BOT, subject: 'guru', claim: "guru's birthday is March 3" }, 'tool:remember') as { id: string };
  // the v1 killer: a vague, low-confidence extraction of the "same" fact
  const out = admit(s, { botId: BOT, type: 'event', subject: 'guru', claim: "guru's birthday is March 3 apparently",
    confidence: 0.45, importance: 0.7, derivation: 'derived', lineage: SPAN }, 'extractor');
  assert.equal(out.action, 'reinforced');
  const b = s.get(BOT, told.id)!;
  assert.equal(b.claim, "guru's birthday is March 3", 'the told claim is untouched');
  assert.equal(b.confidence, TOLD_CONFIDENCE, 'and its confidence never drops');
  assert.equal(b.status, 'active');
});

test('DIRECTION: a person correcting themselves supersedes; an exact restatement reinforces', () => {
  const s = store();
  const first = admitTold(s, { botId: BOT, subject: 'guru', claim: 'guru prefers tea over coffee' }, 'tool:remember') as { id: string };
  const same = admitTold(s, { botId: BOT, subject: 'guru', claim: 'guru prefers tea over coffee' }, 'tool:remember');
  assert.equal(same.action, 'reinforced');
  const corrected = admitTold(s, { botId: BOT, subject: 'guru', claim: 'guru prefers tea, not coffee, in the morning' }, 'console');
  assert.equal(corrected.action, 'revised');
  assert.equal(s.get(BOT, first.id)!.status, 'revised');
  assert.equal(s.count(BOT), 1);
});

test('DIRECTION: derived over derived — surer supersedes, weaker reinforces', () => {
  const s = store();
  const a = admit(s, { botId: BOT, type: 'fact', subject: 'guru', claim: 'guru drinks tea daily',
    confidence: 0.5, importance: 0.7, derivation: 'derived', lineage: SPAN }, 'extractor') as { id: string };
  const surer = admit(s, { botId: BOT, type: 'fact', subject: 'guru', claim: 'guru drinks tea daily at dawn',
    confidence: 0.75, importance: 0.7, derivation: 'derived', lineage: SPAN }, 'extractor');
  assert.equal(surer.action, 'revised');
  const weaker = admit(s, { botId: BOT, type: 'fact', subject: 'guru', claim: 'guru drinks tea daily maybe',
    confidence: 0.4, importance: 0.7, derivation: 'derived', lineage: SPAN }, 'extractor');
  assert.equal(weaker.action, 'reinforced');
  assert.equal(s.count(BOT), 1);
  assert.equal(s.get(BOT, a.id)!.status, 'revised');
});

test('extraction parsing tolerates prose, accepts the v1 key, and logs rejections', () => {
  assert.equal(parseExtraction('no json here').length, 0);
  assert.equal(parseExtraction('sure! {"beliefs":[{"claim":"x"}]} hope that helps').length, 1);
  assert.equal(parseExtraction('{"facts":[{"claim":"x"}]}').length, 1, 'v1 key still parses');

  const s = store();
  const tally = admitExtracted(s, BOT, [
    { subject: 'guru', type: 'fact', claim: 'guru is a robotics engineer', confidence: 0.7, importance: 0.9 },
    { subject: 'guru', type: 'event', claim: 'guru said hello', confidence: 0.9, importance: 0.1 },
    { claim: '' },
  ], SPAN);
  assert.deepEqual(tally, { stored: 1, reinforced: 0, revised: 0, rejected: 2 });
  const rejections = s.ops(BOT).filter((o) => o.note.startsWith('rejected:'));
  assert.equal(rejections.length, 1, 'a dropped candidate is a decision worth recording');
  assert.match(rejections[0]!.note, /said hello/);
});

test('every derived admission carries lineage (inspect can name its source)', () => {
  const s = store();
  const out = admitExtracted(s, BOT, [{ subject: 'guru', claim: 'guru has a standup at 5pm', confidence: 0.7, importance: 0.8 }], SPAN);
  assert.equal(out.stored, 1);
  const b = s.list({ botId: BOT })[0]!;
  assert.deepEqual(s.lineage(b.id), SPAN);
});

// ── curator guards ─────────────────────────────────────────────────────────

test('curator: told beliefs are refused for auto-forget (a human must approve)', () => {
  const s = store();
  const told = admitTold(s, { botId: BOT, subject: 'guru', claim: "guru's birthday is August 6th" }, 'tool:remember') as { id: string };
  const p = plan(s, BOT, [{ action: 'forget', ids: [told.id.slice(0, 8)], reason: 'seems old' }]);
  assert.equal(p.decisions.length, 0);
  assert.equal(p.refusals.length, 1);
  assert.match(p.refusals[0]!.why, /told by a person/);
  apply(s, BOT, p);
  assert.equal(s.count(BOT), 1, 'nothing was forgotten');
});

/** Ten claims that share no tokens — otherwise admission dedups them into one
 *  (correctly: "derived thing 3" and "derived thing 7" ARE the same claim once
 *  the digits drop out). */
const DISTINCT = [
  'guru mentioned a flight to Delhi', 'shwetha finished a painting', 'the kitchen tap was dripping',
  'someone rearranged the bookshelf', 'a parcel arrived downstairs', 'the router blinked amber',
  'laundry ran late evening', 'a neighbour borrowed sugar', 'the balcony plants wilted',
  'a courier called twice',
];

test('curator: the per-pass forget cap bounds a runaway model', () => {
  const s = store();
  const ids = DISTINCT.map((claim) =>
    (admit(s, { botId: BOT, type: 'event', subject: 'guru', claim,
      confidence: 0.6, importance: 0.6, derivation: 'derived', lineage: SPAN }, 'extractor') as { id: string }).id);
  assert.equal(s.count(BOT), 10);
  const p = plan(s, BOT, ids.map((id) => ({ action: 'forget' as const, ids: [id] })));
  const cap = Math.floor(10 * FORGET_CAP_RATIO);
  assert.equal(p.decisions.length, cap);
  assert.equal(p.refusals.length, 10 - cap);
  const res = apply(s, BOT, p);
  assert.equal(res.forgotten, cap);
  assert.equal(s.count(BOT), 10 - cap);
});

test('curator: a hallucinated id is refused, not guessed at', () => {
  const s = store();
  admitTold(s, { botId: BOT, subject: 'guru', claim: 'guru prefers tea' }, 'tool:remember');
  const p = plan(s, BOT, [{ action: 'forget', ids: ['deadbeef'] }]);
  assert.equal(p.decisions.length, 0);
  assert.match(p.refusals[0]!.why, /does not exist/);
});

test('curator merge: folds rows, keeps told provenance, leaves handles resolvable', () => {
  const s = store();
  const a = admitTold(s, { botId: BOT, subject: 'guru', claim: 'guru drank tea in the morning' }, 'tool:remember') as { id: string };
  const b = admit(s, { botId: BOT, type: 'event', subject: 'guru', claim: 'guru made tea after lunch',
    confidence: 0.6, importance: 0.6, derivation: 'derived', lineage: SPAN }, 'extractor') as { id: string };
  const p = plan(s, BOT, [{ action: 'merge', ids: [a.id.slice(0, 8), b.id.slice(0, 8)],
    claim: 'guru drinks tea through the day', subject: 'guru', type: 'trait', importance: 0.85, reason: 'one habit' }]);
  assert.equal(p.refusals.length, 0);
  const res = apply(s, BOT, p);
  assert.equal(res.merged, 1);
  const survivors = s.list({ botId: BOT });
  assert.equal(survivors.length, 1);
  assert.equal(survivors[0]!.claim, 'guru drinks tea through the day');
  assert.equal(survivors[0]!.derivation, 'observed', 'consolidating a told belief does not make it hearsay');
  assert.equal(s.resolveId(BOT, b.id.slice(0, 8)), survivors[0]!.id, 'a folded handle still resolves forward');
});

test('curator: malformed replies degrade to no decisions', () => {
  assert.deepEqual(parseCuratorReply('the model apologises'), []);
  assert.deepEqual(parseCuratorReply('{"decisions":[{"action":"forget"}]}'), [], 'a decision without ids is dropped');
  const s = store();
  admitTold(s, { botId: BOT, subject: 'guru', claim: 'guru prefers tea' }, 'tool:remember');
  assert.match(renderForCurator(s.list({ botId: BOT })), /TOLD/, 'provenance is visible to the model');
});

// ── the maintenance tick ───────────────────────────────────────────────────

function maint(s: BeliefStore, opts: { idle: boolean; curate?: string } = { idle: true }) {
  const embedder = { model: 'fake-1', embed: async (t: string) => new Float32Array([t.length, 1]) };
  return new MemoryMaintenance({
    store: s, embedder,
    heavyAllowed: () => opts.idle,
    curate: async () => opts.curate ?? '{"decisions":[]}',
  });
}

test('tick: backfills embeddings when idle, skips them when busy', async () => {
  const s = store();
  admitTold(s, { botId: BOT, subject: 'guru', claim: 'guru prefers tea' }, 'tool:remember');
  const busy = await maint(s, { idle: false }).tick(BOT);
  assert.equal(busy.backfilled, 0);
  assert.match(busy.deferred!, /busy/);
  const idle = await maint(s, { idle: true }).tick(BOT);
  assert.equal(idle.backfilled, 1);
  assert.equal(idle.deferred, null);
  assert.deepEqual(s.embedCoverage(BOT, 'fake-1'), { embedded: 1, total: 1 });
});

test('tick: force bypasses the idle gate (the console Run-now)', async () => {
  const s = store();
  admitTold(s, { botId: BOT, subject: 'guru', claim: 'guru prefers tea' }, 'tool:remember');
  const r = await maint(s, { idle: false }).tick(BOT, true);
  assert.equal(r.backfilled, 1);
});

test('tick: purge runs even when busy, and hands media back for deletion', async () => {
  const s = store();
  const id = (admitTold(s, { botId: BOT, subject: 'guru', claim: 'a passing thing' }, 'console') as { id: string }).id;
  s.setMediaRef(BOT, id, `${id}.jpg`);
  s.forget(BOT, id, 'console');
  const deleted: string[] = [];
  const m = new MemoryMaintenance({
    store: s, embedder: nullEmbedder(),
    heavyAllowed: () => false,
    curate: async () => '{"decisions":[]}',
    deleteMedia: (_bot, base) => deleted.push(base),
    now: () => Date.now() + 91 * 24 * 3600_000,
  });
  const r = await m.tick(BOT);
  assert.equal(r.purged, 1, 'cheap upkeep does not wait for quiet');
  assert.deepEqual(deleted, [`${id}.jpg`]);
});

test('tick: a broken embedder stops the batch instead of spinning', async () => {
  const s = store();
  for (const claim of DISTINCT.slice(0, 3)) admitTold(s, { botId: BOT, subject: 'guru', claim }, 'console');
  const m = new MemoryMaintenance({
    store: s, embedder: nullEmbedder('fake-1'), heavyAllowed: () => true, curate: async () => '{"decisions":[]}',
  });
  const r = await m.tick(BOT);
  assert.equal(r.backfilled, 0);
  assert.equal(s.needsEmbedding(BOT, 'fake-1', 10).length, 3, 'still queued for the next tick');
});

test('runCurator dry-run touches nothing and reports the refusals', async () => {
  const s = store();
  const told = admitTold(s, { botId: BOT, subject: 'guru', claim: 'guru prefers tea' }, 'tool:remember') as { id: string };
  const m = maint(s, { idle: true, curate: `{"decisions":[{"action":"forget","ids":["${told.id.slice(0, 8)}"],"reason":"nah"}]}` });
  const dry = await m.runCurator(BOT, true);
  assert.equal(dry.applied, undefined);
  assert.equal(dry.plan.refusals.length, 1);
  assert.equal(s.count(BOT), 1, 'a dry run is a dry run');
});
