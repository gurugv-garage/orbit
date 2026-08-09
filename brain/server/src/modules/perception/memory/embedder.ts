/**
 * The production embedder for belief semantic recall (memory-v2 §4.7) —
 * Gemini's embeddings API. Reuses the GEMINI_API_KEY already in `.env` (no new
 * sidecar) and is cheap at our scale.
 *
 * VERSIONED (the v2 change): the embedder reports the model id it is using, and
 * the store stamps that on every vector. v1 stored bare blobs, so changing
 * MEMORY_EMBED_MODEL silently made every existing vector a different length —
 * cosine returned 0 for all of them, semantic recall quietly degraded to
 * recency, and nothing logged it. Now a model change simply re-queues the store
 * for backfill.
 *
 * Graceful: returns null on any failure (no key, network, bad response). The
 * store writes the belief anyway — insert-first — and the backfill retries.
 * Never throws into the caller.
 */

import { reportGeminiCost } from '../cost-report.js';

export const EMBED_MODEL = process.env.MEMORY_EMBED_MODEL ?? 'gemini-embedding-001';
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

function geminiKey(): string | undefined {
  return process.env.GEMINI_API_KEY_PAID_ACC || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
}

/** Text → vector, or null. */
export type EmbedFn = (text: string) => Promise<Float32Array | null>;

/** An embedder that knows WHICH model it is (so vectors can be stamped). */
export interface VersionedEmbedder { model: string; embed: EmbedFn }

export function geminiEmbedder(model = EMBED_MODEL): VersionedEmbedder {
  return {
    model,
    async embed(text: string): Promise<Float32Array | null> {
      const key = geminiKey();
      if (!key || !text.trim()) return null;
      try {
        const r = await fetch(`${BASE}/${model}:embedContent?key=${key}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: `models/${model}`, content: { parts: [{ text }] } }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!r.ok) return null;
        const data = (await r.json()) as { embedding?: { values?: number[] } };
        const values = data?.embedding?.values;
        if (!Array.isArray(values) || values.length === 0) return null;
        // COST: embedContent returns no usageMetadata, so v1's pass-through
        // metered nothing at all (silently $0 in the Cost tab, forever). Bill an
        // ESTIMATE instead — ~4 chars/token, output not billed for embeddings —
        // and label it so nobody mistakes it for a measured number.
        reportGeminiCost('station', model, 'mem-embed~', { promptTokenCount: Math.ceil(text.length / 4) }, Date.now());
        return Float32Array.from(values);
      } catch {
        return null;
      }
    },
  };
}

/** A no-op embedder (tests, or a station with no key): everything unembedded,
 *  which the ranker handles as neutral relevance rather than burying rows. */
export function nullEmbedder(model = 'none'): VersionedEmbedder {
  return { model, embed: async () => null };
}
