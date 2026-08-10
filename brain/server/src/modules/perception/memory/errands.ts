/**
 * ERRANDS — "do something later", as a row.
 *
 * An ERRAND is anything a person asked to be done later, in their own words:
 * "remind me to call mum", "check the stock market in ten minutes and tell me",
 * "every morning ask what I'm working on". A reminder is the simplest kind, not
 * the category — the stored claim is the JOB, and at trigger time it is handed
 * to the model, which decides then how to carry it out (errand-runner.ts).
 *
 * Structurally it is just a BELIEF with a time on it: `type:'event'`, the
 * schedule in `value_json`, and the store's existing `valid_to` column finally
 * doing what its name says. No new table, no process, no scheduler.
 *
 * WHY NOT A TASK. Tasks (docs/tasks.md) spawn a real OS process that connects
 * back over the WS — the right machinery for work that RUNS and keeps running.
 * Telling someone something later is not that, and does not deserve a process.
 * There were once three `remind-*` packaged tasks doing exactly this; they
 * competed with this path for the same sentences and won about half the time,
 * so they were retired and their one real advantage — "at 7:20pm" — moved here.
 *
 * TIMING. A window may be coarse ("tomorrow morning") or exact (a spoken delay,
 * or a clock time), and `dueAt` is the earliest it may fire, never an alarm: the
 * runner checks every ~20s and delivers at the next moment nobody is
 * mid-sentence, so an errand waits out a conversation rather than interrupting.
 *
 * The second kind of errand has no clock at all: a belief the bot is UNSURE of
 * (recent, derived, thinly evidenced) that it can simply ask about while idle.
 * That turns memory curation into something the household does in passing —
 * "did I get that right?" — instead of something an LLM curator guesses at.
 */

import type { Belief, BeliefStore, Actor } from './belief.js';
import { normSubject, sameClaim } from './belief.js';
// the harness's ONE wall-clock parser (hand-rolled "7:20 PM" parsing kept breaking)
import { parseClock, msUntilNext } from '../../../tasks/_harness/clock.js';

/** How a reminder is stored inside `value_json`. */
export interface ErrandPayload {
  /** 'errand' is the current discriminator. Rows written before the rename say
   *  'reminder' and are still read — a stored promise must not stop working
   *  because we renamed the concept. */
  kind: 'errand' | 'reminder';
  /** when the window OPENS (epoch ms). Not an alarm — the earliest it may fire. */
  dueAt: number;
  /** the human phrasing of that window, so the bot speaks it the way it was asked. */
  window: string;
  /** repeating errands advance instead of retiring. */
  repeat?: 'daily' | 'weekly' | null;
  /** the delay a person actually asked for, when they gave one in minutes. Kept
   *  so the bot can say "you asked me twenty minutes ago" rather than losing the
   *  detail into a coarse bucket. */
  minutes?: number;
  /** last time it actually fired (recurring errands keep going). */
  firedAt?: number;
}

/** Set by the confirm flow so the bot doesn't ask about the same belief twice. */
export interface ConfirmPayload { askedAt: number }

/**
 * The coarse windows a reminder can be set for. An enum rather than free text
 * because the model picks reliably from a short list and parses natural-language
 * dates badly — and because "tomorrow morning" is genuinely all the precision
 * this mechanism claims.
 */
export const WINDOWS = [
  'soon', 'later today', 'this evening', 'tonight',
  'tomorrow morning', 'tomorrow', 'in a few days', 'next week',
] as const;
export type Window = (typeof WINDOWS)[number];

/** IST — the household's clock, and the one every other timestamp in the bot's
 *  world is stamped in (also what "at 7:20pm" resolves against). */
const ERRAND_TZ = 'Asia/Kolkata';
const IST_OFFSET_MS = 5.5 * 3600_000;

/** Epoch ms for `hour` o'clock IST on the day `dayOffset` days from `now`. */
function istHour(now: number, dayOffset: number, hour: number): number {
  const ist = new Date(now + IST_OFFSET_MS);
  ist.setUTCDate(ist.getUTCDate() + dayOffset);
  ist.setUTCHours(hour, 0, 0, 0);
  return ist.getTime() - IST_OFFSET_MS;
}

