/**
 * The turn's BASE TIMELINE — RMS energy vs time, with every threshold the
 * endpointer judged that energy against drawn on the same axes.
 *
 * Why RMS and not a waveform: RMS-per-30ms-frame IS the decision variable. Every
 * constant in the audio front-end is a threshold on that number or on a duration
 * of it, so plotting the number against its own thresholds shows the mechanism
 * directly — "the clip sat at 0.009, the floor was 0.012, that's why nothing
 * transcribed" — instead of leaving it to be inferred from a pretty envelope.
 *
 * Two independent sources are drawn together on purpose:
 *   - the RMS curve, recomputed HERE from the same WAV you can play, and
 *   - the endpointer's LIVE verdicts (voiced bitmap, moving floor, state edges),
 *     recorded as it actually ran.
 * Where they disagree, the disagreement is the bug. That is the whole point of
 * showing both rather than trusting either.
 *
 * The y-axis is LOGARITHMIC. Silence ~0.001, ambient ~0.009, the floor 0.012, the
 * onset bar 0.035, speech peaks ~0.11 — on a linear axis every threshold that
 * matters would collapse into the bottom two pixels.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/station';
import type { ConvEvent } from './Timeline';

// ── the audio the graph is drawn from ────────────────────────────────────────
export interface VadCfg {
  endpointMs: number; blipMs: number; floor: number; floorSpeaking: number;
  onsetRms: number; onsetSustainMs: number; minUtteranceMs: number;
  minVoicedPct: number; minVoicedPctIdle: number;
}
export interface VadTrace {
  frameMs: number;
  voicedRle: number[];
  floors: { atMs: number; v: number }[];
  marks: { atMs: number; k: string; v?: number }[];
  cfg?: VadCfg;
}
export interface TurnAudioMeta {
  t0: number; durationMs: number; streamId?: string;
  gaps?: { atMs: number; ms: number }[]; truncated?: boolean; vad?: VadTrace;
}

/** Vertical rules the turn itself contributes — the moments the audio explains. */
export interface TurnRule { atMs: number; k: string; label: string }

/** Tightest zoom. ~7 frames across the plot — past this you are looking at
 *  interpolation, not data. */
const MIN_SPAN_MS = 200;
const RMS_MIN = 0.0005; // below this is numerically silent; the axis floor
const RMS_MAX = 1;
const H = 132;          // plot height, px
const PAD_T = 8;

/** Log-scaled 0..1 position for an RMS value (0 = top of the plot). */
function yOf(v: number): number {
  const c = Math.min(RMS_MAX, Math.max(RMS_MIN, v));
  return 1 - Math.log10(c / RMS_MIN) / Math.log10(RMS_MAX / RMS_MIN);
}

// ── what every marker MEANS ──────────────────────────────────────────────────
// Each entry is what the thing is, then WHY it is that value — the measurement or
// the incident behind it. A threshold with no story is a magic number, and the
// stories are exactly what you need when deciding whether a run was correct.
export const MARKER_EXPLAIN: Record<string, string> = {
  floor:
    'VOICED FLOOR (SILENCE_RMS, default 0.012) — a 30 ms frame at or above this counts as voiced. '
    + 'Lowered from 0.02 after the post-restart no-STT bug: the mic comes up at reduced gain after an '
    + 'app restart and real speech peaked ~0.018, just under the old bar, so nothing endpointed and the '
    + 'bot "listened" without ever replying. Room tone sits ~0.001-0.004, so 0.012 is in the clean gap.',
  floorSpeaking:
    'DUAL FLOOR (SILENCE_RMS_SPEAKING, default 0.03) — the voiced floor WHILE the bot is talking. '
    + 'Its own TTS leaks into the mic above 0.012, so every frame scored voiced, the silence counter '
    + 'never accumulated, and an interruption could not endpoint until the reply finished. Measured: '
    + '4.5 s median to endpoint over TTS vs 2.6 s in silence, p90 18.3 s vs 6.5 s, 54% ended only after '
    + 'tts-end — which is why a spoken "stop" used to land too late to be read as a stop.',
  onsetRms:
    'BARGE-IN BAR (ONSET_RMS, default 0.035) — ~3x the voiced floor, and a different question: not '
    + '"transcribe this?" but "should the bot stop talking?". It is separate because the pause '
    + 'originally reused the low floor, so a fan or distant chatter above 0.012 would interrupt the bot.',
  onsetSustain:
    'ONSET RUN (ONSET_SUSTAIN_MS, default 240 ms) — the barge-in bar must be cleared for this long '
    + 'UNBROKEN. Contiguous, not cumulative: a clap is a sharp attack that decays well inside 240 ms, '
    + 'and two claps used to accumulate across the silent gap between them and trip the pause on '
    + 'applause. Real speech keeps its envelope up, so it still fires.',
  endpointMs:
    'ENDPOINT COUNTDOWN (ENDPOINT_MS, default 1300 ms) — contiguous sub-floor audio this long closes '
    + 'the utterance. Long enough that a natural mid-sentence pause ("what time is the … meeting?") '
    + 'does not split one thought into two turns; the cost is ~0.6 s longer to commit after you stop.',
  minUtteranceMs:
    'NOISE FLOOR IN TIME (MIN_UTTERANCE_MS, default 180 ms) — an utterance with less voiced audio than '
    + 'this is discarded as a click or a bump. Was 350 ms, which threw away a bare "hi".',
  minVoicedPct:
    'DENSITY GATE (MIN_VOICED_PCT, 35% while the bot speaks / 10% idle) — after endpointing, before '
    + 'STT: what fraction of the clip was actually voiced? AEC leaves a speech-SHAPED but phonetically '
    + 'destroyed residue, and Parakeet cannot decline — hand it mush and it emits the shortest '
    + 'plausible phrase ("I am a little worried.", "Oh yeah, we\'re some."). Those cleared every other '
    + 'gate and drove two self-conversation loops.',
  gap:
    'NO AUDIO RETAINED — the stream stalled, RTP was lost, or the phone stopped sending. Zero-filled so '
    + 'the timeline stays aligned, and hatched so it is never misread as a quiet room.',
  rms:
    'RMS per 30 ms frame, recomputed here from the very WAV below. This is the number every threshold '
    + 'on this graph is compared against. Log axis — on a linear one the thresholds would overlap.',
  voiced:
    "The endpointer's OWN per-frame verdict, as it ran live — not recomputed. If a frame is tinted but "
    + 'sits under the drawn floor (or vice versa), the live run and this audio disagree, and that '
    + 'disagreement is the finding.',
};

