/**
 * Benchmark module — runs the bot-LLM suite against the SAME brain code the
 * live bot uses (modules/brain), and serves the snapshots a viewer reads.
 *
 *   GET  /api/bench/results/index.json   the snapshot list
 *   GET  /api/bench/results/:file        one snapshot
 *   GET  /api/bench/images/:file         case images referenced by snapshots
 *   GET  /api/bench/cases                the loaded case set (id/capability/prompt)
 *   GET  /api/bench/models               the configured model roster
 *   GET  /api/bench/casesets             case sets a run can target ('built-in' + harvested)
 *   POST /api/bench/run  { models?, note? }  run + write a snapshot (streams
 *                          progress on the `station` topic, kind 'bench')
 *
 * Snapshots are committed history (CLAUDE.md). The runner writes new ones into
 * results/ and appends to index.json. Legacy snapshots (from the retired Kotlin
 * bench) keep rendering — the schema is frozen.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage } from 'node:http';
import type { Bus } from '../../core/bus.js';
import { json } from '../../core/http.js';
import type { StationModule, RouteContext } from '../../core/module.js';
import { loadCases, listCaseSets } from './cases.js';
import { runSuite } from './runner.js';
import { persistRuns } from './persist.js';
import type { BenchModelSpec, BenchProgress, Snapshot } from './types.js';

const DIR = fileURLToPath(new URL('.', import.meta.url));
const RESULTS = join(DIR, 'results');
const IMAGES = join(DIR, 'images');
const MODELS_FILE = join(DIR, 'models.json');

const MIME: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

/** The model roster (bench/models.json). resolveModel reads the `model` spec. */
function loadModels(): BenchModelSpec[] {
  try {
    return JSON.parse(readFileSync(MODELS_FILE, 'utf8')) as BenchModelSpec[];
  } catch {
    return [];
  }
}

export function benchModule(): StationModule {
  let bus: Bus;
  let running = false;

  function progress(p: BenchProgress): void {
    bus.publish({ topic: 'station', kind: 'bench', payload: p, source: 'station' });
  }


  return {
    name: 'bench',
    topic: 'station', // progress rides the station topic (kind 'bench')
    description: 'bot-LLM benchmark: run against the live brain code + snapshot viewer data',

    init(b: Bus) {
      bus = b;
    },

    async route(ctx: RouteContext) {
      const { req, res, subPath } = ctx;

      if (req.method === 'GET' && subPath === '/cases') {
        json(res, 200, loadCases().map((c) => ({
          id: c.id, capability: c.capability, prompt: c.prompt, note: c.note, image: c.image ?? null,
        })));
        return true;
      }
      if (req.method === 'GET' && subPath === '/models') {
        json(res, 200, loadModels());
        return true;
      }

      // 'built-in' plus any harvested set — what a run can be pointed at.
      if (req.method === 'GET' && subPath === '/casesets') {
        json(res, 200, ['built-in', ...listCaseSets()]);
        return true;
      }

      if (req.method === 'POST' && subPath === '/run') {
        if (running) { json(res, 409, { error: 'a benchmark is already running' }); return true; }
        const body = JSON.parse((await readBody(req)) || '{}') as { models?: string[]; note?: string; caseSet?: string };
        const allModels = loadModels();
        const models = body.models?.length
          ? allModels.filter((m) => body.models!.includes(m.name)) : allModels;
        if (!models.length) { json(res, 400, { error: 'no models selected/configured' }); return true; }

        const caseSet = body.caseSet || 'built-in';
        let cases: ReturnType<typeof loadCases>;
        try { cases = loadCases(caseSet); }
        catch (err) { json(res, 400, { error: String(err) }); return true; }
        if (!cases.length) { json(res, 400, { error: `case set "${caseSet}" has no cases` }); return true; }
        running = true;
        // respond immediately; the run streams progress + writes the snapshot.
        json(res, 202, { started: true, models: models.map((m) => m.name), cases: cases.length });
        void (async () => {
          progress({ kind: 'start', total: models.length * cases.length, models: models.map((m) => m.name), caseIds: cases.map((c) => c.id) });
          try {
            const snap = await runSuite({
              caseSet,
              snapshot: `run-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`,
              models, cases, note: body.note,
              hooks: {
                onCase: (model, caseId, passRate) => progress({ kind: 'case', model, caseId, done: 0, total: 0, passRate }),
                onGrading: (model) => progress({ kind: 'grading', model }),
              },
            });
            // one model = one run = one file (see persist.ts)
            const files = persistRuns(snap, RESULTS);
            progress({ kind: 'done', file: files[0] ?? '' });
          } catch (err) {
            progress({ kind: 'error', message: String(err) });
          } finally {
            running = false;
          }
        })();
        return true;
      }

      // ── static snapshot + image serving (unchanged) ──────────────────────
      const results = subPath.match(/^\/results\/(.+)$/);
      const images = subPath.match(/^\/images\/(.+)$/);
      const base = results ? RESULTS : images ? IMAGES : null;
      const name = (results ?? images)?.[1];
      if (!base || !name) return false;

      const file = join(base, normalize(name).replace(/^(\.\.[/\\])+/, ''));
      if (!file.startsWith(base)) { res.writeHead(403).end('forbidden'); return true; }
      // case images can also live under cases/images — fall through to it.
      const candidate = images && !existsSync(file) ? join(DIR, 'cases', 'images', name) : file;
      try {
        const buf = await readFile(candidate);
        res.writeHead(200, { 'content-type': MIME[extname(candidate)] ?? 'application/octet-stream' });
        res.end(buf);
      } catch {
        res.writeHead(404).end('not found');
      }
      return true;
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
