/**
 * Steerable vision instruction — the prompt the vision-snapshot processor sends
 * qwen for each window. A built-in BASE plus a live-settable EXTRA the console
 * (and later a task) can append/modify on the running stream.
 *
 * Shared singleton so the REST endpoint (POST /api/perception/instruction) and the
 * processor read/write the same value without a bus round-trip.
 */

// PROMPT RULES, each one paid for by a live failure:
//  · Allow "nobody here" FIRST. A prompt that presupposes a person ("describe what the
//    person is doing") makes a small model invent one from a hanging strap (2026-07-05).
//  · Keep the ask SMALL. An elaborate multi-rule prompt with a fed-back previous
//    description poisoned qwen — it echoed a stale "None visible" over a visible person
//    (2026-07-09). A small model needs a small ask.
//  · Hand it the words for absence. Adding the explicit "No one visible" phrase took
//    person-present/absent accuracy from 95%→100% (qwen) and 80%→100% (gemini-flash-lite)
//    over 20 recorded windows. Asking for "BOTH the person AND the setting" instead
//    hallucinated a person in 100% of empty scenes.
//  · Forbid INVENTION, not detail — but the two engines need DIFFERENT amounts of rope.
//    The old "do not guess gender, age, or name" clause predates face recognition, so it
//    also suppressed names that were correctly SUPPLIED. Measured 2026-07-27 on 3 windows
//    with a recognised face:
//                          gemini names     qwen self-contradictions
//      with the clause       0/3              1/3
//      without it            3/3              3/3  ← "No one visible. …shows a person…"
//    So gemini gains names by dropping it and qwen falls apart without it. One shared
//    prompt cannot serve both; the clause is therefore applied PER ENGINE below.
const NAME_RULE = ' Use a person\'s name only if face recognition above supplied it; '
  + 'otherwise say "the person", and never guess gender or age.';

const BASE =
  'In one short sentence, say what is happening across these frames. Lead with any person ' +
  'and what they are doing, then the setting in a few words. If nobody is visible, say ' +
  '"No one visible" and then briefly describe the scene. Name objects as what they actually ' +
  'are; if unsure, say "an object". Describe only what is clearly visible — do not invent ' +
  'people, actions, or details.';
// SINGLE-frame variant: the window-dedup collapsed a static window to one frame (nothing
// moved), so asking "what is happening ACROSS these frames" about one still image is an odd
// ask. Same anti-hallucination rules, phrased for a single image. (2026-07-10)
const BASE_SINGLE =
  'In one short sentence, describe this single frame. Lead with any person and what they are ' +
  'doing, then the setting in a few words. If nobody is visible, say "No one visible" and then ' +
  'briefly describe the scene. Name objects as what they actually are; if unsure, say "an ' +
  'object". Describe only what is clearly visible — do not invent people, actions, or details.';
// NOTE: the examples ("typing on a laptop"…) were removed deliberately. qwen2.5-VL is
// small and ANCHORS on the first in-prompt example when a 320×240 frame is ambiguous —
// it was reading a held-up mug/cup as "typing on a laptop" (the seeded example) because
// the desk scene is its strong prior. Resolution (≥512px) is the real fix for the
// flicker (see memory: perception-hallucination-knobs); this removes the prompt's
// contribution to the wrong fallback.

import { pref, setPref } from './prefs.js';

// Durable: the steer used to live only in memory, so a prompt you tuned in the Studio
// vanished on the next restart with nothing to tell you it had.
let extra = pref('vision.extra', '');

/** The full instruction sent to the model = base + any steered extra.
 *
 *  moondream returns EMPTY on closed/imperative prompts ("tell me when he holds a
 *  cup", "is X happening?"). So we never append the steer as a command — we fold it
 *  into the open describe request as a focus hint, which keeps moondream answering
 *  while biasing its description toward what you care about. The downstream code can
 *  then match the steer terms against the prose. */
export function visionInstruction(
  mode: 'window' | 'single' = 'window',
  /** the engine that will run it — small local models need the extra naming constraint
   *  (see NAME_RULE); omit for the permissive default. */
  engine: 'gemini' | 'qwen' = 'gemini',
): string {
  const base = (mode === 'single' ? BASE_SINGLE : BASE) + (engine === 'qwen' ? NAME_RULE : '');
  if (!extra) return base;
  // Weave the steer into the describe request as an "including …" clause — tested
  // to keep moondream answering where "Pay attention to: <steer>" makes it emit
  // empty. Strip a leading "tell me / watch for / flag" so "tell me when he holds a
  // cup" reads naturally as "…, including when he holds a cup."
  const focus = extra.replace(/^(tell me( when| if)?|watch for|flag( if| when)?|notify me( if| when)?|alert me( if| when)?|let me know( if| when)?)\s+/i, '').trim();
  return `Describe this image, including ${focus}. Mention any person and their posture.`;
}

export function getVisionExtra(): string {
  return extra;
}

/** Steer the running stream: set/replace the extra instruction (empty clears). */
export function setVisionExtra(s: string): void {
  extra = (s ?? '').trim();
  setPref('vision.extra', extra);
}

export function visionBase(): string {
  return BASE;
}
