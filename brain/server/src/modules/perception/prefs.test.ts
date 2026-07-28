/**
 * Perception preferences must SURVIVE A RESTART. Every live-settable perception knob
 * used to be a module variable seeded from env, so a choice made in the Studio lasted
 * until the next restart and then silently reverted — you pick whisper-medium, the
 * Brain restarts, and you are back on parakeet with nothing saying so.
 *
 * __reloadPrefs() drops the in-memory cache, which is what a restart does to it; a read
 * after that has to come back from sqlite.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pref, setPref, resetPref, allPrefs, __reloadPrefs } from './prefs.js';

const K = 'test.pref.' + process.pid;   // unique per run — the DB is shared and durable

test('an unset preference falls through to the fallback', () => {
  assert.equal(pref(K, 'env-default'), 'env-default');
});

test('a saved preference SURVIVES a restart', () => {
  setPref(K, 'chosen-in-the-console');
  __reloadPrefs();                                    // simulate the process restarting
  assert.equal(pref(K, 'env-default'), 'chosen-in-the-console',
    'the whole point: the console choice must outlive the process');
  resetPref(K);
});

test('a saved preference BEATS the env default', () => {
  // Precedence is deliberate: env is what the operator set for this deployment, a
  // console click is what someone asked for just now, and the newer intent wins.
  setPref(K, 'from-console');
  __reloadPrefs();
  assert.equal(pref(K, 'from-env'), 'from-console');
  resetPref(K);
});

test('reset drops the override so env applies again', () => {
  setPref(K, 'pinned');
  resetPref(K);
  __reloadPrefs();
  assert.equal(pref(K, 'from-env'), 'from-env');
});

test('non-string values round-trip intact', () => {
  // intervalMs is a number and enabled is a boolean; JSON round-tripping them as
  // strings would quietly turn `false` into a truthy "false".
  setPref(`${K}.n`, 60_000);
  setPref(`${K}.b`, false);
  __reloadPrefs();
  assert.equal(pref(`${K}.n`, 0), 60_000);
  assert.equal(pref(`${K}.b`, true), false, 'false must not come back as truthy');
  resetPref(`${K}.n`); resetPref(`${K}.b`);
});

test('allPrefs reports what is pinned', () => {
  setPref(K, 'x');
  assert.equal(allPrefs()[K], 'x');
  resetPref(K);
  assert.equal(allPrefs()[K], undefined);
});
