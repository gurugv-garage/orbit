/**
 * The BELIEF STORE (docs/inprogress/memory-v2.md §3, §4) — the bot's durable
 * long-term memory, one row per belief. Replaces v1's `MemoryStore`.
 *
 * The three things v1 got structurally wrong, fixed here:
 *  ① TWO AXES, not one. `confidence` = is it true (set by code per source);
 *    `importance` = does it matter long-term (scored at admission). v1 had one
 *    number doing both jobs, so certain-but-worthless chatter ("asked me what's
 *    up", conf 0.9) outranked a told fact ("birthday is Aug 6", conf 0.7) in
 *    every ranking. Neither axis is ever a WHERE clause.
 *  ② INSERT-FIRST. No network call sits between a caller and the row landing:
 *    writes store `embedding NULL` and the maintenance backfill embeds later
 *    (§4.7). That also means every status transition is ONE guarded statement
 *    with no await inside it — v1's check-then-act across a 10s embed could
 *    fork a belief into two active rows or resurrect a forgotten one.
 *  ③ BOT-SCOPED EVERYTHING. Every read AND mutation takes botId and carries it
 *    in the SQL; v1's id-only mutators let one bot forget another bot's memory
 *    and report success.
 *
 * Also here: the op log (§3.4) — every mutation appends a row, so the console
 * can show WHY a belief looks the way it does (v1 reinforced values silently),
 * and the id resolver (§3.3) the model-facing `[8-char]` handles depend on.
 *
 * NO NETWORK IN THIS FILE. The embedder is injected only as vectors handed to
 * `applyEmbedding`; ranking lives in ranker.ts (pure).
 */

import { randomUUID } from 'node:crypto';
import type { Database, Statement } from 'better-sqlite3';
import { nearDuplicate } from '../../../core/text-similarity.js';

/** Belief kinds. SINGLE SOURCE — brain/schemas.ts imports this for the tool
 *  enum, so the model's vocabulary and the store's can't drift (v1 declared the
 *  union and the enum separately; only the enum was enforced, two modules away
 *  from the type it had to mirror). */
export const BELIEF_TYPES = ['person', 'preference', 'fact', 'event', 'place', 'trait'] as const;
export type BeliefType = (typeof BELIEF_TYPES)[number];

/** How the bot came to hold a belief. `observed` = a person told it (or an
 *  explicit tool/console write); `derived` = extracted from its own perception.
 *  Observed rows are privileged in dedup (§4.4) and ranking (§5.1). */
export type Derivation = 'observed' | 'derived';
export type BeliefStatus = 'active' | 'revised' | 'forgotten';

/** One durable belief. */
export interface Belief {
  id: string;
  botId: string;
  type: BeliefType;
  subject: string;
  claim: string;
  value: unknown;
  confidence: number;
  importance: number;
  derivation: Derivation;
  status: BeliefStatus;
  createdAt: number;
  validFrom: number;
  validTo: number | null;
  supersedes: string | null;
  lastRecalledAt: number | null;
  mediaRef: string | null;
  embedModel: string | null;
  embedDim: number | null;
}

/** A belief carrying its embedding (ranker input; kept off `Belief` so the
 *  common read paths never move ~3KB blobs they don't score). */
export interface BeliefWithVector extends Belief {
  vector: Float32Array | null;
}

export interface LineageEdge { sourceKind: string; sourceId: string }

export interface NewBelief {
  botId: string;
  type: BeliefType;
  subject?: string;
  claim: string;
  value?: unknown;
  confidence: number;
  importance: number;
  derivation: Derivation;
  /** REQUIRED for derived beliefs (§3.2) — what perception supports the claim. */
  lineage?: LineageEdge[];
  mediaRef?: string;
  validFrom?: number;
  /** when this belief STOPS being live (errands.ts). Almost everything a person
   *  says is true until corrected and leaves this null; a reminder for tomorrow
   *  is one of the few things that genuinely expires. */
  validTo?: number | null;
}

/** Who caused a mutation (op log §3.4). Free-form but conventional:
 *  `tool:remember`, `extractor`, `curator`, `console`, `maintenance`, `migration`. */
export type Actor = string;

export type OpKind =
  | 'remember' | 'revise' | 'reinforce' | 'forget' | 'purge' | 'merge' | 'migrate' | 'backfill';

export interface BeliefOp {
  ts: number;
  botId: string;
  beliefId: string;
  op: OpKind;
  actor: Actor;
  confBefore: number | null;
  confAfter: number | null;
  impBefore: number | null;
  impAfter: number | null;
  note: string;
}

/** Structured narrowing for the LIST paths (the console + list_recent). The
 *  RANKER never uses these as filters — hints boost there (§5.1). */
export interface ListFilter {
  botId: string;
  subject?: string;
  type?: BeliefType;
  includeInactive?: boolean;
  limit?: number;
}

