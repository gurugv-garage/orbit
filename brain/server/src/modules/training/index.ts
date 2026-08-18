/**
 * training module — the data-harvesting workflow.
 * Spec: docs/inprogress/training-harvest.md; seams: docs/inprogress/ui-workflows.md.
 *
 *   GET  /api/training/candidates?...      obs turns as harvest candidates
 *   GET  /api/training/histogram           measured production tag distribution
 *   GET  /api/training/datasets            list
 *   POST /api/training/datasets            create { name, targets? }
 *   GET  /api/training/datasets/:id        one + its items
 *   DELETE /api/training/datasets/:id      drop it and its items
 *   GET  /api/training/datasets/:id/coverage
 *   POST /api/training/datasets/:id/items  add { ids[], split, provenance?, tag? }
 *   POST /api/training/datasets/:id/patch  edit { ids[], tag?, split? }
 *   POST /api/training/datasets/:id/targets  { preset: 'production'|'balanced' } | { targets }
 *   POST /api/training/datasets/:id/remove { ids[] }
 *   GET  /api/training/datasets/:id/review    next unreviewed eval items + proposals
 *   POST /api/training/datasets/:id/review    { id, verdict, expect }
 *   POST /api/training/datasets/:id/export   reviewed eval split -> a bench case set
 *   POST /api/training/datasets/:id/tryout   run what is labelled, right now (no snapshot)
 *   GET  /api/training/models                models a try-out can run against
 *   GET  /api/training/types                 the DataSetTypes (declared compositions)
 *   GET  /api/training/datasets/:id/needs    have/need per requirement of the set's type
 *   POST /api/training/datasets/:id/freeze
 *
 * Read-only over obs: harvesting never mutates a recorded turn. Dataset items
 * copy what they need at add time, so a frozen set does not depend on obs
 * retention.
 */

import type { Bus } from '../../core/bus.js';
import { json } from '../../core/http.js';
import type { RouteContext, StationModule } from '../../core/module.js';
import { listCandidates, productionHistogram, dedupKey, tagOf } from './candidates.js';
import { coverage, defaultTargets } from './coverage.js';
import { listSessions } from './sessions.js';
import { orderForReview } from './priority.js';
import { propose, differs } from './propose.js';
import * as store from './store.js';
import { exportCaseSet } from './export.js';
import { DATASET_TYPES, needsFor } from './dataset-types.js';
import { tryout, models as benchModels, runnableCases } from './tryout.js';
import { FrozenError } from './store.js';
import type { Provenance, Split } from './types.js';

async function body(ctx: RouteContext): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of ctx.req) chunks.push(c as Buffer);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>; }
  catch { return {}; }
}

const num = (v: string | null): number | undefined => (v == null || v === '' ? undefined : Number(v));

