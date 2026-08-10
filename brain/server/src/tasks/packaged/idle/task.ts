/**
 * The IDLE task — everything the bot does when it is left alone, in one loop.
 *
 * The conductor makes ONE decision ("is this bot idle enough for background
 * work?", conducted.ts `idle`) and this spends that time by PRIORITY:
 *
 *   1. CONFIRM — a belief the bot is unsure of, raised as a question. Rare by
 *      construction: each belief is asked about at most once, ever.
 *   2. MOODS — the fidgets, sighs and slow looks that make it look alive.
 *      Deliberately LAST, so filler is what yields as real work appears.
 *
 * ERRANDS used to be the first slice here and are NOT any more: a thing someone
 * asked for is not idle filler, and living in this loop meant it could only be
 * raised once the bot had been quiet for five minutes and then survived to the
 * next 3–8 minute cycle. They run on their own short timer now
 * (perception/memory/errand-runner.ts); this loop kept only work that is
 * genuinely worth nothing except when there is nothing else to do.
 *
 * Named `idle`, not `idle-moods`: moods are one slice of the job now, and the
 * console shows this name to a person.
 */
import { Task, runTask, type TaskManifest } from '../../_harness/index.js';
import { BITS, thoughtPrompt, confirmPrompt, type Bit } from './bits.js';
import { inQuietHours, pickBit, type MoodCfg } from './picker.js';

export const manifest = {
  name: 'idle',
  description: 'What the bot does when left alone, by priority: raise a due ERRAND someone asked '
    + 'for, CONFIRM a belief it is unsure of, else perform a MOOD bit (bored/curious/attention/'
    + 'sleepy/flavor). Memory consolidation shares the same window. Normally started by the '
    + 'conductor (which passes its tunings); safe to run manually. Loops until stopped.',
  params: [
    // cadence: real creatures are mostly STILL — a metronomic twitch every minute reads as
    // a scanner, not a mood (2026-07-05 lived-with critique). Quiet hours stretch this 3×.
    { name: 'bitMinMs', type: 'number', required: false, default: 180_000 },      // min gap between bits (3 min)
    { name: 'bitMaxMs', type: 'number', required: false, default: 480_000 },      // max gap between bits (8 min)
    { name: 'speakMinGapMs', type: 'number', required: false, default: 3_600_000 }, // ≥1 h between spoken bits
    { name: 'speakIdleMinMs', type: 'number', required: false, default: 600_000 }, // ≥10 min after a conversation
    { name: 'quietStartHour', type: 'number', required: false, default: 22 },
    { name: 'quietEndHour', type: 'number', required: false, default: 7 },
    { name: 'attentionAfterMs', type: 'number', required: false, default: 180_000 },
    { name: 'freshEventMaxMs', type: 'number', required: false, default: 180_000 }, // reactive bits need a happening this recent
    { name: 'activateAfterMs', type: 'number', required: false, default: 300_000 }, // the conductor's idle gate (for the conversation-distance floor)
    // CONFIRM: policy for the one memory slice that is genuinely idle work.
    // (Errand policy moved with the errands themselves — the runner reads
    // quietStartHour/quietEndHour/errandAwakeMs from the same conductor config.)
    { name: 'confirmEnabled', type: 'boolean', required: false, default: true },      // ask about unsure beliefs at all
    { name: 'confirmMaxConfidence', type: 'number', required: false, default: 0.75 }, // only guesses thinner than this
    { name: 'confirmMinAgeMs', type: 'number', required: false, default: 1_200_000 }, // let it settle first (20 min)
    { name: 'wBored', type: 'number', required: false, default: 1 },
    { name: 'wCurious', type: 'number', required: false, default: 1 },
    { name: 'wAttention', type: 'number', required: false, default: 0.5 },
    { name: 'wSleepy', type: 'number', required: false, default: 1 },
    { name: 'wFlavor', type: 'number', required: false, default: 0.08 },
  ],
} satisfies TaskManifest;