/** Edges in the endpointer's state machine (server: VadMarkKind). */
export const VAD_MARK_EXPLAIN: Record<string, string> = {
  'speech-on': 'First voiced frame — an utterance opened here. Up to 200 ms of preroll before it is still included in the clip, so the first phoneme is not clipped.',
  onset: 'The barge-in onset gate fired: the loud bar was held unbroken for the full onset window. If the bot was mid-reply this is where its volume DUCKS (a taper — playback keeps moving under it), long before any transcript exists.',
  sustained: 'The barge CONFIRM: cumulative loud voice over the ducked reply reached the sustain bar (v = ms). The duck became a real interruption — the reply was CUT outright and listening opened. Acoustic only: no transcript existed yet; the words (if any survive the gates) run as a normal turn later.',
  'endpoint-arm': 'Audio fell below the floor — the endpoint countdown starts here. If it survives ENDPOINT_MS the utterance commits.',
  'eou-hint': 'The semantic EOU sidecar declared the speaker done (value = silence ms at the hint). The endpoint wait shortens to the residual; a later voiced frame disarms it.',
  blip: 'A voiced transient was TOLERATED inside the silence run: the countdown kept running instead of resetting. Invisible in the voiced bitmap alone (it shows a voiced frame and no reset), which is why it is marked.',
  endpoint: 'The countdown completed — the utterance committed and went to STT. v = voiced ms.',
  'max-utterance': 'The 60 s runaway cap force-flushed a monologue. Not a normal endpoint.',
  flush: 'Force-committed by the Summarize flush, not by silence.',
  'min-utterance': 'Committed span was under MIN_UTTERANCE_MS and was dropped as noise. A known cause of "tapped but got no reply". v = voiced ms.',
};

/** Decisions taken about this audio, from conv_events. These are the verdicts —
 *  the reason a stretch of sound did or did not become a turn. */
export const CONV_EXPLAIN: Record<string, string> = {
  'vad:onset': 'Voice cleared the barge-in bar. If the bot was mid-reply this is where its volume ducked (a taper, not a pause).',
  'vad:sustained': 'The barge CONFIRM — sustained loud voice kept coming over the ducked reply, so the reply was cut and listening opened. Acoustic only: no transcript existed yet, which is why the STT stream can be empty here.',
  'stt:final': 'A transcript came back with words. Note WHERE this sits: the sound stopped ~1.3 s earlier (endpoint silence) plus the round trip — every decision taken between those two instants was taken without any text.',
  'stt:empty': 'The engine returned nothing for this clip. Usually the honest answer for a non-speech noise that still cleared the RMS floor.',
  'stt:drop': 'The clip was discarded BEFORE transcription. The verdict says which gate: voiced-fraction (the density gate — mostly AEC residue), or min-utterance (too short to be a word).',
  'stt:withheld': 'Transcribed, but held back from the brain — the text existed and deliberately did not become a turn.',
  'stt:unreachable': 'The STT sidecar did not answer. The audio is here; the words never existed.',
  addr: 'THE ADDRESSED DECISION: was this said TO the bot, and did a conversation window admit it? `skip:not-addressed` is the room-chatter reject — the single most common reason real speech produces no reply.',
  'conv:listening': 'The conversation state opened a listening window.',
  'conv:thinking': 'A turn was admitted and the agent loop started.',
  'conv:speaking': 'The bot began replying.',
  'conv:followup': 'A follow-up window opened — the next utterance can be admitted without a wake.',
  'conv:idle': 'The window closed. Speech after this needs a wake or a tap to be admitted.',
  'phone:tts-play-start': 'The phone reports it began playing TTS. PHONE CLOCK — see the skew note; this can sit up to ~1 s from where the sound really started.',
  'phone:speech-status': 'The phone reports whether it is currently speaking. This is what drives the dual floor.',
  'phone:speak-edge': 'A speak start/stop edge from the phone.',
  'phone:tts-pause': 'TTS paused — the barge-in hold.',
  'phone:tts-resume': 'TTS resumed after a hold: the interruption was not judged a stop.',
};

/** Moments the turn contributes, drawn as vertical rules. */
export const RULE_EXPLAIN: Record<string, string> = {
  'stt-final': 'The transcript existed here — NOT when the sound stopped. The span before it is STT latency (endpoint silence + queue + round trip). The echo gate reads "is the bot speaking" at THIS instant, which is why it misses echo that ran to the end of a reply.',
  'voice-end': 'The last actually-voiced frame. The recorded utterance end is stamped ENDPOINT_MS later, so a span drawn from the raw timestamp reads ~1.3 s too long.',
  'turn-start': 'The turn began — after STT had already finalised. This is why the turn window alone contains none of your speech.',
  'first-token': 'The model emitted its first real output token.',
  'turn-end': 'The agent loop closed. The phone may still be speaking.',
  settled: 'The TTS tail finished draining — the real end of the turn as experienced in the room.',
  speak: "The bot's own voice was playing. What reaches the mic here is AEC residual, not the reply: TTS is synthesised on the phone and rendered as the AEC reference, never uplinked.",
  stop: 'The reply was CUT SHORT here, and the reason says by what: barge-yield (you talked over it — the duck confirmed by sustained loud voice, no transcript needed) / voice-stop (a spoken dismissal) / voice-pause (a spoken "wait") / tap-, palm- or wake-interrupt (over the reply) / superseded (a newer turn replaced it). A cut ends the retained audio, so this mark lives at the recording\'s edge.',
};

/** Phone-lane events are stamped on the PHONE's clock. Measured over 2 951 events
 *  the station-vs-device skew runs p10 161 ms, p50 871 ms, p90 1 096 ms, max
 *  5 340 ms — so these marks cannot be pinned at hairline precision and are drawn
 *  with a visible uncertainty band rather than a confident hairline. */
