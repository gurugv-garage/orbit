/**
 * The bot directory — the one place bot COMPOSITION lives.
 *
 * A bot is a named composition of components (docs/decision-traces/server-brain-impl.md §2):
 * the directory tracks which slots a bot is expected to have (the manifest),
 * which peer currently fills each slot (from the live roster), and resolves
 * addresses for the rest of the station:
 *
 *   resolve(bot, component)      → the online peer filling a slot
 *   resolveFunction(bot, fn)     → the online peer serving a function, matched
 *                                  by its component DEFINITION's declarations
 *
 * Modules route by function ("send speak to whoever declares the 'speak'
 * command surface"), so a differently-shaped bot needs no station changes.
 * The `caps` array is descriptive-only (display), per terminology.md.
 *
 * Manifests are auto-learned (first hello of an unknown slot adds it) and
 * console-editable; they persist to .data/bots.json along with the last-known
 * view of each component so offline members still render ("body expected but
 * offline" is knowable only because composition is declared).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RosterEntry } from '../../core/websocket-gateway.js';
import type { BotComponent, BotInfo } from '../../core/protocol.js';
import { componentDefFor, familyFor } from '../../core/definitions.js';
import { dataPath } from '../../core/data-dir.js';

/**
 * Function word → the declaration that serves it. Inputs route by a declared
 * STREAM; outputs route by a declared COMMAND surface. The words are the
 * station's routing vocabulary (they match the legacy cap words, so the
 * caps fallback for definition-less sim/test peers uses the same word).
 */
const FUNCTION_ROUTES: Record<string, { stream?: string; consumes?: string }> = {
  camera: { stream: 'camera' },
  mic: { stream: 'mic' },
  voice: { consumes: 'speak' },
  face: { consumes: 'turn-status' },
  servo: { consumes: 'motion' },
};

interface PersistedBot {
  manifest: string[];
  /** last-known view per slot, kept so offline components render. */
  lastKnown: Record<string, Omit<BotComponent, 'online'>>;
}

/** A task process registers as a bot peer with component `task:<instanceId>`
 *  so the station can route directed frames to it — but a task is a transient
 *  background job, NOT part of the bot's composition. We never learn it into a
 *  manifest, persist it as a last-known component, or render it as a bot slot;
 *  the Tasks view (GET /api/brain/:bot/instances) is where tasks belong. */
function isTaskComponent(component?: string): boolean {
  return !!component && component.startsWith('task:');
}

/** loopback IPs — a peer dialing in from here is a test/web/sim client, never
 *  real hardware (real phones + the ESP32 connect over the LAN). */
