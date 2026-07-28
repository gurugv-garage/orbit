/**
 * prefs — the perception module's own durable settings.
 *
 * Every live-settable perception knob (vision engine, STT engine, summary cadence,
 * the vision steer) used to be a module-level variable seeded from env. That meant a
 * choice made in the Studio survived exactly until the next restart, then silently
 * reverted — you pick whisper-medium, something restarts the Brain, and you are back
 * on parakeet with the console the only place that would have told you.
 *
 * Deliberately NOT the config module's ConfigStore: that registry is device-facing
 * (keys pushed to firmware/app, each with a schema and a `tag`), and these are
 * station-local runtime choices with no device meaning. One tiny table in the same
 * sqlite file keeps them durable without pulling perception into that contract.
 *
 * PRECEDENCE, and it matters:  a saved preference  >  env  >  the code default.
 * A real environment variable is what an OPERATOR set for this deployment, but a
 * console click is what a HUMAN just asked for, and the more recent explicit
 * instruction wins. `reset(key)` drops the override and falls back to env.
 */

import { orbitDb } from '../../core/db.js';

/** Lazily created — orbitDb() opens the handle on first use, so touching it at import
 *  time would force the DB open before main.ts has set anything up. */
let ready = false;
function table() {
  const d = orbitDb();
  if (!ready) {
    d.exec(`CREATE TABLE IF NOT EXISTS perception_prefs (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      at    INTEGER NOT NULL
    )`);
    ready = true;
  }
  return d;
}

const cache = new Map<string, unknown>();
let loaded = false;

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    for (const r of table().prepare('SELECT key, value FROM perception_prefs').all() as
      { key: string; value: string }[]) {
      try { cache.set(r.key, JSON.parse(r.value)); } catch { /* skip a corrupt row */ }
    }
  } catch { /* first boot, or the table is not there yet — env defaults apply */ }
}

/** A saved preference, or `fallback` (normally the env-derived default). */
export function pref<T>(key: string, fallback: T): T {
  load();
  return cache.has(key) ? (cache.get(key) as T) : fallback;
}

/** Persist a preference. Best-effort: a write failure must never break the live
 *  change the user just made — the in-memory value still applies for this run. */
export function setPref(key: string, value: unknown): void {
  load();
  cache.set(key, value);
  try {
    table().prepare(`INSERT INTO perception_prefs(key,value,at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, at=excluded.at`)
      .run(key, JSON.stringify(value), Date.now());
  } catch (e) {
    console.warn(`[perception] could not persist ${key}: ${(e as Error).message}`);
  }
}

/** Drop an override so the env/code default applies again. */
export function resetPref(key: string): void {
  load();
  cache.delete(key);
  try { table().prepare('DELETE FROM perception_prefs WHERE key=?').run(key); } catch { /* best effort */ }
}

/** Everything currently overridden — for the console to show what is pinned. */
export function allPrefs(): Record<string, unknown> {
  load();
  return Object.fromEntries(cache);
}

/** Test seam: forget the in-memory cache so the next read hits sqlite again. */
export function __reloadPrefs(): void {
  cache.clear();
  loaded = false;
  ready = false;
}