const MOOD_PRIORITY = 35;           // > face-follow 30 (a bit briefly preempts the reflex), < brainTurn 60
const PRESENCE_GRACE_MS = 12_000;   // face flicker tolerance for the continuous-presence clock
// The shared STYLE guard for every spoken bit: brevity, no LLM tic openers, and the
// silence escape hatch (the LLM as its own quality gate — quiet beats filler). A random
// concrete ANGLE seed forces line-to-line divergence (identical prompts converge on the
// model's three modal quips by the 50th occurrence).

class IdleTask extends Task {
  async run(): Promise<void> {
    const n = (k: string, d: number) => (typeof this.params[k] === 'number' ? (this.params[k] as number) : d);
    const cfg: MoodCfg = {
      quietStartHour: n('quietStartHour', 22), quietEndHour: n('quietEndHour', 7),
      attentionAfterMs: n('attentionAfterMs', 180_000),
      speakMinGapMs: n('speakMinGapMs', 3_600_000), speakIdleMinMs: n('speakIdleMinMs', 600_000),
      freshEventMaxMs: n('freshEventMaxMs', 180_000),
      weights: {
        bored: n('wBored', 1), curious: n('wCurious', 1), attention: n('wAttention', 0.5),
        sleepy: n('wSleepy', 1), flavor: n('wFlavor', 0.08),
      },
    };
    // floor the gap so a degenerate tuning (bitMinMs 0) can't become a sleep(0) hot loop
    // hammering the WS + the lease — 3 s still allows fast live-testing.
    const bitMinMs = Math.max(n('bitMinMs', 180_000), 3_000);
    const bitMaxMs = Math.max(n('bitMaxMs', 480_000), bitMinMs);
    const activateAfterMs = n('activateAfterMs', 300_000);

    // The conductor starts us only after ≥activateAfterMs of conversation-idle and kills us
    // the moment a conversation starts — so "ms since conversation" is AT LEAST the idle gate
    // plus our own age (a lower bound: the true idle stretch may be longer; being conservative
    // only delays speech, never rushes it).
    const startedAt = Date.now();
    // Spoken-bit clock. Persisted via checkpoint so a same-instance resume keeps the gap; a
    // FRESH instance starts at 0 and the conversation-distance + station-side floor still guard.
    let lastSpokeAt = typeof this.state.lastSpokeAt === 'number' ? (this.state.lastSpokeAt as number) : 0;
    // continuous-presence clock (for attention bits): first-seen epoch + last-seen for grace.
    let presentSince = 0;
    let lastSeenAt = 0;
    let lastBitId: string | null = null;   // anti-tic: never the same bit twice in a row
    let attentionSpent = false;            // one attention bit per presence stretch

    while (true) {
      // sleep the jittered gap — 3× longer during quiet hours (sleep is mostly stillness).
      const gap = bitMinMs + Math.random() * (bitMaxMs - bitMinMs);
      const quietNow = inQuietHours(new Date().getHours(), cfg.quietStartHour, cfg.quietEndHour);
      await this.sleep(Math.round(quietNow ? gap * 3 : gap));

      const present = await this.facePresent();
      // boredom-on-coherence: how long since the world offered a genuine happening?
      const pulse = await this.request<{ msSinceSalient: number | null }>('perception-pulse')
        .catch(() => ({ msSinceSalient: null }));
      const now = Date.now();
      if (present) { if (presentSince === 0) presentSince = now; lastSeenAt = now; }
      else if (presentSince !== 0 && now - lastSeenAt > PRESENCE_GRACE_MS) {
        presentSince = 0;
        attentionSpent = false;            // presence lapsed → the next arrival earns a fresh offer
      }

      // Approx idle span since the last conversation — a lower bound (the conductor
      // starts us only after activateAfterMs of quiet, plus our own age). Fed to the
      // spoken-bit prompt so the model can calibrate its remark to how long it's been
      // quiet. Approximate by design; a lower bound only ever under-states the lull.
      const msSinceConversation = activateAfterMs + (now - startedAt);

      // ERRANDS are NOT handled here any more. Checking them is one sqlite read,
      // and inside this loop it inherited the idle window — five minutes of quiet
      // to start, killed the instant anyone speaks, 3–8 minutes between cycles —
      // so a due errand could sit unraised indefinitely. They now run on their own
      // short timer station-side (memory/errand-runner.ts). What is left here is
      // genuinely idle-only work: a question the bot could ask, then filler.
      const asked = await this.raiseConfirm().catch((e) => {
        console.log(`[idle] confirm check failed (ignored): ${String(e).slice(0, 90)}`);
        return false;
      });
      if (asked) continue;

      const pick = pickBit({
        hourLocal: new Date().getHours(),
        facesPresent: presentSince !== 0,
        msPresentContinuous: presentSince === 0 ? 0 : now - presentSince,
        msSinceConversation,
        msSinceLastSpoke: lastSpokeAt === 0 ? Number.MAX_SAFE_INTEGER : now - lastSpokeAt,
        msSinceSalient: pulse?.msSinceSalient ?? null,
        lastBitId, attentionSpent,
        rand: Math.random,
      }, cfg, BITS);
      if (!pick) { this.status('idle · nothing to do this cycle'); continue; }

      // Only a MOTION bit needs the body — a thought-only bit must keep speaking even when
      // the servo is offline/busy (with the body down, acquire failures were silencing ALL
      // bits including pure speech — seen live 2026-07-05). A bit with motion is a SHORT
      // exclusive hold: acquire → perform → release; denied → skip, next cycle retries.
      const needsBody = !!(pick.bit.gesture || pick.bit.steps?.length);
      let heldBody = false;
      if (needsBody) {
        const got = await this.request<{ ok: boolean }>('acquireBody', { priority: MOOD_PRIORITY }).catch(() => null);
        if (!got?.ok) { this.status('body busy/offline — skipped a bit'); continue; }
        heldBody = true;
      }
      // Attribution: for a REACTIVE bit (bored.muse etc.) the recurring live question is
      // "why did it speak?" — log the fresh-event verdict so a stale-world fire is visible
      // (the 3 broken bored.muse turns in the 2026-07-12 sweep: was the reactive gate even
      // legitimately open?). salient = ms since the last salient happening; gate = which of
      // the speak-gate's three conditions were open.
      const w = pick.why;
      const salientStr = w.salientMs == null ? 'cold' : `${Math.round(w.salientMs / 1000)}s`;
      const reactiveStr = w.reactive ? ` reactive(salient=${salientStr}<=${Math.round(w.freshEventMaxMs / 1000)}s)` : '';
      const gateStr = pick.speak ? '' : ` gate[quiet=${!w.gate.notQuiet} spokeGap=${w.gate.spokeGapOk} convGap=${w.gate.convGapOk}]`;
      console.log(`[idle] slice=moods ts=${now} bit=${pick.bit.id} speak=${pick.speak} present=${present} salient=${salientStr}${reactiveStr}${gateStr}`);
      this.status(`moods · ${pick.bit.id}${pick.speak ? ' + speaking' : ''}`);
      try {
        if (needsBody) await this.perform(pick.bit);
        // SEEK payoff: the sweep was a search for people — re-check the camera. Found
        // someone → delighted surprise instead of calling out. Still nobody → fall through
        // to the speak-gated call-out.
        let foundCompany = false;
        if (pick.bit.seek) {
          foundCompany = await this.facePresent();
          if (foundCompany) {
            console.log('[idle] seek found company — delighted');
            const r = await this.request<{ ok: boolean; durationMs?: number }>('gesture', { expression: 'surprised', reason: `mood:${pick.bit.id}:seek-found` })
              .catch(() => null);
            if (r?.ok) await this.holdBodyThrough(r.durationMs ?? 3000);
          }
        }
        if (pick.speak && pick.bit.thought && !foundCompany) {
          // `via` carries the fresh-event verdict into the observability trace, so a
          // reactive bit's turn is attributable at a glance: `mood:bored.muse salient=42s`
          // (a stale-world fire — the failure we're hunting — reads as a large/cold salient).
          const via = pick.why.reactive ? `mood:${pick.bit.id} salient=${salientStr}` : `mood:${pick.bit.id}`;
          const ok = await this.request<{ ok: boolean }>('think',
            { text: thoughtPrompt(pick.bit, msSinceConversation / 60_000), coalesceKey: 'mood', via })
            .then((r) => !!r?.ok).catch(() => false);
          if (ok) { lastSpokeAt = Date.now(); this.state.lastSpokeAt = lastSpokeAt; this.checkpoint(); }
        }
      } finally {
        if (heldBody) await this.request('releaseBody').catch(() => { /* TTL frees it anyway */ });
      }
      lastBitId = pick.bit.id;
      if (pick.bit.mood === 'attention') attentionSpent = true;
      this.status(`moods · last: ${pick.bit.id}${pick.speak ? ' (spoke)' : ''}`);
    }
  }

