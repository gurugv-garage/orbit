/**
 * capabilities — the things perception can DO, and what implements each one.
 *
 * A capability (vision, speech, voice-id, face, enricher, summarizer) is an ABILITY,
 * deliberately NOT a position in a pipeline: the same vision describer serves the live
 * loop, a Studio replay and a batch reprocess, so naming it after where it happens to
 * sit would be wrong the moment a second caller appears. A pipeline step USES a
 * capability. Only that reusable layer is modelled here — the perception pipeline is
 * currently its only consumer, so a separate step/capability split would be structure
 * with nothing yet to justify it.
 *
 * (Not "module" or "component": both are taken — `modules/` are bus-topic-owning server
 * modules, and a BotComponent is a physical endpoint in the domain vocabulary.)
 *
 * Each capability is served by a PROVIDER, and providers differ in what they need:
 * an API call, a sidecar process, an in-process library, a model server we do not
 * manage. Those facts used to be written three times — in the processor, in the REST
 * route, and in the console, which hardcoded `s.name === 'vision'` to guess which
 * sidecar a choice implied — so adding a provider meant editing three places and
 * hoping they agreed.
 *
 * Listing EVERY capability, not just the switchable ones, is deliberate: "what runs this
 * stage, and what does it cost" is the question, and a capability with one fixed
 * implementation still has an answer worth showing. Today the summarizer is an API
 * call and face is an in-process library; tomorrow either could gain a local option,
 * and that is a registry edit rather than new UI.
 *
 * So: providers are DECLARED here, once. Each says what it costs, whether it needs a
 * sidecar, and what it requires to run at all. Everything else — the REST payload, the
 * console dropdown, the "this needs a sidecar and the sidecar is stopped" warning — is
 * derived from this table rather than restated.
 *
 * What belongs here vs in prefs.ts:
 *   here    — the OPTIONS. Which providers exist, their shape, their requirements.
 *             Static: it changes when we ship code, not when a user clicks.
 *   prefs   — the CHOICE. Which provider is selected right now. Durable, user-set.
 *
 * Deliberately NOT wired into the device config registry: that pushes keys to
 * firmware/apps. These are station-local runtime choices with no device meaning.
 */

/**
 * WHAT A PROVIDER NEEDS BEFORE IT CAN RUN — the part that varies, and the part the
 * console has to render.
 *
 * Modelled as a list of REQUIREMENTS rather than a `kind` enum on purpose. A closed
 * enum ('api' | 'sidecar') would have to grow a case — and every switch over it would
 * have to grow a branch — the first time a provider is an Ollama server, a llama.cpp
 * process, or a remote box we do not manage. A requirement is instead a small record
 * saying "this thing must be true, here is how to check it, here is who can fix it",
 * and unknown requirement types degrade to "shown but not actionable" rather than to
 * a crash or a silently missing warning.
 */
export type Requirement =
  /** an env var must be non-empty (an API key, a base URL) */
  | { type: 'env'; keys: string[] }
  /** a sidecar WE supervise must be running — the console can start/stop it */
  /** `sharedWith` names the CAPABILITY that owns this process, when several nodes ride in
   *  one sidecar (voice-id lives inside the speech sidecar). Without it the console
   *  shows two rows each offering to restart "the speech sidecar", implying two
   *  processes where there is one. */
  | { type: 'sidecar'; name: string; ramMb?: number; sharedWith?: string }
  /** an HTTP service must answer, but we do not manage its lifecycle: Ollama,
   *  llama.cpp, vLLM, a colleague's GPU box. The console can only report it. */
  | { type: 'service'; label: string; healthUrl: string; hint?: string }
  /** a platform constraint we cannot fix from the UI (Apple Silicon, a GPU) */
  | { type: 'platform'; label: string }
  /** an in-process library — no extra process, but it does cost RAM in ours */
  | { type: 'inproc'; label: string; ramMb?: number };