/**
 * Window label → when it opens. If a same-day window has already passed, it
 * rolls to tomorrow: asking for "this evening" at 11pm means tomorrow evening,
 * not a reminder that is instantly overdue.
 */
export function windowOpensAt(window: string, now = Date.now()): number {
  const w = window.trim().toLowerCase();
  const sameDayOrNext = (hour: number) => {
    const today = istHour(now, 0, hour);
    return today > now ? today : istHour(now, 1, hour);
  };
  switch (w) {
    case 'soon': return now + 15 * 60_000;
    case 'later today': return now + 3 * 3600_000;
    case 'this evening': return sameDayOrNext(19);
    case 'tonight': return sameDayOrNext(21);
    case 'tomorrow morning': return istHour(now, 1, 9);
    case 'tomorrow': return istHour(now, 1, 10);
    case 'in a few days': return istHour(now, 3, 10);
    case 'next week': return istHour(now, 7, 10);
    default: return now + 3600_000;      // unknown label → an hour out, never never
  }
}

/** A one-shot errand nobody was around to hear stops being live after this. A
 *  reminder that missed its day is a nag, not a service. */
export const STALE_AFTER_MS = 48 * 3600_000;

/** Is this belief a reminder, and what does it say? */
export function errandOf(b: Belief): ErrandPayload | null {
  const v = b.value as Partial<ErrandPayload> | null;
  return v && (v.kind === 'errand' || v.kind === 'reminder') && typeof v.dueAt === 'number'
    ? (v as ErrandPayload) : null;
}

/**
 * Record an errand. It is a TOLD belief — a person asked for it — so it carries
 * the told confidence and never falls to the curator's automatic forgetting.
 */
export function activeErrands(store: BeliefStore, botId: string): Belief[] {
  return store.list({ botId, limit: 500 }).filter((b) => errandOf(b) != null);
}

export function scheduleErrand(
  store: BeliefStore,
  r: { botId: string; claim: string; subject?: string; window?: string; minutes?: number;
    repeat?: 'daily' | 'weekly' | null },
  actor: Actor,
  now = Date.now(),
): { id: string; dueAt: number; updated: boolean } {
  // A DELAY IN MINUTES beats a coarse window: "in ten minutes" is a real thing
  // people say, and bucketing it to the nearest label threw the number away.
  const mins = typeof r.minutes === 'number' && Number.isFinite(r.minutes) && r.minutes > 0
    ? Math.min(r.minutes, 24 * 60) : undefined;
  const dueAt = mins != null ? now + mins * 60_000 : windowOpensAt(r.window ?? 'soon', now);
  const label = mins != null
    ? `in ${mins < 60 ? `${Math.round(mins)} minutes` : `${(mins / 60).toFixed(mins % 60 ? 1 : 0)} hours`}`
    : (r.window ?? 'soon').trim();
  const payload: ErrandPayload = {
    kind: 'errand', dueAt, window: label, repeat: r.repeat ?? null, ...(mins != null ? { minutes: mins } : {}),
  };

  // ASKING AGAIN UPDATES, it never duplicates. "Actually make that tomorrow"
  // and "remind me again to water the plants" are both the same errand moving,
  // and a to-do list that answers them with a second identical row is broken.
  // Matched the same way beliefs are deduped — same subject, same claim — but
  // resolved in place so the occurrence history survives the change.
  const existing = activeErrands(store, r.botId)
    .find((b) => normSubject(b.subject) === normSubject(r.subject) && sameClaim(b.claim, r.claim));
  if (existing) {
    const prev = errandOf(existing)!;
    store.updateErrand(r.botId, existing.id, {
      claim: r.claim.trim(),
      // keep what came before (firedAt, and the repeat if the caller didn't say)
      value: { ...prev, ...payload, repeat: r.repeat !== undefined ? (r.repeat ?? null) : prev.repeat ?? null },
      validTo: payload.repeat ? null : dueAt + STALE_AFTER_MS,
    });
    return { id: existing.id, dueAt, updated: true };
  }

  const id = store.remember({
    botId: r.botId, type: 'event', subject: r.subject, claim: r.claim.trim(),
    value: payload, confidence: 0.95, importance: 0.8, derivation: 'observed',
    // a repeating errand has no expiry; a one-shot stops being live once stale
    validTo: payload.repeat ? null : dueAt + STALE_AFTER_MS,
  }, actor, `errand for ${payload.window}`);
  return { id, dueAt, updated: false };
}

