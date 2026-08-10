/**
 * Errands (errands.ts) — reminders as beliefs with a coarse window, and the
 * "ask about it" path for beliefs the bot is unsure of.
 *
 * All clock-injected: these assert scheduling, not the wall clock.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { BeliefStore } from './belief.js';
import {
  scheduleReminder, dueReminders, completeReminder, windowOpensAt, reminderOf,
  confirmCandidates, markAsked, askedAt, STALE_AFTER_MS, CONFIRM_MIN_AGE_MS, readReminderRequest,
} from './errands.js';
import { admitTold, admit } from './admission.js';

const BOT = 'desk-1';
const store = () => new BeliefStore(new Database(':memory:'));
/** 2026-08-10, 06:00 IST (00:30 UTC) — a fixed morning to schedule against. */
const NOW = Date.UTC(2026, 7, 10, 0, 30);
const H = 3600_000;
const SPAN = [{ sourceKind: 'snapshot', sourceId: 'speech@x' }];

test('windows open at sensible coarse times, never in the past', () => {
  assert.equal(windowOpensAt('soon', NOW), NOW + 15 * 60_000);
  const evening = windowOpensAt('this evening', NOW);
  assert.ok(evening > NOW && evening - NOW < 24 * H, 'this evening is later today');
  // asked at 11pm IST, "this evening" must mean TOMORROW evening, not overdue-on-arrival
  const lateNight = Date.UTC(2026, 7, 10, 17, 30);           // 23:00 IST
  assert.ok(windowOpensAt('this evening', lateNight) > lateNight);
  assert.ok(windowOpensAt('tomorrow morning', NOW) > windowOpensAt('later today', NOW));
  assert.ok(windowOpensAt('next week', NOW) > windowOpensAt('in a few days', NOW));
  assert.ok(windowOpensAt('gibberish', NOW) > NOW, 'an unknown label still lands somewhere real');
});

test('a reminder is a told belief with its schedule in the payload', () => {
  const s = store();
  const { id, dueAt } = scheduleReminder(s,
    { botId: BOT, claim: 'call mum', subject: 'guru', window: 'tomorrow morning' }, 'tool:remind', NOW);
  const b = s.get(BOT, id)!;
  assert.equal(b.derivation, 'observed', 'a person asked for it — never auto-forgettable');
  assert.equal(b.type, 'event');
  const r = reminderOf(b)!;
  assert.equal(r.window, 'tomorrow morning');
  assert.equal(r.dueAt, dueAt);
  assert.equal(b.validTo, dueAt + STALE_AFTER_MS, 'a one-shot stops being live once stale');
});

test('due only once the window opens, soonest first', () => {
  const s = store();
  scheduleReminder(s, { botId: BOT, claim: 'call mum', window: 'tomorrow' }, 'tool:remind', NOW);
  const soon = scheduleReminder(s, { botId: BOT, claim: 'take the tablet', window: 'soon' }, 'tool:remind', NOW);
  assert.equal(dueReminders(s, BOT, NOW).length, 0, 'nothing is due the moment it is set');
  const afterSoon = dueReminders(s, BOT, NOW + 20 * 60_000);
  assert.equal(afterSoon.length, 1);
  assert.equal(afterSoon[0]!.id, soon.id);
  assert.equal(dueReminders(s, BOT, NOW + 30 * H).length, 2, 'both, soonest first');
  assert.equal(dueReminders(s, BOT, NOW + 30 * H)[0]!.claim, 'take the tablet');
});

test('a one-shot retires when delivered; a repeating one advances', () => {
  const s = store();
  const once = scheduleReminder(s, { botId: BOT, claim: 'call mum', window: 'soon' }, 'tool:remind', NOW);
  assert.equal(completeReminder(s, BOT, once.id, NOW + 20 * 60_000), 'retired');
  assert.equal(s.get(BOT, once.id)!.status, 'forgotten');

  const daily = scheduleReminder(s,
    { botId: BOT, claim: 'take the tablet', window: 'tonight', repeat: 'daily' }, 'tool:remind', NOW);
  assert.equal(s.get(BOT, daily.id)!.validTo, null, 'a repeating errand does not expire');
  const fireAt = daily.dueAt + 60_000;
  assert.equal(completeReminder(s, BOT, daily.id, fireAt), 'advanced');
  const next = reminderOf(s.get(BOT, daily.id)!)!;
  assert.equal(next.dueAt, daily.dueAt + 24 * H);
  assert.equal(next.firedAt, fireAt);
  assert.equal(s.get(BOT, daily.id)!.status, 'active');
});

test('a repeating errand missed for days fires ONCE, not for every occurrence', () => {
  const s = store();
  const daily = scheduleReminder(s,
    { botId: BOT, claim: 'water the plants', window: 'tonight', repeat: 'daily' }, 'tool:remind', NOW);
  // the bot was off for three days
  const late = daily.dueAt + 3 * 24 * H + H;
  assert.equal(completeReminder(s, BOT, daily.id, late), 'advanced');
  const next = reminderOf(s.get(BOT, daily.id)!)!;
  assert.ok(next.dueAt > late, 'the next window is ahead of now, not three missed ones behind');
  assert.equal(dueReminders(s, BOT, late).length, 0);
});

