/**
 * PerceptionProcessingHub — the single fusion point for stream processing.
 *
 * It IS the SFU's one MediaTap (so the SFU stays unchanged and unaware there are
 * many consumers), AND it subscribes to the bus for WS-origin facts. It fans both,
 * source-filtered, to a runtime registry of StreamProcessors, and routes each
 * processor's emitted PerceptionResult onto the `perception` topic (directed to the
 * bot + an undirected copy the console panel/state aggregator consume).
 *
 * Decoupling: the hub takes a bus (publish/subscribe) and a `resolveBot(streamId)`
 * (peer id → bot name, from the live roster) — it never imports another module.
 * mediaModule is handed this hub as its tap (see main.ts), preserving media's
 * portability.
 *
 * Threading: every processor callback runs on the main event loop. The hub wraps
 * each in try/catch so a processor can never kill the SFU or the bus.
 */

import type { Bus, BusMessage } from '../../core/bus.js';
import type { MediaKind, MediaTap } from '../media/tap.js';
import type { MediaStreamTrack, RtpPacket } from 'werift';
import { makeResult, type PerceptionResult } from './result.js';
import {
  wantsSource,
  type ChannelItem,
  type StreamContext,
  type StreamProcessor,
} from './processor.js';

/**
 * Which `client`-topic messages become fact channels. The bot publishes client
 * facts on the `client` topic (kind = the fact name); we expose them as channel
 * `client.<kind>`. Other processors' outputs are delivered directly (not via the
 * bus) for latency, so this map is just the external (WS) → channel bridge.
 */
const CLIENT_TOPIC = 'client' as const;
const channelForClientMsg = (m: BusMessage): string | null =>
  m.topic === CLIENT_TOPIC ? `${CLIENT_TOPIC}.${m.kind}` : null;

/** map key for a live track (so a late processor can re-subscribe to its RTP). */
const trackKey = (streamId: string, kind: MediaKind): string => `${streamId}|${kind}`;

interface Registered {
  p: StreamProcessor;
  /** live ctx per active stream this processor has started on. */
  ctx: Map<string, StreamContext>;
}

export class PerceptionProcessingHub implements MediaTap {
  #bus: Bus;
  #resolveBot: (streamId: string) => string;
  /** Gate (docs/modules/runtime-bot-binding.md): false ⇒ this stream's
   *  source is an UNCLAIMED device (a roster peer with no bot binding), so we
   *  must NOT start processors — their snapshots would be filed under a raw ws
   *  id and split the bot's timeline. Browser/label streams aren't gated. */
  #botReady: (streamId: string) => boolean;
  /** the source component's address for a peer id (v2 source tag), if known. */
  #resolveComponent: (streamId: string) => { id: string; name?: string; kind?: string } | undefined;
  #procs: Registered[] = [];
  /** active producer streamIds → their media kinds seen (for late registration). */
  #active = new Map<string, Set<MediaKind>>();
  /** live tracks per "streamId|kind", so a processor registered AFTER a stream
   *  went live can still subscribe to its RTP (not just onStreamStart). */
  #tracks = new Map<string, MediaStreamTrack>();

  constructor(
    bus: Bus,
    resolveBot: (streamId: string) => string,
    botReady?: (streamId: string) => boolean,
    resolveComponent?: (streamId: string) => { id: string; name?: string; kind?: string } | undefined,
  ) {
    this.#bus = bus;
    this.#resolveBot = resolveBot;
    this.#botReady = botReady ?? (() => true);
    this.#resolveComponent = resolveComponent ?? (() => undefined);
    // WS facts → channel items, fanned to interested processors.
    this.#bus.on(CLIENT_TOPIC, (m) => this.#onClientFact(m));
  }

  /** The bot a stream/peer id is grouped under — the same mapping snapshots use
   *  (peer→bot from the roster, else the SFU label, else the raw id). Exposed so a
   *  module can resolve a WS frame's `source` peer to its bot (e.g. the `perceive`
   *  stream files its live face-track under the bot, not the raw ws id). */
  resolveBot(streamId: string): string {
    return this.#resolveBot(streamId);
  }

  // ── registry (runtime add/remove — dynamic watchers) ───────────────────────

