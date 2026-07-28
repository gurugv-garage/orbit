/**
 * capabilities — one declaration of "what can do this job, and what does it need".
 *
 * A perception capability (vision, speech, …) can be served by several PROVIDERS, and
 * providers differ in kind: some are an API call, some need a local sidecar process
 * loaded with a model. Until now every one of those facts was written three times —
 * in the processor that calls the model, in the REST route, and again in the console,
 * which hardcoded `s.name === 'vision'` to guess which sidecar a choice implied. Add a
 * fourth provider tomorrow and you edit all three places and hope they agree.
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
  | { type: 'sidecar'; name: string; ramMb?: number }
  /** an HTTP service must answer, but we do not manage its lifecycle: Ollama,
   *  llama.cpp, vLLM, a colleague's GPU box. The console can only report it. */
  | { type: 'service'; label: string; healthUrl: string; hint?: string }
  /** a platform constraint we cannot fix from the UI (Apple Silicon, a GPU) */
  | { type: 'platform'; label: string };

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
  providers: Provider[];
  /** prefs key holding the selected provider id */
  prefKey: string;
  /** env var supplying the boot default when nothing is saved */
  envKey: string;
  defaultProvider: string;
}

export const CAPABILITIES: Capability[] = [
  {
    id: 'vision',
    label: 'vision',
    icon: '👁',
    purpose: 'Describes what is happening in a window of camera frames.',
    prefKey: 'vision.engine',
    envKey: 'VISION_ENGINE',
    defaultProvider: 'gemini',
    providers: [
      {
        id: 'gemini',
        label: 'gemini',
        note: 'In-process API call — no sidecar, no local RAM, runs anywhere.',
        requires: [{ type: 'env', keys: ['GEMINI_API_KEY'] }],
        fallback: 'qwen',
        costPerMonth: '~Rs 76',
        models: [
          { id: 'gemini-2.5-flash-lite', label: 'flash-lite', note: '~Rs 76/mo · cheapest measured' },
          { id: 'gemini-2.5-flash', label: 'flash', note: '~Rs 291/mo · richer detail' },
        ],
      },
      {
        id: 'qwen',
        label: 'qwen',
        note: 'Local MLX sidecar — free and offline, but Apple Silicon only.',
        requires: [
          { type: 'sidecar', name: 'vision', ramMb: 3600 },
          { type: 'platform', label: 'Apple Silicon (MLX)' },
        ],
      },
    ],
  },
  {
    id: 'speech',
    label: 'speech',
    icon: '🎙',
    purpose: 'Transcribes an utterance, and returns the tells the hallucination gates read.',
    prefKey: 'stt.engine',
    envKey: 'PERCEPTION_STT_ENGINE',
    defaultProvider: 'parakeet',
    providers: [
      {
        id: 'parakeet',
        label: 'parakeet',
        note: 'Faster, better on Indian-accented English. Gated on its own token confidence.',
        requires: [
          { type: 'sidecar', name: 'speech', ramMb: 900 },
          { type: 'platform', label: 'Apple Silicon (MLX)' },
        ],
      },
      {
        id: 'whisper',
        label: 'whisper',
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
];

export const capability = (id: string): Capability | undefined =>
  CAPABILITIES.find((c) => c.id === id);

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
