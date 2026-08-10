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
  scheduleErrand, dueErrandsFor, completeErrand, windowOpensAt, errandOf,
  confirmCandidates, markAsked, askedAt, STALE_AFTER_MS, CONFIRM_MIN_AGE_MS, readErrandRequest,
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
  const { id, dueAt } = scheduleErrand(s,
    { botId: BOT, claim: 'call mum', subject: 'guru', window: 'tomorrow morning' }, 'tool:remind', NOW);
  const b = s.get(BOT, id)!;
  assert.equal(b.derivation, 'observed', 'a person asked for it — never auto-forgettable');
  assert.equal(b.type, 'event');
  const r = errandOf(b)!;
  assert.equal(r.window, 'tomorrow morning');
  assert.equal(r.dueAt, dueAt);
  assert.equal(b.validTo, dueAt + STALE_AFTER_MS, 'a one-shot stops being live once stale');
});

test('due only once the window opens, soonest first', () => {
  const s = store();
  scheduleErrand(s, { botId: BOT, claim: 'call mum', window: 'tomorrow' }, 'tool:remind', NOW);
  const soon = scheduleErrand(s, { botId: BOT, claim: 'take the tablet', window: 'soon' }, 'tool:remind', NOW);
  assert.equal(dueErrandsFor(s, BOT, NOW).length, 0, 'nothing is due the moment it is set');
  const afterSoon = dueErrandsFor(s, BOT, NOW + 20 * 60_000);
  assert.equal(afterSoon.length, 1);
  assert.equal(afterSoon[0]!.id, soon.id);
  assert.equal(dueErrandsFor(s, BOT, NOW + 30 * H).length, 2, 'both, soonest first');
  assert.equal(dueErrandsFor(s, BOT, NOW + 30 * H)[0]!.claim, 'take the tablet');
});

test('a one-shot retires when delivered; a repeating one advances', () => {
  const s = store();
  const once = scheduleErrand(s, { botId: BOT, claim: 'call mum', window: 'soon' }, 'tool:remind', NOW);
  assert.equal(completeErrand(s, BOT, once.id, NOW + 20 * 60_000), 'retired');
  assert.equal(s.get(BOT, once.id)!.status, 'forgotten');

  const daily = scheduleErrand(s,
    { botId: BOT, claim: 'take the tablet', window: 'tonight', repeat: 'daily' }, 'tool:remind', NOW);
  assert.equal(s.get(BOT, daily.id)!.validTo, null, 'a repeating errand does not expire');
  const fireAt = daily.dueAt + 60_000;
  assert.equal(completeErrand(s, BOT, daily.id, fireAt), 'advanced');
  const next = errandOf(s.get(BOT, daily.id)!)!;
  assert.equal(next.dueAt, daily.dueAt + 24 * H);
  assert.equal(next.firedAt, fireAt);
  assert.equal(s.get(BOT, daily.id)!.status, 'active');
});

test('a repeating errand missed for days fires ONCE, not for every occurrence', () => {
  const s = store();
  const daily = scheduleErrand(s,
    { botId: BOT, claim: 'water the plants', window: 'tonight', repeat: 'daily' }, 'tool:remind', NOW);
  // the bot was off for three days
  const late = daily.dueAt + 3 * 24 * H + H;
  assert.equal(completeErrand(s, BOT, daily.id, late), 'advanced');
  const next = errandOf(s.get(BOT, daily.id)!)!;
  assert.ok(next.dueAt > late, 'the next window is ahead of now, not three missed ones behind');
  assert.equal(dueErrandsFor(s, BOT, late).length, 0);
});

