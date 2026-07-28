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
import { summaryModelId, setSummaryModel } from './summarizer.js';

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