export interface Provider {
  /** stable id, stored in prefs and sent over REST */
  id: string;
  /** short label for a dropdown */
  label: string;
  /** one line explaining the trade — shown as the option's title */
  note: string;
  /** everything that must hold for this provider to work. Empty = always available. */
  requires?: Requirement[];
  /** the provider to fall back to when a requirement is unmet — never leave a
   *  capability dead because a key is missing. */
  fallback?: string;
  /** rough running cost, for the console. Free/local providers omit it. */
  costPerMonth?: string;
  /** models this provider can load, when that is a separate choice from the provider. */
  models?: { id: string; label: string; note?: string }[];
}

/** Does this provider need a process/service, i.e. is it more than an API call? The
 *  console uses this to decide whether to show lifecycle controls at all. */
export const needsProcess = (p: Provider): boolean =>
  (p.requires ?? []).some((r) => r.type === 'sidecar' || r.type === 'service');

/** The sidecar this provider implies, if any — the fact the console used to hardcode. */
export const providerSidecar = (p: Provider): string | undefined =>
  (p.requires ?? []).find((r): r is Extract<Requirement, { type: 'sidecar' }> =>
    r.type === 'sidecar')?.name;

export interface Capability {
  /** stable id — also the prefs key prefix and the REST path segment */
  id: string;
  label: string;
  icon: string;
  /** what this capability does, in one line, for the console */
  purpose: string;
  /** a fuller explanation — what it consumes, what it produces, why you would care.
   *  Shown under the row so the panel teaches the pipeline, not just configures it. */
  detail?: string;
  /** true when this capability can be turned OFF independently of which provider serves it.
   *  A node can be configured and still not be running — the enricher was showing a
   *  healthy green while switched off, because the model had no way to say so. */
  toggleable?: boolean;
  /** display order — roughly the order data flows through the live pipeline */
  order: number;
  providers: Provider[];
  /** prefs key holding the selected provider id */
  prefKey?: string;
  /** env var supplying the boot default when nothing is saved */
  envKey?: string;
  defaultProvider: string;
  /** false when there is exactly one implementation today — the row still shows what
   *  runs and what it costs, it just has nothing to choose. */
  switchable?: boolean;
}

