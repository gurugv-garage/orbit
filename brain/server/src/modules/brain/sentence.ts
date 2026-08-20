/**
 * Emits speakable sentences from streaming assistant prose **as it arrives**,
 * so the bot starts talking before the whole reply has generated (the main
 * perceived-latency win on multi-second turns).
 *
 * TS port of the bot's `StreamingReplyExtractor.kt` — its unit-test vectors
 * are ported verbatim in sentence.test.ts; they are the spec. The brain feeds
 * the cumulative assistant text on each stream delta; `push` returns any
 * newly-completed sentences (in order), and `flush` yields the trailing
 * clause at end-of-stream (the last sentence often lacks terminal
 * punctuation). `flush` must only be called on NORMAL completion — a
 * cancelled/timed-out turn must not leak its half-sentence into TTS.
 */
export class SentenceStreamer {
  #emittedChars = 0;  // how much of the cumulative text we've already spoken
  #lastText = '';     // last cumulative text seen (for flush)
  #flushed = false;   // flush() ran → no more output
  #emittedAny = false; // has ANY unit been emitted yet (first-clause fast-path)

  /**
   * Feed the cumulative prose seen so far; returns sentences completed since
   * the last call (terminal punctuation followed by whitespace). Empty until
   * the first sentence boundary is reached.
   *
   * FIRST-CLAUSE FAST-PATH: the turn's FIRST spoken unit may be emitted at a
   * CLAUSE boundary (comma/colon/dash + space) before any full sentence
   * exists. The first WAV the phone synthesizes is then a few words instead
   * of a whole sentence — on the API-28 batch TTS path, first audio lands
   * proportionally sooner (text→sound gap ≈ first-unit synthesis time,
   * measured p50 681ms / p90 8.7s on full sentences). Only the FIRST unit:
   * later sentences synthesize while earlier ones play, so they are never on
   * the critical path. Clause must be ≥ MIN_FIRST_CLAUSE chars so we don't
   * ship a lone "Oh," (a fragment that short gains nothing and reads oddly).
   */
  push(textSoFar: string): string[] {
    if (this.#flushed) return [];
    this.#lastText = textSoFar;
    const unseen = textSoFar.substring(Math.min(this.#emittedChars, textSoFar.length));
    const out: string[] = [];
    let consumed = 0;
    for (const boundary of sentenceBoundaries(unseen)) {
      const sentence = unseen.substring(consumed, boundary).trim();
      if (sentence.length > 0) out.push(sentence);
      consumed = boundary;
    }
    if (out.length === 0 && !this.#emittedAny) {
      const clauseEnd = firstClauseBoundary(unseen);
      if (clauseEnd != null) {
        const clause = unseen.substring(0, clauseEnd).trim();
        if (clause.length > 0) { out.push(clause); consumed = clauseEnd; }
      }
    }
    this.#emittedChars += consumed;
    if (out.length > 0) this.#emittedAny = true;
    return out;
  }

  /** Full cumulative text so far (for the live subtitle), or null if empty. */
  liveText(textSoFar: string): string | null {
    return textSoFar.length > 0 ? textSoFar : null;
  }

  /**
   * End of stream: return the trailing clause not yet emitted (the final
   * sentence usually has no terminal punctuation). Idempotent.
   */
  flush(): string | null {
    if (this.#flushed) return null;
    this.#flushed = true;
    const tail = this.#lastText.substring(Math.min(this.#emittedChars, this.#lastText.length)).trim();
    return tail.length > 0 ? tail : null;
  }
}

const TERMINAL = new Set(['.', '!', '?', '…']);

/** Minimum chars for the first-clause fast-path — long enough to be worth a
 *  separate synthesis, short enough to still beat the full sentence. */
const MIN_FIRST_CLAUSE = 12;
const CLAUSE_MARKS = new Set([',', ':', ';', '—', '–']);

/** End offset (exclusive, incl. the mark) of the first CLAUSE ≥ MIN_FIRST_CLAUSE
 *  chars — a clause mark followed by whitespace — or null. Em-dash/colon/comma
 *  keep near-natural prosody when spoken as their own unit; a period-less run
 *  has no boundary and waits for the sentence (or flush) as before. */
function firstClauseBoundary(text: string): number | null {
  for (let i = MIN_FIRST_CLAUSE; i < text.length - 1; i++) {
    if (CLAUSE_MARKS.has(text[i]!) && /\s/.test(text[i + 1]!)) return i + 1;
  }
  return null;
}

/**
 * End offsets (exclusive) of complete sentences in `text`. A boundary is a
 * run of terminal punctuation (. ! ? …) followed by whitespace — the
 * trailing-whitespace requirement avoids splitting an abbreviation or a
 * mid-stream token that just happens to end the buffer.
 */
function sentenceBoundaries(text: string): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < text.length) {
    if (TERMINAL.has(text[i]!)) {
      let j = i;
      while (j < text.length && TERMINAL.has(text[j]!)) j++;
      if (j < text.length && /\s/.test(text[j]!)) {
        out.push(j);
        i = j;
        continue;
      }
    }
    i++;
  }
  return out;
}