export function trainingModule(): StationModule {
  return {
    name: 'training',
    topic: 'station',
    description: 'data-harvesting: recorded traffic into curated, distribution-aware datasets',
    init(_bus: Bus): void { /* read-only over obs; no subscriptions yet */ },

    async route(ctx: RouteContext): Promise<boolean> {
      const { subPath, url, res, req } = ctx;
      const q = url.searchParams;

      if (subPath === '/candidates' && req.method === 'GET') {
        const datasetId = q.get('dataset') ?? undefined;
        json(res, 200, listCandidates({
          from: num(q.get('from')), to: num(q.get('to')),
          sessionId: q.get('session') ?? undefined,
          triggerKind: q.get('trigger') ?? undefined,
          tool: q.get('tool') ?? undefined,
          outcome: q.get('outcome') ?? undefined,
          search: q.get('search') ?? undefined,
          hideDuplicates: q.get('hideDuplicates') === '1',
          minWords: num(q.get('minWords')),
          limit: num(q.get('limit')) ?? 100,
          offset: num(q.get('offset')) ?? 0,
        }, datasetId));
        return true;
      }

      if (subPath === '/sessions' && req.method === 'GET') {
        json(res, 200, listSessions({
          from: num(q.get('from')), to: num(q.get('to')),
          triggerKind: q.get('trigger') ?? undefined,
          tool: q.get('tool') ?? undefined,
          outcome: q.get('outcome') ?? undefined,
          search: q.get('search') ?? undefined,
          minWords: num(q.get('minWords')),
        }, q.get('dataset') ?? undefined));
        return true;
      }

      if (subPath === '/types' && req.method === 'GET') {
        json(res, 200, DATASET_TYPES);
        return true;
      }

      if (subPath === '/models' && req.method === 'GET') {
        json(res, 200, benchModels().map((m) => ({ name: m.name, cost: m.cost, tier: m.tier })));
        return true;
      }

      if (subPath === '/histogram' && req.method === 'GET') {
        json(res, 200, productionHistogram());
        return true;
      }

      if (subPath === '/datasets' && req.method === 'GET') {
        json(res, 200, store.listDatasets());
        return true;
      }

      if (subPath === '/datasets' && req.method === 'POST') {
        const b = await body(ctx);
        const name = String(b.name ?? '').trim() || `dataset-${new Date().toISOString().slice(0, 10)}`;
        const targets = (b.targets as Record<string, number>) ?? defaultTargets();
        json(res, 200, store.createDataset(name, targets, b.typeId ? String(b.typeId) : undefined));
        return true;
      }

      const m = /^\/datasets\/([^/]+)(\/[a-z]+)?$/.exec(subPath);
      if (!m) return false;
      const id = m[1]!;
      const action = m[2] ?? '';

      try {
        if (action === '' && req.method === 'DELETE') {
          json(res, 200, { removed: store.deleteDataset(id) });
          return true;
        }

        if (action === '' && req.method === 'GET') {
          const ds = store.getDataset(id);
          if (!ds) { json(res, 404, { error: 'no such dataset' }); return true; }
          json(res, 200, { ...ds, items: store.items(id) });
          return true;
        }

        if (action === '/coverage' && req.method === 'GET') {
          json(res, 200, coverage(id, {
            train: num(q.get('train')) ?? 800,
            eval: num(q.get('eval')) ?? 300,
          }));
          return true;
        }

        if (action === '/items' && req.method === 'POST') {
          const b = await body(ctx);
          const ids = new Set((b.ids as string[]) ?? []);
          const split = ((b.split as Split) ?? 'train');
          const provenance = ((b.provenance as Provenance) ?? 'harvested');
          // Re-read the candidates so the stored copy is the recorded turn, not
          // whatever the client claims it is.
          const pool = listCandidates({ limit: 1e9 }).rows.filter((c) => ids.has(c.id));
          // A turn can exercise several tools, so its auto-tag is a guess about
          // which one it is an example OF. When the caller harvested under a
          // tool filter they have already answered that: honour it, or you get
          // the confusing case where filtering by `compute` and adding 50 rows
          // moves the `move` quota instead.
          const tagOverride = typeof b.tag === 'string' && b.tag ? String(b.tag) : null;
          const added = store.addItems(id, pool.map((c) => ({
            id: c.id, split, tag: tagOverride ?? c.tag, provenance,
            input: { prompt: c.prompt, sessionId: c.sessionId, turnId: c.turnId, ts: c.ts },
            // The recorded outcome IS a training label (distillation from what
            // production did) and it is what the review screen shows. Copy it
            // so a frozen dataset does not depend on obs retention. The EVAL
            // label stays null: it is what SHOULD happen, which nothing in the
            // trace knows.
            target: { speech: c.speech, tools: c.calls },
            expect: null, expectSource: null, reviewed: false,
            dedupKey: dedupKey(c.prompt),
          })));
          json(res, 200, added);
          return true;
        }

        if (action === '/patch' && req.method === 'POST') {
          const b = await body(ctx);
          json(res, 200, { patched: store.patchItems(id, (b.ids as string[]) ?? [], {
            tag: b.tag as string | undefined,
            split: b.split as Split | undefined,
            provenance: b.provenance as Provenance | undefined,
          }) });
          return true;
        }

        if (action === '/remove' && req.method === 'POST') {
          const b = await body(ctx);
          json(res, 200, { removed: store.removeItems(id, (b.ids as string[]) ?? []) });
          return true;
        }

        if (action === '/review' && req.method === 'GET') {
          const pending = store.items(id, 'eval').filter((i) => !i.reviewed);
          // order so the FIRST twenty are worth the most — nobody finishes 300
          const cov = coverage(id);
          const gaps: Record<string, number> = {};
          for (const r of cov.rows) gaps[r.tag] = Math.max(0, r.targetCount - r.total);
          const ranked = orderForReview(pending, gaps);
          json(res, 200, {
            stats: store.reviewStats(id),
            queue: ranked.slice(0, num(q.get('limit')) ?? 25)
              .map((r) => ({ item: r.item, proposal: propose(r.item), why: r.why })),
          });
          return true;
        }

        if (action === '/review' && req.method === 'POST') {
          const b = await body(ctx);
          const itemId = String(b.id ?? '');
          const verdict = b.verdict === 'reject' ? 'reject' : 'accept';
          const accepted = (b.expect as Record<string, unknown> | null) ?? null;
          const item = store.items(id, 'eval').find((i) => i.id === itemId);
          if (!item) { json(res, 404, { error: 'no such eval item' }); return true; }
          // "edited" is computed HERE against the proposal the server would
          // make, not taken from the client — otherwise the one number that
          // exposes teacher-labeled eval data could be spoofed by a UI bug.
          const edited = verdict === 'accept' && accepted != null && differs(propose(item).expect, accepted);
          store.review(id, itemId, verdict, accepted, edited);
          json(res, 200, { ok: true, edited, stats: store.reviewStats(id) });
          return true;
        }

        if (action === '/targets' && req.method === 'POST') {
          const b = await body(ctx);
          // 'balanced' is the mode that makes the reachability check mean
          // something: production-proportional targets are reachable by
          // construction, so the warning can never fire under them.
          const preset = String(b.preset ?? '');
          let targets = (b.targets as Record<string, number>) ?? {};
          if (preset === 'production') targets = defaultTargets();
          if (preset === 'balanced') {
            const tags = productionHistogram().map((h) => h.tag).filter((t) => t !== 'chat');
            const share = tags.length ? 1 / tags.length : 0;
            targets = Object.fromEntries(tags.map((t) => [t, share]));
          }
          store.setTargets(id, targets);
          json(res, 200, store.getDataset(id));
          return true;
        }

        if (action === '/tryout' && req.method === 'POST') {
          const b = await body(ctx);
          try {
            json(res, 200, await tryout(id, b.model ? String(b.model) : undefined,
              typeof b.limit === 'number' ? b.limit : 25));
          } catch (err) { json(res, 400, { error: String(err instanceof Error ? err.message : err) }); }
          return true;
        }

        if (action === '/needs' && req.method === 'GET') {
          const ds = store.getDataset(id);
          json(res, 200, ds?.typeId ? needsFor(ds.typeId, store.items(id)) : []);
          return true;
        }

        if (action === '/ready' && req.method === 'GET') {
          json(res, 200, { runnable: runnableCases(id).length });
          return true;
        }

        if (action === '/export' && req.method === 'POST') {
          const b = await body(ctx);
          json(res, 200, exportCaseSet(id, b.name ? String(b.name) : undefined));
          return true;
        }

        if (action === '/freeze' && req.method === 'POST') {
          json(res, 200, store.freeze(id));
          return true;
        }
      } catch (err) {
        if (err instanceof FrozenError) { json(res, 409, { error: String(err.message) }); return true; }
        json(res, 500, { error: String(err) });
        return true;
      }

      return false;
    },
  };
}

export { tagOf };
