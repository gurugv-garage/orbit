/**
 * The ERRAND RUNNER — the clock that notices an errand has come due.
 *
 * An ERRAND is something a person asked to be done later, said in their own
 * words: "remind me to take the bins out", "check the stock market in ten
 * minutes and tell me", "every morning ask me what I'm working on". A reminder
 * is just the simplest kind. The store holds WHAT was asked and WHEN; nothing
 * here decides how to carry it out — at trigger time the description is handed
 * to the model, which works out what it actually needs (say it, look something
 * up first, call a tool) with everything it knows at that moment.
 *
 * WHY THIS IS NOT PART OF THE IDLE TASK, which is where it started. Checking
 * whether an errand is due is one indexed sqlite read — no model call, no
 * network — but living inside the idle loop it inherited that loop's whole
 * cost model: the conductor only starts idle after five minutes of quiet, kills
 * it the instant anyone speaks, and the loop then sleeps 3–8 minutes between
 * cycles. Measured live, the task was started and killed within seconds, over
 * and over, so a due errand could sit unraised indefinitely — and did. A
 * promise someone made is not idle filler, so it now runs on its own cheap
 * timer and is only ever GATED by quietness, never scheduled by it.
 *
 * Delivery still goes through the ordinary self-thought lane, so quiet mode,
 * recording and mid-turn deferral all apply exactly as they do elsewhere.
 */

import { SELF_THOUGHT_PREFIX } from '../../brain/constants.js';

/** How often to ask "is anything due?" — one indexed read per bot. */
export const ERRAND_TICK_MS = 20_000;
/** How long a conversation may sit on a due errand before the log says so. */
export const DEFER_REPORT_AFTER_MS = 60_000;

/** An errand whose time has come. */
export interface DueErrand {
  id: string;
  claim: string;
  window: string;
  times: number;
  lastAt: number | null;
}

export interface ErrandPolicy {
  quietStartHour: number;
  quietEndHour: number;
  /** during quiet hours, how recently someone must have been talking */
  errandAwakeMs: number;
}

export interface ErrandRunnerDeps {
  /** bots to consider this tick (those with a live agent). */
  bots(): string[];
  due(botId: string, now: number): DueErrand[];
  policy(botId: string): ErrandPolicy;
  /** is the bot in a conversation right now? sampled to date "last voice". */
  conversing(botId: string): boolean;
  /** hand it to the model. Returns false when nothing could take it (no agent,
   *  quiet mode, recording) — then the errand stays due and comes round again. */
  raise(botId: string, e: DueErrand): boolean;
  /** a one-shot retires; a repeating one advances to its next window. */
  delivered(botId: string, id: string): void;
  log(msg: string): void;
  now?(): number;
}

