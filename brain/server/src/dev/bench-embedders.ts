/**
 * EMBEDDER A/B — does switching belief recall to the local model cost us
 * retrieval quality? (memory-v2 §5.1)
 *
 * Runs the SAME probe queries against the SAME real beliefs under both
 * embedders and reports, per query, where the belief a person would expect
 * lands. Quality here is not cosine magnitude — the two models are not on a
 * comparable scale — it is RANK: does the right answer come first?
 *
 *     npx tsx src/dev/bench-embedders.ts <db-path> [sample]
 *
 * Uses a COPY of the store, never the live file.
 */

import Database from 'better-sqlite3';
import { loadDotEnv } from '../core/env.js';
import { BeliefStore, cosine, type Belief } from '../modules/perception/memory/belief.js';
import { geminiEmbedder } from '../modules/perception/memory/embedder.js';
import { localEmbedder } from '../modules/perception/memory/local-embedder.js';
import { rankBeliefs, lexicalRelevance } from '../modules/perception/memory/ranker.js';

// a standalone script gets no .env from main.ts — without this the remote
// embedder silently returns null for everything and the comparison is a lie
loadDotEnv(new URL('../../../.env', import.meta.url).pathname);

const DB = process.argv[2] ?? '';
const SAMPLE = Number(process.argv[3] ?? 200);
const BOT = 'dock-redmi';

/** What a person would ask, and the belief text they'd expect back. */
// The probes match by SHAPE, never by a household member's name or address —
// this is a public repo (root CLAUDE.md), and a regex over "sister" tests the
// ranker exactly as well as one over a real name.
const PROBES: Array<{ q: string; want: RegExp }> = [
  { q: 'when is my birthday?', want: /birthday is August 6th/i },
  { q: 'what should you call me?', want: /Creator/i },
  { q: 'where do I live?', want: /located in|lives in|home is/i },
  { q: 'what do I do for work?', want: /engineer|robot|work/i },
  { q: 'do I like tea or coffee?', want: /tea|coffee/i },
  { q: 'tell me about my sister', want: /sister/i },
  { q: 'what did I ask you to send to slack?', want: /slack/i },
  { q: 'am I married? who is my wife?', want: /wife|married|spouse/i },
];

async function main() {
  if (!DB) { console.error('usage: bench-embedders.ts <db-path> [sample]'); process.exit(1); }
  const store = new BeliefStore(new Database(DB));
  const all = store.list({ botId: BOT, limit: 10_000 });

  // Sample: every belief a probe could plausibly want, plus filler up to SAMPLE
  // so the ranking task is realistically hard (a 10-row store proves nothing).
  const wanted = all.filter((b) => PROBES.some((p) => p.want.test(b.claim)));
  const filler = all.filter((b) => !wanted.includes(b)).slice(0, Math.max(0, SAMPLE - wanted.length));
  const sample = [...wanted, ...filler];
  console.log(`\n${sample.length} beliefs sampled (${wanted.length} probe-relevant) from ${all.length}\n`);

  const local = localEmbedder();
  const remote = geminiEmbedder();

  // ── embed the sample under both models, timing each ──────────────────────
  const vecs = new Map<string, { local: Float32Array | null; remote: Float32Array | null }>();
  const t0 = Date.now();
  for (const b of sample) vecs.set(b.id, { local: await local.embed(`${b.subject}: ${b.claim}`), remote: null });
  const localMs = Date.now() - t0;
  const t1 = Date.now();
  for (let i = 0; i < sample.length; i += 8) {
    const batch = sample.slice(i, i + 8);
    const got = await Promise.all(batch.map((b) => remote.embed(`${b.subject}: ${b.claim}`)));
    batch.forEach((b, j) => { vecs.get(b.id)!.remote = got[j] ?? null; });
  }
  const remoteMs = Date.now() - t1;

  console.log(`corpus embed: local ${localMs}ms (${(localMs / sample.length).toFixed(1)}ms/belief, 1 at a time)`);
  console.log(`              gemini ${remoteMs}ms (${(remoteMs / sample.length).toFixed(1)}ms/belief, 8 concurrent)\n`);

  const rank = (rows: Belief[], vecOf: (b: Belief) => Float32Array | null, qv: Float32Array | null, q: string, want: RegExp) => {
    const cands = rows.map((b) => ({ ...b, vector: vecOf(b) }));
    const ranked = rankBeliefs(cands, qv, {}, Date.now(), 20, q);
    const at = ranked.findIndex((r) => want.test(r.belief.claim));
    return { at: at >= 0 ? at + 1 : 0, top: ranked[0]?.belief.claim ?? '' };
  };

  let qLocalMs = 0, qRemoteMs = 0;
  const score = { local: 0, remote: 0, lexical: 0, combined: 0 };
  console.log('query                                    │ local │ gemini │ lexical │ SHIPPED');
  console.log('─────────────────────────────────────────┼───────┼────────┼─────────┼────────');
  for (const p of PROBES) {
    const a = Date.now(); const lv = await local.embed(p.q); qLocalMs += Date.now() - a;
    const b = Date.now(); const rv = await remote.embed(p.q); qRemoteMs += Date.now() - b;

    const L = rank(sample, (x) => vecs.get(x.id)!.local, lv, '', p.want);
    const R = rank(sample, (x) => vecs.get(x.id)!.remote, rv, '', p.want);
    const X = rank(sample, () => null, null, p.q, p.want);      // lexical alone
    const C = rank(sample, (x) => vecs.get(x.id)!.local, lv, p.q, p.want);  // SHIPPED: both
    if (L.at === 1) score.local++;
    if (R.at === 1) score.remote++;
    if (X.at === 1) score.lexical++;
    if (C.at === 1) score.combined++;
    const fmt = (n: number) => (n === 0 ? ' miss' : `#${String(n).padStart(3)}`);
    console.log(`${p.q.slice(0, 40).padEnd(40)} │ ${fmt(L.at)} │  ${fmt(R.at)} │ ${fmt(X.at)} │ ${fmt(C.at)}`);
  }

  console.log(`\ntop-1 hits: local-vec ${score.local}/${PROBES.length} · gemini-vec ${score.remote}/${PROBES.length}`
    + ` · lexical ${score.lexical}/${PROBES.length} · SHIPPED (max of local+lexical) ${score.combined}/${PROBES.length}`);
  console.log(`query embed latency: local ${(qLocalMs / PROBES.length).toFixed(0)}ms · gemini ${(qRemoteMs / PROBES.length).toFixed(0)}ms`);

  // a sanity check that the lexical tier and the semantic one disagree usefully
  const example = sample.find((b) => /birthday is August 6th/i.test(b.claim));
  if (example) {
    console.log(`\nlexical relevance of "what is special about today" → "${example.claim.slice(0, 40)}": `
      + lexicalRelevance('what is special about today', example.subject, example.claim).toFixed(2)
      + '  (this is the case only embeddings can catch)');
  }
}

void main();
