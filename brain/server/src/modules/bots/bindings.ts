/**
 * Device→bot bindings — the station-owned source of truth for which bot a
 * physical device belongs to (docs/modules/runtime-bot-binding.md).
 *
 * The bot name used to be compiled into each device (app local.properties,
 * firmware secrets.h). Instead, a device now dials in with only its STABLE
 * hardware id (phone: Settings.Secure.ANDROID_ID; body: full MAC) and learns
 * its bot name back from the station. This table is that mapping; it survives
 * app uninstall / firmware reflash because it lives here, not on the device.
 *
 * The slot/component is NOT stored — it's derived from the device's hello
 * `kind` (dock-android-app → phone, dock-body-fw → body), so a part can come
 * from any matching hardware and the operator only ever picks a bot NAME.
 *
 * Backed by the shared orbit.db (table `bot_bindings`; migrated once from the
 * legacy `dock_bindings` on boot), same pattern as config's store.
 */

import type Database from 'better-sqlite3';
import { orbitDb } from '../../core/db.js';

export interface BotBinding {
  deviceId: string;
  bot: string;
  lastUpdated: number;
}

export class BindingStore {
  #db: Database.Database;
  /** deviceId → bot, hydrated from the db; the live lookup path. */
  #cache = new Map<string, string>();

  /** Defaults to the shared orbit.db; tests pass an in-memory Database. */
  constructor(db: Database.Database = orbitDb()) {
    this.#db = db;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS bot_bindings (
        device_id TEXT PRIMARY KEY, bot TEXT NOT NULL, last_updated INTEGER
      );
    `);
    // One-time migration from the legacy table (pre single-brain refactor).
    const legacy = this.#db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='dock_bindings'`)
      .get() as { name: string } | undefined;
    if (legacy) {
      this.#db.exec(`
        INSERT OR IGNORE INTO bot_bindings(device_id, bot, last_updated)
          SELECT device_id, dock, last_updated FROM dock_bindings;
        DROP TABLE dock_bindings;
      `);
    }
    const rows = this.#db
      .prepare(`SELECT device_id, bot FROM bot_bindings`)
      .all() as Array<{ device_id: string; bot: string }>;
    for (const r of rows) this.#cache.set(r.device_id, r.bot);
  }

  /** The bot a device is bound to, or undefined (unclaimed). */
  lookup(deviceId: string): string | undefined {
    return this.#cache.get(deviceId);
  }

  /** Bind (or rebind) a device to a bot. Idempotent; bumps last_updated. */
  bind(deviceId: string, bot: string): void {
    const now = Date.now();
    this.#db
      .prepare(
        `INSERT INTO bot_bindings(device_id, bot, last_updated) VALUES(?,?,?)
         ON CONFLICT(device_id) DO UPDATE SET bot=excluded.bot, last_updated=excluded.last_updated`,
      )
      .run(deviceId, bot, now);
    this.#cache.set(deviceId, bot);
  }

  /** Forget a device's binding — it re-parks unclaimed on next hello. */
  unbind(deviceId: string): boolean {
    const r = this.#db.prepare(`DELETE FROM bot_bindings WHERE device_id = ?`).run(deviceId);
    this.#cache.delete(deviceId);
    return r.changes > 0;
  }

  /** All bindings (for the console / debugging). */
  list(): BotBinding[] {
    return (
      this.#db
        .prepare(`SELECT device_id, bot, last_updated FROM bot_bindings ORDER BY last_updated DESC`)
        .all() as Array<{ device_id: string; bot: string; last_updated: number }>
    ).map((r) => ({ deviceId: r.device_id, bot: r.bot, lastUpdated: r.last_updated }));
  }
}
