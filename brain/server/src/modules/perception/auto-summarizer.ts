/**
 * Auto-summarizer (A1.5) — the always-on T2 of the perception pyramid
 * (docs/perception-pipeline.md §9). Until now a summary was produced ONLY on a
 * manual console "Summarize" click or a brain `force_get_current` tool call — so
 * grounding's `lastSummary` cache went stale between those. With the always-on
 * mic + stream, we fuse the recent window into a summary automatically, on a
 * debounced cadence, per active bot, so the brain's grounding is continuously
 * fresh without anyone asking.
 *
 * Cheap by construction (the pyramid principle): it only fires when NEW records
 * have accumulated since the last summary AND a min interval has elapsed — so an
 * idle bot costs nothing, and a busy one summarizes at most every `MIN_INTERVAL`.
 *
 * Pure-ish: the summarize+cache effect is injected (`summarizeAndCache`), the
 * clock is injectable, and `shouldSummarize` is a pure decision — all unit-tested.
 */

import type { SnapshotStore } from './snapshots.js';
import { pref, setPref } from './prefs.js';

/** How often, at most, a bot is auto-summarized (ms). */
export const AUTO_MIN_INTERVAL_MS = Number(process.env.PERCEPTION_AUTO_SUMMARY_MS ?? 60_000);
/** Don't summarize until at least this many new records have landed since last. */
export const AUTO_MIN_NEW_RECORDS = Number(process.env.PERCEPTION_AUTO_SUMMARY_MIN_RECS ?? 3);

/** LIVE schedule — env is the boot default, the Studio edits it without a restart.
 *  Read through `schedule()` on every tick so a change applies to the running timer. */
const sched = {
  // Saved beats env, so a cadence set in the Studio survives a restart.
  enabled: pref('summary.enabled', process.env.PERCEPTION_AUTO_SUMMARY !== '0'),
  intervalMs: pref('summary.intervalMs', AUTO_MIN_INTERVAL_MS),
  minNewRecords: pref('summary.minNewRecords', AUTO_MIN_NEW_RECORDS),
};

export const summarySchedule = () => ({ ...sched });

/** Rejects nonsense so a console typo cannot stop summaries or start a spend loop. */
export function setSummarySchedule(next: {
  enabled?: boolean; intervalMs?: number; minNewRecords?: number;
}): void {
  if (next.enabled != null) { sched.enabled = !!next.enabled; setPref('summary.enabled', sched.enabled); }
  if (next.intervalMs != null) {
    const ms = Number(next.intervalMs);
    // floor at 10s: each summary is a paid Gemini call, and the pyramid only works
    // if T2 stays much cheaper than the T1 records feeding it.
    if (!Number.isFinite(ms) || ms < 10_000) throw new Error('intervalMs must be >= 10000');
    sched.intervalMs = ms;
    setPref('summary.intervalMs', ms);
  }
  if (next.minNewRecords != null) {
    const n = Number(next.minNewRecords);
    if (!Number.isFinite(n) || n < 1) throw new Error('minNewRecords must be >= 1');
    sched.minNewRecords = n;
    setPref('summary.minNewRecords', n);
  }
}

export interface AutoState {
  /** wall-clock ms of the last auto-summary for this bot (0 = never). */
  lastAt: number;
  /** record count seen at the last auto-summary (to detect "new since"). */
  lastCount: number;
}

/**
 * Pure decision: should we auto-summarize this bot now? True iff enough new
 * records accumulated AND the min interval elapsed. Same inputs → same answer.
 */
export function shouldSummarize(
  state: AutoState,
  currentCount: number,
  now: number,
  minIntervalMs = AUTO_MIN_INTERVAL_MS,
  minNew = AUTO_MIN_NEW_RECORDS,
): boolean {
  const newRecords = currentCount - state.lastCount;
  if (newRecords < minNew) return false;
  if (now - state.lastAt < minIntervalMs) return false;
  return true;
}

export interface AutoSummarizerHandle {
  /** stop the timer. */
  stop(): void;
  /** force an evaluation tick now (used by tests). */
  tick(now?: number): Promise<void>;
}

/**
 * Start the auto-summarizer. Every `pollMs` it asks, per active bot, whether to
 * summarize (via `shouldSummarize`); if so it calls `summarizeAndCache(botId)`
 * (the same flush→summarize→cache the console/force_get_current use) and records
 * the new baseline. `activeBots` returns the bots with recent records.
 */
export function startAutoSummarizer(args: {
  store: SnapshotStore;
  activeBots: () => string[];
  countFor: (botId: string) => number;
  summarizeAndCache: (botId: string) => Promise<void>;
  pollMs?: number;
  now?: () => number;
  log?: (m: string) => void;
}): AutoSummarizerHandle {
  const { store: _store, activeBots, countFor, summarizeAndCache } = args;
  const pollMs = args.pollMs ?? 15_000;
  const now = args.now ?? (() => Date.now());
  const states = new Map<string, AutoState>();
  const stateOf = (d: string): AutoState => states.get(d) ?? { lastAt: 0, lastCount: 0 };

  let running = false;
  const evaluate = async (atMs: number): Promise<void> => {
    if (running) return; // never overlap summarize calls
    running = true;
    try {
      // Read the schedule per tick, not per start, so a Studio edit applies immediately.
      const { enabled, intervalMs, minNewRecords } = sched;
      if (!enabled) return;
      for (const bot of activeBots()) {
        const count = countFor(bot);
        if (!shouldSummarize(stateOf(bot), count, atMs, intervalMs, minNewRecords)) continue;
        try {
          await summarizeAndCache(bot);
          states.set(bot, { lastAt: atMs, lastCount: count });
          args.log?.(`[perception] auto-summary ${bot} (${count} recs)`);
        } catch (err) {
          args.log?.(`[perception] auto-summary ${bot} failed: ${String(err)}`);
        }
      }
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => { void evaluate(now()); }, pollMs);
  if (typeof timer === 'object' && 'unref' in timer) (timer as { unref(): void }).unref();

  return {
    stop: () => clearInterval(timer),
    tick: (atMs?: number) => evaluate(atMs ?? now()),
  };
}