/** Local-hour quiet window, wrapping midnight. start === end → never quiet. */
export function inQuietHours(hour: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * May an errand be raised right now?
 *
 * Quiet hours silence CHATTER, which is their job. They must not silence a
 * thing someone asked for: the first errand this ever gated was "remind me to
 * go to sleep", asked at 22:01 and due at 22:16, and it went unraised for eight
 * hours. So inside quiet hours an errand still goes ahead when there has been a
 * voice recently — which cannot wake a sleeping house, because silence closes
 * it.
 */
export function mayRaise(hourLocal: number, msSinceVoice: number, p: ErrandPolicy): boolean {
  if (!inQuietHours(hourLocal, p.quietStartHour, p.quietEndHour)) return true;
  const awake = Number.isFinite(p.errandAwakeMs) && p.errandAwakeMs >= 0 ? p.errandAwakeMs : 45 * 60_000;
  return msSinceVoice <= awake;
}

/**
 * ONE pass over every bot. Split out from the timer so it can be driven exactly
 * once in a test — a ticker you can only start and stop makes "at most one per
 * tick" untestable.
 *
 * One errand per bot per pass: two things spoken back to back read as a machine
 * emptying a queue, and the next pass is only seconds away.
 */
export function makeErrandTick(d: ErrandRunnerDeps): () => void {
  const now = () => d.now?.() ?? Date.now();
  /** last time each bot was in a conversation — sampled, so it needs no new plumbing. */
  const lastVoice = new Map<string, number>();
  /** when the current deferral streak began, so a long one is reported once and
   *  not every tick. A silent deferral is indistinguishable from "nothing due",
   *  which is exactly the ambiguity that made the last delivery bug unreadable. */
  const deferredSince = new Map<string, number>();

  return () => {
    const t = now();
    for (const bot of d.bots()) {
      try {
        if (d.conversing(bot)) {
          lastVoice.set(bot, t);
          // Report a conversation that is sitting on a DUE errand — but only
          // after it has gone on long enough to be worth saying, and only once.
          const waiting = d.due(bot, t);
          if (waiting.length > 0) {
            const since = deferredSince.get(bot) ?? t;
            deferredSince.set(bot, since);
            if (t - since >= DEFER_REPORT_AFTER_MS && (t - since) % DEFER_REPORT_AFTER_MS < ERRAND_TICK_MS) {
              d.log(`[errand] ${bot}: ${waiting.length} due, waiting for the conversation to end `
                + `(${Math.round((t - since) / 1000)}s so far)`);
            }
          } else deferredSince.delete(bot);
          continue;                                                 // mid-conversation: not our moment
        }
        deferredSince.delete(bot);
        const due = d.due(bot, t);
        if (due.length === 0) continue;
        const since = t - (lastVoice.get(bot) ?? 0);
        if (!mayRaise(new Date(t).getHours(), since, d.policy(bot))) {
          d.log(`[errand] ${bot}: ${due.length} due, held for quiet hours`);
          continue;
        }
        const e = due[0]!;
        if (d.raise(bot, e)) {
          d.delivered(bot, e.id);
          d.log(`[errand] ${bot}: raised "${e.claim.slice(0, 60)}" (${e.window})`);
        } else {
          // Never mark an errand done that nobody took — it must come round again.
          d.log(`[errand] ${bot}: "${e.claim.slice(0, 40)}" is due but could not be raised (stays due)`);
        }
      } catch (err) {
        d.log(`[errand] ${bot}: tick failed (ignored): ${String(err).slice(0, 120)}`);
      }
    }
  };

}

/** Start the ticker. Returns a stop function. */
export function startErrandRunner(d: ErrandRunnerDeps, tickMs = ERRAND_TICK_MS): () => void {
  const h = setInterval(makeErrandTick(d), tickMs);
  h.unref?.();
  return () => clearInterval(h);
}

/**
 * What the model is handed when an errand comes due.
 *
 * Deliberately NOT "say this reminder". The person described a thing to be
 * done; the model is the one that decides how — sometimes that is just telling
 * them, sometimes it means checking something first and reporting back.
 */
export function errandPrompt(e: { claim: string; window: string; times?: number; lastAt?: number | null }): string {
  // A recurring errand that has come round before should sound like it — "did
  // you get to this yesterday?" reads as a companion; repeating the same line
  // verbatim every night reads as an alarm clock.
  const past = e.times && e.times > 0 && e.lastAt
    ? ` You have done this ${e.times} time${e.times === 1 ? '' : 's'} before, last on `
      + `${new Date(e.lastAt).toLocaleString('en-US', { timeZone: 'Asia/Kolkata', weekday: 'long', hour: 'numeric' })}`
      + ' — so you may ask whether it actually got done rather than just saying the same thing again.'
    : '';
  return `${SELF_THOUGHT_PREFIX} Earlier someone asked you to do this`
    + `${e.window ? ` ${e.window}` : ''}: "${e.claim}". That time has come.\n\n`
    + 'Work out what it actually needs and do it now. Often that is simply telling them. Sometimes '
    + 'the request is to go and find something out first — look it up, check what you can see, use a '
    + 'tool — and then report what you found. Use your judgement, then say your part out loud in your '
    + `own words.${past}\n\n`
    + 'Do not read the request back verbatim, and do not explain that it came from a reminder.';
}