  /** Play the bit's motion: a named gesture, or its step script — RENEWING the body lease
   *  through every wait via the shared holdBodyThrough (a step's travel can outlive the
   *  1.5 s lease TTL; without renewal the hold expires mid-step and face-follow
   *  legitimately steals the body — seen live). The gesture path holds for the EXECUTOR'S
   *  paced estimate (authored sums under-count stretched fast gestures 2×+). A genuine
   *  preempt (brain turn / console) → abandon the rest, don't fight. */
  private async perform(bit: Bit): Promise<void> {
    // Tag every body command with the BIT that chose it → the audit log shows WHICH mood
    // move left the head where it is (e.g. an abandoned mid-bit staring up).
    const reason = `mood:${bit.id}`;
    if (bit.gesture) {
      const r = await this.request<{ ok: boolean; durationMs?: number }>('gesture', { expression: bit.gesture, reason })
        .catch(() => null);
      // hold + renew until the fire-and-forget choreography actually finishes.
      if (r?.ok) await this.holdBodyThrough(r.durationMs ?? 3000);
      return;
    }
    for (const step of bit.steps ?? []) {
      await this.move([step], reason).catch(() => {});
      const done = await this.holdBodyThrough((step.duration_ms ?? 500) + (step.wait_ms ?? 0));
      if (!done) { console.log('[mood] preempted mid-bit — abandoning'); return; }
    }
  }

