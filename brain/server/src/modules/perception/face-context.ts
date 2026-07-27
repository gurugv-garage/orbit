/**
 * face-context — turn the frames of a vision window into ONE terse line naming who is
 * in them, to prepend to the VLM prompt.
 *
 * Why: vision describes WHAT and identity owns WHO, fused later by the summarizer. That
 * leaves the describer blind to identity at the moment it writes the sentence, so it can
 * only ever say "the person". Handing it the names up front lets it say "guru is walking
 * up the stairs" in one pass — no second model call, and it works on BOTH engines (qwen's
 * sidecar has no tool-calling, so a tool-based design would have been gemini-only).
 *
 * Two rules this module exists to enforce:
 *
 *  1. NEVER run ahead of the gates. detectFaces() is called only after the change/embed
 *     gates have already decided a window is worth interpreting. face-api detection is
 *     ~50-100ms per frame — cheap next to a VLM call, but not free, and running it on
 *     every probe would undo the ~98% suppression the gates buy.
 *  2. Stay TERSE. The prompt is deliberately spare because this pipeline has a documented
 *     history of over-instruction causing hallucination (vision-instruction.ts). So: names
 *     and rough position, nothing else. No emotion (it has its own stream and is noisy at
 *     this resolution), no landmarks, no confidence prose.
 */

import type { Gallery } from './face/gallery.js';
import { describeAllFaces } from './face/recognizer.js';
import { MATCH_THRESHOLD } from './face/gallery.js';

/** Coarse horizontal position — enough to disambiguate two people, no false precision. */
function side(cx: number): string {
  if (cx < 0.34) return 'left';
  if (cx > 0.66) return 'right';
  return 'centre';
}

/** One face as the prompt should see it. */
interface FaceRef {
  /** enrolled name, or undefined when no gallery entry is close enough. */
  name?: string;
  side: string;
  /** distance to the NEAREST gallery entry — only carried for unknowns, so a
   *  "who was that?" question is answerable from the record without a re-run. */
  nearest?: { name: string; distance: number };
}

export interface FaceContext {
  /** the line to prepend to the prompt, '' when no faces were found in any frame. */
  line: string;
  /** per-frame detail, kept on the snapshot payload for the Studio/leak-hunting. */
  frames: { frame: number; faces: FaceRef[] }[];
  /** total faces detected across the window (0 → line is empty). */
  count: number;
}

const EMPTY: FaceContext = { line: '', frames: [], count: 0 };

/**
 * Detect + name the faces in `frames` (base64 JPEGs, in window order).
 *
 * Returns EMPTY on any failure — face context is an ENRICHMENT, never a precondition:
 * if face-api is unavailable the window must still be described, just without names.
 */
export async function detectFaces(
  frames: string[], gallery: Gallery,
): Promise<FaceContext> {
  if (!frames.length) return EMPTY;
  const out: FaceContext['frames'] = [];
  let count = 0;
  for (const [i, b64] of frames.entries()) {
    let faces;
    try {
      faces = await describeAllFaces(Buffer.from(b64, 'base64'));
    } catch { continue; }          // a bad frame must not sink the whole window
    if (!faces.length) continue;
    const refs: FaceRef[] = faces.map((f) => {
      const m = gallery.match(f.descriptor);
      if (m) return { name: m.name, side: side(f.cx) };
      // Unknown: report the nearest entry + distance so the record explains ITSELF —
      // "unrecognised, nearest guru 0.71" is debuggable; a bare "unknown" is not.
      const near = gallery.match(f.descriptor, 2);   // 2 = effectively unbounded
      return {
        side: side(f.cx),
        ...(near ? { nearest: { name: near.name, distance: Number(near.distance.toFixed(3)) } } : {}),
      };
    });
    count += refs.length;
    out.push({ frame: i + 1, faces: refs });
  }
  if (!count) return EMPTY;
  return { line: renderLine(out), frames: out, count };
}

/**
 * Render the frames into one short line. Per-frame attribution matters because a window
 * is several images and "guru is here" would otherwise be ambiguous about WHICH one.
 * Frames with no faces are simply omitted — silence is the correct signal for "nobody".
 */
export function renderLine(frames: FaceContext['frames']): string {
  const parts = frames.map(({ frame, faces }) => {
    // Unknowns say "not <name>" rather than a raw distance: 0.71 is meaningless to the
    // model without the threshold, whereas "not guru" is directly usable — it rules a
    // person OUT, which is real information when two people are in the room. The number
    // itself still reaches the Studio via the payload, where it IS debuggable.
    const who = faces.map((f) => (f.name
      ? `${f.name} (${f.side})`
      : f.nearest
        ? `someone not recognised, and not ${f.nearest.name} (${f.side})`
        : `someone not recognised (${f.side})`)).join(', ');
    return `  frame ${frame}: ${who}`;
  });
  // One frame per line: the prompt is read by humans in the Studio's leak-hunt panel as
  // often as by the model, and a run-on sentence of five frames is unreadable there.
  // Named as face RECOGNITION and explicitly fallible, so the model treats it as evidence
  // rather than instruction — it must still describe what it actually sees.
  return ['Face recognition on these frames found:', ...parts,
    'Use these names if they match what you see; ignore them if they do not.'].join('\n');
}

export { MATCH_THRESHOLD };
