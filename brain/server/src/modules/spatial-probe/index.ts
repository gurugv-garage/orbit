/**
 * Spatial probe — a DEV-ONLY measurement harness for the spatial-memory POC.
 * Deliberately throwaway (docs/inprogress/spatial-memory.md); the DATASET it
 * captures is the durable artifact and every later check replays against it.
 *
 * It measures the two things nobody knows about a memory of spaces:
 *   1. Ask for "the gym rings" later — is that in what the dock wrote down?
 *      A fingerprint cannot be searched by a word, so the description written at
 *      sweep time is the only route from a word to a head angle.
 *   2. Carry the dock off and put it back roughly where it was — does it still
 *      recognise the place, without also claiming to know rooms it has not seen?
 *
 *   POST /api/spatial-probe/run      { bot, runId, pans?, tilts?, describe?, note? }
 *   GET  /api/spatial-probe/runs     list captured runs
 *   GET  /api/spatial-probe/run/:id  one manifest (fingerprints stripped)
 *   GET  /api/spatial-probe/compare?a=<runId>&b=<runId>[&top=N]
 *
 * OFF unless SPATIAL_PROBE=1 — it drives the body, so it must never arm itself
 * on a live bot by accident.
 *
 * In-process and not a standalone script because motion.runStepsAwaited, the
 * FrameGrabber and embedFrame all live here, and the background-task route
 * cannot substitute: tasks only get a bare latest() frame, a mid-move smear.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Bus } from '../../core/bus.js';
import { json } from '../../core/http.js';
import type { StationModule, RouteContext } from '../../core/module.js';
import { dataPath } from '../../core/data-dir.js';
import { embedFrame, embedDistance, embedderReady } from '../perception/embed.js';
import { geminiVision } from '../perception/summarizer.js';
import { getFaceTools } from '../perception/index.js';
// The post-settle frame picker is already pure, DI'd and unit-tested — reuse it
// rather than writing a third copy of the 350ms dwell (the other two are
// visual-search's DWELL_MS and tools.ts's SETTLE_MS).
import { pickSettledFrame } from '../brain/tools.js';
import { DEGREE_LIMITS } from '../brain/schemas.js';
import type { MotionExecutor } from '../bodylink/motion.js';
import type { Directory } from '../bots/directory.js';

const ENABLED = process.env.SPATIAL_PROBE === '1';
const ROOT = dataPath('spatial-probe');

/** Default grid. Pan spans the real foot range; tilt samples 3 levels biased UP
 *  because the bottom of the neck range points at the desk, not the room
 *  (DEGREE_LIMITS.neck is an asymmetric -60..+35, and neck NEGATIVE is up). */
const DEFAULT_PANS = [-80, -60, -40, -20, 0, 20, 40, 60, 80];
const DEFAULT_TILTS = [-20, 0, 15];

/** The describe prompt. Deliberately asks for a plain inventory rather than a
 *  narrative: the question being measured is whether a named object survives into
 *  the text at all, so prose about mood or lighting is pure loss. */
const DESCRIBE_PROMPT =
  'List what is visible in this frame as a plain inventory of objects, one short '
  + 'phrase each, comma separated. Name specific objects rather than describing the '
  + 'scene. Include small and partially visible things. No sentences, no commentary.';

/** Per-hop pacing: same calm ~16ms/deg the search sweep uses, so the probe's
 *  motion profile matches what a real scan would do. */
const MS_PER_DEG = 16;
const MIN_HOP_MS = 400;
const MAX_HOP_MS = 1_600;

interface Sector {
  pan: number;
  tilt: number;
  ts: number;
  /** 384-d L2-normalised DINOv2 CLS embedding, or null if the embedder failed. */
  emb: number[] | null;
  frame: string | null;   // basename under frames/
  /** What the vision model said is in this direction — the ONLY thing a word
   *  can be matched against later, since embeddings have no text side. */
  text?: string;
  error?: string;
}

interface Manifest {
  runId: string;
  bot: string;
  startedAt: string;
  finishedAt: string;
  note?: string;
  grid: { pans: number[]; tilts: number[] };
  /** was each direction sent to the vision model for a description? */
  described: boolean;
  sectors: Sector[];
  skipped: number;
}

const clamp = (v: number, part: 'foot' | 'neck'): number => {
  const [lo, hi] = DEGREE_LIMITS[part] ?? [-90, 90];
  return Math.min(Math.max(v, lo!), hi!);
};

const runDir = (runId: string): string => join(ROOT, runId);
const manifestPath = (runId: string): string => join(runDir(runId), 'manifest.json');

function readManifest(runId: string): Manifest | undefined {
  try { return JSON.parse(readFileSync(manifestPath(runId), 'utf8')) as Manifest; } catch { return undefined; }
}

/** Serpentine order: one grid step per hop, no full-range swings between rows. */
function planGrid(pans: number[], tilts: number[]): Array<{ pan: number; tilt: number }> {
  const out: Array<{ pan: number; tilt: number }> = [];
  tilts.forEach((tilt, row) => {
    const order = row % 2 === 0 ? pans : [...pans].reverse();
    for (const pan of order) out.push({ pan: clamp(pan, 'foot'), tilt: clamp(tilt, 'neck') });
  });
  return out;
}

