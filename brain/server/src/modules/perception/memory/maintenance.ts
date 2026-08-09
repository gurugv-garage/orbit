/**
 * The MAINTENANCE TICK (docs/inprogress/memory-v2.md §4.10) — the ONE periodic
 * owner of memory upkeep. Nothing else in the module holds a timer.
 *
 * Per bot, in order: backfill embeddings → purge → curate → integrity.
 *
 * The IDLE GATE is the interesting part. Consolidation is exactly the kind of
 * work that must not land mid-conversation (LLM latency + event-loop churn
 * while someone is talking), and the bot already HAS an idle system — the
 * per-bot conductor, which opens the same kind of window for idle-moods. So
 * this doesn't invent an idleness notion: the conductor decides WHEN
 * consolidation may run and flips a flag here; this file decides WHAT runs.
 * Cheap steps (purge, integrity) ignore the gate; the expensive ones (embed
 * batches, the curator) wait for quiet.
 *
 * Starvation valve: a bot that is never idle would otherwise never consolidate,
 * so heavy work deferred beyond MAX_DEFER_MS runs anyway at half budget.
 */

import type { Belief, BeliefStore } from './belief.js';
import type { VersionedEmbedder } from './local-embedder.js';
import { plan, apply, renderForCurator, parseCuratorReply, CURATOR_SYSTEM, FORGET_CAP_RATIO, type CuratorPlan } from './curator.js';
import { IMPORTANCE_GATE } from './admission.js';

// TUNING CONSTANTS, deliberately not env vars and not config keys: the config
// registry is for LIVE-TUNABLE OPS (its own doctrine), and these never change at
// runtime — they are engineering choices with measurements attached. The one
// operator-facing memory choice, which embedder to use, IS a durable pref
// (perception/prefs.ts), switchable from the console like the vision/STT engines.

/** Embeds per tick when idle (half when forced through the starvation valve). */
export const BACKFILL_PER_TICK = 60;
/** Embeds in flight at once. Measured 2026-08-09: one Gemini embed is ~600ms and
 *  a strictly sequential batch of 20 took 70s wall-clock, which would leave a
 *  763-row store un-searchable for ~19 hours of ticks. Small fan-out, because
 *  this is background work sharing a key with the live pipeline. */
export const BACKFILL_CONCURRENCY = 6;
/**
 * Beliefs handed to the curator in ONE pass. The whole store does not fit: with
 * 763 rows the prompt blew past the 60s Gemini timeout and the pass failed every
 * tick, retrying forever and never tidying anything (found live, 2026-08-09).
 * A bounded pass always completes, and successive ticks work through the rest.
 */
export const CURATE_BATCH = 60;
/** The curator only bothers above this many active beliefs… */
export const CURATE_MIN_BELIEFS = 60;
/** …and at most this often. */
export const CURATE_INTERVAL_MS = 24 * 3600_000;
/** Heavy work deferred longer than this runs regardless of idleness. */
export const MAX_DEFER_MS = 24 * 3600_000;

/** What one tick did — logged as a line, surfaced in the console strip. */
export interface TickReport {
  botId: string;
  backfilled: number;
  /** beliefs whose valid_to ran out — mostly errands nobody was around to hear */
  expired: number;
  purged: number;
  opsTrimmed: number;
  curated: { forgotten: number; merged: number; refused: number } | null;
  deferred: string | null;
  integrity: { orphanLineage: number; danglingSupersedes: number; mixedEmbedModels: number };
  /** why the last curator attempt failed, if it did (surfaced in the console) */
  curatorError: string | null;
  ms: number;
}

export interface MaintenanceDeps {
  store: BeliefStore;
  /** live-swappable (setEmbedder) — the console can change the model */
  embedder: VersionedEmbedder;
  /** may heavy work run for this bot right now? (the conductor's flag) */
  heavyAllowed(botId: string): boolean;
  /** the curator's LLM call — injected so tests never touch the network. */
  curate(botId: string, prompt: string): Promise<string>;
  /** delete a purged belief's evidence image; best-effort. */
  deleteMedia?(botId: string, basename: string): void;
  log?(line: string): void;
  now?(): number;
}

/** After a FAILED curator pass, wait this long before trying again. Without a
 *  failure backoff a broken curator retries on every tick — which cost ten 60s
 *  LLM calls in ten minutes when the prompt was too large (2026-08-09). */
export const CURATE_RETRY_MS = 60 * 60_000;

/** Per-bot carried state (deferral clock + last curator pass). */
interface BotState { deferredSince: number; lastCurated: number; lastCuratorError: string | null }

export class MemoryMaintenance {
  #d: MaintenanceDeps;
  #state = new Map<string, BotState>();

