/**
 * BotMemory — a task's DIRECT, bot-scoped handle on the durable store (NOT a wire
 * capability; memory is reconstructible from shared code). Tests the ops + the
 * bot-scoping guarantee (the bot is BOUND at construction, so a task can only
 * touch its own bot's beliefs) over a REAL in-memory BeliefStore.
 *
 * Scoping is enforced by the STORE in v2 — every query carries bot_id — so a
 * cross-bot handle is simply a miss rather than an error the harness has to
 * raise itself. That is the stronger guarantee: it holds for any caller, not
 * just this class.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { BeliefStore } from '../../modules/perception/memory/belief.js';
import { BotMemory } from './memory.js';

/** A shared store + two bot-scoped handles over it (alpha, beta). */
function fixture() {
  const store = new BeliefStore(new Database(':memory:'));
  return { store, alpha: new BotMemory('alpha', store), beta: new BotMemory('beta', store) };
}

test('remember → recall round-trips a belief, scoped to the bot', async () => {
  const { alpha } = fixture();
  const id = await alpha.remember({ type: 'preference', claim: 'guru prefers tea', subject: 'guru' });
  assert.ok(id);
  const rows = await alpha.recall({});
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.claim, 'guru prefers tea');
  assert.equal(rows[0]!.derivation, 'observed', 'a task writing on a person\'s behalf is a TOLD belief');
  assert.deepEqual(Object.keys(rows[0]!).sort(),
    ['claim', 'confidence', 'createdAt', 'derivation', 'id', 'importance', 'subject', 'type']);
});

test('remember refuses an empty claim', async () => {
  const { alpha } = fixture();
  await assert.rejects(() => alpha.remember({ type: 'fact', claim: '   ' }), /non-empty claim/);
});

test('revise supersedes (new id) and recall shows the corrected claim', async () => {
  const { alpha } = fixture();
  const id = await alpha.remember({ type: 'preference', claim: 'guru prefers tea', subject: 'guru' });
  const newId = await alpha.revise(id, { claim: 'guru prefers coffee' });
  assert.ok(newId && newId !== id);
  const rows = await alpha.recall({});
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.claim, 'guru prefers coffee');
});

test('an 8-char handle still resolves after a revision', async () => {
  const { alpha } = fixture();
  const id = await alpha.remember({ type: 'fact', claim: 'the standup is at 5pm' });
  await alpha.revise(id, { claim: 'the standup moved to 6pm' });
  assert.equal(await alpha.forget(id.slice(0, 8)), true, 'the stale handle follows the chain forward');
  assert.equal((await alpha.recall({})).length, 0);
});

test('forget retires a belief from active recall', async () => {
  const { alpha } = fixture();
  const id = await alpha.remember({ type: 'fact', claim: 'the kettle is broken' });
  assert.equal(await alpha.forget(id), true);
  assert.equal((await alpha.recall({})).length, 0);
});

test('BOT-SCOPING: recall only sees the bound bot', async () => {
  const { alpha, beta } = fixture();
  await alpha.remember({ type: 'fact', claim: 'alpha fact' });
  await beta.remember({ type: 'fact', claim: 'beta fact' });
  assert.deepEqual((await alpha.recall({})).map((r) => r.claim), ['alpha fact']);
  assert.deepEqual((await beta.recall({})).map((r) => r.claim), ['beta fact']);
});

test('BOT-SCOPING: beta cannot revise/forget/inspect alpha\'s belief', async () => {
  const { alpha, beta } = fixture();
  const id = await alpha.remember({ type: 'fact', claim: 'alpha-only secret' });
  assert.equal(await beta.revise(id, { claim: 'hijacked' }), null);
  assert.equal(await beta.forget(id), false);
  assert.equal(await beta.inspect(id), undefined);
  assert.deepEqual((await alpha.recall({})).map((r) => r.claim), ['alpha-only secret'], 'untouched');
});

test('recall hints reorder, they never filter', async () => {
  const { alpha } = fixture();
  await alpha.remember({ type: 'preference', claim: 'guru prefers tea', subject: 'guru' });
  await alpha.remember({ type: 'fact', claim: 'the kettle lives in the kitchen', subject: 'kitchen' });
  // asking for a type nothing has must still return both, not zero
  const rows = await alpha.recall({ type: 'event' });
  assert.equal(rows.length, 2);
  // a matching subject hint pulls that belief to the front
  assert.equal((await alpha.recall({ subject: 'kitchen' }))[0]!.subject, 'kitchen');
});

test('inspect returns the belief + lineage for the owning bot', async () => {
  const { alpha } = fixture();
  const id = await alpha.remember({ type: 'fact', claim: 'a fact' });
  const got = await alpha.inspect(id);
  assert.equal(got?.memory.claim, 'a fact');
  assert.ok(Array.isArray(got?.lineage));
});
