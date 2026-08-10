/**
 * ERRANDS — the light-weight half of "do something later".
 *
 * A reminder here is just a BELIEF with a time on it: `type:'event'`, the
 * schedule in `value_json`, and the store's existing `valid_to` column finally
 * doing what its name says. No new table, no process, no scheduler.
 *
 * WHY NOT A TASK. Tasks (docs/tasks.md) spawn a real OS process that connects
 * back over the WS — the right machinery for something that must run on time
 * and keep running. Most of what a person asks a desk robot to remember is not
 * that: "remind me to call mum tomorrow" does not deserve a process, and if it
 * lands twenty minutes late nothing breaks. This path is for those, and it
 * costs a row.
 *
 * DELIBERATELY IMPRECISE. Times are COARSE WINDOWS ("tomorrow morning"), not
 * alarms, and an errand fires at the first idle moment at or after its window
 * opens — so it waits out a conversation rather than interrupting one. Anything
 * that genuinely must fire at 14:32 should still be a task; being honest about
 * that is the whole reason this is a separate, simpler mechanism.
 *
 * The second kind of errand has no clock at all: a belief the bot is UNSURE of
 * (recent, derived, thinly evidenced) that it can simply ask about while idle.
 * That turns memory curation into something the household does in passing —
 * "did I get that right?" — instead of something an LLM curator guesses at.
 */

import type { Belief, BeliefStore, Actor } from './belief.js';
import { normSubject, sameClaim } from './belief.js';

/** How a reminder is stored inside `value_json`. */
export interface ReminderPayload {
  kind: 'reminder';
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
 *  world is stamped in. */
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
export function reminderOf(b: Belief): ReminderPayload | null {
  const v = b.value as Partial<ReminderPayload> | null;
  return v && v.kind === 'reminder' && typeof v.dueAt === 'number' ? (v as ReminderPayload) : null;
}

/**
 * Record an errand. It is a TOLD belief — a person asked for it — so it carries
 * the told confidence and never falls to the curator's automatic forgetting.
 */
export function activeReminders(store: BeliefStore, botId: string): Belief[] {
  return store.list({ botId, limit: 500 }).filter((b) => reminderOf(b) != null);
}

export function scheduleReminder(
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
  const payload: ReminderPayload = {
    kind: 'reminder', dueAt, window: label, repeat: r.repeat ?? null, ...(mins != null ? { minutes: mins } : {}),
  };

  // ASKING AGAIN UPDATES, it never duplicates. "Actually make that tomorrow"
  // and "remind me again to water the plants" are both the same errand moving,
  // and a to-do list that answers them with a second identical row is broken.
  // Matched the same way beliefs are deduped — same subject, same claim — but
  // resolved in place so the occurrence history survives the change.
  const existing = activeReminders(store, r.botId)
    .find((b) => normSubject(b.subject) === normSubject(r.subject) && sameClaim(b.claim, r.claim));
  if (existing) {
    const prev = reminderOf(existing)!;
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
export function dueReminders(store: BeliefStore, botId: string, now = Date.now()): Belief[] {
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
  const r = b ? reminderOf(b) : null;
  if (!b || !r) return false;
  return store.updateErrand(botId, id, { value: { ...r, dueAt: now - 1_000 } });
}

/** CANCEL an errand outright — the row and every trace of it. "Stop reminding
 *  me" should leave nothing that can resurface (store.clear). */
export function clearReminder(store: BeliefStore, botId: string, id: string): boolean {
  return store.clear(botId, id);
}

/**
 * Mark an errand delivered. A repeating one advances to its next window; a
 * one-shot is done and retires — the person asked once and has now been told.
 */
export function completeReminder(store: BeliefStore, botId: string, id: string, now = Date.now()): 'advanced' | 'retired' | 'gone' {
  const b = store.get(botId, id);
  const r = b ? reminderOf(b) : null;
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
 * into one errand and keeps the model's better wording (scheduleReminder).
 *
 * Deliberately narrow. "remind me/us/him/her/them" is a stereotyped, unambiguous
 * request; anything vaguer is left to the model, because a false errand nobody
 * asked for is worse than a missed one they can repeat.
 */
export function readReminderRequest(utterance: string | undefined, spokenMinutes?: number | null):
{ claim: string; minutes?: number; window?: string } | null {
  if (!utterance) return null;
  const t = utterance.trim().replace(/^(hey|ok|okay|hi)[ ,]+\w+[ ,]*/i, '');
  if (!/\bremind (me|us|him|her|them)\b/i.test(t)) return null;

  // everything after the LAST "to " is the thing to do — "remind me in 5 minutes
  // to take the bread out" and "remind me to call mum tomorrow" both land right.
  const m = t.match(/\bto\s+(.+)$/i);
  let claim = (m?.[1] ?? '').trim().replace(/[.!?]+$/, '').replace(/\s+instead$/i, '').trim();
  if (claim.length < 3) return null;
  claim = claim.charAt(0).toLowerCase() + claim.slice(1);

  // a coarse window only if one was actually named — otherwise leave it to the
  // caller's default rather than inventing a time nobody said
  const window = WINDOWS.find((w) => t.toLowerCase().includes(w));
  if (spokenMinutes) return { claim, minutes: spokenMinutes };
  return window ? { claim, window } : { claim, window: 'soon' };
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
      && !reminderOf(b)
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