export const CAPABILITIES: Capability[] = [
  {
    id: 'vision', label: 'vision', icon: '👁', order: 1, switchable: true, toggleable: true,
    purpose: 'Describes what is happening in a window of camera frames.',
    detail: 'Samples a few frames from the live video, and writes one sentence about what '
      + 'changed. Runs behind gates — a change detector, an embedding compare and a reuse '
      + 'cache — so a static scene costs nothing: roughly 98% of probes never reach a model. '
      + 'Switch it OFF to blind the pipeline entirely: no steady loop and no on-demand look, '
      + 'so no 👁 records are produced and the summarizer fuses speech/faces alone.',
    prefKey: 'vision.engine', envKey: 'VISION_ENGINE', defaultProvider: 'gemini',
    providers: [
      {
        id: 'gemini', label: 'gemini',
        note: 'In-process API call — no sidecar, no local RAM, runs anywhere.',
        requires: [{ type: 'env', keys: ['GEMINI_API_KEY'] }],
        fallback: 'qwen', costPerMonth: '~Rs 76',
        models: [
          { id: 'gemini-2.5-flash-lite', label: 'flash-lite', note: '~Rs 76/mo · cheapest measured' },
          { id: 'gemini-2.5-flash', label: 'flash', note: '~Rs 291/mo · richer detail' },
        ],
      },
      {
        id: 'qwen', label: 'qwen',
        note: 'Local MLX sidecar — free and offline, but Apple Silicon only.',
        requires: [
          { type: 'sidecar', name: 'vision', ramMb: 3600 },
          { type: 'platform', label: 'Apple Silicon (MLX)' },
        ],
      },
    ],
  },
  {
    id: 'speech', label: 'speech', icon: '🎙', order: 2, switchable: true,
    purpose: 'Transcribes an utterance, and returns the tells the hallucination gates read.',
    detail: 'Turns an endpointed utterance into text. The engine matters beyond accuracy: '
      + 'whisper reports avg_logprob and no_speech_prob, which the hallucination gates use '
      + 'to bin a transcript as clean/shaky/garbage. Parakeet reports its own token '
      + 'confidence instead, so the gates tier on that.',
    prefKey: 'stt.engine', envKey: 'PERCEPTION_STT_ENGINE', defaultProvider: 'parakeet',
    providers: [
      {
        id: 'parakeet', label: 'parakeet',
        note: 'Faster, better on Indian-accented English. Gated on its own token confidence.',
        requires: [
          { type: 'sidecar', name: 'speech', ramMb: 900 },
          { type: 'platform', label: 'Apple Silicon (MLX)' },
        ],
      },
      {
        id: 'whisper', label: 'whisper',
        note: "Gated on Whisper's own logprob + no-speech rule and compression ratio.",
        requires: [{ type: 'sidecar', name: 'speech', ramMb: 1500 }],
        models: [
          { id: 'mlx-community/whisper-small.en-mlx', label: 'small.en', note: 'default · fastest' },
          { id: 'mlx-community/whisper-medium.en-mlx', label: 'medium.en', note: 'more accurate, slower' },
          { id: 'mlx-community/whisper-large-v3-turbo', label: 'large-v3-turbo', note: 'most accurate' },
        ],
      },
    ],
  },
  {
    id: 'voiceid', label: 'voice id', icon: '🗣', order: 3, defaultProvider: 'titanet',
    envKey: 'PERCEPTION_VOICE_ID', prefKey: 'voiceid.enabled', toggleable: true,
    purpose: 'Fingerprints the speaker so an utterance can be attributed to a person.',
    detail: 'Produces a 192-dim voice embedding per utterance, matched against the voice '
      + 'gallery to answer "who said that". Runs only on final commits, never on interims.',
    providers: [
      {
        id: 'titanet', label: 'titanet',
        note: 'sherpa-onnx TitaNet, CPU ONNX. Loaded INSIDE the speech sidecar process '
          + '(--embed-model), so it is independent of which STT engine is selected — and '
          + 'there is no separate process to start or stop.',
        requires: [{ type: 'sidecar', name: 'speech', ramMb: 90, sharedWith: 'speech' }],
      },
    ],
  },
  {
    id: 'face', label: 'face', icon: '👤', order: 4, defaultProvider: 'faceapi',
    purpose: 'Detects and recognises faces; also names who is in frame for the vision prompt.',
    detail: 'Detects faces, matches them against the face gallery, and reads expression. Its '
      + 'names are also fed INTO the vision prompt, which is how the describer can say '
      + '"Guru is walking up the stairs" instead of "the person".',
    providers: [
      {
        id: 'faceapi', label: 'face-api',
        note: 'In-process @vladmandic/face-api on tfjs-node (CPU). No sidecar, no API cost.',
        requires: [{ type: 'inproc', label: 'face-api / tfjs-node', ramMb: 150 }],
      },
    ],
  },
  {
    id: 'enricher', label: 'enricher', icon: '👂', order: 5, defaultProvider: 'gemini',
    purpose: 'Re-reads significant audio for a cleaner transcript, diarization and an acoustic read.',
    detail: 'A second pass over audio the live path already transcribed: a cleaner '
      + 'transcript with speaker labels, plus a read of non-speech sound. Costs an API call '
      + 'per window, so the trigger paths are switchable: speech is the real-words path, '
      + 'non-speech also enriches ambient sound (off by default — it rarely carries value '
      + 'and every window is a paid call).',
    toggleable: true,
    providers: [
      {
        id: 'gemini', label: 'gemini',
        note: 'API call over the captured audio window.',
        requires: [{ type: 'env', keys: ['GEMINI_API_KEY'] }],
        models: [
          { id: 'gemini-2.5-flash-lite', label: 'flash-lite', note: 'cheapest' },
          { id: 'gemini-2.5-flash', label: 'flash', note: 'richer' },
        ],
      },
    ],
  },
  {
    id: 'summarizer', label: 'summarizer', icon: '◇', order: 6, defaultProvider: 'gemini',
    toggleable: true,
    purpose: 'Fuses the other nodes\' records into one narrative for a window.',
    detail: 'Reads the records the other nodes produced for a span and writes the paragraph '
      + 'the bot actually remembers. Text only — it never sees raw frames or audio. '
      + 'The switch here is the AUTOMATIC one: off stops the background timer, so no '
      + 'summary is produced (and no call paid for) unless you ask. Clicking Summarize in '
      + 'the Studio always works — that is a manual trigger, not automatic behaviour.',
    providers: [
      {
        id: 'gemini', label: 'gemini',
        note: 'API call over the window\'s records. Text only — it never sees raw frames.',
        requires: [{ type: 'env', keys: ['GEMINI_API_KEY'] }],
        models: [
          { id: 'gemini-2.5-flash', label: 'flash', note: 'default' },
          { id: 'gemini-2.5-flash-lite', label: 'flash-lite', note: 'cheaper, terser' },
        ],
      },
    ],
  },
];


