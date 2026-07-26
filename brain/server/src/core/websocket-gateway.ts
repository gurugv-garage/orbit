/**
 * The single WebSocket hub. Bridges sockets to the bus:
 *   - inbound `publish` frames  → bus.publish (so modules react)
 *   - bus messages              → outbound `event` frames to topic subscribers
 *
 * Tracks each peer's identity (role, id, bot, component, kind, caps) and
 * subscriptions. Announces peer connect/disconnect on the `station` topic so
 * the directory + console stay live. Resolves `toAddr` (bot, component)
 * directed messages against the live peer set at fan-out time.
 */

import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { isDirected, type Bus } from './bus.js';
import {
  componentForKind,
  isInboundFrame,
  type EventFrame,
  type InboundFrame,
  type OutboundFrame,
  type PeerHealth,
  type PeerRole,
  type Topic,
} from './protocol.js';

/** The station's deviceId→bot binding, injected so the hub can resolve a
 *  device's bot from its stable id when it dials in without one, and persist a
 *  binding when a console claims it (docs/modules/runtime-bot-binding.md). */
export interface BotBindings {
  lookup(deviceId: string): string | undefined;
  bind(deviceId: string, bot: string): void;
  unbind(deviceId: string): boolean;
}

/** How long a silent socket lives. The hub pings every PING_INTERVAL_MS; a
 *  peer that misses PING_MISSES pongs is terminated, so a silently-dead phone
 *  or ESP32 link is detected in ~6 s (the BodyLink §5.1 budget, now hub-side)
 *  instead of at TCP timeout. */
const PING_INTERVAL_MS = 2_000;
const PING_MISSES = 3;

export interface RosterEntry {
  role: PeerRole;
  id: string;
  label?: string;
  bot?: string;
  /** the slot this peer fills within its bot ("phone", "body", …). */
  component?: string;
  /** the software in the slot ("dock-android-app", "dock-body-fw"). */
  kind?: string;
  /** capability tags ("voice", "face", "camera", "servo", …). */
  caps?: string[];
  /** OTA running build (docs/ota.md §3): the monotonic gate — the only version a device reports. */
  build?: number;
  /** peer's remote IP, captured server-side from the socket. */
  ip?: string;
  /** ms epoch of the last frame received from this peer (incl. heartbeats). */
  lastSeen: number;
  /** ms epoch when this peer connected. */
  connectedAt: number;
  /** mesh links this peer reports in its heartbeat. */
  links?: Record<string, boolean>;
  /** link-health metrics a device reports in its heartbeat (rssi/heap/reconnects). */
  health?: PeerHealth;
  topics: Topic[];
}

interface Peer {
  ws: WebSocket;
  role: PeerRole;
  id: string;
  label?: string;
  bot?: string;
  component?: string;
  kind?: string;
  caps?: string[];
  build?: number;
  ip?: string;
  lastSeen: number;
  connectedAt: number;
  links?: Record<string, boolean>;
  health?: PeerHealth;
  topics: Set<Topic>;
  /** true once the peer has sent a valid `hello`. Pre-hello peers are hidden. */
  announced: boolean;
  /** missed-pong counter for the liveness sweep. */
  missedPongs: number;
}

export class WebSocketGateway {
  #wss: WebSocketServer;
  #peers = new Map<WebSocket, Peer>();
  #bus: Bus;
  #pingTimer: NodeJS.Timeout;
  #bindings?: BotBindings;