  constructor(deps: MaintenanceDeps) { this.#d = deps; }

  /** Swap the embedder live (the console's model choice). The store re-embeds
   *  itself: vectors carry their model id, so everything written by the previous
   *  one is simply queued for backfill. */
  setEmbedder(embedder: VersionedEmbedder): void { this.#d.embedder = embedder; }

  #now(): number { return this.#d.now?.() ?? Date.now(); }

  /** Run one tick for every bot with beliefs. */
  async tickAll(force = false): Promise<TickReport[]> {
    const out: TickReport[] = [];
    for (const botId of this.#d.store.bots()) out.push(await this.tick(botId, force));
    return out;
  }

  /**
   * One bot's tick. `force` (the console's Run-now, and tests) bypasses the
   * idle gate entirely.
   */
  async tick(botId: string, force = false): Promise<TickReport> {
    const t0 = this.#now();
    const store = this.#d.store;
    const st = this.#state.get(botId) ?? { deferredSince: 0, lastCurated: 0, lastCuratorError: null };

    // ── the idle gate ──────────────────────────────────────────────────────
    const idle = force || this.#d.heavyAllowed(botId);
    const starved = !idle && st.deferredSince > 0 && (t0 - st.deferredSince) > MAX_DEFER_MS;
    const heavy = idle || starved;
    let deferred: string | null = null;
    if (!heavy) {
      if (!st.deferredSince) st.deferredSince = t0;
      deferred = 'busy (consolidation off)';
    } else {
      st.deferredSince = 0;
    }
    const budget = starved ? Math.ceil(BACKFILL_PER_TICK / 2) : BACKFILL_PER_TICK;

    // ── 1. embed backfill (heavy: network per row) ─────────────────────────
    // Small concurrent batches: sequential was ~3.5s/row in practice, which for a
    // real store means the semantic half of recall stays dark for most of a day.
    // A failed batch stops the tick (embedder down / rate-limited) — the rows
    // stay queued and the next tick retries them.
    let backfilled = 0;
    if (heavy) {
      const pending = store.needsEmbedding(botId, this.#d.embedder.model, budget);
      for (let i = 0; i < pending.length; i += BACKFILL_CONCURRENCY) {
        const batch = pending.slice(i, i + BACKFILL_CONCURRENCY);
        const vecs = await Promise.all(batch.map((b) =>
          this.#d.embedder.embed(`${b.subject ? `${b.subject}: ` : ''}${b.claim}`).catch(() => null)));
        let anyFailed = false;
        vecs.forEach((vec, j) => {
          if (!vec) { anyFailed = true; return; }
          if (store.applyEmbedding(botId, batch[j]!.id, vec, this.#d.embedder.model)) backfilled++;
        });
        if (anyFailed) break;
      }
    }

    // ── 2. expire + purge + op-log trim (cheap: always) ────────────────────
    // Expiry runs on EVERY tick, gate or no gate: an errand whose window has
    // long closed should stop being live even on a busy day.
    const expired = store.expire(botId, t0);
    const { purged, media } = store.purge(botId, t0);
    for (const m of media) { try { this.#d.deleteMedia?.(botId, m); } catch { /* best-effort */ } }
    const opsTrimmed = store.trimOps(botId, t0);

    // ── 3. the curator (heavy: an LLM call over the whole store) ───────────
    let curated: TickReport['curated'] = null;
    const count = store.count(botId);
    const dueForCurator = count > CURATE_MIN_BELIEFS && (t0 - st.lastCurated) > CURATE_INTERVAL_MS;
    if (heavy && dueForCurator) {
      try {
        const result = await this.runCurator(botId, false);
        curated = { forgotten: result.applied!.forgotten, merged: result.applied!.merged, refused: result.plan.refusals.length };
        st.lastCurated = t0;
        st.lastCuratorError = null;
      } catch (err) {
        // Back off on failure: mark the attempt so the next tick waits, and keep
        // the reason where the console can show it. A curator that cannot run is
        // a thing an operator should SEE, not a line that scrolls past hourly.
        st.lastCurated = t0 - (CURATE_INTERVAL_MS - CURATE_RETRY_MS);
        st.lastCuratorError = String(err).slice(0, 120);
        this.#d.log?.(`[memory] ${botId}: curator pass failed, retrying in `
          + `${Math.round(CURATE_RETRY_MS / 60_000)}min: ${st.lastCuratorError}`);
      }
    } else if (!heavy && dueForCurator) {
      deferred = `curator waiting for idle (${count} beliefs)`;
    }

    // ── 4. integrity (counted + logged, never silently repaired) ───────────
    const integrity = store.integrity(botId);
    if (integrity.orphanLineage || integrity.danglingSupersedes || integrity.mixedEmbedModels) {
      this.#d.log?.(`[memory] ${botId}: integrity — orphan lineage ${integrity.orphanLineage}, `
        + `dangling supersedes ${integrity.danglingSupersedes}, extra embed models ${integrity.mixedEmbedModels}`);
    }

    this.#state.set(botId, st);
    const report: TickReport = {
      botId, backfilled, expired, purged, opsTrimmed, curated, deferred, integrity,
      curatorError: st.lastCuratorError, ms: this.#now() - t0,
    };
    if (backfilled || purged || curated || opsTrimmed || expired) {
      this.#d.log?.(`[memory] ${botId}: backfilled ${backfilled}, expired ${expired}, purged ${purged}, ops trimmed ${opsTrimmed}`
        + (curated ? `, curator forgot ${curated.forgotten} merged ${curated.merged}` : deferred ? `, ${deferred}` : ''));
    }
    return report;
  }

  /**
   * SWEEP — walk the WHOLE store in curator-sized batches, oldest first, instead
   * of the one batch a normal tick takes. For a store that accumulated under an
   * older, laxer pipeline, waiting ~12 days at one batch a day is not a cleanup
   * plan; this does the same work in minutes.
   *
   * The per-pass forget cap still applies inside each batch, AND a cumulative
   * budget applies across the sweep — a runaway model gets to prune, never to
   * wipe, no matter how many batches it is given.
   */
  async sweep(botId: string, dry: boolean, maxBatches = 20): Promise<{
    batches: number; forgotten: number; merged: number; refused: number;
    proposals: Array<{ action: string; ids: string[]; claim?: string; reason?: string }>;
  }> {
    const store = this.#d.store;
    const startingActive = store.count(botId);
    const budget = Math.floor(startingActive * FORGET_CAP_RATIO);
    const out = { batches: 0, forgotten: 0, merged: 0, refused: 0,
      proposals: [] as Array<{ action: string; ids: string[]; claim?: string; reason?: string }> };

    // Snapshot the ids up front: applying changes the list, and re-listing each
    // round would make the sweep re-read rows it has already judged.
    const ids = store.list({ botId, limit: 100_000 }).map((b) => b.id).reverse();  // oldest first
    for (let i = 0; i < ids.length && out.batches < maxBatches; i += CURATE_BATCH) {
      const batch = ids.slice(i, i + CURATE_BATCH)
        .map((id) => store.get(botId, id)).filter((b): b is NonNullable<typeof b> => !!b && b.status === 'active');
      if (batch.length < 2) continue;
      out.batches++;
      try {
        const p = await this.#curatePass(botId, batch, dry);
        out.refused += p.plan.refusals.length;
        out.proposals.push(...p.plan.decisions.map((d) => ({ action: d.action, ids: d.ids, claim: d.claim, reason: d.reason })));
        if (p.applied) {
          out.forgotten += p.applied.forgotten;
          out.merged += p.applied.merged;
          if (out.forgotten >= budget) {
            this.#d.log?.(`[memory] ${botId}: sweep stopped at the cumulative forget budget (${budget})`);
            break;
          }
        }
      } catch (err) {
        this.#d.log?.(`[memory] ${botId}: sweep batch failed (continuing): ${String(err).slice(0, 100)}`);
      }
    }
    this.#d.log?.(`[memory] ${botId}: sweep ${dry ? '(dry) ' : ''}over ${out.batches} batches — `
      + `forgot ${out.forgotten}, merged ${out.merged}, refused ${out.refused}`);
    return out;
  }

  /**
   * One curator pass. `dry` returns the plan (and its refusals) WITHOUT
   * touching anything — the console shows it, a human approves, and only then
   * does `apply` run. Also the migration's review surface (§6).
   */
  async runCurator(botId: string, dry: boolean): Promise<{ plan: CuratorPlan; applied?: ReturnType<typeof apply> }> {
    const store = this.#d.store;
    // BOUNDED (see CURATE_BATCH): the whole store does not fit in one call. Take
    // the OLDEST first — the rows most likely to have gone stale, and the order
    // that guarantees successive passes sweep the entire store rather than
    // re-reading the same recent slice forever.
    const all = store.list({ botId, limit: 10_000 });
    return this.#curatePass(botId, all.slice(-CURATE_BATCH), dry);
  }

  /** One LLM pass over an explicit set of beliefs (a tick's batch, or a sweep's). */
  async #curatePass(botId: string, beliefs: Belief[], dry: boolean): Promise<{ plan: CuratorPlan; applied?: ReturnType<typeof apply> }> {
    const store = this.#d.store;
    if (!beliefs.length) {
      return { plan: { decisions: [], refusals: [] }, applied: dry ? undefined : { forgotten: 0, merged: 0, kept: 0, refused: 0 } };
    }
    const prompt = `${CURATOR_SYSTEM}\n\n=== YOUR BELIEFS ===\n${renderForCurator(beliefs, this.#now())}\n\n=== JSON ===`;
    const reply = await this.#d.curate(botId, prompt);
    const p = plan(store, botId, parseCuratorReply(reply));
    if (dry) return { plan: p };
    return { plan: p, applied: apply(store, botId, p, 'curator', IMPORTANCE_GATE) };
  }
}
