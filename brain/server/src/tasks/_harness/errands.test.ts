/**
 * The TASK-side view of errands — what idle-moods actually calls each cycle.
 * Real BeliefStore, no station, no wire: BotMemory reads the DB directly, which
 * is the whole reason a task can do this without a capability round-trip.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { BeliefStore } from '../../modules/perception/memory/belief.js';
import { scheduleReminder, windowOpensAt } from '../../modules/perception/memory/errands.js';
import { BotMemory } from './memory.js';

const BOT = 'alpha';
function fixture() {
  const store = new BeliefStore(new Database(':memory:'));
  return { store, mem: new BotMemory(BOT, store) };
}

test('due() returns nothing until the window opens, then the errand', async () => {
  const { store, mem } = fixture();
  // "soon" is 15 minutes out, so nothing is due on the cycle that set it
  scheduleReminder(store, { botId: BOT, claim: 'remind guru to call his mum', window: 'soon' }, 'tool:remind');
  assert.deepEqual(await mem.due(), []);

  // an errand whose window opened in the past (set as if 20 minutes ago)
  scheduleReminder(store, { botId: BOT, claim: 'take the tablet', window: 'soon' }, 'tool:remind',
    Date.now() - 20 * 60_000);
  const due = await mem.due();
  assert.equal(due.length, 1);
  assert.equal(due[0]!.claim, 'take the tablet');
  assert.equal(due[0]!.window, 'soon');
  assert.equal(due[0]!.repeat, null);
});

test('delivered() retires a one-shot and advances a repeat', async () => {
  const { store, mem } = fixture();
  const past = Date.now() - 20 * 60_000;
  const once = scheduleReminder(store, { botId: BOT, claim: 'call the plumber', window: 'soon' }, 'tool:remind', past);
  assert.equal(await mem.delivered(once.id), 'retired');
  assert.deepEqual(await mem.due(), [], 'a delivered one-shot stops coming round');

  const daily = scheduleReminder(store,
    { botId: BOT, claim: 'water the plants', window: 'soon', repeat: 'daily' }, 'tool:remind', past);
  assert.equal((await mem.due())[0]!.repeat, 'daily');
  assert.equal(await mem.delivered(daily.id), 'advanced');
  assert.deepEqual(await mem.due(), [], 'and comes round again tomorrow, not now');
  assert.equal(store.get(BOT, daily.id)!.status, 'active');
});

test('toConfirm() offers the bot\'s own thin guess exactly once', async () => {
  const { store, mem } = fixture();
  store.remember({
    botId: BOT, type: 'fact', subject: 'guru', claim: 'guru has a standup at five',
    confidence: 0.6, importance: 0.7, derivation: 'derived',
    lineage: [{ sourceKind: 'snapshot', sourceId: 'speech@x' }],
    validFrom: Date.now() - 3600_000,          // settled, not fresh
  }, 'extractor');
  // something a person said is never asked about
  store.remember({ botId: BOT, type: 'fact', subject: 'guru', claim: 'guru prefers tea',
    confidence: 0.95, importance: 0.8, derivation: 'observed' }, 'tool:remember');

  const first = await mem.toConfirm();
  assert.equal(first?.claim, 'guru has a standup at five');
  assert.equal(await mem.toConfirm(), null, 'asking marks it — the bot never nags about the same belief');
});

test('errands are bot-scoped like everything else', async () => {
  const { store, mem } = fixture();
  scheduleReminder(store, { botId: 'beta', claim: 'another bot\'s errand', window: 'soon' },
    'tool:remind', Date.now() - 20 * 60_000);
  assert.deepEqual(await mem.due(), [], 'alpha never sees beta\'s errands');
  assert.equal(await new BotMemory('beta', store).due().then((d) => d.length), 1);
});

test('a window is a coarse promise, and never lands in the past', () => {
  const now = Date.now();
  for (const w of ['soon', 'later today', 'this evening', 'tonight', 'tomorrow morning',
    'tomorrow', 'in a few days', 'next week']) {
    assert.ok(windowOpensAt(w, now) > now, `${w} must open in the future`);
  }
});
