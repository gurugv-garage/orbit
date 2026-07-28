import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldSummarize, startAutoSummarizer, summarySchedule, setSummarySchedule, type AutoState,
} from './auto-summarizer.js';

const fresh = (): AutoState => ({ lastAt: 0, lastCount: 0 });

describe('shouldSummarize (A1.5 pure decision)', () => {
  // VARIANT 1 — enough new records + interval elapsed → yes.
  it('v1: fires when new records AND interval both satisfied', () => {
    assert.equal(shouldSummarize(fresh(), 5, 100_000, 60_000, 3), true);
  });

  // VARIANT 2 — too few new records → no (even if interval elapsed).
  it('v2: holds when too few new records', () => {
    assert.equal(shouldSummarize({ lastAt: 0, lastCount: 0 }, 2, 100_000, 60_000, 3), false);
  });

  // VARIANT 3 — interval not elapsed → no (even with many new records).
  it('v3: holds when the min interval has not elapsed', () => {
    assert.equal(shouldSummarize({ lastAt: 90_000, lastCount: 0 }, 50, 100_000, 60_000, 3), false);
  });

  // VARIANT 4 — boundary: exactly minNew new + exactly interval → yes.
  it('v4: fires exactly at the new-records + interval boundary', () => {
    assert.equal(shouldSummarize({ lastAt: 40_000, lastCount: 10 }, 13, 100_000, 60_000, 3), true);
  });

  // VARIANT 5 — no new records since last → never.
  it('v5: never fires with zero new records', () => {
    assert.equal(shouldSummarize({ lastAt: 0, lastCount: 20 }, 20, 999_999, 60_000, 3), false);
  });
});

describe('startAutoSummarizer (orchestration)', () => {
  it('summarizes each active bot once when due, then throttles by interval', async () => {
    const calls: string[] = [];
    let count = 10;
    let clock = 100_000;
    const h = startAutoSummarizer({
      store: {} as never,
      activeBots: () => ['bot-a', 'bot-b'],
      countFor: () => count,
      summarizeAndCache: async (d) => { calls.push(d); },
      now: () => clock,
    });
    await h.tick(); // first tick: both due
    assert.deepEqual(calls.sort(), ['bot-a', 'bot-b'], 'both bots summarized once');

    // immediate second tick (interval NOT elapsed) → no new calls.
    count += 10; await h.tick();
    assert.deepEqual(calls.sort(), ['bot-a', 'bot-b'], 'throttled within the interval');

    // advance past the interval + more records → fires again.
    clock += 61_000; count += 10; await h.tick();
    assert.equal(calls.length, 4, 'fires again after the interval with new records');
    h.stop();
  });

  it('skips a bot with no new records', async () => {
    const calls: string[] = [];
    const h = startAutoSummarizer({
      store: {} as never,
      activeBots: () => ['idle'],
      countFor: () => 0,          // never any records
      summarizeAndCache: async (d) => { calls.push(d); },
      now: () => 200_000,
    });
    await h.tick();
    assert.deepEqual(calls, [], 'an idle bot is never summarized');
    h.stop();
  });

  it('does not overlap summarize calls (a slow summarize blocks the next tick)', async () => {
    let active = 0; let maxActive = 0;
    const h = startAutoSummarizer({
      store: {} as never,
      activeBots: () => ['d'],
      countFor: () => 99,
      summarizeAndCache: async () => {
        active++; maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 20)); active--;
      },
      now: () => Date.now(),
    });
    await Promise.all([h.tick(), h.tick(), h.tick()]);
    assert.equal(maxActive, 1, 'summarize never ran concurrently');
    h.stop();
  });

  // `sched.enabled` IS the ◇ summarizer's on/off — the capabilities pill drives this one
  // flag. It is read PER TICK, so the pill applies to the already-running timer.
  it('the schedule flag stops the timer, and flipping it back on resumes it', async () => {
    const calls: string[] = [];
    const before = summarySchedule().enabled;
    const h = startAutoSummarizer({
      store: {} as never,
      activeBots: () => ['bot-a'],
      countFor: () => 99,
      summarizeAndCache: async (d) => { calls.push(d); },
      now: () => 500_000,
    });
    try {
      setSummarySchedule({ enabled: false });
      await h.tick();
      assert.deepEqual(calls, [], 'nothing summarized while the switch is off');

      setSummarySchedule({ enabled: true });
      await h.tick();
      assert.deepEqual(calls, ['bot-a'], 'the SAME timer resumes — no restart needed');
    } finally {
      setSummarySchedule({ enabled: before });
      h.stop();
    }
  });
});