  register(p: StreamProcessor): () => void {
    const reg: Registered = { p, ctx: new Map() };
    this.#procs.push(reg);
    // Start it on any already-active streams it cares about.
    for (const [streamId, kinds] of this.#active) {
      if (!wantsSource(p, streamId)) continue;
      if (p.mediaKinds.length && ![...kinds].some((k) => p.mediaKinds.includes(k))) {
        // no matching media yet, but a fact-only processor still gets a ctx
        if (p.mediaKinds.length) continue;
      }
      this.#startOn(reg, streamId);
      // Subscribe a LATE processor to each live track it wants — onTrack already
      // fired for this stream, so without this it would get onStreamStart but no
      // onRtp (it would never see any media).
      for (const kind of kinds) {
        if (reg.p.mediaKinds.includes(kind)) this.#subscribeRtp(reg, streamId, kind);
      }
    }
    return () => {
      const i = this.#procs.indexOf(reg);
      if (i >= 0) this.#procs.splice(i, 1);
      for (const streamId of reg.ctx.keys()) this.#safe(() => reg.p.onStreamEnd(streamId));
    };
  }

  // ── MediaTap (called by the SFU) ───────────────────────────────────────────

  onTrack(streamId: string, kind: MediaKind, track: MediaStreamTrack): void {
    const kinds = this.#active.get(streamId) ?? new Set<MediaKind>();
    kinds.add(kind);
    this.#active.set(streamId, kinds);
    this.#tracks.set(trackKey(streamId, kind), track); // for late registration

    for (const reg of this.#procs) {
      if (!wantsSource(reg.p, streamId)) continue;
      // LIFECYCLE-ONLY processors (mediaKinds: []) want onStreamStart/End but no
      // media — e.g. bodymotion (proprioception) or a processor that reads frames
      // from ANOTHER processor's grabber (vision). Start them on the FIRST track of
      // any kind; don't subscribe RTP. Media processors start only on a kind they want.
      const mediaLess = reg.p.mediaKinds.length === 0;
      if (!mediaLess && !reg.p.mediaKinds.includes(kind)) continue;
      this.#startOn(reg, streamId); // idempotent (ctx cached)
      if (!mediaLess) this.#subscribeRtp(reg, streamId, kind);
    }
  }

  /** Wire one processor's onRtp to a live track. Safe to call once per
   *  (reg, stream, kind) — subscriptions self-gate on the processor still being
   *  registered + active on the stream, so a removed/late processor is correct. */
  #subscribeRtp(reg: Registered, streamId: string, kind: MediaKind): void {
    const track = this.#tracks.get(trackKey(streamId, kind));
    if (!track) return;
    track.onReceiveRtp.subscribe((rtp: RtpPacket) => {
      if (!this.#procs.includes(reg) || !reg.ctx.has(streamId)) return;
      this.#safe(() => reg.p.onRtp?.(streamId, kind, rtp));
    });
  }

  onProducerGone(streamId: string): void {
    const kinds = this.#active.get(streamId);
    this.#active.delete(streamId);
    this.#decoded.delete(streamId);
    if (kinds) for (const kind of kinds) this.#tracks.delete(trackKey(streamId, kind));
    for (const reg of this.#procs) {
      if (reg.ctx.delete(streamId)) this.#safe(() => reg.p.onStreamEnd(streamId));
    }
  }

  // ── decoded sources (non-RTP transports — the rover's binary ingest) ───────
  // The seam consumes decoded buffers, not transports (terminology.md): a
  // component whose media arrives already decoded (JPEG frames / PCM chunks)
  // registers here and its buffers fan to the SAME processors via onJpeg/onPcm.
  // Lifecycle (onStreamStart/End), bot-binding gating, source filtering and
  // result routing are identical to RTP sources.

  /** streamIds whose media is decoded-push (no RTP tracks). */
  #decoded = new Set<string>();

