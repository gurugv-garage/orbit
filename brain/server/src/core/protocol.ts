/**
 * brain wire protocol — the single WebSocket vocabulary.
 *
 * ONE WebSocket endpoint (`/ws`) serves two kinds of peer:
 *   - browser UI   (the dashboard; subscribes to topics, sends control commands)
 *   - device       (a bot component: the phone app, the ESP32 body, a future
 *                   rover part — anything physical that dials in)
 *
 * Every frame is JSON with a `t` (type) discriminator and a `topic`. A peer
 * announces itself with `hello`, then subscribes to topics. The hub fans out
 * `event` frames to every subscriber of a topic. Modules own their topics.
 *
 * ## Identity model (hello v2 — see docs/decision-traces/server-brain-impl.md §2)
 *
 * A **bot** is the tenant: a named composition of components ("anne-bot" =
 * phone + body; the rover = a bot whose parts declare drive/nav). Four
 * identities, deliberately separate:
 *   - `bot`       which composed unit this peer belongs to (tenant)
 *   - `component`  the slot within the bot ("phone", "body", "cam-2")
 *   - `kind`+`build` the software running in that slot (OTA targets this)
 *   - `id`         the hardware/instance (mac, install uuid — diagnostics)
 * Address = (bot, component). State binds to the address, never the
 * hardware: swapping the phone in a slot continues the same sessions.
 * Components also declare `caps` (capability tags) so station modules route
 * by capability — nothing hardcodes "app" or "firmware".
 *
 * This file is the contract; keep it dependency-free so a firmware/app author
 * can read just this to integrate.
 */

/** What a connecting peer claims to be. `fake` = dev/smoke peers;
 *  `task` = a spawned background-task process (a WS client like any other). */
export type PeerRole = 'browser' | 'device' | 'fake' | 'task';

/** Topic namespaces, one per module. Subscriptions are exact-match on these. */
export type Topic =
  | 'obs'          // observability: agent Session/Turn/Step/event stream
  | 'config'       // config push: defaults + live changes
  | 'bodylink'     // body command path: set_target in, applied/state/digest out
  | 'station'      // station-level: peer presence, bot directory, health
  | 'ota'          // self-update: availability offers + progress/result (docs/ota.md)
  | 'media'        // WebRTC live A/V: SDP/ICE signaling for the in-process SFU
  | 'client'       // bot → station client facts (battery, on-device vad/face)
  | 'agent'        // the bot brain: transcripts/turns up, tool-calls/speak down
  | 'tasks'        // background-task processes: attach/status/notify/ask/finish up, init/input/stop down
  | 'perception'   // processor results (identity/presence/…) → bot agent + console
  | 'perceive'     // on-device MLKit face-track frames (bot → station; the fast faceFollow source, §7)
  | 'ego'          // per-bot ego document (identity + story) + introspection + trace
  | 'conductor'    // per-bot conductor: governs behaviours + tasks (REST surface only for now)
  | 'slack'        // inbound Slack (Socket Mode) events: message/mention/dm (ingest only for now)
  | 'feedback'     // session feedback capture: app-button flags → full debugging dump (MD)
  | 'sense'        // sense-node POC: ESP32 camera/mic ingest status (binary WS at /sense)
  | 'data';        // local storage inventory: on-demand disk scan, REST surface only

// ── peer → station ─────────────────────────────────────────────────────────

export interface HelloFrame {
  t: 'hello';
  role: PeerRole;
  /** Stable hardware/instance id (firmware mac, app install uuid, "ui-xxxx"). */
  id: string;
  /** The named bot this peer belongs to (e.g. "anne-bot"). Devices only. */
  bot?: string;
  /** LEGACY wire alias for `bot` — deployed firmware/apps still say `dock`.
   *  The gateway normalizes (bot ?? dock) on hello; new clients send `bot`. */
  dock?: string;
  /**
   * The slot this peer fills within its bot (e.g. "phone", "body") — unique
   * per bot. (bot, component) is the peer's ADDRESS; directed traffic and
   * presence are keyed by it. Devices only.
   */
  component?: string;
  /**
   * The software running in the slot, e.g. "dock-android-app",
   * "dock-body-fw". With `build`, this is what OTA targets.
   */
  kind?: string;
  /**
   * DESCRIPTIVE capability tags — display metadata only (terminology.md).
   * Routing matches component-definition DECLARATIONS (directory
   * `resolveFunction`); caps are only a fallback for definition-less
   * test/sim peers.
   */
  caps?: string[];
  /** Optional human label for the console. */
  label?: string;
  /**
   * OTA gate (docs/ota.md §3): monotonic build number of the running artifact
   * (app: versionCode; firmware: BL_FW_BUILD). The ONLY version a device sends —
   * the station owns build→label metadata (release notes, build time) in its
   * meta.json. The ota module compares this against the latest artifact to
   * decide whether to offer an update. `browser` peers omit it.
   */
  build?: number;
}

export interface SubscribeFrame {
  t: 'subscribe';
  topics: Topic[];
}

export interface UnsubscribeFrame {
  t: 'unsubscribe';
  topics: Topic[];
}