/** Op-log retention (§3.4): drop rows older than this, but always keep the
 *  newest KEEP_OPS per bot so a quiet bot's history doesn't vanish. */
const OP_MAX_AGE_MS = 30 * 24 * 3600_000;
const OP_KEEP_MIN = 2000;
/** Non-active rows are hard-deleted after this (§4.9). */
const PURGE_AFTER_MS = 90 * 24 * 3600_000;

/** Normalize a subject for storage AND for every compare. One function, both
 *  sides — v1 had a live bug where a raw-vs-normalized compare silently dropped
 *  every subject-bearing belief exactly when a face WAS recognized. */
export function normSubject(s?: string): string {
  return (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Cosine of two vectors; 0 when either is empty or the dimensions disagree.
 *  Dimension mismatch means DIFFERENT MODELS — never a partial score (the
 *  ranker skips those rows to the neutral term instead, §5.1). */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    dot += x * y; na += x * x; nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Do two claims say the same thing? Token-overlap ≥ 0.75 (core/text-similarity).
 * Deliberately stricter than v1's 0.6, which let "birthday party was fun"
 * capture (and overwrite) "birthday is March 3".
 *
 * Still LEXICAL, now by choice rather than by constraint: the original reason
 * was that insert-first leaves no vector at write time and the remote embedder
 * cost ~600ms. The local one costs ~5ms, so a semantic check here is affordable
 * — but it is also DESTRUCTIVE (a same-claim verdict supersedes), and
 * "guru's birthday is Aug 6" sits very close to "guru's SISTER's birthday is
 * Aug 6". The safer shape is to let semantics WIDEN the curator's merge
 * candidates rather than decide a rewrite here.
 */
export function sameClaim(a: string, b: string, threshold = 0.75): boolean {
  return nearDuplicate(a, b, threshold);
}

function f32ToBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}
function blobToF32(b: Buffer | null): Float32Array | null {
  if (!b || b.length === 0) return null;
  // ONE copy (v1 copied twice): Buffer.from clones the bytes, then we view them.
  const copy = Buffer.from(b);
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
}

/** Row → Belief. NEVER throws: a corrupt value_json degrades to null (v1's bare
 *  JSON.parse inside rows.map meant one bad row bricked every read for a bot). */
function toBelief(r: Record<string, unknown>): Belief {
  let value: unknown = null;
  const raw = r.value_json as string | null;
  if (raw != null) {
    try { value = JSON.parse(raw); }
    catch { console.warn(`[memory] belief ${String(r.id)}: unparseable value_json (ignored)`); }
  }
  return {
    id: r.id as string,
    botId: r.bot_id as string,
    type: r.type as BeliefType,
    subject: (r.subject as string) ?? '',
    claim: r.claim as string,
    value,
    confidence: r.confidence as number,
    importance: r.importance as number,
    derivation: r.derivation as Derivation,
    status: r.status as BeliefStatus,
    createdAt: r.created_at as number,
    validFrom: r.valid_from as number,
    validTo: (r.valid_to as number | null) ?? null,
    supersedes: (r.supersedes as string | null) ?? null,
    lastRecalledAt: (r.last_recalled_at as number | null) ?? null,
    mediaRef: (r.media_ref as string | null) ?? null,
    embedModel: (r.embed_model as string | null) ?? null,
    embedDim: (r.embed_dim as number | null) ?? null,
  };
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export class BeliefStore {
  #db: Database;
  /** prepared-statement cache: better-sqlite3 has no implicit one, and the read
   *  paths run on every turn (v1 recompiled the same SQL per call). */
  #stmts = new Map<string, Statement<any[]>>();

  constructor(db: Database) {
    this.#db = db;
    this.#init();
  }

  #q(sql: string): Statement<any[]> {
    let s = this.#stmts.get(sql);
    if (!s) { s = this.#db.prepare(sql) as Statement<any[]>; this.#stmts.set(sql, s); }
    return s;
  }

  #init(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS belief (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('person','preference','fact','event','place','trait')),
        subject TEXT NOT NULL DEFAULT '',
        claim TEXT NOT NULL,
        value_json TEXT,
        confidence REAL NOT NULL,
        importance REAL NOT NULL,
        derivation TEXT NOT NULL CHECK (derivation IN ('observed','derived')),
        status TEXT NOT NULL CHECK (status IN ('active','revised','forgotten')),
        created_at INTEGER NOT NULL,
        valid_from INTEGER NOT NULL,
        valid_to INTEGER,
        supersedes TEXT,
        last_recalled_at INTEGER,
        media_ref TEXT,
        embedding BLOB,
        embed_model TEXT,
        embed_dim INTEGER
      );
      CREATE INDEX IF NOT EXISTS belief_bot_status ON belief (bot_id, status);
      CREATE INDEX IF NOT EXISTS belief_bot_subject ON belief (bot_id, subject);
      CREATE INDEX IF NOT EXISTS belief_bot_status_from ON belief (bot_id, status, valid_from);

      CREATE TABLE IF NOT EXISTS belief_lineage (
        belief_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS belief_lineage_bid ON belief_lineage (belief_id);
      CREATE INDEX IF NOT EXISTS belief_lineage_src ON belief_lineage (source_kind, source_id);

      CREATE TABLE IF NOT EXISTS belief_op (
        ts INTEGER NOT NULL,
        bot_id TEXT NOT NULL,
        belief_id TEXT NOT NULL,
        op TEXT NOT NULL,
        actor TEXT NOT NULL,
        conf_before REAL, conf_after REAL,
        imp_before REAL, imp_after REAL,
        note TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS belief_op_bot_ts ON belief_op (bot_id, ts DESC);
      CREATE INDEX IF NOT EXISTS belief_op_belief ON belief_op (belief_id, ts DESC);

      -- WORKED INSTANCES of a recurring belief (errands.ts): every time an
      -- errand was actually raised, kept as child rows so the bot can answer
      -- "when did we last do this, and how many times?" rather than only "it is
      -- due". Cleared WITH the parent — a cancelled errand leaves nothing.
      CREATE TABLE IF NOT EXISTS belief_occurrence (
        belief_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS belief_occ_bid ON belief_occurrence (belief_id, at DESC);
      CREATE INDEX IF NOT EXISTS belief_op_belief ON belief_op (belief_id, ts DESC);
    `);
  }

  // ─────────────────────────────── writes ────────────────────────────────

  /**
   * Record a NEW belief. Insert-first: no embedding (the backfill stamps it,
   * §4.7), so this never awaits and never blocks a turn. Derived beliefs MUST
   * carry lineage — v1 wrote them bare, so `inspect_memory` told users that
   * every hallucination-derived claim was "something you were told".
   */
  remember(b: NewBelief, actor: Actor, note = ''): string {
    if (b.derivation === 'derived' && !b.lineage?.length) {
      throw new Error('a derived belief must carry lineage (what perception supports it)');
    }
    const id = randomUUID();
    const now = Date.now();
    const confidence = clamp01(b.confidence);
    const importance = clamp01(b.importance);
    this.#db.transaction(() => {
      this.#q(`
        INSERT INTO belief (id, bot_id, type, subject, claim, value_json, confidence, importance,
          derivation, status, created_at, valid_from, valid_to, supersedes, last_recalled_at,
          media_ref, embedding, embed_model, embed_dim)
        VALUES (@id, @bot, @type, @subject, @claim, @value, @confidence, @importance,
          @derivation, 'active', @now, @validFrom, @validTo, NULL, NULL, @media, NULL, NULL, NULL)
      `).run({
        id, bot: b.botId, type: b.type, subject: normSubject(b.subject), claim: b.claim.trim(),
        value: b.value != null ? JSON.stringify(b.value) : null,
        confidence, importance, derivation: b.derivation,
        now, validFrom: b.validFrom ?? now, validTo: b.validTo ?? null, media: b.mediaRef ?? null,
      });
      if (b.lineage?.length) this.#addLineage(id, b.lineage);
      this.#log({ ts: now, botId: b.botId, beliefId: id, op: 'remember', actor,
        confBefore: null, confAfter: confidence, impBefore: null, impAfter: importance, note });
    })();
    return id;
  }

  #addLineage(beliefId: string, edges: LineageEdge[]): void {
    const stmt = this.#q(`INSERT INTO belief_lineage (belief_id, source_kind, source_id) VALUES (?, ?, ?)`);
    for (const e of edges) stmt.run(beliefId, e.sourceKind, e.sourceId);
  }

  /**
   * REVISE: supersede an active belief with a new version. ONE guarded UPDATE
   * inside the transaction — `changes === 0` means someone else revised or
   * forgot it first, and we return null rather than committing a fork (v1
   * checked status BEFORE a 10s network embed, then committed regardless:
   * two active rows claiming the same thing, or a forgotten row resurrected).
   */
  revise(
    botId: string, id: string,
    patch: { claim?: string; value?: unknown; confidence?: number; importance?: number; subject?: string;
      type?: BeliefType; derivation?: Derivation; mediaRef?: string | null; validTo?: number | null },
    actor: Actor, note = '', lineage?: LineageEdge[],
  ): string | null {
    const old = this.get(botId, id);
    if (!old || old.status !== 'active') return null;
    const now = Date.now();
    const newId = randomUUID();
    const confidence = clamp01(patch.confidence ?? old.confidence);
    const importance = clamp01(patch.importance ?? old.importance);
    const value = patch.value !== undefined ? patch.value : old.value;
    let ok = false;
    this.#db.transaction(() => {
      const r = this.#q(`
        UPDATE belief SET status='revised', valid_to=@now, embedding=NULL
         WHERE id=@id AND bot_id=@bot AND status='active'
      `).run({ now, id, bot: botId });
      if (r.changes === 0) return;                    // lost the race — commit nothing
      this.#q(`
        INSERT INTO belief (id, bot_id, type, subject, claim, value_json, confidence, importance,
          derivation, status, created_at, valid_from, valid_to, supersedes, last_recalled_at,
          media_ref, embedding, embed_model, embed_dim)
        VALUES (@id, @bot, @type, @subject, @claim, @value, @confidence, @importance,
          @derivation, 'active', @now, @now, @validTo, @supersedes, NULL, @media, NULL, NULL, NULL)
      `).run({
        id: newId, bot: botId, type: patch.type ?? old.type, validTo: patch.validTo !== undefined ? patch.validTo : old.validTo,
        subject: normSubject(patch.subject ?? old.subject),
        claim: (patch.claim ?? old.claim).trim(),
        value: value != null ? JSON.stringify(value) : null,
        confidence, importance, derivation: patch.derivation ?? old.derivation,
        now, supersedes: id,
        media: patch.mediaRef !== undefined ? patch.mediaRef : old.mediaRef,
      });
      if (lineage?.length) this.#addLineage(newId, lineage);
      this.#log({ ts: now, botId, beliefId: newId, op: 'revise', actor,
        confBefore: old.confidence, confAfter: confidence,
        impBefore: old.importance, impAfter: importance,
        note: note || (patch.claim && patch.claim !== old.claim ? `was: ${old.claim}` : '') });
      ok = true;
    })();
    return ok ? newId : null;
  }

  /**
   * REINFORCE: same belief, more evidence. In-place, no new version, no embed —
   * confidence only ever rises, importance creeps up (repetition signals
   * mattering), and `valid_from` is untouched so re-observation can't shove a
   * belief to the top of every recency window (v1's dedup-revise did exactly
   * that, AND could lower a told fact's confidence).
   */
  reinforce(botId: string, id: string, opts: { confidence?: number; importanceStep?: number }, actor: Actor, note = ''): boolean {
    const old = this.get(botId, id);
    if (!old || old.status !== 'active') return false;
    const confidence = Math.max(old.confidence, clamp01(opts.confidence ?? 0));
    const importance = clamp01(old.importance + (opts.importanceStep ?? 0.05));
    const now = Date.now();
    this.#db.transaction(() => {
      this.#q(`UPDATE belief SET confidence=@confidence, importance=@importance
                WHERE id=@id AND bot_id=@bot AND status='active'`)
        .run({ confidence, importance, id, bot: botId });
      this.#log({ ts: now, botId, beliefId: id, op: 'reinforce', actor,
        confBefore: old.confidence, confAfter: confidence,
        impBefore: old.importance, impAfter: importance, note });
    })();
    return true;
  }

  /** FORGET: out of every read path immediately; the row stays for history
   *  until the purge floor (§4.9). Embedding dropped here — a non-active row is
   *  never scored, and the blob is ~95% of its bytes. */
  forget(botId: string, id: string, actor: Actor, note = ''): boolean {
    const old = this.get(botId, id);
    if (!old || old.status === 'forgotten') return false;
    const now = Date.now();
    let ok = false;
    this.#db.transaction(() => {
      const r = this.#q(`
        UPDATE belief SET status='forgotten', valid_to=COALESCE(valid_to, @now), embedding=NULL
         WHERE id=@id AND bot_id=@bot AND status != 'forgotten'
      `).run({ now, id, bot: botId });
      if (r.changes === 0) return;
      this.#log({ ts: now, botId, beliefId: id, op: 'forget', actor,
        confBefore: old.confidence, confAfter: old.confidence,
        impBefore: old.importance, impAfter: old.importance, note });
      ok = true;
    })();
    return ok;
  }

  /**
   * Update an ERRAND in place — claim, schedule and expiry together.
   *
   * The deliberate exception to "claims are versioned". A belief's past wordings
   * matter, so revising one supersedes it; a to-do's do not. More importantly,
   * its occurrence rows hang off the id, so superseding an errand would orphan
   * the very history that makes a recurring one useful ("you did this three
   * times, last on Tuesday"). Moving the time should not cost that.
   */
  updateErrand(botId: string, id: string, patch: { claim?: string; value?: unknown; validTo?: number | null }): boolean {
    const old = this.get(botId, id);
    if (!old || old.status !== 'active') return false;
    const now = Date.now();
    this.#db.transaction(() => {
      this.#q(`UPDATE belief SET claim=@claim, value_json=@value, valid_to=@validTo, embedding=NULL
                WHERE id=@id AND bot_id=@bot AND status='active'`).run({
        claim: (patch.claim ?? old.claim).trim(),
        value: patch.value !== undefined
          ? (patch.value != null ? JSON.stringify(patch.value) : null)
          : (old.value != null ? JSON.stringify(old.value) : null),
        validTo: patch.validTo !== undefined ? patch.validTo : old.validTo,
        id, bot: botId,
      });
      this.#log({ ts: now, botId, beliefId: id, op: 'revise', actor: 'errand',
        confBefore: old.confidence, confAfter: old.confidence,
        impBefore: old.importance, impAfter: old.importance,
        note: patch.claim && patch.claim !== old.claim ? `reworded (was: ${old.claim})` : 'rescheduled' });
    })();
    return true;
  }

  /** Replace a belief's structured payload in place — errand schedules and
   *  confirm marks (errands.ts), never the claim itself, so this needs no new
   *  version and no op-log churn. */
  setValue(botId: string, id: string, value: unknown): boolean {
    const r = this.#q(`UPDATE belief SET value_json=@value WHERE id=@id AND bot_id=@bot AND status='active'`)
      .run({ value: value != null ? JSON.stringify(value) : null, id, bot: botId });
    return r.changes > 0;
  }

  /**
   * Errands whose window has opened, soonest first (errands.ts). The schedule
   * lives in value_json, so this reads it with sqlite's own json_extract rather
   * than materializing every belief to check a timestamp.
   */
  dueErrands(botId: string, now: number): Belief[] {
    const rows = this.#q(`
      SELECT id, bot_id, type, subject, claim, value_json, confidence, importance, derivation,
             status, created_at, valid_from, valid_to, supersedes, last_recalled_at, media_ref,
             embed_model, embed_dim
        FROM belief
       WHERE bot_id=@bot AND status='active'
         AND json_extract(value_json, '$.kind') IN ('errand', 'reminder')
         AND json_extract(value_json, '$.dueAt') <= @now
       ORDER BY json_extract(value_json, '$.dueAt') ASC
    `).all({ bot: botId, now }) as Array<Record<string, unknown>>;
    return rows.map(toBelief);
  }

  /**
   * Retire beliefs whose validity has run out — the column has always existed
   * and nothing ever acted on it. Errands are the first real user: a reminder
   * nobody was around to hear should stop being live, not nag next month.
   */
  expire(botId: string, now: number, actor: Actor = 'maintenance'): number {
    const doomed = this.#q(
      `SELECT id FROM belief WHERE bot_id=? AND status='active' AND valid_to IS NOT NULL AND valid_to < ?`)
      .all(botId, now) as Array<{ id: string }>;
    let n = 0;
    for (const d of doomed) if (this.forget(botId, d.id, actor, 'expired')) n++;
    return n;
  }

  /** Attach/replace a belief's evidence image (§3.5) without a new version. */
  setMediaRef(botId: string, id: string, mediaRef: string | null): boolean {
    const r = this.#q(`UPDATE belief SET media_ref=@media WHERE id=@id AND bot_id=@bot`)
      .run({ media: mediaRef, id, bot: botId });
    return r.changes > 0;
  }

  /** Stamp a backfilled vector + the model that produced it (§4.7). Silent no-op
   *  if the belief left `active` while the embed was in flight. */
  applyEmbedding(botId: string, id: string, vector: Float32Array, model: string): boolean {
    const r = this.#q(`
      UPDATE belief SET embedding=@blob, embed_model=@model, embed_dim=@dim
       WHERE id=@id AND bot_id=@bot AND status='active'
    `).run({ blob: f32ToBlob(vector), model, dim: vector.length, id, bot: botId });
    return r.changes > 0;
  }

  // ─────────────────────────────── reads ─────────────────────────────────

  /** One belief by id, any status. Bot-scoped: another bot's id is a miss. */
  get(botId: string, id: string): Belief | undefined {
    const r = this.#q(`SELECT * FROM belief WHERE id=? AND bot_id=?`).get(id, botId) as Record<string, unknown> | undefined;
    return r ? toBelief(r) : undefined;
  }

  /**
   * Resolve a model-supplied handle (§3.3) to a live id, or undefined.
   * Handles the ways a handle actually arrives: bracketed (`[ab12cd34]` is what
   * the model SEES), any case, a full uuid, or an 8-char prefix. Prefixes match
   * over ALL statuses and then follow the chain FORWARD to the active head, so
   * "forget that" still works on a row that was revised in between — and merges
   * are covered by the `belief:<id>` lineage edge, since `supersedes` is
   * single-parent and a merge folds N rows.
   */
  resolveId(botId: string, handle: string): string | undefined {
    const raw = (handle ?? '').trim().replace(/^\[|\]$/g, '').trim().toLowerCase();
    if (!raw) return undefined;
    const hit = raw.length >= 32
      ? this.get(botId, raw)
      : (() => {
        const rows = this.#q(`SELECT * FROM belief WHERE bot_id=? AND id LIKE ? || '%' LIMIT 3`)
          .all(botId, raw) as Array<Record<string, unknown>>;
        if (rows.length > 1) {
          throw new Error(`"${raw}" matches ${rows.length} memories — use the full id`);
        }
        return rows[0] ? toBelief(rows[0]) : undefined;
      })();
    if (!hit) return undefined;
    return hit.status === 'active' ? hit.id : this.#activeHeir(botId, hit.id) ?? hit.id;
  }

  /** Walk a revision/merge chain forward to the active belief that replaced
   *  `id` (bounded — a cycle or a long chain stops at 10 hops). */
  #activeHeir(botId: string, id: string): string | undefined {
    let cur = id;
    for (let hop = 0; hop < 10; hop++) {
      const next = this.#q(`
        SELECT b.id AS id, b.status AS status FROM belief b
         WHERE b.bot_id=@bot AND (b.supersedes=@cur
            OR b.id IN (SELECT belief_id FROM belief_lineage WHERE source_kind='belief' AND source_id=@cur))
         ORDER BY b.valid_from DESC LIMIT 1
      `).get({ bot: botId, cur }) as { id: string; status: string } | undefined;
      if (!next) return undefined;
      if (next.status === 'active') return next.id;
      cur = next.id;
    }
    return undefined;
  }

  /** Record that a recurring belief was acted on — one child row per instance. */
  addOccurrence(botId: string, beliefId: string, outcome: string, note = '', at = Date.now()): boolean {
    if (!this.get(botId, beliefId)) return false;         // bot-scoped like everything else
    this.#q(`INSERT INTO belief_occurrence (belief_id, at, outcome, note) VALUES (?, ?, ?, ?)`)
      .run(beliefId, at, outcome, note);
    return true;
  }

  /** Its worked instances, newest first, plus how many there have been. */
  occurrences(botId: string, beliefId: string, limit = 20): { total: number; recent: Array<{ at: number; outcome: string; note: string }> } {
    if (!this.get(botId, beliefId)) return { total: 0, recent: [] };
    const total = (this.#q(`SELECT COUNT(*) AS n FROM belief_occurrence WHERE belief_id=?`)
      .get(beliefId) as { n: number }).n;
    const recent = this.#q(`SELECT at, outcome, note FROM belief_occurrence WHERE belief_id=? ORDER BY at DESC LIMIT ?`)
      .all(beliefId, limit) as Array<{ at: number; outcome: string; note: string }>;
    return { total, recent };
  }

  /**
   * CLEAR a belief outright — the row, its occurrences, its lineage and its op
   * history. Forgetting is the soft, auditable default everywhere else, but a
   * cancelled errand is not history worth keeping: "stop reminding me" should
   * leave nothing behind that can surface again.
   */
  clear(botId: string, id: string): boolean {
    if (!this.get(botId, id)) return false;
    this.#db.transaction(() => {
      this.#q(`DELETE FROM belief_occurrence WHERE belief_id=?`).run(id);
      this.#q(`DELETE FROM belief_lineage WHERE belief_id=?`).run(id);
      this.#q(`DELETE FROM belief_op WHERE belief_id=?`).run(id);
      this.#q(`DELETE FROM belief WHERE id=? AND bot_id=?`).run(id, botId);
    })();
    return true;
  }

  /** A belief's stored vector, for the console's inspector. Kept off the normal
   *  read paths because it is ~1.5KB of float per row nobody scores. */
  vectorOf(botId: string, id: string): Float32Array | null {
    const r = this.#q(`SELECT embedding FROM belief WHERE id=? AND bot_id=?`)
      .get(id, botId) as { embedding: Buffer | null } | undefined;
    return r ? blobToF32(r.embedding) : null;
  }

  /** A belief's lineage edges (what it was derived from). */
  lineage(id: string): LineageEdge[] {
    const rows = this.#q(`SELECT source_kind, source_id FROM belief_lineage WHERE belief_id=?`)
      .all(id) as Array<{ source_kind: string; source_id: string }>;
    return rows.map((r) => ({ sourceKind: r.source_kind, sourceId: r.source_id }));
  }

  /** ALL active beliefs for a bot WITH their vectors — the ranker's candidate
   *  set (ranker.ts scores; this file never ranks). */
  candidates(botId: string): BeliefWithVector[] {
    const rows = this.#q(`SELECT * FROM belief WHERE bot_id=? AND status='active'`)
      .all(botId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ...toBelief(r), vector: blobToF32(r.embedding as Buffer | null) }));
  }

  /** Structured listing (console + list_recent), newest first. LIMIT is pushed
   *  into SQL and the embedding column is left behind (v1 materialized every
   *  blob and JSON-parsed every row to return 20). */
  list(f: ListFilter): Belief[] {
    const where = ['bot_id = @bot'];
    const params: Record<string, unknown> = { bot: f.botId, limit: Math.max(1, f.limit ?? 50) };
    if (!f.includeInactive) where.push(`status = 'active'`);
    if (f.type) { where.push('type = @type'); params.type = f.type; }
    if (f.subject) { where.push('subject = @subject'); params.subject = normSubject(f.subject); }
    const rows = this.#q(`
      SELECT id, bot_id, type, subject, claim, value_json, confidence, importance, derivation,
             status, created_at, valid_from, valid_to, supersedes, last_recalled_at, media_ref,
             embed_model, embed_dim
        FROM belief WHERE ${where.join(' AND ')}
       ORDER BY valid_from DESC, rowid DESC LIMIT @limit
    `).all(params) as Array<Record<string, unknown>>;
    return rows.map(toBelief);
  }

  /** Active beliefs about the same subject — the dedup candidate set (§4.4). */
  bySubject(botId: string, subject: string): Belief[] {
    const rows = this.#q(`
      SELECT id, bot_id, type, subject, claim, value_json, confidence, importance, derivation,
             status, created_at, valid_from, valid_to, supersedes, last_recalled_at, media_ref,
             embed_model, embed_dim
        FROM belief WHERE bot_id=? AND subject=? AND status='active'
    `).all(botId, normSubject(subject)) as Array<Record<string, unknown>>;
    return rows.map(toBelief);
  }

  /** Distinct subjects this bot holds active beliefs about. */
  subjects(botId: string): string[] {
    const rows = this.#q(
      `SELECT DISTINCT subject FROM belief WHERE bot_id=? AND status='active' AND subject != '' ORDER BY subject`)
      .all(botId) as Array<{ subject: string }>;
    return rows.map((r) => r.subject);
  }

  /** Bots with any belief (drives the maintenance loop). */
  bots(): string[] {
    const rows = this.#q(`SELECT DISTINCT bot_id FROM belief ORDER BY bot_id`).all() as Array<{ bot_id: string }>;
    return rows.map((r) => r.bot_id);
  }

  count(botId: string): number {
    const r = this.#q(`SELECT COUNT(*) AS n FROM belief WHERE bot_id=? AND status='active'`)
      .get(botId) as { n: number };
    return r.n;
  }

  /** Mark that a read path actually showed these beliefs to the model. */
  touchRecalled(botId: string, ids: string[]): void {
    if (!ids.length) return;
    const stmt = this.#q(`UPDATE belief SET last_recalled_at=? WHERE id=? AND bot_id=?`);
    const now = Date.now();
    this.#db.transaction(() => { for (const id of ids) stmt.run(now, id, botId); })();
  }

  // ──────────────────────────────── op log ───────────────────────────────

  #log(op: BeliefOp): void {
    this.#q(`
      INSERT INTO belief_op (ts, bot_id, belief_id, op, actor, conf_before, conf_after, imp_before, imp_after, note)
      VALUES (@ts, @botId, @beliefId, @op, @actor, @confBefore, @confAfter, @impBefore, @impAfter, @note)
    `).run(op);
  }

  /** Record an op the store didn't perform itself (a REJECTED admission, a
   *  media attach, a migration note) — the console's log is the whole story of
   *  the store or it isn't worth having. */
  logExternal(op: Omit<BeliefOp, 'ts'> & { ts?: number }): void {
    this.#log({ ts: op.ts ?? Date.now(), ...op } as BeliefOp);
  }

  /** Recent ops, newest first — the console's ops stream (§5.5). */
  ops(botId: string, opts: { limit?: number; beliefId?: string; op?: OpKind; actor?: string } = {}): BeliefOp[] {
    const where = ['bot_id = @bot'];
    const params: Record<string, unknown> = { bot: botId, limit: Math.max(1, Math.min(500, opts.limit ?? 100)) };
    if (opts.beliefId) { where.push('belief_id = @bid'); params.bid = opts.beliefId; }
    if (opts.op) { where.push('op = @op'); params.op = opts.op; }
    if (opts.actor) { where.push('actor = @actor'); params.actor = opts.actor; }
    const rows = this.#q(`SELECT * FROM belief_op WHERE ${where.join(' AND ')}
                           ORDER BY ts DESC, rowid DESC LIMIT @limit`)
      .all(params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ts: r.ts as number, botId: r.bot_id as string, beliefId: r.belief_id as string,
      op: r.op as OpKind, actor: r.actor as string,
      confBefore: (r.conf_before as number | null) ?? null, confAfter: (r.conf_after as number | null) ?? null,
      impBefore: (r.imp_before as number | null) ?? null, impAfter: (r.imp_after as number | null) ?? null,
      note: (r.note as string) ?? '',
    }));
  }

  // ────────────────────────── maintenance queries ────────────────────────

  /** Active beliefs needing an embedding: never embedded, or embedded by a
   *  different model (§4.7 — a model swap re-embeds instead of silently
   *  scoring every old row 0). Oldest first, budget-capped by the caller. */
  needsEmbedding(botId: string, currentModel: string, limit: number): Belief[] {
    const rows = this.#q(`
      SELECT id, bot_id, type, subject, claim, value_json, confidence, importance, derivation,
             status, created_at, valid_from, valid_to, supersedes, last_recalled_at, media_ref,
             embed_model, embed_dim
        FROM belief
       WHERE bot_id=@bot AND status='active' AND (embedding IS NULL OR embed_model IS NOT @model)
       ORDER BY valid_from ASC LIMIT @limit
    `).all({ bot: botId, model: currentModel, limit }) as Array<Record<string, unknown>>;
    return rows.map(toBelief);
  }

  /** How many active beliefs are semantically searchable under `model`. */
  embedCoverage(botId: string, model: string): { embedded: number; total: number } {
    const r = this.#q(`
      SELECT COUNT(*) AS total,
             SUM(CASE WHEN embedding IS NOT NULL AND embed_model IS @model THEN 1 ELSE 0 END) AS embedded
        FROM belief WHERE bot_id=@bot AND status='active'
    `).get({ bot: botId, model }) as { total: number; embedded: number | null };
    return { embedded: r.embedded ?? 0, total: r.total };
  }

  /**
   * PURGE (§4.9): hard-delete non-active beliefs past the floor, EXCEPT one-hop
   * history (a row a live belief still points at via `supersedes`, which the
   * console chain and inspect_memory show). Returns the purged rows' media
   * basenames so the caller can delete the files it owns.
   */
  purge(botId: string, now = Date.now(), maxAgeMs = PURGE_AFTER_MS): { purged: number; media: string[] } {
    const cutoff = now - maxAgeMs;
    const doomed = this.#q(`
      SELECT id, media_ref FROM belief
       WHERE bot_id=@bot AND status != 'active' AND COALESCE(valid_to, valid_from) < @cutoff
         AND id NOT IN (SELECT supersedes FROM belief WHERE bot_id=@bot AND supersedes IS NOT NULL AND status='active')
    `).all({ bot: botId, cutoff }) as Array<{ id: string; media_ref: string | null }>;
    if (!doomed.length) return { purged: 0, media: [] };
    const del = this.#q(`DELETE FROM belief WHERE id=?`);
    const delLin = this.#q(`DELETE FROM belief_lineage WHERE belief_id=?`);
    const delOps = this.#q(`DELETE FROM belief_op WHERE belief_id=?`);
    const delOcc = this.#q(`DELETE FROM belief_occurrence WHERE belief_id=?`);
    this.#db.transaction(() => {
      for (const d of doomed) { del.run(d.id); delLin.run(d.id); delOps.run(d.id); delOcc.run(d.id); }
    })();
    return { purged: doomed.length, media: doomed.map((d) => d.media_ref).filter((m): m is string => !!m) };
  }

  /** Trim the op log (§3.4): drop rows older than 30d, always keeping the
   *  newest OP_KEEP_MIN for the bot. */
  trimOps(botId: string, now = Date.now()): number {
    const r = this.#q(`
      DELETE FROM belief_op
       WHERE bot_id=@bot AND ts < @cutoff
         AND rowid NOT IN (SELECT rowid FROM belief_op WHERE bot_id=@bot ORDER BY ts DESC LIMIT @keep)
    `).run({ bot: botId, cutoff: now - OP_MAX_AGE_MS, keep: OP_KEEP_MIN });
    return r.changes;
  }

  /** Integrity counters (§4.10 step 4) — COUNTED AND REPORTED, never silently
   *  "fixed": a silent repair hides the bug that caused the inconsistency. */
  integrity(botId: string): { orphanLineage: number; danglingSupersedes: number; mixedEmbedModels: number } {
    // A TRUE orphan: a lineage row whose belief no longer exists at all. The
    // first version also required the belief to exist, which made it count other
    // bots' perfectly good rows and never the thing it was named for.
    const orphan = this.#q(`
      SELECT COUNT(*) AS n FROM belief_lineage l
       WHERE NOT EXISTS (SELECT 1 FROM belief b WHERE b.id = l.belief_id)`).get() as { n: number };
    const dangling = this.#q(`
      SELECT COUNT(*) AS n FROM belief b
       WHERE b.bot_id=? AND b.supersedes IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM belief p WHERE p.id = b.supersedes)`).get(botId) as { n: number };
    const models = this.#q(`
      SELECT COUNT(DISTINCT embed_model) AS n FROM belief
       WHERE bot_id=? AND status='active' AND embed_model IS NOT NULL`).get(botId) as { n: number };
    return { orphanLineage: orphan.n, danglingSupersedes: dangling.n, mixedEmbedModels: Math.max(0, models.n - 1) };
  }
}
