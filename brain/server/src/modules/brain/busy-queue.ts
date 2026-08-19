/**
 * BusyQueue — utterances heard while the bot was mid-turn (THINKING/SPEAKING),
 * held until the lane settles, then run TOGETHER as one combined turn.
 *
 * WI-1 of docs/findings/2026-07-13-busy-queue-black-hole.md (Addendum 3). The
 * previous inline version (a per-bot batch with a single `firstAt` clock) had
 * two structural defects the RCA proved live: the drain re-entered the
 * addressed decision (whose grace check then rejected the by-now-stale batch),
 * and the batch clock reset on every bounce, so one orphaned item silently
 * killed everything queued after it. This version:
 *
 *  - keeps ONE timestamp per item (its own `endedAt`) — staleness is judged
 *    per item at drain time, never batch-wide, and never resets;
 *  - is pure state: the drain policy (who runs, who's dropped, what's traced)
 *    lives with the caller, so every cell is unit-testable without a live LLM
 *    (the thought-router.ts precedent).
 *
 * Why a pure class (not inline in the brain module): the RCA showed drops here
 * MUST be visible and testable — inline closure state is what made the old
 * black hole invisible.
 */

/** A finalized utterance as the brain hears it (mirrors onAddressedFinal's t). */
export interface HeardUtterance {
  botId: string;
  text: string;
  startedAt: number;
  endedAt: number;
  /** segmentation-minted correlation id (`<botId>:<audioStartMs>`) — threads the
   *  audio segment through the addressed trace + turn trigger + obs. */
  utteranceId?: string;
  /** wall-clock the transcript landed (vs endedAt = the endpoint decision). */
  sttFinalAt?: number;
  /** when the voice actually stopped (endedAt minus the endpoint-silence wait). */
  speechEndAt?: number;
  confTier?: string;
  avgLogprob?: number | null;
  noSpeechProb?: number | null;
  compressionRatio?: number | null;
  /** voice fingerprint (hearing-identity): best enrolled candidate + match flag. */
  voice?: { name: string; score?: number; match?: boolean };
  /** authoritative provenance — voice+face fused (who.ts): name+confidence+via. */
  who?: { name: string | null; confidence: number; via: string[] };
}

/** The mouth-stop timing trio every turn trigger must carry (health.ts
 *  mouthToTurnMs / mouthToSoundMs). One builder for ALL admit paths: a site
 *  that hand-rolls these can silently fall out of the latency percentiles
 *  (undefined fields are filtered, so the metric reads BETTER, not broken).
 *  Note audioEndAt maps from `endedAt` — the rename is exactly why this is a
 *  helper. */
export function triggerTiming(t: HeardUtterance): {
  speechEndAt?: number; audioEndAt?: number; sttFinalAt?: number;
} {
  return { speechEndAt: t.speechEndAt, audioEndAt: t.endedAt, sttFinalAt: t.sttFinalAt };
}

export class BusyQueue {
  #q = new Map<string, HeardUtterance[]>();

  /** Queue an utterance heard while the bot was busy. Order preserved. */
  add(u: HeardUtterance): void {
    const list = this.#q.get(u.botId);
    if (list) list.push(u);
    else this.#q.set(u.botId, [u]);
  }

  /** Remove + return everything queued for a bot (empty array if none). */
  take(bot: string): HeardUtterance[] {
    const list = this.#q.get(bot) ?? [];
    this.#q.delete(bot);
    return list;
  }

  /** Put items back at the FRONT (a held drain) — anything queued meanwhile
   *  stays behind them, preserving spoken order. */
  putBack(bot: string, items: HeardUtterance[]): void {
    if (items.length === 0) return;
    const newer = this.#q.get(bot) ?? [];
    this.#q.set(bot, [...items, ...newer]);
  }

  size(bot: string): number {
    return this.#q.get(bot)?.length ?? 0;
  }
}

/** Split items into those still fresh enough to run vs. per-item stale.
 *  Pure: staleness is each item's OWN age (now - endedAt) against the cap —
 *  an old ghost can never poison a fresh follow-up queued with it. */
export function splitByAge(items: HeardUtterance[], now: number, maxAgeMs: number):
  { fresh: HeardUtterance[]; stale: HeardUtterance[] } {
  const fresh: HeardUtterance[] = [];
  const stale: HeardUtterance[] = [];
  for (const u of items) (now - u.endedAt <= maxAgeMs ? fresh : stale).push(u);
  return { fresh, stale };
}