/**
 * Errands whose window has opened, soonest first. Cheap enough to ask on every
 * idle cycle: one indexed scan plus a JSON extract.
 */
export function dueErrandsFor(store: BeliefStore, botId: string, now = Date.now()): Belief[] {
  return store.dueErrands(botId, now);
}

/** How this errand has gone before: how many times it has been raised, and when
 *  last — so a recurring one can be spoken as part of a history rather than as
 *  if it were the first time. */
export function historyOf(store: BeliefStore, botId: string, id: string): { times: number; lastAt: number | null } {
  const { total, recent } = store.occurrences(botId, id, 1);
  return { times: total, lastAt: recent[0]?.at ?? null };
}

/**
 * Bring an errand's window forward so it is due NOW.
 *
 * Exists for testing delivery without waiting out a window — the alternative is
 * a test that takes half an hour, which means a test nobody runs. It is a REAL
 * reschedule through the ordinary payload, not a bypass: everything downstream
 * behaves exactly as it does for an errand whose time has genuinely come.
 */
export function makeDueNow(store: BeliefStore, botId: string, id: string, now = Date.now()): boolean {
  const b = store.get(botId, id);
  const r = b ? errandOf(b) : null;
  if (!b || !r) return false;
  return store.updateErrand(botId, id, { value: { ...r, dueAt: now - 1_000 } });
}

/** CANCEL an errand outright — the row and every trace of it. "Stop reminding
 *  me" should leave nothing that can resurface (store.clear). */
export function clearErrand(store: BeliefStore, botId: string, id: string): boolean {
  return store.clear(botId, id);
}

/**
 * Mark an errand delivered. A repeating one advances to its next window; a
 * one-shot is done and retires — the person asked once and has now been told.
 */
export function completeErrand(store: BeliefStore, botId: string, id: string, now = Date.now()): 'advanced' | 'retired' | 'gone' {
  const b = store.get(botId, id);
  const r = b ? errandOf(b) : null;
  if (!b || !r) return 'gone';
  // One child row per time it was actually raised — this is what lets the bot
  // say "you last did this on Tuesday, that's the fourth time" instead of only
  // knowing that it is due again.
  store.addOccurrence(botId, id, 'raised', r.window, now);
  if (r.repeat) {
    const step = r.repeat === 'daily' ? 24 * 3600_000 : 7 * 24 * 3600_000;
    // advance past NOW, not just by one step: a bot that was off for three days
    // should say it once, not chase three missed occurrences.
    let next = r.dueAt + step;
    while (next <= now) next += step;
    store.setValue(botId, id, { ...r, dueAt: next, firedAt: now });
    return 'advanced';
  }
  store.forget(botId, id, 'errand', 'delivered');
  return 'retired';
}

/**
 * Read a reminder request straight out of what was said — "remind me in five
 * minutes to take the bread out" → { claim: 'take the bread out', minutes: 5 }.
 *
 * THE MODEL CANNOT BE TRUSTED WITH THIS ALONE. Measured live: it sets the
 * reminder most of the time, and the rest of the time it says "You got it!" or
 * even "it's already updated for 5 minutes" and calls nothing at all — a
 * promise that silently never happens. That is the same failure `remember_face`
 * exists to prevent, and the same answer applies: code performs the write, the
 * model only phrases it. When the model DOES call the tool, dedup merges the two
 * into one errand and keeps the model's better wording (scheduleErrand).
 *
 * TWO SHAPES are recognised, both deliberately narrow — anything vaguer is left
 * to the model, because a false errand nobody asked for is worse than a missed
 * one they can simply repeat.
 *
 *  1. "remind me/us/him/her/them … to X" — stereotyped and unambiguous.
 *  2. A JOB with a clock on it, aimed at the bot: a time ("in ten minutes",
 *     "tomorrow morning", "every morning") together with a clause addressed to
 *     the listener ("… and tell me", "let me know", "ask me"). This is the shape
 *     of "check the stock market in ten minutes and tell me", which is every bit
 *     an errand and which shape 1 does not see at all.
 *
 * Shape 2 keeps the whole sentence as the job, minus the time phrase: the person
 * described what they want done, and paraphrasing it here would throw away the
 * part the model needs later ("check the score AND tell me" is not "tell me the
 * score" — one requires finding something out).
 */