/** A peer publishing into a topic (e.g. app pushing an agent event, firmware reporting state). */
export interface PublishFrame {
  t: 'publish';
  topic: Topic;
  /** Module-defined message kind within the topic. */
  kind: string;
  payload: unknown;
}

export type InboundFrame = HelloFrame | SubscribeFrame | UnsubscribeFrame | PublishFrame;

// ── station → peer ─────────────────────────────────────────────────────────

export interface WelcomeFrame {
  t: 'welcome';
  /** The id the station assigned/accepted for this peer. */
  id: string;
  serverTime: number;
  /**
   * The bot this device is bound to (docs/modules/runtime-bot-binding.md).
   * Resolved from the station's deviceId→bot binding when the device dials in
   * with no `bot` of its own. `null` ⇒ UNCLAIMED — the device idles and shows
   * up in the console to be claimed. Re-sent (directed) the moment a console
   * claim binds it, so it adopts without reconnecting.
   */
  bot?: string | null;
  /** LEGACY wire alias for `bot` — always mirrored so deployed firmware/apps
   *  that read `dock` keep working. Remove after the fleet reflashes. */
  dock?: string | null;
  /** The slot the device fills, derived from its `kind` (phone/body). */
  component?: string | null;
}

/** Fan-out of a topic message to subscribers. */
export interface EventFrame {
  t: 'event';
  topic: Topic;
  kind: string;
  payload: unknown;
  /** station receive timestamp (ms epoch). */
  ts: number;
}

export interface ErrorFrame {
  t: 'error';
  message: string;
}

export type OutboundFrame = WelcomeFrame | EventFrame | ErrorFrame;

export function isInboundFrame(v: unknown): v is InboundFrame {
  return !!v && typeof v === 'object' && typeof (v as { t?: unknown }).t === 'string';
}

// ── addressing ───────────────────────────────────────────────────────────────

/** A component address: which slot of which bot. Resolved to the live peer
 *  by the hub at fan-out time (see BusMessage.toAddr). */
export interface ComponentAddr {
  bot: string;
  component: string;
}

/** Which bot slot a device's software fills, derived from its hello `kind`
 *  (docs/modules/runtime-bot-binding.md). Lets a console claim assign a
 *  slot from the device alone — the operator only picks a bot NAME. Returns
 *  undefined for software with no canonical slot. */
const KIND_COMPONENT: Record<string, string> = {
  'dock-android-app': 'phone',
  'dock-body-fw': 'body',
  'rover-esp32-sense': 'sense', // the rover camera+mic board (bot-rover-r1/)
  'sense-node-poc': 'sense',    // legacy kind the current rover firmware sends
};
export function componentForKind(kind?: string): string | undefined {
  return kind ? KIND_COMPONENT[kind] : undefined;
}

// ── bot directory ───────────────────────────────────────────────────────────

/** One component of a bot, as the station currently sees it. */
/** Cheap link-health snapshot a device folds into each heartbeat. */
export interface PeerHealth {
  /** live signal to the AP (dBm; -50 strong … -90 dying). */
  rssi?: number;
  /** free heap (bytes); a steady decline hints at a leak. */
  heap_free?: number;
  /** WS (re)connects since boot; a rising value = a flapping link. */
  reconnects?: number;
  /** ms epoch this health snapshot was captured (station clock). */
  ts?: number;
}

export interface BotComponent {
  /** the slot name within the bot ("phone", "body", …). */
  component: string;
  /** the software in the slot ("dock-android-app", "dock-body-fw") —
   *  arch-precise build identity (the OTA target key). */
  kind?: string;
  /** the component TYPE (family), arch-free ("dock-body" covers S3+C3
   *  builds) — what the console shows and slots match on. */
  family?: string;
  /** capability tags this component serves ("voice", "servo", …). */
  caps?: string[];
  /** hardware/instance id currently filling the slot. */
  id: string;
  label?: string;
  online: boolean;
  /** remote IP (captured server-side). */
  ip?: string;
  /** ms epoch of the last frame seen from this component (incl. heartbeats). */
  lastSeen?: number;
  /** OTA running build (docs/ota.md §3) — the device's monotonic version. */
  build?: number;
  /** mesh links this component reports in its heartbeat. */
  links?: Record<string, boolean>;
  /** link-health snapshot from the device's heartbeat (rssi/heap/reconnects). */
  health?: PeerHealth;
}

/**
 * What the station knows about one named bot: its expected composition (the
 * manifest) and the live state of each component. Published on the `station`
 * topic (kind `bot-updated`) whenever it changes; per-member `presence`
 * frames are additionally directed to the bot's own components so every
 * component knows whether its siblings are online.
 */
export interface BotInfo {
  /** the bot name from peers' hello, e.g. "anne-bot". */
  name: string;
  /** expected component slots (from the botManifest config; observed slots
   *  are merged in so an undeclared bot still renders). */
  manifest: string[];
  components: BotComponent[];
}

/** The per-member sibling-presence frame (station topic, kind `presence`,
 *  directed to each online component of the bot). */
export interface PresenceFrame {
  bot: string;
  /** LEGACY wire alias for `bot` (see WelcomeFrame.dock). Always mirrored. */
  dock?: string;
  components: Array<Pick<BotComponent, 'component' | 'kind' | 'online' | 'build'>>;
}
