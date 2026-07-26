/**
 * sense module — binary media ingest for the rover's camera+mic board
 * (BotComponent def `rover-esp32-sense`, hardware in bot-rover-r1/).
 *
 * The station's /ws hub is JSON-only and an ESP32 can't run WebRTC into the
 * SFU, so this transport is a tiny binary WebSocket at /sense:
 *
 *   → text   {"t":"hello","id":"sense-<mac>","kind":"rover-esp32-sense",...}
 *   → binary [0x01][jpeg bytes]              one camera frame
 *   → binary [0x02][pcm s16le mono @16kHz]   one mic chunk
 *
 * CONVERGED (single-brain refactor): this module is now a pure TRANSPORT
 * ADAPTER — terminology.md's "the seam consumes decoded buffers, not
 * transports". On hello the node registers as a BotComponent on the station
 * roster (gateway.attachExternal — claimable/bindable like any device); its
 * decoded buffers feed the PerceptionProcessingHub (pushJpeg/pushPcm), so the
 * SAME processors — speech-watch (STT + addressed-gate), face/identity,
 * vision snapshots — run on it once it's claimed into a bot. The old private
 * STT path (own UtteranceDetector + sidecar calls + transcript list) is gone;
 * speech lives in Perception Studio with every other source.
 *
 * Ingest HYGIENE stays here (visible, per terminology.md): DC-removal (this
 * PDM mic idles at ~+1385) + digital gain (SENSE_MIC_GAIN, default x6 —
 * measured 2026-07-25) applied while copying. Detector endpointing knobs for
 * this mic live in speech-watch (per-source; see SENSE_* envs there).
 *
 * Kept REST (debug/console surface):
 *   GET /api/sense/            → { nodes: [...] } (meta + fps + mic level)
 *   GET /api/sense/frame/<id>  → image/jpeg (latest frame)
 *   GET /api/sense/audio/<id>  → audio/wav (last 10 s of mic)
 */

import type { Server } from 'node:http';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { StationModule } from '../../core/module.js';
import { json } from '../../core/http.js';
import type { MediaKind } from '../media/tap.js';

const AUDIO_RATE = 16000;
const RING_SECS = 10;
const FPS_WINDOW_MS = 5000;
// Digital gain on the node's PCM. The Sense board's PDM mic is quiet: measured
// 2026-07-25, speech played near the board peaked ~0.004 RMS — under the VAD's
// 0.012 voiced floor — while the quiet-room floor sat ~0.0008. x10 put ambient
// right AT the floor (utterances merged, endpoint starved); x6 sits ambient
// ~0.005-0.011 with speech still 0.02-0.06.
const GAIN = Number(process.env.SENSE_MIC_GAIN ?? 6);

interface SenseNode {
  id: string;
  /** the CURRENT owning socket — a stale socket's close must not tear down a
   *  live reconnection (same node id, fresh socket). */
  ws?: WebSocket;
  label?: string;
  kind?: string;
  online: boolean;
  connectedAt: number;
  lastSeen: number;
  // video
  jpeg?: Buffer;
  jpegTs: number;
  frames: number;
  frameTimes: number[];       // arrival ts within the fps window
  frameBytes: number;         // size of the latest frame
  // audio
  ring: Int16Array;           // rolling RING_SECS of 16 kHz mono (post-hygiene)
  ringWrite: number;          // next write index
  ringFilled: number;         // total samples ever written (caps at ring len)
  audioChunks: number;
  level: number;              // RMS of the last chunk, 0..1
  dc: number;                 // running DC-offset estimate (this PDM mic idles ~+1385)
}

/** The slice of the PerceptionProcessingHub a decoded transport feeds. */
export interface DecodedSink {
  attachDecodedSource(streamId: string, kinds: MediaKind[]): void;
  detachDecodedSource(streamId: string): void;
  pushJpeg(streamId: string, jpeg: Buffer): void;
  pushPcm(streamId: string, pcm: Int16Array): void;
}

