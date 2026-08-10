/**
 * isStopIntent — the reflex voice-stop (WI-2 of
 * docs/findings/2026-07-13-busy-queue-black-hole.md Addendum 3).
 *
 * Deterministic, deliberately NARROW: it only fires on an utterance that is
 * PREDOMINANTLY stop words — a bare "stop", "never mind", "wait wait" said
 * while the bot is mid-reply/mid-motion. Anything with real content ("wait,
 * tell me a joke instead", "tell me about the bus stop") must NOT match: it
 * goes to the busy queue and is ANSWERED at the next settle (WI-1), which is
 * the correct fate for a redirect. A false cancel eats a real reply, so
 * precision beats recall here — when unsure, don't stop.
 *
 * Pure + unit-tested against a fixture table (stop-intent.test.ts); the
 * caller (brain index.ts, the busy branch) applies it BEFORE queueing and
 * turns a match into the tap-interrupt path (abort + open listening).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * MATCHING PHRASES TO INFER INTENT IS BANNED IN THIS CODEBASE (CLAUDE.md
 * Conventions, docs/stupid-hacks.md). This file is an EXPLICITLY SIGNED-OFF
 * exception — signed off by the repo owner, 2026-08-10 — for one reason:
 *
 *   It is a REFLEX. The person says "stop" while the bot is mid-reply, and the
 *   decision has to land inside the gap before the next sentence plays. A model
 *   call to ask "was that a stop?" costs an API round-trip on EVERY utterance —
 *   almost none of which are stops — and is too slow at the one moment it
 *   matters. It is known best-effort, and tuned for precision over recall: a
 *   missed stop costs one more sentence, a false stop eats a real reply.
 *
 * DO NOT USE THIS AS A PRECEDENT. It is signed off because of that latency
 * constraint, not because phrase-matching is acceptable when convenient.
 * Anything that can afford a model call — anything off the speak-interrupt path
 * — must use one. Read docs/stupid-hacks.md before copying this shape; the
 * usual result of this reasoning is the `isVisionIntent` entry, which is listed
 * there as wrong and slated for removal.
 * ─────────────────────────────────────────────────────────────────────────────
 */

/** Multi-word stop phrases folded to single tokens before the token scan.
 *  Order matters: longer phrases fold before their sub-phrases. */
