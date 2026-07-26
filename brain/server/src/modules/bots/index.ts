/**
 * Bots module — publishes the bot directory (composition + live presence).
 *
 * A **bot** (e.g. "anne-bot") is a named composition of components (phone,
 * body, …; docs/decision-traces/server-brain-impl.md §2). Every component dials the station
 * and declares its address (bot, component) + capabilities in `hello`. The
 * [Directory] (directory.ts) tracks composition; this module wires it to the
 * bus + console:
 *
 *   - on any membership change: `bot-updated` (undirected, station topic)
 *     for consoles, and a `presence` frame DIRECTED to each online component
 *     of that bot — the sibling-awareness loop (the app knows the body is
 *     offline, the body knows the phone is gone) with no device↔device
 *     traffic. Presence also re-sends on a slow cadence so devices
 *     self-heal after missed frames.
 *
 *   GET /api/bots                     all known bots (composition + live state)
 *   GET /api/bots/unclaimed           live devices with no bot binding yet
 *   POST   /api/bots/bind             claim a device → bot (deviceId, bot)
 *   DELETE /api/bots/bind/:deviceId   forget a device's binding (re-park unclaimed)
 *   PUT    /api/bots/:name/manifest   edit a bot's expected components
 *   DELETE /api/bots/:name            forget a bot (refused while live)
 *
 * Runtime bot binding (docs/modules/runtime-bot-binding.md): a device
 * dials in with only its stable hardware id and learns its bot name back from
 * the station. An unbound device rides the roster "unclaimed" (no bot) and is
 * surfaced here to be claimed.
 */

import type { Bus } from '../../core/bus.js';
import { json } from '../../core/http.js';
import type { IncomingMessage } from 'node:http';
import type { RouteContext, StationModule } from '../../core/module.js';
import type { PresenceFrame } from '../../core/protocol.js';
import { BOT_DEFS, COMPONENT_DEFS, DERIVED_STREAM_DEFS, botDefFor } from '../../core/definitions.js';
import type { Directory } from './directory.js';
import type { WebSocketGateway, RosterEntry } from '../../core/websocket-gateway.js';

/** Module-load time ≈ Brain process start (tsx watch restarts reload us). */
const BRAIN_STARTED_AT = Date.now();
import type { BindingStore } from './bindings.js';

/** slow re-send so devices that missed a presence frame self-heal. */
const PRESENCE_RESEND_MS = 10_000;

interface PeerEvt {
  role?: string; id?: string; bot?: string; component?: string;
  kind?: string; caps?: string[]; build?: number; label?: string;
}

