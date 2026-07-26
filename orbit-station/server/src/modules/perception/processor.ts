/**
 * StreamProcessor — a stage that consumes a bot's streams (media + WS facts,
 * source-filtered) and emits PerceptionResults. The PerceptionProcessingHub ([hub.ts]) owns
 * the one MediaTap and the bus subscription, and fans both to processors here.
 *
 * Why media AND facts here (not in MediaTap): a processor that correlates audio +
 * video + on-device VAD + battery needs both transports keyed to the SAME source.
 * MediaTap stays a narrow RTP observer; the HUB fuses media + WS and delivers them
 * through this interface, pre-filtered by `sources`/`mediaKinds`/`channels`.
 *
 * The source contract: every item carries `{ source, botId }`. The unifying key
 * is the bot's producer peer id — the SFU keys media by it (`streamId`) and the
 * bus stamps WS messages with it (`source`) — so one subscription correlates both.
 *
 * Windowing is NOT here: the substrate ships items; a processor that needs "the
 * last 3 s" keeps its own ring buffer and windows it however it likes (consumer-
 * side, by design).
 *
 * Every callback runs on the main event loop — keep them non-blocking (offload
 * decode/ML to a worker_thread or sidecar; see WorkerProcessor / SidecarProcessor).
 */

import type { MediaKind } from '../media/tap.js';
import type { RtpPacket } from 'werift';
import type { PerceptionResult } from './result.js';

/** A timestamped typed fact on a channel (WS-origin, or another processor's output). */
export interface ChannelItem {
  /** channel name, e.g. 'client.battery', 'client.vad', 'face.box'. */
  channel: string;
  /** producer peer id this item is about (the source filter key). */
  source: string;
  /** the bot this item is about. */
  botId: string;
  /** station receive time (ms epoch). */
  ts: number;
  payload: unknown;
}

/** Per-stream context handed to a processor at onStreamStart. */
export interface StreamContext {
  /** the producer peer id (= the bot's appId). */
  streamId: string;
  /** the resolved bot name. */
  botId: string;
  /** the source COMPONENT's address at stream start (v2 source tag —
   *  terminology.md): slot name + definition kind, for stamping records.
   *  Undefined when the peer isn't on the roster (browser test streams). */
  component?: { id: string; name?: string; kind?: string };
  /** emit a typed result → hub → perception topic → bot + console. */
  emit(result: Omit<PerceptionResult, 'ts' | 'streamId' | 'botId'> & { ts?: number }): void;
  /** publish a fact onto a channel for OTHER processors to consume (chaining). */
  publish(channel: string, payload: unknown): void;
}

export interface StreamProcessor {
  /** stable id, e.g. 'face-recognition'. */
  readonly id: string;
  /**
   * which sources (bot/component ids) this processor wants, or '*' for all.
   * The hub delivers only media + channel items whose source matches.
   */
  readonly sources: readonly string[] | '*';
  /** which media track kinds it wants (empty = no media). */
  readonly mediaKinds: readonly MediaKind[];
  /** which fact channels it wants (empty = no WS facts). */
  readonly channels: readonly string[];

  /** A matching producer's track appeared. ctx is valid until onStreamEnd. */
  onStreamStart(ctx: StreamContext): void;
  /** Raw inbound RTP for a wanted media kind. Non-blocking. */
  onRtp?(streamId: string, kind: MediaKind, rtp: RtpPacket): void;
  /** DECODED media from a non-RTP source (the rover's binary ingest): one JPEG
   *  frame ('video'-kind sources) / one 16 kHz mono PCM chunk ('audio'). A
   *  processor that implements these works on decoded sources with no RTP. */
  onJpeg?(streamId: string, jpeg: Buffer): void;
  onPcm?(streamId: string, pcm: Int16Array): void;
  /** A matching WS/derived fact arrived (pre-filtered to sources+channels). */
  onChannelItem?(item: ChannelItem): void;
  /** The producer ended — flush/close per-stream state. */
  onStreamEnd(streamId: string): void;
}

/** Does this processor want items from `source`? */
export function wantsSource(p: StreamProcessor, source: string): boolean {
  return p.sources === '*' || p.sources.includes(source);
}
