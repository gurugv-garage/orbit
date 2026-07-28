/**
 * The summary model must be read LIVE, never captured at import.
 *
 * The bug this pins: `const MODEL = process.env.PERCEPTION_SUMMARY_MODEL ?? …` froze the
 * value when the module loaded. The console's setter then wrote `process.env` after the
 * fact, and the GET route read `process.env` back — so the UI displayed the new model and
 * reported success while the background summarizer kept using the old one. Silent, and
 * path-dependent: the manual summarize routes passed an explicit model and worked, so it
 * only failed on the path nobody watches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summaryModelId, setSummaryModel, summarize } from './summarizer.js';
import { summarySchedule, setSummarySchedule } from './auto-summarizer.js';

test('setting the model changes what the next read returns', () => {
  const before = summaryModelId();
  try {
    setSummaryModel('gemini-2.5-flash-lite');
    assert.equal(summaryModelId(), 'gemini-2.5-flash-lite');
    setSummaryModel('gemini-2.5-flash');
    assert.equal(summaryModelId(), 'gemini-2.5-flash', 'a second change must also land');
  } finally { setSummaryModel(before); }
});

test('a later env write does NOT override a live choice', () => {
  // The old code read env at import; the fix must not reintroduce env as the source of
  // truth, or a stale env value could silently win over what the user picked.
  const before = summaryModelId();
  const savedEnv = process.env.PERCEPTION_SUMMARY_MODEL;
  try {
    setSummaryModel('gemini-2.5-flash-lite');
    process.env.PERCEPTION_SUMMARY_MODEL = 'gemini-2.5-flash';
    assert.equal(summaryModelId(), 'gemini-2.5-flash-lite', 'the explicit choice wins');
  } finally {
    setSummaryModel(before);
    if (savedEnv == null) delete process.env.PERCEPTION_SUMMARY_MODEL;
    else process.env.PERCEPTION_SUMMARY_MODEL = savedEnv;
  }
});

test('an empty model is rejected rather than silently blanking the summarizer', () => {
  const before = summaryModelId();
  assert.throws(() => setSummaryModel('   '), /cannot be empty/);
  assert.equal(summaryModelId(), before, 'state unchanged after a rejected write');
});

test('the choice persists across a restart', async () => {
  const { __reloadPrefs } = await import('./prefs.js');
  const before = summaryModelId();
  try {
    setSummaryModel('gemini-2.5-flash-lite');
    __reloadPrefs();                       // what a restart does to the in-memory cache
    const { summaryModelId: fresh } = await import(`./summarizer.js?t=${Date.now()}`);
    assert.equal(fresh(), 'gemini-2.5-flash-lite', 'a console choice must outlive the process');
  } finally { setSummaryModel(before); }
});

/**
 * THE ◇ SWITCH IS THE SCHEDULE — there is exactly ONE flag for the summarizer's
 * automatic behaviour (the background timer), and the capabilities pill drives it.
 *
 * A second flag layered over it would strictly outrank it, giving two controls for one
 * question and a ⏱ auto checkbox that stays ticked while nothing can run. It would also
 * have to live inside `summarize()` to be a real kill switch — which would block the
 * manual Summarize button, the one path that should never be blockable. These tests pin
 * both halves so that flag cannot quietly come back.
 */

test('a manual summarize is NEVER blocked by the auto switch', async () => {
  // The whole point of the split: automatic behaviour is switchable, an explicit click
  // is not. If this ever fails, someone has re-gated `summarize()` on the schedule.
  const records = [{
    ts: '2026-07-28T10:00:00', tz: 'IST', botId: 'b1',
    source: { id: 's', kind: 'speech', device: 'x', host: 'station' },
    interval: { from: '2026-07-28T10:00:00', to: '2026-07-28T10:00:03', durationMs: 3000 },
    model: { name: 'm', endpoint: 'e' }, payload: { text: 'hello' },
  }] as unknown as Parameters<typeof summarize>[0];
  const before = summarySchedule().enabled;
  const savedKeys = [process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEY_PAID_ACC, process.env.GOOGLE_API_KEY];
  try {
    // No key, so this returns before any network call — we are asserting the REASON it
    // stopped, and "switched off" must not be among the possibilities.
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY_PAID_ACC;
    delete process.env.GOOGLE_API_KEY;
    setSummarySchedule({ enabled: false });
    const r = await summarize(records);
    assert.equal(r.error, 'no GEMINI_API_KEY',
      'the manual path reports the real blocker, never a refusal from the auto switch');
  } finally {
    setSummarySchedule({ enabled: before });
    const names = ['GEMINI_API_KEY', 'GEMINI_API_KEY_PAID_ACC', 'GOOGLE_API_KEY'];
    names.forEach((n, i) => {
      if (savedKeys[i] == null) delete process.env[n]; else process.env[n] = savedKeys[i];
    });
  }
});

test('there is no second "summarizer enabled" flag beside the schedule', async () => {
  // The duplicate is easiest to catch at the storage layer: one prefs key for the
  // summarizer's automatic on/off, not two that can disagree.
  const { allPrefs } = await import('./prefs.js');
  const keys = Object.keys(allPrefs()).filter((k) => /^summary\./.test(k));
  assert.ok(keys.includes('summary.enabled'), 'the schedule flag is the one that exists');
  assert.ok(!keys.includes('summary.capability'),
    'a second summarizer on/off key is exactly the duplication this collapsed');
});

test('toggling the auto switch does not disturb the model choice', () => {
  // Off is a different question from "which model" — flipping it must not reset the
  // model, or turning the summarizer back on silently uses one nobody picked.
  const before = summaryModelId();
  try {
    setSummaryModel('gemini-2.5-flash-lite');
    setSummarySchedule({ enabled: false });
    assert.equal(summaryModelId(), 'gemini-2.5-flash-lite');
    setSummarySchedule({ enabled: true });
    assert.equal(summaryModelId(), 'gemini-2.5-flash-lite');
  } finally { setSummaryModel(before); setSummarySchedule({ enabled: true }); }
});