test('expiry retires a one-shot nobody was around to hear', () => {
  const s = store();
  const { id } = scheduleErrand(s, { botId: BOT, claim: 'call mum', window: 'soon' }, 'tool:remind', NOW);
  assert.equal(s.expire(BOT, NOW + H), 0, 'not yet — it is still worth saying');
  assert.equal(s.expire(BOT, NOW + STALE_AFTER_MS + 2 * H), 1);
  assert.equal(s.get(BOT, id)!.status, 'forgotten');
  assert.equal(dueErrandsFor(s, BOT, NOW + STALE_AFTER_MS + 2 * H).length, 0);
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

test('readErrandRequest pulls the errand out of a plain request', () => {
  assert.deepEqual(readErrandRequest('Hey orbit, remind me in 7 minutes to take the bread out.', 7),
    { claim: 'take the bread out', minutes: 7 });
  assert.deepEqual(readErrandRequest('remind me tomorrow morning to call mum'),
    { claim: 'call mum', window: 'tomorrow morning' });
  // no time said at all → the soonest sensible window, not an invented one
  assert.deepEqual(readErrandRequest('remind me to water the plants'),
    { claim: 'water the plants', window: 'soon' });
  // "instead" is how a correction is phrased; it isn't part of the errand
  assert.deepEqual(readErrandRequest('actually remind me in 5 minutes to test the alarm instead', 5),
    { claim: 'test the alarm', minutes: 5 });
});

test('readErrandRequest stays out of the way of everything else', () => {
  assert.equal(readErrandRequest('what do you see right now'), null);
  assert.equal(readErrandRequest('do you remember my birthday?'), null);
  assert.equal(readErrandRequest('that reminds me of a story'), null, 'not a request');
  assert.equal(readErrandRequest('remind me'), null, 'nothing to be reminded OF');
  assert.equal(readErrandRequest(undefined), null);
});

test('readErrandRequest catches a JOB with a clock on it, not just "remind me"', () => {
  // the shape the rename is for: an errand that is not a reminder at all
  assert.deepEqual(readErrandRequest('check the stock market in ten minutes and tell me', 10),
    { claim: 'check the stock market and tell me', minutes: 10 },
    'the finding-out part is KEPT — it is the job');
  assert.deepEqual(readErrandRequest('Hey orbit, in 5 minutes let me know if the washing is done', 5),
    { claim: 'let me know if the washing is done', minutes: 5 });
  // recurring, with no minutes spoken
  const every = readErrandRequest('every morning ask me what I am working on');
  assert.equal(every?.repeat, 'daily');
  assert.match(every!.claim, /ask me what i am working on/i, 'the time phrase is stripped, the job is not');
  // a named coarse window works the same way
  assert.deepEqual(readErrandRequest('tomorrow morning tell me the weather'),
    { claim: 'tell me the weather', window: 'tomorrow morning' });
});

test('recurrence is read in CODE, in both shapes', () => {
  // shape 1 — "every night remind me to X". Leaving `repeat` to the model made
  // this a coin flip; the words are unambiguous, so the code reads them.
  const nightly = readErrandRequest('every night remind me to wind the clock');
  assert.equal(nightly?.repeat, 'daily');
  assert.equal(nightly?.claim, 'wind the clock');
  // weekly is a different word, and must not be flattened to daily
  assert.equal(readErrandRequest('every monday remind me to put the bins out')?.repeat, 'weekly');
  assert.equal(readErrandRequest('every week remind me to check the oil')?.repeat, 'weekly');
  // shape 2
  assert.equal(readErrandRequest('every evening ask me how the day went')?.repeat, 'daily');
  // and a one-off stays a one-off
  assert.equal(readErrandRequest('remind me to call mum')?.repeat, undefined);
});

test('the broadened shape does NOT fire on ordinary talk', () => {
  // a clock but nothing aimed at the bot
  assert.equal(readErrandRequest('the train leaves in ten minutes', 10), null);
  assert.equal(readErrandRequest('I am making tea in five minutes', 5), null);
  // aimed at the bot but no clock
  assert.equal(readErrandRequest('tell me a joke'), null);
  assert.equal(readErrandRequest('let me know what you think'), null);
  // someone narrating their OWN plan, both signals present
  assert.equal(readErrandRequest("I'll check the news in ten minutes and tell you", 10), null,
    'first person is not a request');
  assert.equal(readErrandRequest('we can look at it tomorrow morning and let me know'), null);
  // a QUESTION is never a request to schedule something
  assert.equal(readErrandRequest('did you tell me to check the news in ten minutes?', 10), null);
  assert.equal(readErrandRequest('can you tell me what happened tomorrow morning?'), null);
});

test('the backstop and the model produce ONE errand, not two', () => {
  const s = store();
  // the words land first, in code
  const req = readErrandRequest('remind me in 7 minutes to take the bread out', 7)!;
  const a = scheduleErrand(s, { botId: BOT, ...req }, 'utterance', NOW);
  assert.equal(a.updated, false);
  // …then the model calls the tool with its own wording of the same thing
  const b = scheduleErrand(s, { botId: BOT, claim: 'to take the bread out', minutes: 7 }, 'tool:remind', NOW);
  assert.equal(b.updated, true, 'merged into the one the words created');
  assert.equal(b.id, a.id);
  assert.equal(s.list({ botId: BOT }).filter((x) => /bread/.test(x.claim)).length, 1);
});

test('a reminder is never mistaken for something to confirm', () => {
  const s = store();
  scheduleErrand(s, { botId: BOT, claim: 'call mum', window: 'soon' }, 'tool:remind', NOW);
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