  /** Every ACTIVE source (RTP + decoded) with its media kinds — the console's
   *  live-source list. The SFU's /media/status only knows WebRTC producers, so
   *  decoded transports (the rover) would render "offline" without this. */
  activeSources(): Array<{ streamId: string; botId: string; kinds: MediaKind[]; decoded: boolean }> {
    return [...this.#active.entries()].map(([streamId, kinds]) => ({
      streamId,
      botId: this.#resolveBot(streamId),
      kinds: [...kinds],
      decoded: this.#decoded.has(streamId),
    }));
  }

  attachDecodedSource(streamId: string, kinds: MediaKind[]): void {
    this.#decoded.add(streamId);
    const set = this.#active.get(streamId) ?? new Set<MediaKind>();
    for (const k of kinds) set.add(k);
    this.#active.set(streamId, set);
    for (const reg of this.#procs) {
      if (!wantsSource(reg.p, streamId)) continue;
      const mediaLess = reg.p.mediaKinds.length === 0;
      if (!mediaLess && !kinds.some((k) => reg.p.mediaKinds.includes(k))) continue;
      this.#startOn(reg, streamId); // idempotent; gated on bot-binding like RTP
    }
  }

  detachDecodedSource(streamId: string): void {
    if (this.#decoded.has(streamId)) this.onProducerGone(streamId);
  }

  /** Media arriving for a stream the hub no longer tracks (reconnect race: a
   *  node's OLD socket's delayed close detached the id the NEW socket had just
   *  re-attached) — re-register it so activeSources()/late registration see it. */
  #ensureDecodedActive(streamId: string, kind: MediaKind): void {
    if (this.#active.get(streamId)?.has(kind)) return;
    this.attachDecodedSource(streamId, [kind]);
  }

  pushJpeg(streamId: string, jpeg: Buffer): void {
    this.#ensureDecodedActive(streamId, 'video');
    for (const reg of this.#procs) {
      if (!reg.ctx.has(streamId)) {
        // late claim: the source was gated while unclaimed — try starting now.
        // (media-less processors start via attachDecodedSource's video path,
        // not here — an audio-only source must never spin vision's loop.)
        if (wantsSource(reg.p, streamId) && reg.p.mediaKinds.includes('video')) {
          this.#startOn(reg, streamId);
        }
        if (!reg.ctx.has(streamId)) continue;
      }
      if (reg.p.mediaKinds.includes('video')) this.#safe(() => reg.p.onJpeg?.(streamId, jpeg));
    }
  }

  pushPcm(streamId: string, pcm: Int16Array): void {
    this.#ensureDecodedActive(streamId, 'audio');
    for (const reg of this.#procs) {
      if (!reg.ctx.has(streamId)) {
        if (wantsSource(reg.p, streamId) && reg.p.mediaKinds.includes('audio')) {
          this.#startOn(reg, streamId);
        }
        if (!reg.ctx.has(streamId)) continue;
      }
      if (reg.p.mediaKinds.includes('audio')) this.#safe(() => reg.p.onPcm?.(streamId, pcm));
    }
  }

  // ── WS facts → processors ──────────────────────────────────────────────────

  #onClientFact(m: BusMessage): void {
    if (m.source === 'station') return; // ignore our own emissions
    const channel = channelForClientMsg(m);
    if (!channel) return;
    const streamId = m.source;
    const item: ChannelItem = {
      channel, source: streamId, botId: this.#resolveBot(streamId), ts: m.ts, payload: m.payload,
    };
    for (const reg of this.#procs) {
      if (!wantsSource(reg.p, streamId)) continue;
      if (!reg.p.channels.includes(channel)) continue;
      // a fact-only processor may not have started on this stream yet — start it.
      if (!reg.ctx.has(streamId) && reg.p.mediaKinds.length === 0) this.#startOn(reg, streamId);
      this.#safe(() => reg.p.onChannelItem?.(item));
    }
  }

  // ── internals ──────────────────────────────────────────────────────────────

  #startOn(reg: Registered, streamId: string): void {
    if (reg.ctx.has(streamId)) return;
    // Unclaimed device → don't start; processors begin once it's claimed and a
    // fresh track/fact arrives (docs/modules/runtime-bot-binding.md).
    if (!this.#botReady(streamId)) return;
    const botId = this.#resolveBot(streamId);
    const ctx: StreamContext = {
      streamId,
      botId,
      component: this.#resolveComponent(streamId),
      emit: (r) => this.#publishResult(makeResult({ ...r, streamId, botId })),
      publish: (channel, payload) => {
        // a processor's output is itself a fact other processors can consume.
        const item: ChannelItem = { channel, source: streamId, botId, ts: Date.now(), payload };
        for (const other of this.#procs) {
          if (other === reg) continue;
          if (!wantsSource(other.p, streamId) || !other.p.channels.includes(channel)) continue;
          this.#safe(() => other.p.onChannelItem?.(item));
        }
      },
    };
    reg.ctx.set(streamId, ctx);
    this.#safe(() => reg.p.onStreamStart(ctx));
  }

  #publishResult(r: PerceptionResult): void {
    // directed to the bot (its agent re-grounds) ...
    this.#bus.publish({ topic: 'perception', kind: r.kind, payload: r, source: 'station', to: r.botId });
    // ... and an undirected copy for the state aggregator + console panel.
    this.#bus.publish({ topic: 'perception', kind: r.kind, payload: r, source: 'station' });
  }

  #safe(fn: () => void): void {
    try { fn(); } catch (err) { console.error('[perception/hub] processor threw', err); }
  }
}
