/**
 * Is the vision gate's threshold still right, and do the exemplars still cover
 * what people actually say?
 *
 *     npx tsx src/dev/probe-vision-intent.ts
 *
 * Prints the cosine for every phrase against the LIVE exemplar list, so the
 * threshold is moved from numbers rather than taste. This is what retired the
 * regex tier on 2026-08-10: semantic alone caught 16/19 until three exemplars
 * were added for the "describe / photo / recognise" cluster, then 19/19 with no
 * false positives.
 *
 * Add a phrasing the bot got wrong to YES or NO and re-run.
 */
import { localEmbedder } from '../modules/perception/memory/local-embedder.js';
import { cosine } from '../modules/perception/memory/belief.js';
import { VISION_SEMANTIC_THRESHOLD, EXEMPLARS } from '../modules/brain/vision-intent.js';

const YES = ['what do you see', 'describe this', 'what am I holding', 'can you see me', 'look at this',
  'what colour is my shirt', 'how do I look', 'take a picture', 'what is that in my hand',
  'who is in front of you', 'recognise this', 'what is this', 'show me what you see',
  'is anyone else in the room', 'did I leave my keys on the desk', 'how many are there',
  'is the door open', 'am I holding it the right way up', 'does this look right'];
const NO = ['move your head left', 'remind me to call mum', 'what is the capital of France',
  'tell me a joke', 'how are you feeling', 'stop', 'play some music', 'what time is it',
  'set a timer for ten minutes', 'turn to your right', 'who won the match last night',
  'tell me about the bus stop', 'call my sister', 'what did I say earlier'];

const embedder = localEmbedder();
const vectors = (await Promise.all(EXEMPLARS.map((t) => embedder.embed(t))))
  .filter((v): v is Float32Array => v != null);
const score = async (t: string): Promise<number> => {
  const v = await embedder.embed(t);
  return v ? Math.max(...vectors.map((x) => cosine(v, x))) : 0;
};

console.log(`threshold ${VISION_SEMANTIC_THRESHOLD} · ${EXEMPLARS.length} exemplars\n`);
let caught = 0, worstYes = 1;
console.log('SHOULD attach a frame:');
for (const t of YES) {
  const s = await score(t);
  if (s >= VISION_SEMANTIC_THRESHOLD) caught++; else console.log(`  ${s.toFixed(3)}  ${t}   <-- MISSED`);
  worstYes = Math.min(worstYes, s);
}
let flagged = 0, worstNo = 0;
console.log('\nshould NOT:');
for (const t of NO) {
  const s = await score(t);
  if (s >= VISION_SEMANTIC_THRESHOLD) { flagged++; console.log(`  ${s.toFixed(3)}  ${t}   <-- FALSE POSITIVE`); }
  worstNo = Math.max(worstNo, s);
}
console.log(`\n  ${caught}/${YES.length} looks caught, ${flagged}/${NO.length} false positives`);
console.log(`  margin: quietest real look ${worstYes.toFixed(3)} vs loudest non-look ${worstNo.toFixed(3)}`);
process.exit(caught === YES.length && flagged === 0 ? 0 : 1);
