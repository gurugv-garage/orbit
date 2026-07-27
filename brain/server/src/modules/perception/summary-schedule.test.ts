/**
 * The auto-summary cadence is live-settable from the Studio. Guard the two ends that
 * cost real money or silently stop grounding: an interval floor (each summary is a paid
 * Gemini call) and rejection of nonsense values.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarySchedule, setSummarySchedule, shouldSummarize } from './auto-summarizer.js';

test('the schedule is readable and settable at runtime', () => {
  const before = summarySchedule();
  setSummarySchedule({ intervalMs: 300_000, minNewRecords: 5 });
  const after = summarySchedule();
  assert.equal(after.intervalMs, 300_000);
  assert.equal(after.minNewRecords, 5);
  setSummarySchedule({ intervalMs: before.intervalMs, minNewRecords: before.minNewRecords });
});

test('auto-summary can be turned off and back on', () => {
  setSummarySchedule({ enabled: false });
  assert.equal(summarySchedule().enabled, false);
  setSummarySchedule({ enabled: true });
  assert.equal(summarySchedule().enabled, true);
});

test('an interval below the floor is REJECTED — each summary is a paid call', () => {
  const before = summarySchedule().intervalMs;
  assert.throws(() => setSummarySchedule({ intervalMs: 1000 }), /intervalMs must be/);
  assert.throws(() => setSummarySchedule({ intervalMs: 0 }), /intervalMs must be/);
  assert.throws(() => setSummarySchedule({ minNewRecords: 0 }), /minNewRecords must be/);
  assert.equal(summarySchedule().intervalMs, before, 'state unchanged after a rejected write');
});

test('shouldSummarize honours the interval and the new-record floor', () => {
  const state = { lastAt: 1_000_000, lastCount: 10 };
  // too soon, even with plenty of new records
  assert.equal(shouldSummarize(state, 100, 1_000_000 + 5_000, 60_000, 3), false);
  // interval elapsed but nothing new
  assert.equal(shouldSummarize(state, 11, 1_000_000 + 120_000, 60_000, 3), false);
  // both satisfied
  assert.equal(shouldSummarize(state, 20, 1_000_000 + 120_000, 60_000, 3), true);
});