export function botsModule(
  directory: Directory,
  getHub: () => WebSocketGateway,
  bindings: BindingStore,
): StationModule {
  let bus: Bus;

  /** Drop persisted test/web/sim cruft, announcing each removal to consoles.
   *  Ephemeral peers are never persisted going forward (Directory.noteSeen), so
   *  this just clears anything older builds left behind + any test bot whose
   *  real trace is gone. */
  function pruneEphemeral(): void {
    for (const name of directory.pruneEphemeral()) {
      bus.publish({ topic: 'station', kind: 'bot-removed', payload: { name }, source: 'station' });
    }
  }

  /** A device left a bot (unbind / move): reap its last-known ghost from every
   *  OTHER bot so it stops showing as an offline phantom there, and tell consoles
   *  (bot-updated if the bot still has slots, bot-removed if it's now empty).
   *  `exceptBot` = where the device is live now (its new/current bot). */
  function reapGhosts(deviceId: string, exceptBot?: string): void {
    for (const name of directory.forgetComponentEverywhere(deviceId, exceptBot)) {
      if (directory.botExists(name)) announce(name);
      else bus.publish({ topic: 'station', kind: 'bot-removed', payload: { name }, source: 'station' });
    }
  }

  /** Publish the composed view: console broadcast + directed sibling presence. */
  function announce(bot: string): void {
    const info = directory.botInfo(bot);
    bus.publish({
      topic: 'station', kind: 'bot-updated', source: 'station',
      // same shape as the REST list: instance + its inferred Bot definition,
      // so the console's live view keeps the type chip through updates.
      payload: { ...info, definition: botDefFor(info.components.map((c) => c.kind))?.name },
    });

    const presence: PresenceFrame = {
      bot,
      dock: bot, // legacy wire alias — deployed firmware/apps read `dock`
      components: info.components.map((c) => ({
        component: c.component, kind: c.kind, online: c.online, build: c.build,
      })),
    };
    for (const c of info.components) {
      if (!c.online) continue;
      bus.publish({
        topic: 'station', kind: 'presence', payload: presence, source: 'station',
        toAddr: { bot, component: c.component },
      });
    }
  }

  return {
    name: 'bots',
    topic: 'station',
    description: 'bot directory: composition (manifest), live presence, capability addressing',

    init(b) {
      bus = b;
      bus.on('station', (msg) => {
        if (msg.source !== 'station') return;
        if (msg.kind === 'peer-joined' || msg.kind === 'peer-left' || msg.kind === 'peer-updated') {
          const p = msg.payload as PeerEvt;
          if (!p.bot) return;
          if (msg.kind !== 'peer-left') {
            const live = getHub().roster().find((r) => r.id === p.id && r.bot === p.bot);
            if (live) directory.noteSeen(live);
          }
          // An EPHEMERAL bot (test/web/sim — never persisted) that just lost its
          // last live peer no longer exists in the directory: tell consoles to drop
          // the card instead of leaving a ghost. Real (persisted) bots still
          // announce, so they render offline.
          if (!directory.botExists(p.bot)) {
            bus.publish({ topic: 'station', kind: 'bot-removed', payload: { name: p.bot }, source: 'station' });
          } else {
            announce(p.bot);
          }
        }
      });

      const timer = setInterval(() => {
        for (const d of directory.bots()) {
          if (d.components.some((c) => c.online)) announce(d.name);
        }
      }, PRESENCE_RESEND_MS);
      timer.unref?.();

      // one-time on boot: clear test/web/sim bots older builds persisted.
      pruneEphemeral();
    },

    async route(ctx: RouteContext) {
      const { req, res, subPath } = ctx;
      if (subPath === '/' && req.method === 'GET') {
        // each bot instance carries its inferred Bot definition (type)
        json(res, 200, directory.bots().map((b) => ({
          ...b,
          definition: botDefFor(b.components.map((c) => c.kind))?.name,
        })));
        return true;
      }

      // The declaration registry (terminology.md): component definitions with
      // their declared raw streams, the Brain's derived streams, Bot definitions.
      if (subPath === '/defs' && req.method === 'GET') {
        json(res, 200, {
          components: COMPONENT_DEFS,
          derivedStreams: DERIVED_STREAM_DEFS,
          bots: BOT_DEFS,
        });
        return true;
      }

      // Unclaimed devices: live, announced, non-browser peers with no bot yet
      // (docs/modules/runtime-bot-binding.md). Task peers (component
      // 'task:*') are background jobs, never a claimable device.
      // GET /uptime — when this Brain process started; the console renders a
      // locally-ticking "up for X" chip from it (one fetch, no polling).
      if (subPath === '/uptime' && req.method === 'GET') {
        json(res, 200, { startedAt: BRAIN_STARTED_AT, now: Date.now() });
        return true;
      }

      // Debug: the raw roster incl. each peer's live topic SUBSCRIPTIONS —
      // first stop when a directed frame (OTA offer, speak) silently vanishes:
      // a peer that isn't subscribed to a topic never sees frames on it.
      if (subPath === '/roster' && req.method === 'GET') {
        json(res, 200, getHub().roster().map((p) => ({
          id: p.id, role: p.role, kind: p.kind, bot: p.bot, component: p.component,
          build: p.build, topics: p.topics, ip: p.ip, lastSeen: p.lastSeen,
        })));
        return true;
      }

      if (subPath === '/unclaimed' && req.method === 'GET') {
        const unclaimed = getHub().roster().filter(
          (p) => p.role !== 'browser' && !p.bot && !p.component?.startsWith('task:'),
        ).map((p) => ({
          id: p.id, kind: p.kind, label: p.label, caps: p.caps,
          ip: p.ip, build: p.build, lastSeen: p.lastSeen, connectedAt: p.connectedAt,
        }));
        json(res, 200, unclaimed);
        return true;
      }

      // Claim a live device onto a bot: persist the binding + adopt it on the
      // live peer (mutate bot, re-announce, push welcome) so it goes live with
      // no reconnect. The slot is derived from the device's kind.
      if (subPath === '/bind' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req)) as { deviceId?: unknown; bot?: unknown };
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        const bot = typeof body.bot === 'string' ? body.bot.trim() : '';
        if (!deviceId || !bot) {
          json(res, 400, { error: 'deviceId and bot are required' });
          return true;
        }
        const claimed = getHub().claim(deviceId, bot);
        if (!claimed) {
          // No live peer with that id — bind anyway so it adopts on next hello.
          bindings.bind(deviceId, bot);
          json(res, 202, { ok: true, bot, live: false });
          return true;
        }
        // The peer-updated announce makes botsModule call directory.noteSeen,
        // so the bot appears in GET /api/bots on the next tick. Reap this device
        // from any OTHER bot's last-known so it doesn't haunt its old bot.
        reapGhosts(deviceId, bot);
        json(res, 200, { ok: true, ...claimed, live: true });
        return true;
      }

      const unbind = subPath.match(/^\/bind\/([^/]+)$/);
      if (unbind && req.method === 'DELETE') {
        const deviceId = decodeURIComponent(unbind[1]!);
        const removed = bindings.unbind(deviceId);
        // Re-park the LIVE peer too (not just the DB): clear its bot in place,
        // announce, push welcome{bot:null}. Without this the device lingers as a
        // ghost of its old bot and never shows up in /unclaimed to be re-claimed.
        const reparked = getHub().unclaim(deviceId);
        // Reap its last-known ghost from EVERY bot (it now belongs to none).
        reapGhosts(deviceId);
        json(res, removed || reparked ? 200 : 404, { ok: removed || reparked, reparked });
        return true;
      }
      const m = subPath.match(/^\/([^/]+)\/manifest$/);
      if (m && req.method === 'PUT') {
        const body = JSON.parse(await readBody(req)) as { manifest?: string[] };
        if (!Array.isArray(body.manifest) || body.manifest.some((s) => typeof s !== 'string')) {
          json(res, 400, { error: 'manifest must be a string[]' });
          return true;
        }
        const bot = decodeURIComponent(m[1]!);
        directory.setManifest(bot, body.manifest);
        announce(bot);
        json(res, 200, directory.botInfo(bot));
        return true;
      }
      const del = subPath.match(/^\/([^/]+)$/);
      if (del && req.method === 'DELETE') {
        const bot = decodeURIComponent(del[1]!);
        const ok = directory.forget(bot);
        if (ok) {
          bus.publish({ topic: 'station', kind: 'bot-removed', payload: { name: bot }, source: 'station' });
          json(res, 200, { ok: true });
        } else {
          json(res, 409, { error: 'bot has live components (or is unknown) — disconnect first' });
        }
        return true;
      }
      return false;
    },
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

export type { RosterEntry };
