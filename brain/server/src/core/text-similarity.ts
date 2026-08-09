/**
 * Cheap LEXICAL text similarity — one copy, no model, no network.
 *
 * This is the tier below embeddings, and it earns its place wherever the two
 * strings are renderings of the SAME utterance rather than two ways of saying
 * something: an ASR re-transcription of overlapping audio, a restated claim, a
 * repeated notification. There the difference is punctuation, filler and word
 * endings — which token overlap catches for free, in microseconds, with no
 * model to load and no async to thread through a synchronous guard.
 *
 * Reach for an embedding (memory/local-embedder.ts) when the strings may be
 * genuinely DIFFERENT WORDS for the same meaning. Reach for this when they are
 * the same words, slightly mangled.
 */

/** Content words of 3+ chars — punctuation and short filler dropped. */
export function contentTokens(s: string): Set<string> {
  return new Set(
    s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2),
  );
}

/**
 * Overlap of two token sets, measured against the SMALLER one, in [0,1]. The
 * smaller-set denominator is deliberate: "the standup moved to eleven" contains
 * "standup moved to eleven" completely, and that should read as 1.0 rather than
 * being penalised for the extra word.
 */
export function tokenOverlap(a: string, b: string): number {
  const A = contentTokens(a), B = contentTokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / Math.min(A.size, B.size);
}

/** Are these two strings the same thing said twice? */
export function nearDuplicate(a: string, b: string, threshold = 0.75): boolean {
  return tokenOverlap(a, b) >= threshold;
}