const PHONE_SKEW_NOTE =
  'PHONE CLOCK — position is approximate (measured skew p50 ~0.87 s, p90 ~1.1 s). The band shows the '
  + 'uncertainty. Station-clocked marks on the other rows are exact by comparison.';

// ── WAV → per-frame RMS ──────────────────────────────────────────────────────
/** Locate the `data` chunk properly rather than assuming offset 44 — the reader
 *  should not break if a writer ever adds a LIST/INFO chunk. */
function pcmOf(buf: ArrayBuffer): Int16Array | null {
  const dv = new DataView(buf);
  if (buf.byteLength < 12 || dv.getUint32(0, false) !== 0x52494646) return null; // 'RIFF'
  let off = 12;
  while (off + 8 <= buf.byteLength) {
    const id = dv.getUint32(off, false);
    const size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 0x64617461) { // 'data'
      const n = Math.min(size, buf.byteLength - body);
      return new Int16Array(buf.slice(body, body + n - (n % 2)));
    }
    off = body + size + (size % 2);
  }
  return null;
}

function rmsFrames(pcm: Int16Array, sampleRate: number, frameMs: number): Float32Array {
  const per = Math.round((sampleRate * frameMs) / 1000);
  const n = Math.floor(pcm.length / per);
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let i = 0; i < per; i++) { const v = pcm[f * per + i]! / 32768; sum += v * v; }
    out[f] = Math.sqrt(sum / per);
  }
  return out;
}

/** Expand the run-length-encoded voiced bitmap (always starts NOT-voiced). */
function expandRle(rle: number[]): Uint8Array {
  const total = rle.reduce((a, b) => a + b, 0);
  const out = new Uint8Array(total);
  let i = 0;
  rle.forEach((run, k) => { const v = k % 2; for (let j = 0; j < run; j++) out[i++] = v; });
  return out;
}

// ── the graph ────────────────────────────────────────────────────────────────
/** The visible time window, ms relative to t0. Null = the whole recording. Owned by
 *  the PARENT so the step/tool bars below the graph zoom with it — a zoomed graph
 *  over full-span bars would put two different scales in one picture, which is the
 *  confusion this view exists to remove. */
export interface TimeView { from: number; to: number }

