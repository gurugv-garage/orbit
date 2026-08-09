/**
 * The LOCAL text embedder — all-MiniLM-L6-v2 (384-d) via onnxruntime-node,
 * in-process, no network. This is the default embedder for belief semantic
 * recall; the Gemini one (embedder.ts) stays as a fallback.
 *
 * Why local is the right default here, in order of how much it matters:
 *
 *   1. PRIVACY. Every belief claim and every recall query is the contents of a
 *      person's memory — "my birthday is August 6th", "my sister is a dancer".
 *      Sending that to a third party to compute a similarity number is a poor
 *      trade when a 90MB model on the same machine does it.
 *   2. LATENCY. Gemini's embedding call measured 580–745ms live (2026-08-09),
 *      which is far too much to put in front of a reply; this runs in ~5–15ms,
 *      which is cheap enough for the turn path itself.
 *   3. OFFLINE. No key, no quota, no network dependency — the bot's memory
 *      keeps working on a dead link, which is exactly when a robot in someone's
 *      house should still know who they are.
 *
 * Cost was never the argument: Gemini embeddings ran ~$0.0017 for the whole
 * 763-belief store.
 *
 * Same shape as the vision change-gate (perception/embed.ts): the ONNX file is
 * exported once by scripts/export-minilm.py (auto-run on first use), gitignored
 * because it's a deterministic export rather than source, and a load failure is
 * LOUD — the store falls back to the remote embedder rather than silently
 * degrading to no semantic recall.
 *
 * Pooling and L2 normalization live INSIDE the exported graph, so this file
 * only tokenizes, runs, and hands back the vector.
 */

import * as ort from 'onnxruntime-node';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WordPiece } from './wordpiece.js';
import type { VersionedEmbedder } from './embedder.js';

const MODEL_PATH = fileURLToPath(new URL('../../../../models/embed/minilm-l6-v2.onnx', import.meta.url));
const VOCAB_PATH = fileURLToPath(new URL('../../../../models/embed/minilm-vocab.txt', import.meta.url));
const EXPORT_SCRIPT = fileURLToPath(new URL('../../../../scripts/export-minilm.py', import.meta.url));

/** The model id stamped on every vector it produces (memory-v2 §4.7). Changing
 *  the model changes this string, which re-queues the store for backfill. */
export const LOCAL_EMBED_MODEL = 'minilm-l6-v2';

let session: ort.InferenceSession | null = null;
let tokenizer: WordPiece | null = null;
let state: 'unloaded' | 'ok' | 'failed' = 'unloaded';

export function localEmbedStatus(): { model: string; state: typeof state } {
  return { model: LOCAL_EMBED_MODEL, state };
}

/** Export the model on first use — the same one-shot bootstrap the vision gate
 *  uses, so a fresh clone works without a manual step. */
async function ensureModel(): Promise<boolean> {
  if (existsSync(MODEL_PATH) && existsSync(VOCAB_PATH)) return true;
  console.log('[memory] MiniLM ONNX not found — exporting once (scripts/export-minilm.py)…');
  try {
    // `await import`, never `require`: this package is ESM, so a require() here
    // throws on the first fresh clone and the export silently never happens —
    // leaving the store permanently on the remote fallback.
    const { execFileSync } = await import('node:child_process');
    execFileSync(process.env.PERCEPTION_PYTHON ?? 'python3', [EXPORT_SCRIPT], { stdio: 'inherit', timeout: 900_000 });
  } catch (err) {
    console.error(`[memory] MiniLM export FAILED (${String(err).slice(0, 120)}) — `
      + 'falling back to the remote embedder. Run `python3 scripts/export-minilm.py` to fix.');
    return false;
  }
  return existsSync(MODEL_PATH) && existsSync(VOCAB_PATH);
}

async function load(): Promise<boolean> {
  if (state === 'ok') return true;
  if (state === 'failed') return false;
  try {
    if (!(await ensureModel())) { state = 'failed'; return false; }
    tokenizer = new WordPiece(readFileSync(VOCAB_PATH, 'utf8').split('\n'));
    session = await ort.InferenceSession.create(MODEL_PATH, {
      // one thread is plenty for a 22M-param model on short strings, and it
      // keeps the embedder from fighting the live media pipeline for cores
      intraOpNumThreads: 1, graphOptimizationLevel: 'all',
    });
    state = 'ok';
    console.log(`[memory] ✅ local text embedder ready — ${LOCAL_EMBED_MODEL} (${tokenizer.size} tokens, 384-d)`);
    return true;
  } catch (err) {
    state = 'failed';
    console.error(`[memory] local text embedder FAILED to load: ${String(err).slice(0, 160)} — using the remote embedder`);
    return false;
  }
}

/** Embed one string; null if the model isn't usable (the caller falls back). */
async function embedOne(text: string): Promise<Float32Array | null> {
  if (!(await load()) || !session || !tokenizer) return null;
  const t = text.trim();
  if (!t) return null;
  try {
    const { ids, attention } = tokenizer.encode(t);
    const len = ids.length;
    const big = (arr: number[]) => BigInt64Array.from(arr.map((n) => BigInt(n)));
    const feeds: Record<string, ort.Tensor> = {
      input_ids: new ort.Tensor('int64', big(ids), [1, len]),
      attention_mask: new ort.Tensor('int64', big(attention), [1, len]),
      token_type_ids: new ort.Tensor('int64', big(ids.map(() => 0)), [1, len]),
    };
    const out = await session.run(feeds);
    const data = out.embedding?.data as Float32Array | undefined;
    return data ? Float32Array.from(data) : null;
  } catch (err) {
    console.warn(`[memory] local embed failed (one call): ${String(err).slice(0, 120)}`);
    return null;
  }
}

/**
 * The local embedder, with an optional REMOTE FALLBACK. If the ONNX model can't
 * load (no python, export failed), we use the fallback rather than leaving the
 * store without semantic recall — but the model id then reports the fallback's,
 * so vectors stay honestly labelled and the backfill re-embeds if it later
 * starts working.
 */
export function localEmbedder(fallback?: VersionedEmbedder): VersionedEmbedder {
  return {
    get model() { return state === 'failed' && fallback ? fallback.model : LOCAL_EMBED_MODEL; },
    async embed(text: string): Promise<Float32Array | null> {
      const vec = await embedOne(text);
      if (vec) return vec;
      return state === 'failed' && fallback ? fallback.embed(text) : null;
    },
  };
}
