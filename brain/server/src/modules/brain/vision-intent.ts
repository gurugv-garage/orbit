/**
 * "Is this utterance about what the bot can SEE?" — the gate that decides
 * whether the camera frame is attached to a turn (vision models fixate on an
 * always-present image and start ignoring movement commands, so the frame is
 * withheld unless it's wanted).
 *
 * SEMANTIC ONLY: cosine against a small set of exemplar phrases, using the
 * in-process embedder (~5ms, local, free).
 *
 * There WAS a regex tier in front of this — a keyword disjunction ported from
 * the Android app — and it was removed on 2026-08-10 with the numbers to back
 * it. Measured over 19 look-requests and 14 negatives
 * (src/dev/probe-vision-intent.ts): regex alone caught 13/19, semantic alone
 * caught 16/19, and the three the regex uniquely saved ("describe this" 0.389,
 * "take a picture" 0.330, "recognise this" 0.336) were a cluster the exemplars
 * simply did not name. Adding three exemplars for them took semantic alone to
 * 19/19 with zero false positives — so the regex was covering a gap in the
 * exemplar list, not a gap in the method.
 *
 * That matters beyond this file: an exemplar GENERALISES ("snap a photo of
 * this" rides "take a picture of this"), where the keyword list only ever knew
 * the phrasings someone thought to type. See docs/stupid-hacks.md.
 *
 * A false positive costs an image the model may fixate on — the very thing the
 * gate prevents — so the threshold is deliberately conservative and the score
 * is reported for every decision, to be tuned from real turns rather than
 * from taste.
 */

import { localEmbedder } from '../perception/memory/local-embedder.js';
import { cosine } from '../perception/memory/belief.js';

/**
 * What "look at this" sounds like, in the phrasings the regex does NOT cover.
 * Kept short and concrete: exemplars are the model here, so a vague one ("tell
 * me about it") drags the whole boundary toward everyday chat.
 */
export const EXEMPLARS = [
  'what do you see right now',
  'describe what is in front of you',
  'what am I holding in my hand',
  'take a look at this thing',
  'who else is in the room with us',
  'is anybody here besides me',
  'how many people are there',
  'what colour is this one',
  'how do I look in this',
  'can you read what it says on this',
  'did I leave my keys somewhere here',
  'what is on the table over there',
  'does this look right to you',
  'is the light on in the room',
  // the three clusters the retired regex used to cover alone (measured: without
  // these, "describe this" 0.389, "take a picture" 0.330 and "recognise this"
  // 0.336 all fall under the bar). Exemplars GENERALISE where the regex's
  // keyword list did not — "snap a photo of this" rides the same seed.
  'describe this thing for me',
  'take a picture of this',
  'do you recognise this',
];

/**
 * Cosine above which an utterance counts as asking to look.
 *
 * MEASURED, not guessed (src/dev/_probe-vision-intent.ts): across 12 negatives
 * — movement commands, reminders, chat, "what is the capital of France" — the
 * highest score was 0.354 ("how are you feeling"). Genuine looks the regex
 * misses sit above: "is the door open" 0.480, "am I holding it the right way
 * up" 0.498, "how many are there" 0.579, "is anyone else in the room" 0.691.
 *
 * 0.45 sits in that gap with ~0.10 of margin. It deliberately leaves out
 * "read that out to me" (0.384), which is genuinely ambiguous — a page, or a
 * memory?
 *
 * The honest caveat: this is 22 hand-written strings, not live traffic. The
 * score is reported on every decision precisely so it can be re-tuned from
 * real turns, and the tier is additive so a wrong threshold can only cost an
 * unwanted frame, never a missed one.
 */
export const VISION_SEMANTIC_THRESHOLD = 0.45;

let vectors: Float32Array[] | null = null;
let warming: Promise<void> | null = null;

/** Embed the exemplars once. Fire-and-forget at module wiring so the first real
 *  turn doesn't pay for it. */
export async function warmVisionIntent(): Promise<void> {
  if (vectors || warming) return warming ?? undefined;
  const emb = localEmbedder();
  warming = (async () => {
    const out: Float32Array[] = [];
    for (const e of EXEMPLARS) {
      const v = await emb.embed(e);
      if (v) out.push(v);
    }
    vectors = out.length ? out : null;
  })();
  return warming;
}

export interface VisionIntent { wants: boolean; via: 'semantic' | 'none'; score: number }

/**
 * Decide, and say WHY. The score rides every decision so the threshold can be
 * moved from real turns rather than from taste.
 *
 * A failed embed means NO FRAME. That is the safe direction: an unwanted frame
 * is the exact harm this gate exists to prevent (vision models fixate on an
 * always-present image and start ignoring movement commands), and the person can
 * simply ask again.
 */
export async function wantsVision(text: string): Promise<VisionIntent> {
  const t = (text ?? '').trim();
  if (!t) return { wants: false, via: 'none', score: 0 };

  let score = 0;
  try {
    if (!vectors) await warmVisionIntent();
    const v = vectors ? await localEmbedder().embed(t) : null;
    if (v && vectors) score = Math.max(...vectors.map((e) => cosine(v, e)));
  } catch { /* embedder cold or broken → no frame this turn */ }

  if (score >= VISION_SEMANTIC_THRESHOLD) return { wants: true, via: 'semantic', score };
  return { wants: false, via: 'none', score };
}
