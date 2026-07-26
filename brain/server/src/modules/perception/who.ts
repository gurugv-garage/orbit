/**
 * Provenance tagger — the ONE place that answers "by whom?" for a perception
 * item, fusing every identity signal into a single authoritative `who`.
 *
 * Today attribution is reconstructed at RENDER time in summarizer.stitch() with
 * two divergent rules (voice-match vs mouth-open) and never stamped on the
 * record. This makes it a first-class, stamped field (a sibling of the
 * `component` source tag) computed once at ingest, so every consumer —
 * grounding, memory, obs — reads the same answer.
 *
 * The contract the user asked for:
 *   • known & confident  → { name, confidence, via }         ("guru")
 *   • known but unsure   → { name, confidence(low), via }    (name + confidence)
 *   • not identifiable   → { name: null, confidence: 0 }     ("unknown")
 * Never invents a name it has no signal for — 'unknown' is honest, and the
 * agent prompt does best-effort from the STATED confidence, not a guess.
 */

/** One authoritative person-provenance tag on a perception item. */
export interface Who {
  /** the identified person, or null when unknown. */
  name: string | null;
  /** 0..1 — how sure. 0 = unknown; low = a hedged guess; high = confident. */
  confidence: number;
  /** which signals contributed (for the trace + debugging). */
  via: Array<'face' | 'voice'>;
}

/** A face-identity candidate (from the `identity` snapshot's faces[]). */
export interface FaceSignal { name: string | null; tentative?: string | null; confidence: number }
/** A voice-fingerprint label (from a speech record's `voice`). */
export interface VoiceSignal { name: string; score?: number; match?: boolean }

export const WHO_UNKNOWN: Who = { name: null, confidence: 0, via: [] };

/** The voice label's usable name, or null when it's the empty/decoy 'unknown'. */
function voiceName(v?: VoiceSignal | null): string | null {
  if (!v || !v.name || v.name === 'unknown' || v.name === 'other') return null;
  return v.name;
}
/** The face candidate's usable name (confident `name`, else `tentative` guess). */
function faceName(f?: FaceSignal | null): { name: string | null; tentative: boolean } {
  if (!f) return { name: null, tentative: false };
  if (f.name) return { name: f.name, tentative: false };
  if (f.tentative) return { name: f.tentative, tentative: true };
  return { name: null, tentative: false };
}

/**
 * Fuse a voice fingerprint + a concurrent face identity into one `who`.
 * Rules (deliberately simple, honest about uncertainty):
 *   • both signals AGREE on a name → high confidence (max of the two, +boost).
 *   • both present but DISAGREE → the higher-confidence name wins, but
 *     confidence is knocked down (a conflict means we're not sure).
 *   • one signal only → that signal's confidence, capped by its own match gate
 *     (a below-threshold voice / tentative face stays a low-confidence guess).
 *   • neither → unknown.
 */
export function fuseWho(voice?: VoiceSignal | null, face?: FaceSignal | null): Who {
  const vName = voiceName(voice);
  const vConf = vName ? (voice!.match ? clamp(voice!.score ?? 0.5) : clamp((voice!.score ?? 0) * 0.6)) : 0;

  const f = faceName(face);
  const fConfRaw = f.name ? clamp(face!.confidence) : 0;
  const fConf = f.name ? (f.tentative ? fConfRaw * 0.6 : fConfRaw) : 0;

  // neither signal named anyone
  if (!vName && !f.name) return { ...WHO_UNKNOWN };

  // one signal only
  if (vName && !f.name) return { name: vName, confidence: round(vConf), via: ['voice'] };
  if (f.name && !vName) return { name: f.name, confidence: round(fConf), via: ['face'] };

  // both present
  if (vName === f.name) {
    // agreement: strong. boost, but never claim certainty.
    const c = clamp(Math.max(vConf, fConf) + 0.15);
    return { name: vName!, confidence: round(c), via: ['face', 'voice'] };
  }
  // conflict: trust the stronger, but drop confidence (we disagree with ourselves).
  const [win, winVia, other] = vConf >= fConf
    ? [vName!, 'voice' as const, fConf]
    : [f.name!, 'face' as const, vConf];
  const c = clamp(Math.max(vConf, fConf) - other * 0.5);
  return { name: win, confidence: round(c), via: [winVia] };
}

/** Pick the best face candidate from a set of faces present at a moment —
 *  the highest-confidence NAMED one (confident beats tentative). */
export function bestFace(faces?: FaceSignal[] | null): FaceSignal | undefined {
  if (!faces || faces.length === 0) return undefined;
  const named = faces.filter((f) => f.name || f.tentative);
  if (named.length === 0) return undefined;
  return named.slice().sort((a, b) => {
    const an = a.name ? 1 : 0, bn = b.name ? 1 : 0;      // confident before tentative
    if (an !== bn) return bn - an;
    return (b.confidence ?? 0) - (a.confidence ?? 0);
  })[0];
}

/** Human-readable rendering for grounding text — the CONSISTENT format that
 *  replaces the old divergent "[X — voice match]" / "[likely X]" strings. The
 *  agent reads confidence-qualified attribution, never a bare guess. */
export function renderWho(who?: Who | null): string {
  if (!who || !who.name) return 'unknown';
  if (who.confidence >= 0.6) return who.name;                 // confident
  if (who.confidence >= 0.3) return `${who.name} (likely)`;   // hedged
  return `${who.name}? (uncertain)`;                          // low
}

function clamp(n: number): number { return Math.max(0, Math.min(1, n)); }
function round(n: number): number { return Math.round(n * 100) / 100; }