test('expiry retires a one-shot nobody was around to hear', () => {
  const s = store();
  const { id } = scheduleReminder(s, { botId: BOT, claim: 'call mum', window: 'soon' }, 'tool:remind', NOW);
  assert.equal(s.expire(BOT, NOW + H), 0, 'not yet — it is still worth saying');
  assert.equal(s.expire(BOT, NOW + STALE_AFTER_MS + 2 * H), 1);
  assert.equal(s.get(BOT, id)!.status, 'forgotten');
  assert.equal(dueReminders(s, BOT, NOW + STALE_AFTER_MS + 2 * H).length, 0);
});

// ── the other kind of errand: things the bot is unsure of ───────────────────

test('confirm candidates are the bot OWN guesses, thin and settled', () => {
  const s = store();
  // validFrom is stamped explicitly: the age rule is what's under test, and
  // admission would stamp these with the real clock rather than NOW.
  const derived = (claim: string, confidence: number) => s.remember({
    botId: BOT, type: 'fact', subject: 'guru', claim, confidence, importance: 0.7,
    derivation: 'derived', lineage: SPAN, validFrom: NOW,
  }, 'extractor');
  const guess = { id: derived('guru has a standup at five', 0.6) };
  admitTold(s, { botId: BOT, subject: 'guru', claim: 'guru prefers tea' }, 'tool:remember');   // told → never asked about
  derived('guru walks in the mornings', 0.8);                                                 // confident enough

  assert.equal(confirmCandidates(s, BOT, NOW).length, 0, 'too fresh — give it a chance to settle first');
  const later = NOW + CONFIRM_MIN_AGE_MS + 60_000;
  const cands = confirmCandidates(s, BOT, later);
  assert.deepEqual(cands.map((c) => c.id), [guess.id], 'only the thin, settled guess');

  markAsked(s, BOT, guess.id, later);
  assert.equal(askedAt(s.get(BOT, guess.id)!), later);
  assert.equal(confirmCandidates(s, BOT, later + H).length, 0, 'asked once, never nagged again');
});

// ── the deterministic backstop: what the WORDS asked for ───────────────────

test('readReminderRequest pulls the errand out of a plain request', () => {
  assert.deepEqual(readReminderRequest('Hey orbit, remind me in 7 minutes to take the bread out.', 7),
    { claim: 'take the bread out', minutes: 7 });
  assert.deepEqual(readReminderRequest('remind me tomorrow morning to call mum'),
    { claim: 'call mum', window: 'tomorrow morning' });
  // no time said at all → the soonest sensible window, not an invented one
  assert.deepEqual(readReminderRequest('remind me to water the plants'),
    { claim: 'water the plants', window: 'soon' });
  // "instead" is how a correction is phrased; it isn't part of the errand
  assert.deepEqual(readReminderRequest('actually remind me in 5 minutes to test the alarm instead', 5),
    { claim: 'test the alarm', minutes: 5 });
});

test('readReminderRequest stays out of the way of everything else', () => {
  assert.equal(readReminderRequest('what do you see right now'), null);
  assert.equal(readReminderRequest('do you remember my birthday?'), null);
  assert.equal(readReminderRequest('that reminds me of a story'), null, 'not a request');
  assert.equal(readReminderRequest('remind me'), null, 'nothing to be reminded OF');
  assert.equal(readReminderRequest(undefined), null);
});

test('the backstop and the model produce ONE errand, not two', () => {
  const s = store();
  // the words land first, in code
  const req = readReminderRequest('remind me in 7 minutes to take the bread out', 7)!;
  const a = scheduleReminder(s, { botId: BOT, ...req }, 'utterance', NOW);
  assert.equal(a.updated, false);
  // …then the model calls the tool with its own wording of the same thing
  const b = scheduleReminder(s, { botId: BOT, claim: 'to take the bread out', minutes: 7 }, 'tool:remind', NOW);
  assert.equal(b.updated, true, 'merged into the one the words created');
  assert.equal(b.id, a.id);
  assert.equal(s.list({ botId: BOT }).filter((x) => /bread/.test(x.claim)).length, 1);
});

test('a reminder is never mistaken for something to confirm', () => {
  const s = store();
  scheduleReminder(s, { botId: BOT, claim: 'call mum', window: 'soon' }, 'tool:remind', NOW);
  assert.equal(confirmCandidates(s, BOT, NOW + 24 * H).length, 0);
});

test('the confirm thresholds are tunable', () => {
  const s = store();
  const id = s.remember({
    botId: BOT, type: 'preference', subject: 'guru', claim: 'guru prefers the window seat',
    confidence: 0.6, importance: 0.6, derivation: 'derived', lineage: SPAN, validFrom: NOW,
  }, 'extractor');

  // too young for the default 20-minute settling period…
  assert.equal(confirmCandidates(s, BOT, NOW + 60_000).length, 0);
  // …but a household that wants quicker checking can say so
  assert.equal(confirmCandidates(s, BOT, NOW + 60_000, { minAgeMs: 30_000 }).length, 1);

  // and the confidence ceiling decides what counts as "unsure"
  const settled = NOW + H;
  assert.equal(confirmCandidates(s, BOT, settled, { maxConfidence: 0.5 }).length, 0, '0.6 is too sure now');
  assert.equal(confirmCandidates(s, BOT, settled, { maxConfidence: 0.9 }).length, 1);
  assert.equal(confirmCandidates(s, BOT, settled)[0]?.id, id, 'defaults unchanged');
});