export function spatialProbeModule(deps: {
  motion: MotionExecutor;
  directory: Directory;
}): StationModule {
  let running = false;

  /** The camera peer's id IS the perception streamId (see StreamContext). */
  const streamFor = (bot: string): string | undefined =>
    deps.directory.resolveFunction(bot, 'camera')?.id;

  async function moveTo(bot: string, pan: number, tilt: number): Promise<void> {
    const t = deps.motion.targets(bot);
    const deg = (us?: number): number => (((us ?? 1500) - 1500) / 1000) * 90;
    const travel = Math.max(Math.abs(pan - deg(t.foot)), Math.abs(tilt - deg(t.neck)));
    const duration = Math.min(Math.max(Math.round(travel * MS_PER_DEG), MIN_HOP_MS), MAX_HOP_MS);
    // source 'console' (priority 70): a human deliberately running a measurement has the
    // same semantics as the Body Console force-take. NOT 'brain-turn' — that would take a
    // 3.3s hold per hop and outrank real conversation for the whole ~90s sweep.
    await deps.motion.runStepsAwaited(
      bot,
      [{ parts: [{ part: 'foot', degrees: pan }, { part: 'neck', degrees: tilt }], duration_ms: duration }],
      'spatial-probe',
      'console',
    ).done;
  }

  async function captureSector(bot: string, streamId: string, pan: number, tilt: number, describe: boolean): Promise<Sector> {
    const base: Sector = { pan, tilt, ts: Date.now(), emb: null, frame: null };
    try {
      await moveTo(bot, pan, tilt);
    } catch (err) {
      return { ...base, error: `move failed: ${(err as Error).message}` };
    }
    const faces = getFaceTools();
    if (!faces) return { ...base, error: 'perception face tools unavailable' };
    const b64 = await pickSettledFrame({
      movedAt: deps.motion.lastMotionAt(bot),
      latest: () => faces.frame(streamId),
      frameSince: (minTs) => faces.frameSince(streamId, minTs),
    });
    if (!b64) return { ...base, error: 'no frame at this pose' };
    const jpeg = Buffer.from(b64, 'base64');
    const emb = await embedFrame(jpeg);
    let text: string | undefined;
    if (describe) {
      // A failed describe must not lose the direction — the fingerprint is still
      // usable, and the miss is itself data about coverage.
      try { text = await geminiVision(DESCRIBE_PROMPT, b64, bot, 'spatial-probe'); }
      catch (err) { text = undefined; console.log(`[spatial-probe] describe failed at ${pan}x${tilt}: ${(err as Error).message}`); }
    }
    return {
      ...base, ts: Date.now(), emb: emb ? Array.from(emb) : null, frame: `${pan}x${tilt}.jpg`,
      ...(text ? { text } : {}), ...(emb ? {} : { error: 'embed failed' }),
    };
  }

  async function runSweep(opts: { bot: string; runId: string; pans: number[]; tilts: number[]; note?: string; describe: boolean }): Promise<Manifest> {
    const { bot, runId } = opts;
    const streamId = streamFor(bot);
    if (!streamId) throw new Error(`no camera peer for ${bot} — is the phone connected and claimed?`);
    if (!deps.motion.isOnline(bot)) throw new Error(`the body of ${bot} is offline`);
    if (!(await embedderReady())) throw new Error('DINOv2 embedder is not available — the whole probe is embedding distances, so this is fatal');

    const dir = runDir(runId);
    mkdirSync(join(dir, 'frames'), { recursive: true });

    // Remember where the body was so the probe leaves it as it found it.
    const t0 = deps.motion.targets(bot);
    const homePan = (((t0.foot ?? 1500) - 1500) / 1000) * 90;
    const homeTilt = (((t0.neck ?? 1500) - 1500) / 1000) * 90;

    const startedAt = new Date().toISOString();
    const plan = planGrid(opts.pans, opts.tilts);
    const sectors: Sector[] = [];
    for (const { pan, tilt } of plan) {
      const s = await captureSector(bot, streamId, pan, tilt, opts.describe);
      if (s.frame) {
        const faces = getFaceTools();
        const b64 = faces?.frame(streamId);
        if (b64) { try { writeFileSync(join(dir, 'frames', s.frame), Buffer.from(b64, 'base64')); } catch { /* frames are nice-to-have */ } }
      }
      sectors.push(s);
      console.log(`[spatial-probe] ${runId} ${pan}x${tilt} ${s.error ? `SKIP (${s.error})` : 'ok'}`);
    }

    try { await moveTo(bot, homePan, homeTilt); } catch { /* best effort */ }

    const manifest: Manifest = {
      runId, bot, startedAt, finishedAt: new Date().toISOString(),
      ...(opts.note ? { note: opts.note } : {}),
      grid: { pans: opts.pans, tilts: opts.tilts },
      described: opts.describe,
      sectors,
      skipped: sectors.filter((s) => s.emb == null).length,
    };
    writeFileSync(manifestPath(runId), JSON.stringify(manifest));
    return manifest;
  }

  /** Per-sector distance between two runs + the distribution that decides U1. */
  function compare(a: Manifest, b: Manifest, top: number) {
    const key = (s: { pan: number; tilt: number }): string => `${s.pan}x${s.tilt}`;
    const bySector = new Map(b.sectors.map((s) => [key(s), s]));
    const rows: Array<{ pan: number; tilt: number; d: number }> = [];
    const missing: string[] = [];
    for (const sa of a.sectors) {
      const sb = bySector.get(key(sa));
      if (!sa.emb || !sb?.emb) { missing.push(key(sa)); continue; }
      rows.push({ pan: sa.pan, tilt: sa.tilt, d: embedDistance(Float32Array.from(sa.emb), Float32Array.from(sb.emb)) });
    }
    const ds = rows.map((r) => r.d).sort((x, y) => x - y);
    const pct = (p: number): number => (ds.length ? ds[Math.min(ds.length - 1, Math.floor((p / 100) * ds.length))]! : NaN);
    return {
      a: a.runId, b: b.runId, compared: rows.length, missing,
      stats: {
        min: ds[0] ?? NaN, p50: pct(50), p90: pct(90), p95: pct(95), max: ds[ds.length - 1] ?? NaN,
        mean: ds.length ? ds.reduce((s, d) => s + d, 0) / ds.length : NaN,
      },
      // The loudest sectors — for A-vs-C this should be the sector you staged.
      top: [...rows].sort((x, y) => y.d - x.d).slice(0, top),
      all: rows.sort((x, y) => x.pan - y.pan || x.tilt - y.tilt),
    };
  }

  return {
    name: 'spatial-probe',
    topic: 'station',
    description: 'DEV-ONLY spatial-baseline measurement harness (SPATIAL_PROBE=1)',
    init(_bus: Bus): void {
      if (!ENABLED) return;
      mkdirSync(ROOT, { recursive: true });
      console.log(`[spatial-probe] ARMED — it drives the body. Data → ${ROOT}`);
    },
    async route(ctx: RouteContext): Promise<boolean> {
      if (!ENABLED) {
        json(ctx.res, 404, { error: 'spatial probe is off — start the Brain with SPATIAL_PROBE=1' });
        return true;
      }
      const { req, res, subPath, url } = ctx;

      if (subPath === '/run' && req.method === 'POST') {
        if (running) { json(res, 409, { error: 'a probe run is already in flight' }); return true; }
        const body = JSON.parse((await readBody(req)) || '{}') as
          { bot?: string; runId?: string; pans?: number[]; tilts?: number[]; note?: string; describe?: boolean };
        if (!body.bot || !body.runId) { json(res, 400, { error: 'bot and runId are required' }); return true; }
        if (!/^[A-Za-z0-9._-]+$/.test(body.runId)) { json(res, 400, { error: 'runId must be [A-Za-z0-9._-]+' }); return true; }
        if (existsSync(manifestPath(body.runId))) {
          json(res, 409, { error: `run '${body.runId}' already exists — pick a new id (runs are never overwritten)` });
          return true;
        }
        running = true;
        try {
          const m = await runSweep({
            bot: body.bot, runId: body.runId,
            pans: body.pans?.length ? body.pans : DEFAULT_PANS,
            tilts: body.tilts?.length ? body.tilts : DEFAULT_TILTS,
            describe: body.describe === true,
            ...(body.note ? { note: body.note } : {}),
          });
          json(res, 200, { ...m, sectors: m.sectors.map((s) => ({ ...s, emb: s.emb ? '<384d>' : null })) });
        } catch (err) {
          json(res, 500, { error: (err as Error).message });
        } finally { running = false; }
        return true;
      }

      if (subPath === '/runs' && req.method === 'GET') {
        const runs = (existsSync(ROOT) ? readdirSync(ROOT) : [])
          .map((id) => readManifest(id))
          .filter((m): m is Manifest => m != null)
          .map((m) => ({ runId: m.runId, bot: m.bot, startedAt: m.startedAt, note: m.note, sectors: m.sectors.length, skipped: m.skipped }))
          .sort((x, y) => x.startedAt.localeCompare(y.startedAt));
        json(res, 200, runs);
        return true;
      }

      const one = subPath.match(/^\/run\/([A-Za-z0-9._-]+)$/);
      if (one && req.method === 'GET') {
        const m = readManifest(one[1]!);
        if (!m) { json(res, 404, { error: 'no such run' }); return true; }
        json(res, 200, { ...m, sectors: m.sectors.map((s) => ({ ...s, emb: s.emb ? '<384d>' : null })) });
        return true;
      }

      if (subPath === '/compare' && req.method === 'GET') {
        const a = readManifest(url.searchParams.get('a') ?? '');
        const b = readManifest(url.searchParams.get('b') ?? '');
        if (!a || !b) { json(res, 404, { error: 'pass ?a=<runId>&b=<runId>, both must exist' }); return true; }
        json(res, 200, compare(a, b, Number(url.searchParams.get('top') ?? 5)));
        return true;
      }

      return false;
    },
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => resolve(d));
    req.on('error', reject);
  });
}