export const capability = (id: string): Capability | undefined =>
  CAPABILITIES.find((c) => c.id === id);

/** The registry's declared prefs key for a capability, so implementations READ the
 *  declaration instead of re-typing the same string. They were two unlinked copies:
 *  the registry said `prefKey: 'vision.engine'` while vision-snapshot.ts hardcoded
 *  'vision.engine' independently — nothing kept them in step, and a typo in either
 *  would have silently split the setting in two. */
export function prefKeyOf(capId: string, suffix?: string): string {
  const c = capability(capId);
  const base = c?.prefKey ?? `${capId}.provider`;
  return suffix ? `${base.split('.')[0]}.${suffix}` : base;
}

/** The registry's declared env var for a capability's boot default. */
export const envKeyOf = (capId: string): string | undefined => capability(capId)?.envKey;

export const provider = (capId: string, provId: string): Provider | undefined =>
  capability(capId)?.providers.find((p) => p.id === provId);

/** Requirements that are NOT satisfied right now, each with a human reason.
 *  `sidecar` and `platform` are not checked here: a stopped sidecar is a fixable
 *  runtime state the console reports (with buttons), not a reason to refuse the
 *  choice, and platform is checked where it can actually be observed. */
export function unmetRequirements(p: Provider): { req: Requirement; reason: string }[] {
  const out: { req: Requirement; reason: string }[] = [];
  for (const r of p.requires ?? []) {
    if (r.type === 'env') {
      const missing = r.keys.filter((k) => !process.env[k]);
      if (missing.length) out.push({ req: r, reason: `missing ${missing.join(', ')}` });
    }
  }
  return out;
}

/** Can this provider run at all (ignoring fixable runtime state)? */
export const providerReady = (p: Provider): boolean => unmetRequirements(p).length === 0;

/** The provider that will ACTUALLY run: the selected one, or its declared fallback when
 *  its requirements are unmet. Returns the reason so the console can say why, rather
 *  than silently serving something other than what the user picked. */
export function resolveProvider(
  capId: string, selected: string,
): { effective: string; degraded?: string } {
  const p = provider(capId, selected);
  if (!p) return { effective: selected };
  const unmet = unmetRequirements(p);
  if (!unmet.length) return { effective: selected };
  const why = unmet.map((u) => u.reason).join('; ');
  if (!p.fallback) return { effective: selected, degraded: why };
  return { effective: p.fallback, degraded: `${selected}: ${why} — falling back to ${p.fallback}` };
}