  constructor(server: HttpServer, bus: Bus, bindings?: BotBindings) {
    this.#bus = bus;
    this.#bindings = bindings;
    // noServer + own upgrade routing: a WSS attached with {server, path}
    // 400-aborts upgrades for EVERY other path, which would kill sibling WS
    // endpoints on this server (the sense module's binary /sense ingest).
    // Each WS endpoint routes only its own path and leaves the rest alone.
    this.#wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const pathname = (req.url ?? '').split('?')[0];
      if (pathname !== '/ws') return;
      this.#wss.handleUpgrade(req, socket, head, (ws) => this.#wss.emit('connection', ws, req));
    });
    this.#wss.on('connection', (ws, req) => this.#onConnect(ws, req));

    // Liveness sweep: ws-level ping/pong so dead sockets surface fast on every
    // peer type (phones in doze, power-cycled ESP32s). Any pong (or frame)
    // resets the counter.
    this.#pingTimer = setInterval(() => {
      for (const peer of this.#peers.values()) {
        if (peer.ws.readyState !== WebSocket.OPEN) continue;
        if (peer.missedPongs >= PING_MISSES) {
          peer.ws.terminate(); // 'close' handler announces peer-left
          continue;
        }
        peer.missedPongs++;
        try { peer.ws.ping(); } catch { /* close handles it */ }
      }
    }, PING_INTERVAL_MS);
    this.#pingTimer.unref?.();

    // Bus → sockets: every bus message becomes an event frame for subscribers.
    bus.on('*', (msg) => {
      const frame: EventFrame = {
        t: 'event',
        topic: msg.topic,
        kind: msg.kind,
        payload: msg.payload,
        ts: msg.ts,
      };
      const json = JSON.stringify(frame);
      for (const peer of this.#peers.values()) {
        if (!peer.topics.has(msg.topic)) continue;
        // role-scoped message: only peers of that role receive it — resolved
        // against the live peer, same as `toAddr` below.
        if (msg.toRole != null && peer.role !== msg.toRole) continue;
        // directed message: only the addressed peer receives it — by peer id
        // (`to`) or by component address (`toAddr`, resolved right here
        // against the live peer, so reconnects need nothing special).
        if (isDirected(msg)) {
          const byId = msg.to != null && peer.id === msg.to;
          const byAddr = msg.toAddr != null
            && peer.bot === msg.toAddr.bot
            && peer.component === msg.toAddr.component;
          if (!byId && !byAddr) continue;
        }
        // never echo a publisher's own frame back to it — the bot's
        // recognize-request photos (~15KB base64 each) were bouncing back to
        // the phone on every listen. No peer consumes its own publishes
        // (browsers await station replies; the bot awaits station results).
        if (peer.announced && peer.id === msg.source) continue;
        // backpressure guard: a stalled peer (sleeping browser tab, dead
        // phone link) buffers sends in process memory without bound. Shed
        // BROADCAST traffic to it past 1MB buffered; directed frames
        // (signaling, results, tool-calls) still send — they must arrive.
        if (!isDirected(msg) && peer.ws.bufferedAmount > 1_000_000) continue;
        peer.ws.send(json);
      }
    });
  }

  /** Graceful shutdown: stop the ping timer, terminate every peer socket, and
   *  close the WS server — so the process can exit on SIGINT/SIGTERM instead of
   *  hanging on open connections (the "Process didn't exit in 5s" loop). */
  close(): void {
    clearInterval(this.#pingTimer);
    for (const peer of this.#peers.values()) {
      try { peer.ws.terminate(); } catch { /* already gone */ }
    }
    this.#peers.clear();
    try { this.#wss.close(); } catch { /* already closing */ }
  }

  // ── external peers ──────────────────────────────────────────────────────────
  // A BotComponent that dials in on a transport OTHER than /ws (the rover's
  // binary /sense ingest). Its owning module registers it here so it rides the
  // same roster/claiming/binding/announce machinery as a /ws device; media
  // planes stay on their own socket. (terminology.md: a component's identity is
  // its registration; transports are attachments.)
  #external = new Map<string, RosterEntry>();

  /** Register (or refresh) an externally-transported component. Applies the
   *  deviceId→bot binding exactly like a /ws hello. Returns the live entry —
   *  the caller may bump `lastSeen` on it cheaply per media frame. */
  attachExternal(e: {
    id: string; kind?: string; caps?: string[]; label?: string; build?: number; ip?: string;
  }): RosterEntry {
    const entry: RosterEntry = {
      role: 'device', id: e.id, label: e.label, kind: e.kind, caps: e.caps,
      build: e.build, ip: e.ip, bot: this.#bindings?.lookup(e.id),
      component: undefined, lastSeen: Date.now(), connectedAt: Date.now(), topics: [],
    };
    if (entry.bot) entry.component = componentForKind(entry.kind) ?? entry.component;
    this.#external.set(e.id, entry);
    this.#announce('peer-joined', {
      role: entry.role, id: entry.id, label: entry.label, bot: entry.bot,
      component: entry.component, kind: entry.kind, caps: entry.caps, build: entry.build,
    });
    return entry;
  }

  /** External component's transport dropped — remove + announce, mirroring a
   *  /ws close. */
  detachExternal(id: string): void {
    const entry = this.#external.get(id);
    if (!entry) return;
    this.#external.delete(id);
    this.#announce('peer-left', {
      role: entry.role, id: entry.id, label: entry.label, bot: entry.bot,
      component: entry.component, kind: entry.kind,
    });
  }

  /** Snapshot of connected peers (that have said hello) for the console / API. */
  roster(): RosterEntry[] {
    const external = [...this.#external.values()].map((e) => ({ ...e }));
    return external.concat([...this.#peers.values()].filter((p) => p.announced).map((p) => ({
      role: p.role,
      id: p.id,
      label: p.label,
      bot: p.bot,
      component: p.component,
      kind: p.kind,
      caps: p.caps,
      build: p.build,
      ip: p.ip,
      lastSeen: p.lastSeen,
      connectedAt: p.connectedAt,
      links: p.links,
      health: p.health,
      topics: [...p.topics],
    })));
  }

  /**
   * Claim an unclaimed (or rebind a claimed) live device to a bot
   * (docs/modules/runtime-bot-binding.md). Persists the binding, mutates
   * the live peer's bot/component in place, announces `peer-updated` so
   * bot-keyed modules re-resolve, and pushes a fresh welcome frame so the
   * device adopts + caches the name without reconnecting. The slot is derived
   * from the device's `kind`. Returns the peer's resolved (bot, component), or
   * undefined if no live announced peer has that id.
   */
  claim(deviceId: string, bot: string): { bot: string; component?: string } | undefined {
    // External (non-/ws) components claim the same way — persist the binding,
    // mutate the live entry, announce. No welcome: their transport has no
    // downlink vocabulary yet; they learn their bot on the next attach.
    const ext = this.#external.get(deviceId);
    if (ext) {
      this.#bindings?.bind(deviceId, bot);
      ext.bot = bot;
      ext.component = componentForKind(ext.kind) ?? ext.component;
      // hardware swap: another live device (either transport) holding this
      // (bot, component) slot is displaced — same invariant as the /ws path.
      if (ext.component) this.#displaceFromSlot(bot, ext.component, deviceId);
      this.#announce('peer-updated', {
        role: ext.role, id: ext.id, label: ext.label, bot: ext.bot,
        component: ext.component, kind: ext.kind, caps: ext.caps, build: ext.build,
      });
      return { bot, component: ext.component };
    }
    const peer = [...this.#peers.values()].find((p) => p.announced && p.id === deviceId);
    if (!peer) return undefined;
    const component = componentForKind(peer.kind) ?? peer.component;
    // Persist the binding + tell the device its bot via `welcome`. The DEVICE
    // decides what to do with it (docs/modules/runtime-bot-binding.md):
    // a FIRST claim (was unclaimed) is adopted live — nothing bot-specific was
    // built yet; a CHANGE of an existing bot makes the device RESTART ITSELF
    // (app: relaunch process; firmware: esp_restart) so no stale in-memory trace
    // survives. That old-vs-new compare lives on the device, so the station path
    // stays a plain rebind — no special move handling here.
    this.#bindings?.bind(deviceId, bot);
    peer.bot = bot;
    peer.component = component;
    // Slot collision: a DIFFERENT live device already holding (bot, component)
    // is unbound + dropped — it reconnects UNCLAIMED. One bot can't have two
    // phones in its phone slot.
    if (component) this.#displaceFromSlot(bot, component, deviceId);
    this.#announce('peer-updated', {
      role: peer.role, id: peer.id, label: peer.label, bot: peer.bot,
      component: peer.component, kind: peer.kind, caps: peer.caps, build: peer.build,
    });
    this.#send(peer.ws, {
      t: 'welcome', id: peer.id, serverTime: Date.now(),
      bot: peer.bot, dock: peer.bot, component: peer.component ?? null,
    });
    return { bot, component };
  }

  /** Un-claim a LIVE device: clear its bot/component in place, announce the
   *  change, and push a welcome{bot:null} so it re-parks UNCLAIMED immediately
   *  (without waiting for a reconnect). Returns true if a live peer was re-parked.
   *  The binding-store delete is the caller's job (bots REST); this fixes the
   *  live-roster side so the device doesn't linger as a ghost of its old bot. */
  unclaim(deviceId: string): boolean {
    const ext = this.#external.get(deviceId);
    if (ext?.bot) {
      ext.bot = undefined;
      ext.component = undefined;
      ext.label = undefined;
      this.#announce('peer-updated', {
        role: ext.role, id: ext.id, label: undefined, bot: undefined,
        component: undefined, kind: ext.kind, caps: ext.caps, build: ext.build,
      });
      return true;
    }
    const peer = [...this.#peers.values()].find((p) => p.announced && p.id === deviceId);
    if (!peer || !peer.bot) return false;
    peer.bot = undefined;
    peer.component = undefined;
    // Drop the stale "<bot> phone" label so the console shows it neutrally while
    // unclaimed; the device re-sends "unclaimed phone" on its next hello anyway.
    peer.label = undefined;
    this.#announce('peer-updated', {
      role: peer.role, id: peer.id, label: peer.label, bot: undefined,
      component: undefined, kind: peer.kind, caps: peer.caps, build: peer.build,
    });
    this.#send(peer.ws, { t: 'welcome', id: peer.id, serverTime: Date.now(), bot: null, dock: null, component: null });
    return true;
  }

  /** Evict any live peer (other than `exceptId`) occupying (bot, component) so a
   *  new claimant can take the slot. CRITICAL: we forget its binding AND push a
   *  welcome{bot:null} BEFORE terminating — the welcome tells the device to clear
   *  its cached bot, so when it redials it comes back UNCLAIMED. Without the
   *  welcome, the displaced device would re-assert its stale hello.bot, the hub
   *  would re-seed its binding, and the two devices would ping-pong the slot. */
  #displaceFromSlot(bot: string, component: string, exceptId: string): void {
    for (const other of this.#peers.values()) {
      if (!other.announced || other.id === exceptId) continue;
      if (other.bot !== bot || other.component !== component) continue;
      this.#bindings?.unbind(other.id);
      this.#send(other.ws, { t: 'welcome', id: other.id, serverTime: Date.now(), bot: null, dock: null, component: null });
      try { other.ws.terminate(); } catch { /* already gone */ }
    }
    // EXTERNAL entries hold slots too (the rover) — a swapped-in board must
    // displace the old one here as well, or two live peers share one address.
    for (const [id, e] of this.#external) {
      if (id === exceptId) continue;
      if (e.bot !== bot || e.component !== component) continue;
      this.#bindings?.unbind(id);
      this.detachExternal(id);
    }
  }

  #onConnect(ws: WebSocket, req: IncomingMessage): void {
    const now = Date.now();
    const peer: Peer = {
      ws, role: 'fake', id: 'unknown', topics: new Set(), announced: false,
      ip: remoteIp(req), lastSeen: now, connectedAt: now, missedPongs: 0,
    };
    this.#peers.set(ws, peer);

    ws.on('message', (data) => this.#onMessage(peer, data.toString()));
    ws.on('pong', () => { peer.missedPongs = 0; peer.lastSeen = Date.now(); });
    ws.on('close', () => {
      this.#peers.delete(ws);
      if (peer.announced) {
        this.#announce('peer-left', {
          role: peer.role, id: peer.id, bot: peer.bot,
          component: peer.component, kind: peer.kind, caps: peer.caps,
        });
      }
    });
    ws.on('error', () => ws.close());
  }

  #onMessage(peer: Peer, raw: string): void {
    peer.lastSeen = Date.now();   // any frame counts as liveness (incl. heartbeats)
    peer.missedPongs = 0;
    let frame: unknown;
    try {
      frame = JSON.parse(raw);
    } catch {
      return this.#send(peer.ws, { t: 'error', message: 'invalid JSON' });
    }
    if (!isInboundFrame(frame)) {
      return this.#send(peer.ws, { t: 'error', message: 'missing frame type' });
    }
    const f = frame as InboundFrame;

    switch (f.t) {
      case 'hello': {
        peer.role = f.role;
        peer.id = f.id;
        peer.label = f.label;
        // wire compat: deployed firmware/apps still send the legacy `dock` key.
        peer.bot = f.bot ?? f.dock;
        peer.component = f.component;
        peer.kind = f.kind;
        peer.caps = f.caps;
        peer.build = f.build;
        peer.announced = true;
        // Runtime bot binding (docs/modules/runtime-bot-binding.md):
        // the station's deviceId→bot binding is the SOURCE OF TRUTH. It ALWAYS
        // wins over whatever bot the device asserts in hello — a console claim
        // must never be silently overwritten by a device's stale compiled-in
        // DOCK_NAME. So: if a binding exists, use it (ignoring hello.bot). Only
        // when there's NO binding does a device-supplied bot seed one (the
        // first-run dev-override / self-claim convenience). A peer still
        // bot-less after this is UNCLAIMED: it rides the roster, idles, and
        // surfaces in the console to be claimed. The slot is derived from `kind`.
        const bound = this.#bindings?.lookup(peer.id);
        if (bound) {
          peer.bot = bound;            // binding wins, even over hello.bot
        } else if (peer.bot) {
          this.#bindings?.bind(peer.id, peer.bot);  // seed from a self-claim
        }
        if (peer.bot) peer.component = componentForKind(peer.kind) ?? peer.component;
        // Address collision: a second peer claiming an occupied
        // (bot, component) displaces the old one — that's the hardware-swap
        // path (and the stale-socket-racing-a-reconnect path). Newest wins;
        // the displaced peer is told and dropped.
        if (peer.bot && peer.component) {
          for (const other of this.#peers.values()) {
            if (other === peer || !other.announced) continue;
            if (other.bot === peer.bot && other.component === peer.component) {
              this.#send(other.ws, {
                t: 'error',
                message: `displaced: ${peer.bot}/${peer.component} re-claimed by ${peer.id}`,
              });
              other.ws.terminate(); // close handler announces its peer-left
            }
          }
        }
        this.#send(peer.ws, {
          t: 'welcome', id: peer.id, serverTime: Date.now(),
          bot: peer.bot ?? null, dock: peer.bot ?? null, component: peer.component ?? null,
        });
        this.#announce('peer-joined', {
          role: peer.role, id: peer.id, label: peer.label, bot: peer.bot,
          component: peer.component, kind: peer.kind, caps: peer.caps, build: peer.build,
        });
        break;
      }
      case 'subscribe':
        f.topics.forEach((t) => peer.topics.add(t));
        break;
      case 'unsubscribe':
        f.topics.forEach((t) => peer.topics.delete(t));
        break;
      case 'publish':
        // Capture the mesh links a peer reports in its heartbeat so the
        // roster shows who's connected to what.
        if (f.kind === 'heartbeat') {
          const hb = f.payload as {
            links?: Record<string, boolean>; build?: number;
            rssi?: number; heap_free?: number; reconnects?: number;
          } | null;
          if (hb?.links && typeof hb.links === 'object') peer.links = hb.links;
          // Link-health snapshot (docs: progress.md §C3 Wi-Fi): fold rssi/heap/
          // reconnects onto the peer so the roster + bot card show link quality
          // at a glance (the lesson from the C3 range debug — no more inferring
          // it from ping by hand). Only overwrite fields the device actually sent.
          if (typeof hb?.rssi === 'number' || typeof hb?.heap_free === 'number' ||
              typeof hb?.reconnects === 'number') {
            peer.health = {
              ...peer.health,
              ...(typeof hb.rssi === 'number' ? { rssi: hb.rssi } : {}),
              ...(typeof hb.heap_free === 'number' ? { heap_free: hb.heap_free } : {}),
              ...(typeof hb.reconnects === 'number' ? { reconnects: hb.reconnects } : {}),
              ts: Date.now(),
            };
          }
          // OTA build in the heartbeat (docs/ota.md §3): refresh the roster
          // version so it stays current without a reconnect (e.g. after an OTA
          // where the device rebooted but the socket/peer entry persisted).
          if (typeof hb?.build === 'number' && hb.build !== peer.build) {
            peer.build = hb.build;
            // a build change is OTA-relevant — let modules re-evaluate (the ota
            // module re-checks behind/uptodate + refreshes its console card).
            this.#announce('peer-updated', {
              role: peer.role, id: peer.id, bot: peer.bot, component: peer.component,
              kind: peer.kind, build: peer.build,
            });
          }
        }
        this.#bus.publish({ topic: f.topic, kind: f.kind, payload: f.payload, source: peer.id });
        break;
    }
  }

  #announce(kind: string, payload: unknown): void {
    this.#bus.publish({ topic: 'station', kind, payload, source: 'station' });
  }

  #send(ws: WebSocket, frame: OutboundFrame): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  }
}

/** Best-effort remote IP, honoring a reverse proxy's X-Forwarded-For. */
function remoteIp(req: IncomingMessage): string | undefined {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length) return xff.split(',')[0]!.trim();
  // strip IPv6-mapped IPv4 prefix (::ffff:192.168.1.5 → 192.168.1.5)
  return req.socket.remoteAddress?.replace(/^::ffff:/, '');
}
