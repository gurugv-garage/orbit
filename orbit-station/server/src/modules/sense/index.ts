/**
 * sense module — POC ingest for the ESP32-S3 "sense node" (XIAO ESP32S3
 * Sense: OV2640 camera + PDM mic).
 *
 * The station's /ws hub is JSON-only, and an ESP32 can't run WebRTC into the
 * SFU — so this POC gets its own tiny binary WebSocket endpoint at /sense:
 *
 *   → text   {"t":"hello","id":"sense-<mac>","kind":"sense-node-poc",...}
 *   → binary [0x01][jpeg bytes]              one camera frame
 *   → binary [0x02][pcm s16le mono @16kHz]   one mic chunk
 *
 * The module keeps, per node, the latest JPEG + a rolling 10 s PCM ring and
 * serves them over REST for the console's Sense view:
 *
 *   GET /api/sense/            → { nodes: [...] } (meta + fps + mic level)
 *   GET /api/sense/frame/<id>  → image/jpeg (latest frame)
 *   GET /api/sense/audio/<id>  → audio/wav (last 10 s of mic)
 *
 * Deliberately not perception-wired yet: the follow-up is to feed the same
 * buffers into the vision GetFrame seam + UtteranceDetector.feedPcm so the
 * node becomes a real perception source (docs/perception-pipeline.md).
 */

import type { Server } from 'node:http';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { StationModule } from '../../core/module.js';
import { json } from '../../core/http.js';
import { UtteranceDetector } from '../perception/processors/vad-endpoint.js';

const AUDIO_RATE = 16000;
const RING_SECS = 10;
const FPS_WINDOW_MS = 5000;
const MAX_TRANSCRIPTS = 30;
// Same sidecar the perception speech pipeline uses (speech-watch.ts).
const SIDECAR_URL = process.env.PERCEPTION_SIDECAR_URL ?? 'http://127.0.0.1:8078';
// Digital gain on the node's PCM. The Sense board's PDM mic is quiet: measured
// 2026-07-25, speech played near the board peaked ~0.004 RMS — under the VAD's
// 0.012 voiced floor — while the quiet-room floor sat ~0.0008. x10 puts speech
// at ~0.04 (clearly voiced) and the floor at ~0.008 (still silence). x10 put
// ambient right AT the floor (0.008-0.019 — utterances merged, endpoint
// starved); x6 sits ambient ~0.005-0.011 with speech still 0.02-0.06.
const GAIN = Number(process.env.SENSE_MIC_GAIN ?? 6);

// STT model label: the sidecar's per-call `model` wins; else its /health
// stt_model, probed once (same convention as speech-watch.ts).
let healthSttModel: string | undefined;
async function sttModelLabel(): Promise<string> {
  if (healthSttModel) return healthSttModel;
  try {
    const r = await fetch(`${SIDECAR_URL}/health`, { signal: AbortSignal.timeout(2000) });
    const j = (await r.json()) as { stt_model?: string };
    if (j.stt_model) healthSttModel = j.stt_model;
  } catch { /* leave undefined */ }
  return healthSttModel ?? 'stt-sidecar';
}

interface Transcript {
  ts: number;          // utterance end (ms epoch)
  durMs: number;       // utterance length
  text: string;
  model?: string;
  inferMs?: number | null;
  noise?: boolean;     // looks like a transient/filler hallucination — UI dims it
}

