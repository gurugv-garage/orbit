/**
 * BotMemory — a task's DIRECT, bot-scoped handle on the station's durable memory.
 *
 * Memory is a sqlite file (`.data/orbit.db`) — reconstructible from the SHARED
 * code a task process already has. So a task reaches it DIRECTLY here (the same
 * `BeliefStore` class the station uses), NOT over the wire — the wire
 * (capabilities) is reserved for the station's live in-process state. See
 * tasks.md "direct vs. the wire".
 *
 * The bot is BOUND at construction (the task's verified identity, never an
 * argument), so every op is implicitly scoped to this task's own bot. In v2 the
 * store enforces that too — every method takes botId and carries it into the SQL
 * — so this class no longer needs its own defence-in-depth ownership checks.
 *
 * Recall goes through the RANKER: a `type`/`subject` argument is a hint that
 * reorders results, never a filter that can empty them.
 *
 * Heavy deps (the store, sqlite) are imported lazily on first use, so a task that
 * never touches memory pays nothing.
 */
import type { BeliefStore, BeliefType, Belief } from '../../modules/perception/memory/belief.js';

/** One recalled belief (the author-facing subset). */
export interface MemoryHit {
  id: string;
  type: string;
  subject: string;
  claim: string;
  /** how sure the bot is it's TRUE */
  confidence: number;
  /** how much it MATTERS long-term (the axis v1 didn't have) */
  importance: number;
  /** 'observed' = a person said it; 'derived' = the bot worked it out */
  derivation: string;
  createdAt: number;
}

const trim = (b: Belief): MemoryHit => ({
  id: b.id, type: b.type, subject: b.subject, claim: b.claim,
  confidence: b.confidence, importance: b.importance, derivation: b.derivation, createdAt: b.createdAt,
});

export class BotMemory {
  #store?: BeliefStore;
  /** `store` is injectable for tests (an in-memory BeliefStore); production omits
   *  it and the SAME store the station uses is opened lazily from shared code. */
  constructor(private readonly bot: string, store?: BeliefStore) { this.#store = store; }

  async #s(): Promise<BeliefStore> {
    if (!this.#store) {
      const { BeliefStore } = await import('../../modules/perception/memory/belief.js');
      const { orbitDb } = await import('../../core/db.js');
      this.#store = new BeliefStore(orbitDb());
    }
    return this.#store;
  }

  /**
   * Recall this bot's beliefs, best first. `query` ranks semantically when the
   * beliefs have been embedded (the station's maintenance tick does that in the
   * background); subject/type are hints, not filters.
   */
  async recall(f: { query?: string; subject?: string; type?: string; limit?: number } = {}): Promise<MemoryHit[]> {
    const s = await this.#s();
    const { rankBeliefs } = await import('../../modules/perception/memory/ranker.js');
    // A task has no embedder budget of its own; it ranks on the stored vectors
    // with importance/recency/provenance, which needs no network.
    const ranked = rankBeliefs(s.candidates(this.bot), null,
      { subject: f.subject, type: f.type as BeliefType | undefined }, Date.now(), f.limit ?? 20);
    return ranked.map((r) => trim(r.belief));
  }

  /** Record a NEW durable belief (told: a task acting on a person's behalf).
   *  Returns the belief id — new, reinforced, or revised. */
  async remember(m: { type?: string; claim: string; subject?: string }): Promise<string> {
    const claim = m.claim?.trim();
    if (!claim) throw new Error('remember needs a non-empty claim');
    const s = await this.#s();
    const { admitTold } = await import('../../modules/perception/memory/admission.js');
    const out = admitTold(s, { botId: this.bot, type: m.type as BeliefType | undefined, subject: m.subject, claim },
      'task');
    if (out.action === 'rejected') throw new Error(out.reason);
    return out.id;
  }

  /** CORRECT a belief (supersedes; history kept). Returns the new id, or null. */
  async revise(id: string, patch: { claim?: string; subject?: string; importance?: number }): Promise<string | null> {
    const s = await this.#s();
    const resolved = s.resolveId(this.bot, id);
    return resolved ? s.revise(this.bot, resolved, patch, 'task') : null;
  }

  /** Retire a belief from active recall (history preserved). */
  async forget(id: string): Promise<boolean> {
    const s = await this.#s();
    const resolved = s.resolveId(this.bot, id);
    return resolved ? s.forget(this.bot, resolved, 'task') : false;
  }

  /**
   * ERRANDS the bot should raise now — reminders whose (coarse) window has
   * opened, soonest first. Read directly, like everything else here: this is a
   * sqlite query, not live station state, so it needs no wire round-trip.
   */
  async due(): Promise<Array<{ id: string; claim: string; window: string; repeat: string | null;
    times: number; lastAt: number | null }>> {
    const s = await this.#s();
    const { dueReminders, reminderOf, historyOf } = await import('../../modules/perception/memory/errands.js');
    return dueReminders(s, this.bot).map((b) => {
      const r = reminderOf(b)!;
      return { id: b.id, claim: b.claim, window: r.window, repeat: r.repeat ?? null, ...historyOf(s, this.bot, b.id) };
    });
  }

  /**
   * EVERY live reminder, due or not — what the idle loop reports when it raises
   * nothing. "none due" on its own is unfalsifiable: it reads the same whether
   * there are no errands, or there is one the task cannot see. This makes the
   * quiet case say which.
   */
  async pending(): Promise<Array<{ id: string; claim: string; dueAt: number }>> {
    const s = await this.#s();
    const { activeReminders, reminderOf } = await import('../../modules/perception/memory/errands.js');
    return activeReminders(s, this.bot)
      .map((b) => ({ id: b.id, claim: b.claim, dueAt: reminderOf(b)!.dueAt }))
      .sort((a, b) => a.dueAt - b.dueAt);
  }

  /** Mark an errand delivered: a repeating one advances to its next window, a
   *  one-shot is done. */
  async delivered(id: string): Promise<'advanced' | 'retired' | 'gone'> {
    const s = await this.#s();
    const { completeReminder } = await import('../../modules/perception/memory/errands.js');
    return completeReminder(s, this.bot, id);
  }

  /**
   * A belief the bot is UNSURE of and could simply ask about — its own guess,
   * thin, settled, never asked before. Returns the most important one, or null.
   * Asking marks it, so the same belief is never raised twice.
   */
  async toConfirm(
    policy: { maxConfidence?: number; minAgeMs?: number } = {},
  ): Promise<{ id: string; claim: string; confidence: number } | null> {
    const s = await this.#s();
    const { confirmCandidates, markAsked } = await import('../../modules/perception/memory/errands.js');
    const top = confirmCandidates(s, this.bot, Date.now(), policy)[0];
    if (!top) return null;
    markAsked(s, this.bot, top.id);
    return { id: top.id, claim: top.claim, confidence: top.confidence };
  }

  /** Inspect a belief + its lineage ("why do I believe this"). */
  async inspect(id: string) {
    const s = await this.#s();
    const resolved = s.resolveId(this.bot, id);
    const b = resolved ? s.get(this.bot, resolved) : undefined;
    if (!b) return undefined;
    return { memory: trim(b), lineage: s.lineage(b.id) };
  }
}