/** Aimed at the listener — the signal that separates an instruction to the bot
 *  from someone narrating their own plans. */
const DIRECTED = /\b(tell|ask|ping|text|message|wake|show|remind)\s+(me|us)\b|\blet\s+(me|us)\s+know\b/i;
/** "I'll check the news in ten minutes and tell you" is not a request. */
const FIRST_PERSON = /^(i|we)\b|^i'(ll|m|ve)\b/i;
/** A recurrence a person actually says out loud. Read in CODE, not left to the
 *  model: "every night remind me to wind the clock" is unambiguous, and relying
 *  on the tool call to carry `repeat` made recurrence a coin-flip (caught by
 *  validate-errands the run after the tool was renamed). */
const RECURRING = /\bevery\s+(morning|evening|night|day|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
/** daily vs weekly, from the same phrase. */
function repeatOf(t: string): 'daily' | 'weekly' | null {
  const m = RECURRING.exec(t);
  if (!m) return null;
  return /^(week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i.test(m[1] ?? '')
    ? 'weekly' : 'daily';
}
/** time phrases stripped from a shape-2 claim — the schedule is a column, not prose */
const TIME_PHRASE = new RegExp(
  '\\b(in\\s+(a|an|another|\\d+|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|half)'
  + '\\s*(an\\s+)?(hour|hours|minute|minutes|min|mins|sec|secs|second|seconds)?)\\b'
  + `|\\b(${WINDOWS.join('|')})\\b`
  + '|\\bevery\\s+\\w+\\b', 'gi');

/** "at 7:20", "at 7:20pm", "at 19:20" → minutes from now, or null. Read in code
 *  for the same reason the delay is: the model rounds a spoken time to a vague
 *  bucket, and the person cared about the number. */
export function spokenClockMinutes(utterance: string | undefined, now = Date.now()): number | null {
  if (!utterance) return null;
  const m = /\bat\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i.exec(utterance);
  if (!m) return null;
  const clock = parseClock(m[1]!);
  if (!clock) return null;
  // bare "at 7" with no am/pm and no minutes is far more often a typo'd word
  // than a time — require either minutes or a meridiem.
  if (!/[:apm]/i.test(m[1]!)) return null;
  return Math.round(msUntilNext(clock, ERRAND_TZ, new Date(now)) / 60_000);
}

export function readErrandRequest(utterance: string | undefined, spokenMinutes?: number | null):
{ claim: string; minutes?: number; window?: string; repeat?: 'daily' | 'weekly' | null } | null {
  if (!utterance) return null;
  const t = utterance.trim().replace(/^(hey|ok|okay|hi)[ ,]+\w+[ ,]*/i, '');
  // A QUESTION is never a request to schedule something ("did you remind me to
  // call mum?"), and it is the cheapest false positive to rule out.
  if (/\?\s*$/.test(t)) return null;

  const window = WINDOWS.find((w) => t.toLowerCase().includes(w));

  // ── shape 1: "remind me … to X" ───────────────────────────────────────────
  if (/\bremind (me|us|him|her|them)\b/i.test(t)) {
    // everything after the LAST "to " is the thing to do — "remind me in 5 minutes
    // to take the bread out" and "remind me to call mum tomorrow" both land right.
    const m = t.match(/\bto\s+(.+)$/i);
    let claim = (m?.[1] ?? '').trim().replace(/[.!?]+$/, '').replace(/\s+instead$/i, '').trim();
    if (claim.length < 3) return null;
    claim = claim.charAt(0).toLowerCase() + claim.slice(1);
    const repeat = repeatOf(t);
    const mins = spokenMinutes ?? spokenClockMinutes(t);
    // a coarse window only if one was actually named — otherwise leave it to the
    // caller's default rather than inventing a time nobody said
    if (mins) return { claim, minutes: mins, ...(repeat ? { repeat } : {}) };
    return { claim, window: window ?? 'soon', ...(repeat ? { repeat } : {}) };
  }

  // ── shape 2: a job with a clock on it, aimed at the bot ───────────────────
  const recurring = repeatOf(t);
  const clockMins = spokenMinutes ?? spokenClockMinutes(t);
  if (clockMins == null && !window && !recurring) return null;
  if (!DIRECTED.test(t)) return null;
  if (FIRST_PERSON.test(t)) return null;

  const claim = t.replace(TIME_PHRASE, ' ')
    .replace(/\s*,\s*/g, ', ').replace(/\s{2,}/g, ' ')
    .replace(/^[,\s]+|[,\s]+$/g, '').replace(/[.!]+$/, '')
    .replace(/\band\s*$/i, '').trim();
  if (claim.length < 6) return null;   // nothing left worth storing
  const out: { claim: string; minutes?: number; window?: string; repeat?: 'daily' | 'weekly' | null } = {
    claim: claim.charAt(0).toLowerCase() + claim.slice(1),
  };
  if (recurring) out.repeat = recurring;
  if (clockMins) out.minutes = clockMins;
  else out.window = window ?? 'soon';
  return out;
}

// ─────────────────────────── the other kind of errand ───────────────────────

/** Below this, a derived belief is worth a "did I get that right?" rather than
 *  being asserted as if it were known. The DEFAULT for the `confirmMaxConfidence`
 *  knob: raise it and the bot checks more of what it inferred, lower it and it
 *  only asks about its shakiest guesses. */
export const CONFIRM_MAX_CONFIDENCE = 0.75;
/** Give a belief a little while to be reinforced by ordinary use before asking.
 *  The DEFAULT for `confirmMinAgeMs`. */
export const CONFIRM_MIN_AGE_MS = 20 * 60_000;

/** The two thresholds that decide what is worth asking about. Both are idle-task
 *  knobs; omitted fields fall back to the constants above. */
export interface ConfirmPolicy { maxConfidence?: number; minAgeMs?: number }

/** Has the bot already asked about this one? */
export function askedAt(b: Belief): number | null {
  const v = b.value as { confirm?: ConfirmPayload } | null;
  return typeof v?.confirm?.askedAt === 'number' ? v.confirm.askedAt : null;
}

/**
 * Beliefs worth checking with a person: the bot's own guesses, thin enough that
 * it should not be stating them as fact, old enough to have settled, and not
 * already asked about. Most-important first — if only one thing gets checked
 * today it should be the one that matters.
 */
export function confirmCandidates(
  store: BeliefStore, botId: string, now = Date.now(), policy: ConfirmPolicy = {},
): Belief[] {
  const maxConf = typeof policy.maxConfidence === 'number' ? policy.maxConfidence : CONFIRM_MAX_CONFIDENCE;
  const minAge = typeof policy.minAgeMs === 'number' ? policy.minAgeMs : CONFIRM_MIN_AGE_MS;
  return store.list({ botId, limit: 500 })
    .filter((b) => b.derivation === 'derived'
      && b.confidence <= maxConf
      && now - b.validFrom >= minAge
      && !errandOf(b)
      && askedAt(b) == null)
    .sort((a, b) => b.importance - a.importance);
}

/** Note that the bot has asked, so it doesn't ask again. The ANSWER is handled
 *  by the ordinary memory tools — the person replies, the model reinforces or
 *  forgets. No special protocol, because there doesn't need to be one. */
export function markAsked(store: BeliefStore, botId: string, id: string, now = Date.now()): void {
  const b = store.get(botId, id);
  if (!b) return;
  const v = (b.value && typeof b.value === 'object' ? b.value : {}) as Record<string, unknown>;
  store.setValue(botId, id, { ...v, confirm: { askedAt: now } });
}