  /**
   * Ask about ONE belief the bot is unsure of, if there is one. Returns whether
   * it spoke, so the caller can skip the mood bit for this cycle.
   *
   * Rare by construction: each belief is asked about at most once, ever.
   */
  private async raiseConfirm(): Promise<boolean> {
    const num = (k: string, d: number) => (typeof this.params[k] === 'number' ? (this.params[k] as number) : d);
    if (this.params.confirmEnabled === false) return false;
    const unsure = await this.memory.toConfirm({
      maxConfidence: num('confirmMaxConfidence', 0.75), minAgeMs: num('confirmMinAgeMs', 1_200_000),
    });
    if (!unsure) return false;
    this.status(`confirm · asking about "${unsure.claim.slice(0, 32)}"`);
    const r = await this.request<{ ok: boolean; reason?: string }>('think', {
      text: confirmPrompt(unsure.claim, unsure.id.slice(0, 8)), coalesceKey: 'errand',
      via: `confirm:${unsure.id.slice(0, 8)}`,
    }).then((x) => ({ ok: !!x?.ok, why: x?.reason ?? 'refused' }))
      .catch((err) => ({ ok: false, why: `request failed: ${String(err).slice(0, 60)}` }));
    console.log(`[idle] slice=confirm asked "${unsure.claim.slice(0, 40)}" → ${r.ok ? 'ok' : r.why}`);
    return r.ok;
  }

  getStatus(): string { return 'idle'; }
}

runTask(IdleTask);