const PHRASE_FOLDS: Array<[RegExp, string]> = [
  [/\b(?:i'?m|i am)\s+not\s+talking\s+to\s+you\b/g, 'notyou'],
  [/\bnot\s+talking\s+to\s+you\b/g, 'notyou'],
  [/\bnot\s+you\b/g, 'notyou'],
  [/\bgo\s+away\b/g, 'goaway'],
  [/\bleave\s+(?:me|us)\s+alone\b/g, 'leavealone'],
  [/\bnever mind\b/g, 'nevermind'],
  [/\bhold on\b/g, 'holdon'],
  [/\bshut up\b/g, 'shutup'],
  [/\bbe quiet\b/g, 'bequiet'],
];

/** Cores split by INTENT (Addendum 5.3): a dismissal means "leave me alone" —
 *  stand down completely; a pause means "hold on, I want to say something" —
 *  shut up and LISTEN. "wait" as a full dismissal ate real exchanges. */
const DISMISS_CORE = new Set([
  'stop', 'nevermind', 'cancel', 'enough',
  'quiet', 'bequiet', 'shutup', 'shush', 'shh',
  'notyou', 'goaway', 'leavealone', // "I'm not talking to you" etc.
]);
const PAUSE_CORE = new Set(['wait', 'holdon']);
const CORE = new Set([...DISMISS_CORE, ...PAUSE_CORE]);

/** Tokens allowed AROUND the core without changing the meaning ("okay stop",
 *  "actually never mind, stop moving", "orbit, stop it"). Anything outside
 *  CORE ∪ FILLER means the utterance carries content → not a bare stop. */
const FILLER = new Set([
  'actually', 'okay', 'ok', 'oh', 'no', 'hey', 'please', 'now', 'just',
  'it', 'that', 'this', 'right', 'um', 'uh', 'a', 'the',
  'moving', 'talking', 'there', 'orbit',
  'moment', 'second', 'sec', 'minute', // "wait a second" / "hold on a moment"
  'so', // STT renders a leading "Stop." as "So" (live 2026-07-13: "So go away.")
]);

const MAX_TOKENS = 8; // longer than this and it's a sentence, not a reflex

/** STOP DIRECTIVES (2026-07-15, the polite-pause live test): an explicit
 *  stop-the-bot command keeps its meaning even embedded in a longer sentence —
 *  "I want you to stop talking" / "can you please be quiet" queued as content
 *  and the bot kept going. Unlike the bare-reflex path these match INSIDE an
 *  utterance, so precision needs three guards (a first cut with a bare
 *  "(to|can|…) stop" pattern dismissed "is it going to stop raining today?",
 *  "I need to stop for gas", "how do I stop it?" — 11 confirmed misfires):
 *   - every pattern is second-person/imperative shaped ("want YOU to stop",
 *    "could YOU stop it") or an unambiguous verb phrase ("stop talking");
 *   - ANY negation word earlier in the utterance blocks ("I never said you
 *     should stop talking", "don't stop") — over-blocking is fine, the bare
 *     reflex tier still catches a real "no, stop!";
 *   - the whole utterance must be short-ish (MAX_DIRECTIVE_TOKENS) so a story
 *     sentence merely CONTAINING the phrase doesn't stand the bot down. */
const DISMISS_DIRECTIVES: RegExp[] = [
  /\bstop\s+(?:talking|speaking|moving|counting|singing)\b/, // verb+object, never a noun
  /\bwant\s+you\s+to\s+stop\b/,                     // "I want you to stop (talking)."
  /\byou\s+(?:can|could|should|must)\s+(?:please\s+|just\s+)?stop\b/, // "you can stop counting now"
  /\b(?:can|could|will|would)\s+you\s+(?:please\s+|just\s+)?stop\b/, // "could you just stop it"
  /\bplease\s+stop(?:\s+(?:now|it|that))?\s*$/,     // end-anchored: "…please stop now"
  /\bquit\s+(?:talking|speaking|it)\b/,
  /\bshut\s+up\b/,
  /\bbe\s+quiet\b/,
  /\bthat'?s\s+enough(?:\s+(?:thank\s+you|thanks|now))?\s*$/, // end-anchored: not "that's enough sugar…"
  /\bgo\s+away\b/,
  /\bleave\s+(?:me|us)\s+alone\b/,
  // NOT here: "not talking to you" — embedded it flips meaning ("I was not
  // talking to you about the budget" is content). The bare-reflex tier still
  // catches it said alone.
  /\bstand\s+down\b/,
];
/** Any negation ANYWHERE before the directive blocks it. Deliberately broad. */
const NEGATION_BEFORE = /\b(?:don'?t|do\s+not|not|no|never|won'?t|wouldn'?t|shouldn'?t|going|gonna)\b/;
const MAX_DIRECTIVE_TOKENS = 12;

export type StopIntent = 'none' | 'pause' | 'dismiss';

/** Trailing stop cores that, at the END of a short utterance, still mean "stop"
 *  even with leading garbage — but ONLY when we already know the user barged
 *  (duringBarge). "all the kick stop" (the bot's own TTS tail prepended to a
 *  real "stop" during a barge, live 2026-07-21) must dismiss; the same phrase
 *  said cold must NOT (it's content). Kept to the unambiguous dismissal cores —
 *  a trailing "wait" is too weak to relax on. */
const TRAILING_DISMISS = /\b(stop|quiet|enough|shush)\s*$/;
/** Cap the leading-garbage a barge trailing-stop tolerates: a whole sentence
 *  that merely ENDS in "stop" is content ("I need you to help me before we
 *  stop"), not a reflex. A barge interruption is short. */
const MAX_BARGE_TRAILING_TOKENS = 6;

/** Classify a bare stop utterance:
 *  - 'dismiss' — stand down (any dismissal core present: it wins over pause);
 *  - 'pause'   — only wait/hold-on cores: shut up and LISTEN;
 *  - 'none'    — carries content (or too long): handle normally.
 *
 *  `duringBarge` (2026-07-21, RCA barge-stop-continues): set when this final
 *  landed while a barge-hold is ACTIVE — the user has demonstrably interrupted a
 *  reply, so precision can relax. It enables ONE extra lenient tier: a short
 *  utterance ENDING in a dismissal core is a dismiss even with leading garbage
 *  (STT prepends the bot's own TTS tail during the overlap → "all the kick
 *  stop"). Off by default so the cold-classification behaviour is unchanged. */
export function classifyStopIntent(text: string, duringBarge = false): StopIntent {
  const raw = text.toLowerCase().replace(/[^a-z\s']/g, ' ').replace(/\s+/g, ' ').trim();
  if (!raw) return 'none';
  // Tier 1 — embedded stop DIRECTIVE ("I want you to stop talking").
  if (raw.split(' ').length <= MAX_DIRECTIVE_TOKENS && !NEGATION_BEFORE.test(raw)) {
    for (const re of DISMISS_DIRECTIVES) {
      if (re.test(raw)) return 'dismiss';
    }
  }
  // Tier 1.5 — BARGE trailing-stop (relaxed, only mid-barge): a SHORT utterance
  // that ENDS in a dismissal core, even with leading garbage, is a dismiss. This
  // catches the bot's own TTS tail prepended to a real "stop" during the overlap
  // ("all the kick stop"). Negation still blocks ("...don't stop"). Off cold.
  if (duringBarge
      && raw.split(' ').length <= MAX_BARGE_TRAILING_TOKENS
      && !NEGATION_BEFORE.test(raw)
      && TRAILING_DISMISS.test(raw)) {
    return 'dismiss';
  }
  // Tier 2 — the bare reflex (predominantly stop words, nothing else).
  let norm = raw;
  for (const [re, folded] of PHRASE_FOLDS) norm = norm.replace(re, folded);
  const tokens = norm.split(' ');
  if (tokens.length > MAX_TOKENS) return 'none';
  if (!tokens.every((t) => CORE.has(t) || FILLER.has(t))) return 'none';
  if (tokens.some((t) => DISMISS_CORE.has(t))) return 'dismiss';
  if (tokens.some((t) => PAUSE_CORE.has(t))) return 'pause';
  return 'none';
}

export function isStopIntent(text: string): boolean {
  return classifyStopIntent(text) !== 'none';
}