/** One sidecar transcribe call (shared by finals + interims). */
async function sttCall(pcm: Int16Array): Promise<{ text: string; model?: string; inferMs: number | null } | null> {
  const buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const r = await fetch(`${SIDECAR_URL}/transcribe`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pcm_b64: buf.toString('base64'), sample_rate: AUDIO_RATE }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw new Error(`sidecar ${r.status}`);
  const j = (await r.json()) as { text?: string; model?: string; latency_ms?: number };
  const text = j.text?.trim();
  if (!text) return null;
  return {
    text,
    model: (j.model ?? await sttModelLabel()).replace(/^.*\//, ''),
    inferMs: j.latency_ms != null ? Math.round(j.latency_ms) : null,
  };
}

/** A transcript that is probably a transient/noise hallucination, not speech:
 *  almost no lexical content, or a bare backchannel filler (a click train reads
 *  as "Mm-hmm." to parakeet). Tagged, never dropped — same philosophy as the
 *  bot pipeline (the summarizer/reader decides; the record keeps the raw). */
function looksLikeNoise(text: string, durMs: number): boolean {
  if (text.replace(/[^a-z0-9]/gi, '').length < 3) return true;
  return durMs < 1500 && /^(mm+-?h?mm*|uh-?huh|h+mm*|huh)[.!?]?$/i.test(text.trim());
}

interface SenseNode {
  id: string;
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
  ring: Int16Array;           // rolling RING_SECS of 16 kHz mono
  ringWrite: number;          // next write index
  ringFilled: number;         // total samples ever written (caps at ring len)
  audioChunks: number;
  level: number;              // RMS of the last chunk (DC-removed), 0..1
  // STT
  dc: number;                 // running DC-offset estimate (this PDM mic idles ~+1385)
  detector: UtteranceDetector;
  speechSince: number | null; // VAD says someone is talking (onSpeechStart .. utterance end)
  transcripts: Transcript[];  // newest first
  interim: { text: string; ts: number } | null; // live partial while the utterance is open
  sttError: string | null;    // last sidecar failure (null = healthy)
}

export function senseModule(server: Server, gateway?: {
  attachExternal(e: { id: string; kind?: string; caps?: string[]; label?: string; build?: number }): { lastSeen: number };
  detachExternal(id: string): void;
}): StationModule {
  const nodes = new Map<string, SenseNode>();

  function makeNode(id: string): SenseNode {
    const node: SenseNode = {
      id, online: true, connectedAt: Date.now(), lastSeen: Date.now(),
      jpegTs: 0, frames: 0, frameTimes: [], frameBytes: 0,
      ring: new Int16Array(AUDIO_RATE * RING_SECS), ringWrite: 0, ringFilled: 0,
      audioChunks: 0, level: 0,
      dc: 0, speechSince: null, transcripts: [], interim: null, sttError: null,
      // VAD + endpointing, then straight to the parakeet sidecar — the same
      // engine + request shape as speech-watch.ts, minus the brain plumbing.
      detector: new UtteranceDetector(async (pcm, startedAt, endedAt) => {
        node.speechSince = null;
        node.interim = null;                       // final supersedes the partial
        const durMs = endedAt.getTime() - startedAt.getTime();
        try {
          const t = await sttCall(pcm);
          node.sttError = null;
          if (!t) return;                          // silence/noise — nothing heard
          node.transcripts.unshift({
            ts: endedAt.getTime(), durMs, ...t,
            noise: looksLikeNoise(t.text, durMs) || undefined,
          });
          if (node.transcripts.length > MAX_TRANSCRIPTS) node.transcripts.length = MAX_TRANSCRIPTS;
          console.log(`[sense] ${id} heard: "${t.text}" (${durMs}ms, ${t.inferMs ?? '?'}ms infer)`);
        } catch (e) {
          node.sttError = e instanceof Error ? e.message : String(e);
        }
      }),
    };
    node.detector.onSpeechStart = (startedAt) => { node.speechSince = startedAt.getTime(); };
    // LIVE interims: re-transcribe the utterance-so-far every ~800 ms while the
    // person is still talking (bot pattern) — the UI shows the growing partial,
    // so the felt latency is near-zero even though the final still waits for the
    // endpoint. Best-effort; the endpointed final is authoritative.
    node.detector.shouldInterim = () => true;
    node.detector.onInterim = async (pcm, startedAt) => {
      try {
        const t = await sttCall(pcm);
        // stale-guard: if the utterance endpointed while we transcribed, its
        // final (ts = endedAt > startedAt) is already in — don't resurrect a
        // partial the final just cleared.
        const superseded = node.transcripts[0] && node.transcripts[0].ts >= startedAt.getTime();
        if (t && !superseded) node.interim = { text: t.text, ts: startedAt.getTime() };
      } catch { /* interims are best-effort */ }
    };
    // This node's own silence floor. At the bot's 0.012 the sense mic's ambient
    // (0.005-0.018 post-gain with someone in the room) starves the endpointer —
    // measured 2026-07-25: 24 s+ single utterances, transcripts felt "extremely
    // slow" while parakeet itself ran 150-200 ms. Trade-off measured live:
    // 0.02 endpointed in ~1.5 s but clipped quiet leading syllables (garbled
    // laptop-speaker tests); 0.016 keeps pauses counting as silence while
    // catching softer onsets. Speech AT the board sits comfortably above it.
    node.detector.silenceFloor = Number(process.env.SENSE_SILENCE_FLOOR ?? 0.016);
    // No noise suppression on this raw PDM feed (the phone gets Android's), so
    // desk transients — keyboard clicks measured at 0.02-0.05, 1-2 frames —
    // would each reset the 1.3 s endpoint silence run and starve it (measured:
    // 7.8 s to endpoint while typing). Tolerate blips up to ~5 frames.
    node.detector.endpointBlipMs = Number(process.env.SENSE_ENDPOINT_BLIP_MS ?? 150);
    // 1300 ms protects mid-sentence pauses in bot CONVERSATION; a monitoring
    // console can commit faster — with interims covering the wait, 1000 ms cuts
    // ~300 ms off every final for a small extra split risk.
    node.detector.endpointMs = Number(process.env.SENSE_ENDPOINT_MS ?? 1000);
    return node;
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
            nodes.set(f.id, node);
            // Register as a BotComponent on the station roster: same claiming/
            // binding machinery as a /ws device; this socket stays media-only.
            rosterEntry = gateway?.attachExternal({
              id: f.id, kind: f.kind ?? 'rover-esp32-sense',
              caps: ['camera', 'mic'], label: f.label, build: f.build,
            });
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
      } else if (type === 0x02) {                // PCM s16le mono chunk
        // DC-remove while copying (this PDM mic idles at ~+1385 — raw, the VAD
        // would read permanent "voiced"), then ring + level + the detector.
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
        node.detector.feedPcm(pcm);
      }
    });
    ws.on('close', () => {
      if (node) {
        node.online = false;
        gateway?.detachExternal(node.id);
        console.log(`[sense] node ${node.id} disconnected`);
      }
    });
  });

  return {
    name: 'sense',
    topic: 'sense',
    description: 'sense-node POC: ESP32 camera/mic binary ingest (/sense) + latest-frame/audio REST',
    init() { /* WS server attached above; nothing on the bus yet */ },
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
            speechSince: n.speechSince, transcripts: n.transcripts, sttError: n.sttError,
            interim: n.interim,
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