export function TurnAudioGraph({ bot, turnId, audio, rules, speak, view, onView }: {
  bot: string;
  turnId: string;
  audio: TurnAudioMeta;
  /** vertical rules contributed by the turn (turn-start / first-token / … ). */
  rules: TurnRule[];
  /** the bot's own TTS windows, ms relative to t0. */
  speak: { from: number; to: number }[];
  view: TimeView | null;
  onView: (v: TimeView | null) => void;
}) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const player = useRef<HTMLAudioElement | null>(null);
  const [rms, setRms] = useState<Float32Array | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [playAt, setPlayAt] = useState<number | null>(null);
  const [hover, setHover] = useState<{ x: number; ms: number; v: number } | null>(null);
  /** Which key entry the pointer is on. Everything else on the plot dims and the
   *  matching thing brightens, so "which of these bands is the one the legend
   *  calls `endpoint countdown`" is answered by pointing rather than by matching
   *  colours by eye. Namespaced (`band:` / `line:` / `mark:`) because the onset
   *  appears twice — once as a threshold line, once as the edge that crossed it. */
  const [hi, setHi] = useState<string | null>(null);
  const [width, setWidth] = useState(880);
  const wrap = useRef<HTMLDivElement | null>(null);

  const src = `/api/observability/turn-audio/${encodeURIComponent(bot)}/${encodeURIComponent(turnId)}`;
  const frameMs = audio.vad?.frameMs ?? 30;
  const cfg = audio.vad?.cfg;
  const total = Math.max(1, audio.durationMs);

  // ── the visible window ─────────────────────────────────────────────────────
  // A long turn (measured up to 140 s) squeezes every mark into a few pixels, so
  // the plot is brushable: drag a region to zoom it, wheel to zoom around the
  // pointer, double-click or ⤢ to go back to the whole recording.
  const vFrom = view?.from ?? 0;
  const vTo = view?.to ?? total;
  const vSpan = Math.max(MIN_SPAN_MS, vTo - vFrom);
  const zoomed = view != null;
  /** ms → fraction of the visible window (0..1). Off-window values fall outside. */
  const frac = (ms: number): number => (ms - vFrom) / vSpan;
  const onPlot = (ms: number): boolean => frac(ms) >= -0.002 && frac(ms) <= 1.002;
  /** Mark position, kept INSIDE the plot. A mark at the window's edge would render
   *  half-clipped past the last pixel — and the 🛑 cut mark is ALWAYS there, because
   *  a cut ends the retained audio. The hover keeps the honest time; only the icon
   *  is pulled in. */
  const pctMark = (ms: number): string => `${Math.min(0.995, Math.max(0.005, frac(ms))) * 100}%`;
  /** Clamp a proposed window to the recording and to a sane minimum span. */
  const setWindow = (from: number, to: number): void => {
    // Round at the boundary: these come from pixel arithmetic, and a fractional ms
    // flows straight into the wall-clock readout as `11:44:39.247.697998046875`.
    let a = Math.round(Math.max(0, Math.min(from, to)));
    let b = Math.round(Math.min(total, Math.max(from, to)));
    if (b - a < MIN_SPAN_MS) {
      const mid = Math.round((a + b) / 2);
      a = Math.max(0, mid - MIN_SPAN_MS / 2); b = Math.min(total, a + MIN_SPAN_MS);
    }
    onView(b - a >= total - 1 ? null : { from: a, to: b });
  };
  /** Brush rectangle while dragging, in px. Null when not selecting. */
  const [brush, setBrush] = useState<{ a: number; b: number } | null>(null);
  const dragRef = useRef<{ a: number; moved: boolean } | null>(null);

  // Decode once per turn. Worst case is a 150 s recording ≈ 4.8 MB — well inside
  // what a fetch + one pass of arithmetic can do without a worker.
  useEffect(() => {
    let dead = false;
    setRms(null); setErr(null);
    fetch(src)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((buf) => {
        if (dead) return;
        const pcm = pcmOf(buf);
        if (!pcm) throw new Error('not a WAV');
        setRms(rmsFrames(pcm, 16_000, frameMs));
      })
      .catch((e: unknown) => { if (!dead) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { dead = true; };
  }, [src, frameMs]);

  // Track the container width so the plot is responsive without a resize library.
  useEffect(() => {
    const el = wrap.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(Math.max(320, el.clientWidth)));
    ro.observe(el);
    setWidth(Math.max(320, el.clientWidth));
    return () => ro.disconnect();
  }, []);

  const voiced = useMemo(() => (audio.vad ? expandRle(audio.vad.voicedRle) : null), [audio.vad]);

  // Decisions taken about this audio, over exactly this window.
  const conv = useConvEvents(bot, audio.t0, audio.durationMs);

  /** Median (station ts − device ts) across the phone events in THIS window. The
   *  skew is mostly a constant offset plus jitter, so subtracting the median puts
   *  phone marks roughly where they belong; the residual jitter is what the band
   *  in the legend is admitting to. Falls back to 0 (use station arrival time). */
  const phoneOffset = useMemo(() => {
    const d = conv.filter((e) => e.deviceTs != null).map((e) => e.ts - e.deviceTs!).sort((a, b) => a - b);
    return d.length ? d[d.length >> 1]! : 0;
  }, [conv]);

  /** The effective floor at a given ms — a STEP function, because it moves when the
   *  bot starts and stops speaking. Drawing it flat would misrepresent every frame
   *  judged during a reply. */
  const floorAt = useMemo(() => {
    const steps = audio.vad?.floors ?? [];
    return (ms: number): number => {
      let v = cfg?.floor ?? 0.012;
      for (const s of steps) { if (s.atMs - audio.t0 <= ms) v = s.v; else break; }
      return v;
    };
  }, [audio.vad, audio.t0, cfg]);

  // ── draw ───────────────────────────────────────────────────────────────────
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = width * dpr; c.height = H * dpr;
    c.style.width = `${width}px`; c.style.height = `${H}px`;
    const g = c.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, H);
    const x = (ms: number): number => ((ms - vFrom) / vSpan) * width;
    const y = (v: number): number => PAD_T + yOf(v) * (H - PAD_T * 2);
    /** Alpha for one element given what the key is currently pointing at: normal
     *  when nothing is hovered, brighter when it IS the hovered thing, and nearly
     *  gone otherwise — dimming the rest is what makes the match obvious. */
    const a = (key: string, base: number): number =>
      !hi ? base : hi === key ? Math.min(1, base * 2.4) : base * 0.12;
    const rgba = (r: number, g_: number, b_: number, key: string, base: number): string =>
      `rgba(${r},${g_},${b_},${a(key, base)})`;

    // 1. TTS bands first, underneath everything — they explain the floor steps.
    //    Also drawn as a solid strip along the top: the wash alone competes with the
    //    endpoint-countdown band and became unreadable wherever the two overlap.
    for (const s of speak) {
      const x0 = x(s.from); const w = Math.max(1, x(s.to) - x0);
      g.fillStyle = rgba(93, 184, 255, 'band:speak', 0.13); g.fillRect(x0, 0, w, H);
      g.fillStyle = rgba(93, 184, 255, 'band:speak', 0.85); g.fillRect(x0, 0, w, 3);
    }

    // 2. Endpoint countdowns — only the ones that actually RAN TO COMPLETION, drawn
    //    backwards from the endpoint they produced. The countdown arms on every
    //    silence transition and is reset by the next voiced frame, so shading every
    //    arm forward would paint most of a normal utterance and imply the endpointer
    //    was about to commit the whole time. The reset arms are still marked with ⏳
    //    on the row below; this band is reserved for the wait that actually decided.
    const marks = audio.vad?.marks ?? [];
    const epMs = cfg?.endpointMs ?? 1300;
    g.fillStyle = rgba(255, 200, 97, 'band:endpoint', 0.14);
    for (const m of marks) {
      if (m.k !== 'endpoint') continue;
      const to = m.atMs - audio.t0;
      g.fillRect(x(Math.max(0, to - epMs)), 0, Math.max(1, x(to) - x(Math.max(0, to - epMs))), H);
    }
    // A countdown still running when the recording ended (no endpoint followed):
    // show it from the last arm, capped, so an unresolved wait is visible too.
    const lastArm = [...marks].reverse().find((m) => m.k === 'endpoint-arm');
    const lastEnd = [...marks].reverse().find((m) => m.k === 'endpoint' || m.k === 'speech-on');
    if (lastArm && (!lastEnd || lastEnd.atMs <= lastArm.atMs)) {
      const from = lastArm.atMs - audio.t0;
      g.fillStyle = rgba(255, 200, 97, 'band:endpoint', 0.08);
      g.fillRect(x(from), 0, Math.max(1, x(Math.min(total, from + epMs)) - x(from)), H);
    }

    // 3. Gaps — hatched, never flat silence. CLIPPED to the gap: the diagonals run
    //    a full plot-height sideways, so without a clip a 150 ms hole (~3 px) paints
    //    a ~270 px swath and the graph claims most of the turn went unrecorded.
    for (const gp of audio.gaps ?? []) {
      const x0 = x(gp.atMs - audio.t0);
      const w = Math.max(1, x(gp.atMs - audio.t0 + gp.ms) - x0);
      g.save();
      g.beginPath(); g.rect(x0, 0, w, H); g.clip();
      g.fillStyle = rgba(255, 107, 129, 'band:gap', 0.16); g.fillRect(x0, 0, w, H);
      g.strokeStyle = rgba(255, 107, 129, 'band:gap', 0.5); g.lineWidth = 1;
      for (let p = x0 - H; p < x0 + w; p += 6) {
        g.beginPath(); g.moveTo(p, H); g.lineTo(p + H, 0); g.stroke();
      }
      g.restore();
      // A sub-pixel gap would be invisible after clipping — keep an edge tick so a
      // real dropout is never silently lost to rounding.
      g.strokeStyle = rgba(255, 107, 129, 'band:gap', 0.75);
      g.beginPath(); g.moveTo(x0, 0); g.lineTo(x0, H); g.stroke();
    }

    // 4. The RMS curve, filled to the axis floor. Only the frames inside the window
    //    are walked — at full zoom-out on a long turn that is the difference between
    //    plotting 4700 points and plotting the handful you can actually see.
    if (rms) {
      const f0 = Math.max(0, Math.floor(vFrom / frameMs) - 1);
      const f1 = Math.min(rms.length, Math.ceil(vTo / frameMs) + 1);
      g.beginPath(); g.moveTo(x(f0 * frameMs), H);
      for (let f = f0; f < f1; f++) g.lineTo(x(f * frameMs), y(rms[f]!));
      g.lineTo(x((f1 - 1) * frameMs), H); g.closePath();
      g.fillStyle = rgba(221, 227, 240, 'line:rms', 0.16); g.fill();
      g.beginPath();
      for (let f = f0; f < f1; f++) {
        const px = x(f * frameMs); const py = y(rms[f]!);
        if (f === f0) g.moveTo(px, py); else g.lineTo(px, py);
      }
      g.strokeStyle = rgba(221, 227, 240, 'line:rms', 0.75); g.lineWidth = 1; g.stroke();

      // 4b. The endpointer's LIVE voiced verdict, as ticks along the bottom. Kept
      //     visually separate from the curve so a disagreement between them reads
      //     as a disagreement rather than as one blended signal.
      if (voiced) {
        g.fillStyle = rgba(74, 214, 160, 'line:voiced', 0.55);
        const w1 = Math.max(1, (width * frameMs) / vSpan);
        for (let f = Math.max(0, Math.floor(vFrom / frameMs)); f < Math.min(voiced.length, Math.ceil(vTo / frameMs) + 1); f++) {
          if (voiced[f]) g.fillRect(x(f * frameMs), H - 5, w1, 4);
        }
      }
    }

    // 5. Threshold lines. The floor is a STEP (it moves with the bot's voice);
    //    the onset bar is fixed.
    g.setLineDash([4, 3]);
    g.lineWidth = hi === 'line:floor' ? 2 : 1;
    g.strokeStyle = rgba(74, 214, 160, 'line:floor', 0.85);
    g.beginPath();
    let prev = -1;
    for (let ms = vFrom; ms <= vTo; ms += frameMs) {
      const fv = floorAt(ms);
      const py = y(fv);
      if (fv !== prev) { if (prev >= 0) g.lineTo(x(ms), py); else g.moveTo(x(ms), py); prev = fv; }
      g.lineTo(x(ms), py);
    }
    g.stroke();
    if (cfg?.onsetRms) {
      g.lineWidth = hi === 'line:onset' ? 2 : 1;
      g.strokeStyle = rgba(255, 200, 97, 'line:onset', 0.8);
      g.beginPath(); g.moveTo(0, y(cfg.onsetRms)); g.lineTo(width, y(cfg.onsetRms)); g.stroke();
    }
    g.setLineDash([]);
    g.lineWidth = 1;

    // 6. Vertical rules (turn moments + VAD edges).
    for (const r of rules) {
      const px = x(r.atMs);
      const base = r.k === 'stt-final' ? [93, 184, 255] : [124, 137, 168];
      g.strokeStyle = rgba(base[0]!, base[1]!, base[2]!, `mark:${r.k}`, r.k === 'stt-final' ? 0.9 : 0.55);
      g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
    }

    // 6b. HOVERING A MARK IN THE KEY paints a column wherever that kind occurs —
    //     this is the whole point of the hover: "show me where the drops are" is
    //     answered on the plot, not by hunting the icon row for a small ✕.
    if (hi?.startsWith('mark:')) {
      const want = hi.slice(5);
      const hits = [
        ...marks.filter((m) => m.k === want).map((m) => m.atMs - audio.t0),
        ...rules.filter((r) => r.k === want).map((r) => r.atMs),
        ...conv.filter((e) => e.type === want || (want === 'stt:drop' && e.type === 'stt:drop'))
          .map((e) => e.ts - audio.t0),
      ];
      g.fillStyle = 'rgba(93,184,255,0.20)';
      g.strokeStyle = 'rgba(93,184,255,0.95)'; g.lineWidth = 1.5;
      for (const at of hits) {
        g.fillRect(x(at) - 5, 0, 10, H);
        g.beginPath(); g.moveTo(x(at), 0); g.lineTo(x(at), H); g.stroke();
      }
    }

    // 7. Playhead.
    if (playAt != null) {
      g.strokeStyle = 'rgba(255,255,255,0.95)'; g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(x(playAt), 0); g.lineTo(x(playAt), H); g.stroke();
    }

    // 8. The brush — the region about to be zoomed, shown while dragging.
    if (brush && Math.abs(brush.b - brush.a) > 1) {
      const a = Math.min(brush.a, brush.b); const w = Math.abs(brush.b - brush.a);
      g.fillStyle = 'rgba(93,184,255,0.16)'; g.fillRect(a, 0, w, H);
      g.strokeStyle = 'rgba(93,184,255,0.9)'; g.lineWidth = 1;
      g.strokeRect(a + 0.5, 0.5, w - 1, H - 1);
    }
  }, [rms, voiced, width, vFrom, vTo, vSpan, frameMs, audio, cfg, floorAt, rules, speak, playAt, hi, conv, brush]);

  // ── zoom ───────────────────────────────────────────────────────────────────
  // Wheel is attached manually: React's onWheel is passive, so preventDefault
  // there is ignored and zooming would scroll the page as well.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const at = vFrom + ((e.clientX - rect.left) / rect.width) * vSpan; // hold this point still
      const k = e.deltaY > 0 ? 1.25 : 0.8;
      const span = Math.max(MIN_SPAN_MS, Math.min(total, vSpan * k));
      const ratio = (at - vFrom) / vSpan;
      setWindow(at - ratio * span, at + (1 - ratio) * span);
    };
    c.addEventListener('wheel', onWheel, { passive: false });
    return () => c.removeEventListener('wheel', onWheel);
  }, [vFrom, vSpan, total, onView]);

  // ── interaction ────────────────────────────────────────────────────────────
  /** Seek the player to an offset within the recording. Every mark on every lane
   *  routes through here — clicking a verdict should PLAY what produced it. */
  const seekTo = (ms: number): void => {
    const a = player.current;
    if (!a) return;
    a.currentTime = Math.max(0, Math.min(total - 1, ms) / 1000);
    void a.play().catch(() => { /* autoplay policy — the controls still work */ });
  };

  /** Pointer x (px within the canvas) → ms on the recording, through the window. */
  const msAt = (clientX: number, rect: DOMRect): number => vFrom + ((clientX - rect.left) / rect.width) * vSpan;

  // Drag selects a region to zoom; a click that never moved is a seek. Separating
  // them on distance rather than on a modifier keeps the common action (click to
  // hear that moment) free while making zoom discoverable by simply dragging.
  const onDown = (e: React.MouseEvent<HTMLCanvasElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect();
    dragRef.current = { a: e.clientX - rect.left, moved: false };
    setBrush({ a: e.clientX - rect.left, b: e.clientX - rect.left });
  };

  const onMove = (e: React.MouseEvent<HTMLCanvasElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const ms = msAt(e.clientX, rect);
    setHover({ x: px, ms, v: rms?.[Math.floor(ms / frameMs)] ?? 0 });
    const d = dragRef.current;
    if (!d) return;
    if (Math.abs(px - d.a) > 3) d.moved = true;
    setBrush({ a: d.a, b: px });
  };

  const onUp = (e: React.MouseEvent<HTMLCanvasElement>): void => {
    const d = dragRef.current;
    dragRef.current = null;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    setBrush(null);
    if (!d) return;
    if (!d.moved) { seekTo(msAt(e.clientX, rect)); return; }
    setWindow(vFrom + (Math.min(d.a, px) / rect.width) * vSpan, vFrom + (Math.max(d.a, px) / rect.width) * vSpan);
  };

  const missing = (audio.gaps ?? []).reduce((n, g) => n + g.ms, 0);
  /** Marker-row class for the current key hover: the matching kind pops, the rest
   *  recede. Nothing hovered ⇒ no class, so the default view is untouched. */
  const cls = (key: string): string => (!hi ? '' : hi === key ? ' hot' : ' faded');

  return (
    <div className="tag-wrap" ref={wrap}>
      <div className="tag-head">
        <span className="obs-msg-who" title={MARKER_EXPLAIN.rms}>📈 room energy</span>
        <span className="muted sm mono">{(total / 1000).toFixed(1)}s</span>
        {zoomed ? (
          <button type="button" className="tag-zoom" onClick={() => onView(null)}
            title="back to the whole recording (or double-click the plot)">
            🔍 {(vFrom / 1000).toFixed(1)}–{(vTo / 1000).toFixed(1)}s · reset ⤢
          </button>
        ) : (
          <span className="muted sm" title="drag across the plot to zoom that section · wheel to zoom around the pointer · double-click to reset · click (without dragging) to play from there">
            drag to zoom · wheel · dbl-click resets
          </span>
        )}
        {audio.streamId && <span className="muted sm mono" title="the audio stream this was cut from">{audio.streamId}</span>}
        {audio.truncated && (
          <span className="pill sm" title="the retention ring no longer reached back to the start of this turn — the recording begins late">
            ⚠ truncated
          </span>
        )}
        {missing > 0 && (
          <span className="pill sm bad" title={MARKER_EXPLAIN.gap}>⚠ {Math.round(missing)}ms no audio</span>
        )}
        <span className="tag-spacer" />
        <audio
          ref={player} controls preload="none" src={src} style={{ height: 26, maxWidth: 260 }}
          onTimeUpdate={(e) => setPlayAt(e.currentTarget.currentTime * 1000)}
          onEnded={() => setPlayAt(null)}
        />
      </div>

      {err && <div className="muted sm">no recording for this turn ({err})</div>}

      <div className="tag-plot">
        <canvas
          ref={canvas}
          onMouseDown={onDown}
          onMouseMove={onMove}
          onMouseUp={onUp}
          onMouseLeave={() => { setHover(null); setBrush(null); dragRef.current = null; }}
          onDoubleClick={() => onView(null)}
          style={{ cursor: 'crosshair', display: 'block', borderRadius: 4 }}
        />
        {/* y-axis ticks. The speaking floor (0.03) and the barge-in bar (0.035) are
            genuinely close in value, so on a log axis their labels land ~2 px apart.
            They are MERGED into one label rather than pushed apart: nudging them
            would leave each label pointing at a height that isn't its own value,
            which on a chart whose whole job is "which side of the line was it" is
            worse than a slightly busier label. */}
        <div className="tag-yaxis">
          {(() => {
            const at = (v: number): number => PAD_T + yOf(v) * (H - PAD_T * 2) - 6;
            const ticks = [
              { v: cfg?.onsetRms ?? 0.035, t: 'barge-in bar', k: 'onsetRms' },
              { v: cfg?.floorSpeaking ?? 0.03, t: 'floor · bot speaking', k: 'floorSpeaking' },
              { v: cfg?.floor ?? 0.012, t: 'floor · idle', k: 'floor' },
            ].map((tk) => ({ ...tk, y: at(tk.v) })).sort((a, b) => a.y - b.y);

            const merged: Array<{ y: number; parts: typeof ticks }> = [];
            for (const tk of ticks) {
              const last = merged[merged.length - 1];
              if (last && tk.y - last.y < 9) last.parts.push(tk);
              else merged.push({ y: tk.y, parts: [tk] });
            }
            return merged.map((m) => (
              <span key={m.parts[0]!.k} className="tag-ytick mono" style={{ top: m.y }}
                title={m.parts.map((p) => MARKER_EXPLAIN[p.k]).join('\n\n')}>
                {m.parts.map((p) => `${p.t} ${p.v}`).join('  ·  ')}
              </span>
            ));
          })()}
        </div>
        {hover && (
          <div className="tag-hover mono" style={{ left: Math.min(hover.x + 8, width - 130) }}>
            {(hover.ms / 1000).toFixed(2)}s · rms {hover.v.toFixed(4)}
          </div>
        )}
      </div>

      {/* VAD state edges, on the same axis, each explaining itself on hover. */}
      <div className="tag-marks">
        {(audio.vad?.marks ?? []).filter((m) => onPlot(m.atMs - audio.t0)).map((m, i) => (
          <span
            key={i}
            className={`tag-mark k-${m.k}${cls(`mark:${m.k}`)}`}
            style={{ left: pctMark(m.atMs - audio.t0) }}
            title={`${m.k}${m.v != null ? ` (${m.v})` : ''} @ +${(((m.atMs - audio.t0)) / 1000).toFixed(2)}s\n\n${VAD_MARK_EXPLAIN[m.k] ?? ''}`}
            onClick={() => seekTo(m.atMs - audio.t0)}
          >
            {MARK_ICON[m.k] ?? '•'}
          </span>
        ))}
        {/* The 🛑 cut can legitimately sit PAST the recording (the tail cap stops
            the capture 45s after TurnEnd; a long reply's TTS runs longer, and the
            cut ends it later still). onPlot would drop it while the key still
            counts it — a ① with no mark anywhere. Pin it to the edge instead,
            and only while the view actually shows the recording's end, so a
            zoomed-in window never wears a cut that happened outside it. */}
        {rules.filter((r) => onPlot(r.atMs) || (r.k === 'stop' && r.atMs > total && vTo >= total)).map((r, i) => (
          <span
            key={`r${i}`}
            className={`tag-mark k-rule${cls(`mark:${r.k}`)}`}
            style={{ left: pctMark(r.atMs) }}
            title={`${r.label} @ +${(r.atMs / 1000).toFixed(2)}s${r.atMs > total ? ` — ${((r.atMs - total) / 1000).toFixed(1)}s AFTER this recording ends (the capture's tail cap stopped short of the cut)` : ''}\n\n${RULE_EXPLAIN[r.k] ?? ''}`}
            onClick={() => seekTo(Math.min(r.atMs, total))}
          >
            {RULE_ICON[r.k] ?? '│'}
          </span>
        ))}
      </div>

      {/* DECISIONS taken about this audio (conv_events), on the same axis. Split by
          clock: station-stamped lanes are exact, the phone lane is not and says so. */}
      {conv.length > 0 && (
        <>
          <div className="tag-marks">
            {conv.filter((e) => e.lane !== 'phone' && onPlot(e.ts - audio.t0)).map((e) => {
              const at = e.ts - audio.t0;
              return (
                <span
                  key={e.id}
                  className={`tag-mark k-conv lane-${e.lane}${e.verdict?.startsWith('skip:') || e.type === 'stt:drop' ? ' bad' : ''}${cls(`mark:${e.type}`)}`}
                  style={{ left: pctMark(at) }}
                  title={[
                    `${e.type}${e.verdict ? ` · ${e.verdict}` : ''} @ +${(at / 1000).toFixed(2)}s`,
                    e.text ? `“${e.text}”` : '',
                    '',
                    CONV_EXPLAIN[e.type] ?? '',
                  ].filter(Boolean).join('\n')}
                  onClick={() => seekTo(at)}
                >
                  {CONV_ICON[e.type] ?? '•'}
                </span>
              );
            })}
          </div>
          <div className="tag-marks tag-phone" title={PHONE_SKEW_NOTE}>
            {conv.filter((e) => e.lane === 'phone' && e.type !== 'phone:face-state'
              && onPlot((e.deviceTs != null ? e.deviceTs + phoneOffset : e.ts) - audio.t0)).map((e) => {
              // Collapse the constant part of the skew using this window's own
              // median, then show what's left as a band rather than pretending
              // to a precision the two clocks do not have.
              const at = (e.deviceTs != null ? e.deviceTs + phoneOffset : e.ts) - audio.t0;
              return (
                <span
                  key={e.id}
                  className="tag-mark k-phone"
                  style={{ left: pctMark(at) }}
                  title={`${e.type}${e.verdict ? ` · ${e.verdict}` : ''} @ ~+${(at / 1000).toFixed(2)}s\n\n${CONV_EXPLAIN[e.type] ?? ''}\n\n${PHONE_SKEW_NOTE}`}
                  onClick={() => seekTo(at)}
                >
                  {CONV_ICON[e.type] ?? '📱'}
                </span>
              );
            })}
          </div>
        </>
      )}

      {/* THE KEY. Grouped by what a thing physically IS on the plot — a background
          band, a line, or a marker — because "what is that colour / that diagonal
          hatching / that icon" is the first question anyone asks. Swatches render
          the ACTUAL fill used on the canvas rather than a coloured character, so
          matching one to the plot is a look, not a guess. Every entry still carries
          the full measurement or incident behind it on hover. */}
      <details className="tag-key" open>
        <summary>key — what the colours, lines and marks mean</summary>

        <div className="tag-key-row">
          <b>bands</b>
          {([
            ['band:speak', 'sw-speak', 'bot speaking (its own voice — AEC residual only)', RULE_EXPLAIN.speak],
            ['band:endpoint', 'sw-endpoint', `endpoint countdown (${cfg?.endpointMs ?? 1300}ms of silence → commit)`, MARKER_EXPLAIN.endpointMs],
            ['band:gap', 'sw-gap', 'diagonal hatch = NO AUDIO retained (stalled stream)', MARKER_EXPLAIN.gap],
          ] as const).map(([k, sw, label, tip]) => (
            <span key={k} title={tip} className={hi === k ? 'hot' : ''}
              onMouseEnter={() => setHi(k)} onMouseLeave={() => setHi(null)}>
              <i className={`sw ${sw}`} /> {label}
            </span>
          ))}
        </div>

        <div className="tag-key-row">
          <b>lines</b>
          {([
            ['line:rms', 'sw-rms', 'RMS per 30ms frame (log scale)', MARKER_EXPLAIN.rms],
            ['line:voiced', 'sw-voiced', "voiced — the endpointer's live per-frame verdict", MARKER_EXPLAIN.voiced],
            ['line:floor', 'sw-floor', `voiced floor ${cfg?.floor ?? 0.012} — steps up to ${cfg?.floorSpeaking ?? 0.03} while the bot speaks`, MARKER_EXPLAIN.floor],
            ['line:onset', 'sw-onset', `barge-in bar ${cfg?.onsetRms ?? 0.035}, held ${cfg?.onsetSustainMs ?? 240}ms unbroken`, MARKER_EXPLAIN.onsetRms],
          ] as const).map(([k, sw, label, tip]) => (
            <span key={k} title={tip} className={hi === k ? 'hot' : ''}
              onMouseEnter={() => setHi(k)} onMouseLeave={() => setHi(null)}>
              <i className={`sw ${sw}`} /> {label}
            </span>
          ))}
        </div>

        <div className="tag-key-row">
          <b>marks</b>
          {KEY_MARKS.map(([icon, label, k]) => {
            const n = countOf(k, audio, rules, conv);
            // The cut mark sits AT the cut — the edge of the recording for every cut
            // reply — so the key entry names the actual reason inline instead of
            // sending the reader to hunt a hover target at the last pixel.
            const why = k === 'stop' ? rules.find((r) => r.k === k)?.label.replace(/^reply cut short — /, '') : undefined;
            return (
              <span key={k} className={hi === `mark:${k}` ? 'hot' : n ? '' : 'absent'}
                title={`${n === 0 ? 'none in this turn\n\n' : `${n} in this turn\n\n`}${VAD_MARK_EXPLAIN[k] ?? CONV_EXPLAIN[k] ?? RULE_EXPLAIN[k] ?? ''}`}
                onMouseEnter={() => setHi(`mark:${k}`)} onMouseLeave={() => setHi(null)}>
                <em>{icon}</em> {label}{why ? ` — ${why}` : ''}{n > 0 && <b className="tag-n">{n}</b>}
              </span>
            );
          })}
          <span className="dim">· hover to locate · click a mark to play from there</span>
        </div>

        <div className="tag-key-row">
          <b>gates</b>
          <span title={MARKER_EXPLAIN.minUtteranceMs}>min utterance {cfg?.minUtteranceMs ?? 180}ms</span>
          <span title={MARKER_EXPLAIN.minVoicedPct}>
            density gate {cfg?.minVoicedPctIdle ?? 10}% voiced idle / {cfg?.minVoicedPct ?? 35}% while speaking
          </span>
          <span title={PHONE_SKEW_NOTE}>📱 row = phone clock, ±~1s</span>
        </div>
      </details>
    </div>
  );
}

/** How many of this mark kind the turn actually contains. Shown as a count on the
 *  key so a legend entry never implies something is on the plot when it isn't —
 *  hunting for a ✕ that was never drawn is exactly the confusion the key exists to
 *  prevent. Zero-count entries stay listed (they explain what the absence means)
 *  but are visibly greyed. */
function countOf(k: string, audio: TurnAudioMeta, rules: TurnRule[], conv: ConvEvent[]): number {
  return (audio.vad?.marks ?? []).filter((m) => m.k === k).length
    + rules.filter((r) => r.k === k).length
    + conv.filter((e) => e.type === k).length;
}

/** The icon key. Only the marks that actually carry meaning for a reader — the
 *  long tail (blip, flush, max-utterance, every conv-state transition) still
 *  renders and still explains itself on hover, but listing all of them turns the
 *  key into a wall and buries the six that matter. */
const KEY_MARKS: Array<[string, string, string]> = [
  ['▶', 'speech starts', 'speech-on'],
  ['⚡', 'barge-in onset fired', 'onset'],
  ['✂', 'barge confirmed → cut', 'sustained'],
  ['⏳', 'silence countdown armed', 'endpoint-arm'],
  ['✔', 'EOU hint (semantic done)', 'eou-hint'],
  ['■', 'utterance committed → STT', 'endpoint'],
  ['✕', 'clip dropped before STT', 'stt:drop'],
  ['🚦', 'addressed verdict', 'addr'],
  ['📝', 'transcript existed', 'stt:final'],
  ['🛑', 'reply cut short', 'stop'],
];

const MARK_ICON: Record<string, string> = {
  'speech-on': '▶', onset: '⚡', sustained: '✂', 'endpoint-arm': '⏳', blip: '·', 'eou-hint': '✔',
  endpoint: '■', 'max-utterance': '⧉', flush: '⇥', 'min-utterance': '✕',
};
const RULE_ICON: Record<string, string> = {
  'stt-final': '📝', 'voice-end': '⌁', 'turn-start': '▷', 'first-token': '✦', 'turn-end': '◁',
  settled: '⏹', stop: '🛑',
};
const CONV_ICON: Record<string, string> = {
  'vad:onset': '⚡', 'vad:sustained': '✂', 'stt:final': '📝', 'stt:empty': '∅', 'stt:drop': '✕',
  'stt:withheld': '⊘', 'stt:unreachable': '⚠', addr: '🚦',
  'conv:listening': '👂', 'conv:thinking': '🧠', 'conv:speaking': '🔊',
  'conv:followup': '↩', 'conv:idle': '💤',
  'phone:tts-play-start': '▶', 'phone:tts-pause': '⏸', 'phone:tts-resume': '⏵',
  'phone:speech-status': '📢', 'phone:speak-edge': '│', 'phone:face-state': '🙂',
};

/** Conv-events that belong ON this timeline, fetched for the audio's own window.
 *  Returns them relative to t0 so callers never redo the arithmetic. */
export function useConvEvents(bot: string | undefined, t0: number, durationMs: number): ConvEvent[] {
  const [evs, setEvs] = useState<ConvEvent[]>([]);
  useEffect(() => {
    if (!bot) return;
    let dead = false;
    api.get<{ events: ConvEvent[] }>(
      `/observability/conv-events?bot=${encodeURIComponent(bot)}&from=${t0}&to=${t0 + durationMs}&limit=400`,
    ).then((r) => { if (!dead) setEvs(r.events ?? []); }).catch(() => { /* the graph still stands alone */ });
    return () => { dead = true; };
  }, [bot, t0, durationMs]);
  return evs;
}