function isLoopback(ip?: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/**
 * Is this peer EPHEMERAL — show-while-live, never persist? A real bot component
 * (an actual phone app / ESP32 body) reports a firmware/app `build` over the LAN;
 * the test harness, browser `web-test-phone`, smoke runs and body sims all dial in
 * from loopback with NO build. So: loopback AND no build ⇒ ephemeral. Such a peer
 * renders only while connected and is never written to disk, so the moment it
 * disconnects its bot disappears — exactly "only real stuff shows when offline".
 */
function isEphemeralPeer(p: { ip?: string; build?: number }): boolean {
  return isLoopback(p.ip) && p.build == null;
}

/** Same test against a persisted last-known snapshot (no live `online` flag). */
function isEphemeralSnapshot(c: Omit<BotComponent, 'online'>): boolean {
  return isLoopback(c.ip) && c.build == null;
}

export class Directory {
  #getRoster: () => RosterEntry[];
  #file: string;
  #bots = new Map<string, PersistedBot>();

  constructor(getRoster: () => RosterEntry[], file = dataPath('bots.json')) {
    this.#getRoster = getRoster;
    this.#file = file;
    // One-time migration: the registry lived at docks.json before the
    // single-brain refactor. Same shape, new name.
    const legacy = join(dirname(file), 'docks.json');
    if (!existsSync(file) && existsSync(legacy)) renameSync(legacy, file);
    this.#load();
  }

  /** The online peer filling (bot, component), if any. */
  resolve(bot: string, component: string): RosterEntry | undefined {
    // Newest-wins on collision is enforced by the hub (it terminates the
    // displaced peer), so at most one live peer matches an address.
    return this.#getRoster().find(
      (p) => p.role !== 'browser' && p.bot === bot && p.component === component,
    );
  }

  /**
   * Routing by DECLARATION (single-brain refactor, terminology.md): the online
   * peer in `bot` serving a FUNCTION — matched against what the peer's
   * component DEFINITION declares (input streams it emits / command surfaces
   * it consumes), never against the descriptive `caps` array.
   *
   * Fallback: a peer with no matching definition (test harness, web-test
   * phone, body sims — no/unknown `kind`) is matched by its reported caps
   * under the same function word, so dev harnesses keep working. Real
   * hardware always routes by declaration.
   */
  resolveFunction(bot: string, fn: string): RosterEntry | undefined {
    const route = FUNCTION_ROUTES[fn];
    const peers = this.#getRoster().filter((p) => p.role !== 'browser' && p.bot === bot);
    if (route) {
      const declared = peers.find((p) => {
        const def = componentDefFor(p.kind);
        if (!def) return false;
        if (route.stream) return def.streams.some((s) => s.name === route.stream);
        if (route.consumes) return def.consumes.includes(route.consumes);
        return false;
      });
      if (declared) return declared;
    }
    // caps fallback (definition-less peers only reach here for this function).
    return peers.find((p) => (p.caps ?? []).includes(fn));
  }

  /** Record a sighting of a component (on peer-joined): learns unknown slots
   *  into the manifest and refreshes the last-known view. Returns true if the
   *  bot's persisted shape changed (manifest grew or component identity
   *  changed). */
  noteSeen(p: RosterEntry): boolean {
    if (!p.bot || !p.component) return false;
    // task peers are not bot composition — never learn or persist them.
    if (isTaskComponent(p.component)) return false;
    // EPHEMERAL peers (test/web/sim — loopback, no build) are show-while-live
    // only: never persisted, so their bot vanishes the moment they disconnect.
    // Only real hardware/app bots survive offline.
    if (isEphemeralPeer(p)) return false;
    const d = this.#bot(p.bot);
    let changed = false;
    if (!d.manifest.includes(p.component)) {
      d.manifest.push(p.component);
      changed = true;
    }
    const prev = d.lastKnown[p.component];
    const next = snapshot(p);
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      d.lastKnown[p.component] = next;
      changed = true;
    }
    if (changed) this.#save();
    return changed;
  }

  /** Current composed view of one bot: manifest ∪ observed, live state merged. */
  botInfo(name: string): BotInfo {
    const d = this.#bots.get(name) ?? { manifest: [], lastKnown: {} };
    // task peers connect under the bot but aren't bot slots — keep them out of
    // the composition view (they live in the Tasks view instead).
    const live = this.#getRoster().filter(
      (p) => p.role !== 'browser' && p.bot === name && !isTaskComponent(p.component),
    );
    const slots = new Set<string>([...d.manifest, ...Object.keys(d.lastKnown)]);
    for (const p of live) if (p.component) slots.add(p.component);

    const components: BotComponent[] = [...slots].map((slot) => {
      const onlinePeer = live.find((p) => p.component === slot);
      if (onlinePeer) return { ...snapshot(onlinePeer), online: true };
      const known = d.lastKnown[slot];
      // family is derivable — fill it for snapshots persisted before the field.
      if (known) return { ...known, family: known.family ?? familyFor(known.kind), online: false };
      // declared in the manifest but never seen
      return { component: slot, id: '', online: false };
    });
    return { name, manifest: [...d.manifest], components };
  }

  /** All bots the directory knows (persisted ∪ live). */
  bots(): BotInfo[] {
    const names = new Set<string>(this.#bots.keys());
    for (const p of this.#getRoster()) if (p.role !== 'browser' && p.bot) names.add(p.bot);
    return [...names].map((n) => this.botInfo(n));
  }

  /** Does this bot still exist in the directory — persisted, or with a live
   *  (non-browser) peer? After an ephemeral bot's last peer leaves it's neither,
   *  so the module emits bot-removed instead of a ghost announce. */
  botExists(name: string): boolean {
    if (this.#bots.has(name)) return true;
    return this.#getRoster().some((p) => p.role !== 'browser' && p.bot === name);
  }

  /** Forget a bot entirely (test bots, retired hardware). Refused while
   *  any of its components is live — disconnect first, then forget. */
  forget(name: string): boolean {
    if (this.#getRoster().some((p) => p.role !== 'browser' && p.bot === name)) return false;
    const had = this.#bots.delete(name);
    if (had) this.#save();
    return had;
  }

  /** Reap a device id from EVERY bot's last-known composition — call this when a
   *  device leaves a bot (unbind / move / displace) so it stops haunting its old
   *  bot as an offline ghost (docs/modules/runtime-bot-binding.md). A slot whose
   *  last-known device is this one is removed (manifest + lastKnown); a bot left
   *  with no slots is dropped. Returns the bot names that changed (so the caller
   *  can announce bot-updated / bot-removed). The device's CURRENT bot (where
   *  it's live now) is skipped via `exceptBot`. */
  forgetComponentEverywhere(deviceId: string, exceptBot?: string): string[] {
    const touched: string[] = [];
    for (const [name, d] of this.#bots) {
      if (name === exceptBot) continue;
      let changed = false;
      for (const [slot, snap] of Object.entries(d.lastKnown)) {
        if (snap.id !== deviceId) continue;
        delete d.lastKnown[slot];
        const mi = d.manifest.indexOf(slot);
        if (mi >= 0) d.manifest.splice(mi, 1);
        changed = true;
      }
      if (changed) {
        touched.push(name);
        if (d.manifest.length === 0 && Object.keys(d.lastKnown).length === 0) {
          this.#bots.delete(name);
        }
      }
    }
    if (touched.length) this.#save();
    return touched;
  }

  /** Drop persisted bots that are nothing but EPHEMERAL (test/web/sim) cruft —
   *  every persisted component is loopback + buildless and no REAL component is
   *  live. Going forward such peers are never persisted (see noteSeen), so this
   *  is mainly a one-time cleanup of bots captured by older builds; it also runs
   *  whenever a test bot's last real-looking trace is gone. A bot with a real
   *  persisted component (a phone/body that reported a build) is always kept so it
   *  still shows offline. Returns the names it forgot. */
  pruneEphemeral(): string[] {
    // bots with a REAL (non-ephemeral) component live right now are never pruned.
    const realLive = new Set(
      this.#getRoster()
        .filter((p) => p.role !== 'browser' && p.bot && !isEphemeralPeer(p))
        .map((p) => p.bot!),
    );
    const gone: string[] = [];
    for (const [name, d] of [...this.#bots]) {
      if (realLive.has(name)) continue;
      const comps = Object.values(d.lastKnown);
      // keep if it has any real persisted component (real hardware/app bot).
      if (comps.some((c) => !isEphemeralSnapshot(c))) continue;
      // all-ephemeral (or empty) persisted footprint → not a real bot; drop it.
      this.#bots.delete(name);
      gone.push(name);
    }
    if (gone.length) this.#save();
    return gone;
  }

  /** Console edit: replace a bot's expected composition. */
  setManifest(bot: string, manifest: string[]): void {
    this.#bot(bot).manifest = [...new Set(manifest)];
    this.#save();
  }

  #bot(name: string): PersistedBot {
    let d = this.#bots.get(name);
    if (!d) {
      d = { manifest: [], lastKnown: {} };
      this.#bots.set(name, d);
    }
    return d;
  }

  #load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.#file, 'utf8')) as Record<string, PersistedBot>;
      let pruned = false;
      for (const [name, d] of Object.entries(raw)) {
        // one-time cleanup: earlier builds persisted task:<id> peers as bot
        // components. Drop them on load so old bots stop showing dead tasks.
        const manifest = (d.manifest ?? []).filter((c) => !isTaskComponent(c));
        const lastKnown: PersistedBot['lastKnown'] = {};
        for (const [slot, comp] of Object.entries(d.lastKnown ?? {})) {
          if (isTaskComponent(slot)) pruned = true;
          else lastKnown[slot] = comp;
        }
        if (manifest.length !== (d.manifest ?? []).length) pruned = true;
        this.#bots.set(name, { manifest, lastKnown });
      }
      if (pruned) this.#save();
      // drop test/web/sim bots captured by older builds (loopback + no build):
      // only real hardware/app bots should persist + show when offline.
      this.pruneEphemeral();
    } catch {
      /* first run / unreadable → start empty */
    }
  }

  #save(): void {
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(this.#file, JSON.stringify(Object.fromEntries(this.#bots), null, 2));
    } catch (err) {
      console.error('[bots] persist failed', err);
    }
  }
}

function snapshot(p: RosterEntry): Omit<BotComponent, 'online'> {
  return {
    component: p.component!,
    kind: p.kind,
    family: familyFor(p.kind),
    caps: p.caps,
    id: p.id,
    label: p.label,
    ip: p.ip,
    lastSeen: p.lastSeen,
    build: p.build,
    links: p.links,
    health: p.health,
  };
}