export function senseModule(server: Server, gateway?: {
  attachExternal(e: { id: string; kind?: string; caps?: string[]; label?: string; build?: number }): { lastSeen: number };
  detachExternal(id: string): void;
}, getSink?: () => DecodedSink | undefined): StationModule {
  const nodes = new Map<string, SenseNode>();

  function makeNode(id: string): SenseNode {
    return {
      id, online: true, connectedAt: Date.now(), lastSeen: Date.now(),
      jpegTs: 0, frames: 0, frameTimes: [], frameBytes: 0,
      ring: new Int16Array(AUDIO_RATE * RING_SECS), ringWrite: 0, ringFilled: 0,
      audioChunks: 0, level: 0, dc: 0,
    };
  }

  // noServer + own upgrade routing — see the note in websocket-gateway.ts:
  // path-scoped WSSes on a shared server must not abort each other's paths.
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname !== '/sense') return;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws: WebSocket) => {
    let node: SenseNode | undefined;
    /** live roster entry (BotComponent registration) — bump lastSeen per frame. */
    let rosterEntry: { lastSeen: number } | undefined;
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
      if (!isBinary) {
        try {
          const f = JSON.parse(buf.toString('utf8')) as { t?: string; id?: string; label?: string; kind?: string; build?: number };
          if (f.t === 'hello' && f.id) {
            node = nodes.get(f.id) ?? makeNode(f.id);
            node.label = f.label ?? node.label;
            node.kind = f.kind ?? node.kind;
            node.online = true;
            node.connectedAt = Date.now();
            node.ws = ws;
            nodes.set(f.id, node);
            // Register as a BotComponent on the station roster: same claiming/
            // binding machinery as a /ws device; this socket stays media-only.
            rosterEntry = gateway?.attachExternal({
              id: f.id, kind: f.kind ?? 'rover-esp32-sense',
              caps: ['camera', 'mic'], label: f.label, build: f.build,
            });
            // Decoded source on the perception seam. Processor start is gated
            // on the bot binding (unclaimed ⇒ parked), exactly like SFU streams.
            getSink?.()?.attachDecodedSource(f.id, ['video', 'audio']);
            console.log(`[sense] node ${f.id} connected (${f.label ?? 'no label'})`);
          }
        } catch { /* ignore malformed hello */ }
        return;
      }
      if (!node || buf.length < 2) return;
      node.lastSeen = Date.now();
      if (rosterEntry) rosterEntry.lastSeen = node.lastSeen;
      const type = buf[0];
      const body = buf.subarray(1);
      if (type === 0x01) {                       // JPEG frame
        node.jpeg = Buffer.from(body);
        node.jpegTs = Date.now();
        node.frames++;
        node.frameBytes = body.length;
        node.frameTimes.push(node.jpegTs);
        const cutoff = node.jpegTs - FPS_WINDOW_MS;
        while (node.frameTimes.length && node.frameTimes[0]! < cutoff) node.frameTimes.shift();
        getSink?.()?.pushJpeg(node.id, node.jpeg);
      } else if (type === 0x02) {                // PCM s16le mono chunk
        // Ingest hygiene (visible, declared): DC-remove + gain while copying,
        // then ring + level + the perception seam.
        const samples = Math.floor(body.length / 2);
        if (samples === 0) return;
        const pcm = new Int16Array(samples);
        let sum2 = 0;
        let dc = node.dc;
        for (let i = 0; i < samples; i++) {
          const raw = body.readInt16LE(i * 2);
          dc += (raw - dc) * 0.001;              // one-pole DC tracker (~60 ms @16 kHz)
          const v = Math.max(-32768, Math.min(32767, Math.round((raw - dc) * GAIN)));
          pcm[i] = v;
          sum2 += v * v;
          node.ring[node.ringWrite] = v;
          node.ringWrite = (node.ringWrite + 1) % node.ring.length;
        }
        node.dc = dc;
        node.ringFilled = Math.min(node.ring.length, node.ringFilled + samples);
        node.audioChunks++;
        node.level = Math.sqrt(sum2 / samples) / 32768;
        getSink?.()?.pushPcm(node.id, pcm);
      }
    });
    ws.on('close', () => {
      // only the CURRENT owning socket may tear the node down — a stale
      // socket's delayed close after a reconnect must not detach the live one.
      if (node && node.ws === ws) {
        node.online = false;
        node.ws = undefined;
        gateway?.detachExternal(node.id);
        getSink?.()?.detachDecodedSource(node.id);
        console.log(`[sense] node ${node.id} disconnected`);
      }
    });
  });

  // LIVENESS REAPER: /sense sockets get no ping sweep (unlike /ws peers), so a
  // power-cycled board's half-open TCP would sit "online" forever. The node
  // streams continuously (~5 fps + 128 ms audio), so a silent 20 s = dead:
  // terminate the socket — its close handler does the detach.
  const reaper = setInterval(() => {
    const now = Date.now();
    for (const n of nodes.values()) {
      if (n.online && n.ws && now - n.lastSeen > 20_000) {
        console.warn(`[sense] node ${n.id} silent ${Math.round((now - n.lastSeen) / 1000)}s — reaping`);
        try { n.ws.terminate(); } catch { /* already gone */ }
      }
    }
  }, 5_000);
  (reaper as { unref?: () => void }).unref?.();

  return {
    name: 'sense',
    topic: 'sense',
    description: 'rover camera/mic binary ingest (/sense) → roster + perception seam; latest-frame/audio REST',
    init() { /* WS server attached above; media flows through the perception hub */ },
    route({ res, subPath }) {
      if (subPath === '/' || subPath === '') {
        json(res, 200, {
          nodes: [...nodes.values()].map((n) => ({
            id: n.id, label: n.label, kind: n.kind, online: n.online,
            connectedAt: n.connectedAt, lastSeen: n.lastSeen,
            frames: n.frames, frameBytes: n.frameBytes, jpegTs: n.jpegTs,
            fps: n.frameTimes.length / (FPS_WINDOW_MS / 1000),
            audioChunks: n.audioChunks, level: n.level,
            audioSeconds: n.ringFilled / AUDIO_RATE,
          })),
        });
        return true;
      }
      const frame = subPath.match(/^\/frame\/(.+)$/);
      if (frame) {
        const n = nodes.get(decodeURIComponent(frame[1]!));
        if (!n?.jpeg) { json(res, 404, { error: 'no frame yet' }); return true; }
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
        res.end(n.jpeg);
        return true;
      }
      const audio = subPath.match(/^\/audio\/(.+?)(\.wav)?$/);
      if (audio) {
        const n = nodes.get(decodeURIComponent(audio[1]!));
        if (!n || n.ringFilled === 0) { json(res, 404, { error: 'no audio yet' }); return true; }
        res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'no-store' });
        res.end(wavFromRing(n));
        return true;
      }
      return false;
    },
  };
}

/** Last RING_SECS (or as much as captured) of the ring, oldest-first, as WAV. */
function wavFromRing(n: SenseNode): Buffer {
  const count = n.ringFilled;
  const pcm = Buffer.alloc(count * 2);
  // oldest sample = ringWrite when full, else index 0
  const start = n.ringFilled === n.ring.length ? n.ringWrite : 0;
  for (let i = 0; i < count; i++) {
    pcm.writeInt16LE(n.ring[(start + i) % n.ring.length]!, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);          // fmt chunk size
  header.writeUInt16LE(1, 20);           // PCM
  header.writeUInt16LE(1, 22);           // mono
  header.writeUInt32LE(AUDIO_RATE, 24);
  header.writeUInt32LE(AUDIO_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
