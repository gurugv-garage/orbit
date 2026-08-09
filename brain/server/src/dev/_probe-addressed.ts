/**
 * PROBE (not wired into anything): could local embeddings decide "was orbit
 * addressed?" better than today's rules, on the 178-utterance labeled set from
 * the should-respond work (docs/findings/should-respond-gate/labeled_set.jsonl)?
 *
 *     npx tsx src/dev/_probe-addressed.ts
 *
 * Text only, deliberately — no voice, no confTier, no context — so the number
 * answers exactly one question: how much signal is in the WORDS alone.
 *
 * Result on 2026-08-09 (leave-one-out, so nothing is scored on itself):
 *
 *   deployed dock (what it did)    P 0.37  R 0.60  F1 0.46   missed 14, wrongly answered 36
 *   wake-phrase rule               P 1.00  R 0.29  F1 0.44   missed 25, wrongly answered  0
 *   embedding kNN (k=5)            P 0.87  R 0.77  F1 0.82   missed  8, wrongly answered  4
 *   nearest-centroid               P 0.57  R 0.71  F1 0.63   missed 10, wrongly answered 19
 *
 * i.e. ~9× fewer wrong answers than the deployed gate AND fewer misses, at
 * ~4.5ms per utterance. Worth noting against the July conclusion that
 * off-the-shelf small models were ≈random zero-shot and would need fine-tuning:
 * kNN needs no training at all — the labeled set IS the model.
 *
 * CAVEATS this does not paper over: 178 samples with 35 positives is small, the
 * neighbours come from one household (personalisation, and drift), and the
 * misses are the context-dependent follow-ups ("Actually the green cup.") that
 * no amount of text-alone will fix — those need the window signal.
 */
import { readFileSync } from 'node:fs';
import { localEmbedder } from '../modules/perception/memory/local-embedder.js';
import { cosine } from '../modules/perception/memory/belief.js';

interface Row { text: string; label_respond: number; gt_ran: boolean; confTier: string; voice: string }

const PATH = '/Users/guru/garage/orbit/docs/findings/should-respond-gate/labeled_set.jsonl';
const rows: Row[] = readFileSync(PATH, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Row);
const y = rows.map((r) => Number(r.label_respond));

function score(name: string, pred: number[]): void {
  let tp = 0, fp = 0, fn = 0;
  pred.forEach((p, i) => {
    if (p && y[i]) tp++; else if (p && !y[i]) fp++; else if (!p && y[i]) fn++;
  });
  const prec = tp / (tp + fp) || 0, rec = tp / (tp + fn) || 0;
  const f1 = (2 * prec * rec) / (prec + rec) || 0;
  console.log(`${name.padEnd(30)} P ${prec.toFixed(2)}  R ${rec.toFixed(2)}  F1 ${f1.toFixed(2)}`
    + `   (missed ${fn} real asks, answered ${fp} it shouldn't have)`);
}

const WAKE = /\b(hey|hi|ok|okay)?\s*(orbit|albert|robert|robot)\b/i;

/** k nearest labeled neighbours vote, excluding the point itself. */
function knn(vecs: Array<Float32Array | null>, i: number, k: number): number {
  if (!vecs[i]) return 0;
  const sims = rows.map((_, j) => (i === j || !vecs[j] ? -2 : cosine(vecs[i]!, vecs[j]!)));
  const top = sims.map((s, j) => ({ s, j })).sort((a, b) => b.s - a.s).slice(0, k);
  return top.reduce((acc, t) => acc + y[t.j]!, 0) * 2 > k ? 1 : 0;
}

async function main() {
  const emb = localEmbedder();
  const t0 = Date.now();
  const vecs: Array<Float32Array | null> = [];
  for (const r of rows) vecs.push(await emb.embed(r.text));
  const ms = Date.now() - t0;
  console.log(`\n${rows.length} utterances · ${y.filter(Boolean).length} addressed`);
  console.log(`embedded ${vecs.filter(Boolean).length} in ${ms}ms (${(ms / rows.length).toFixed(1)}ms each)\n`);

  score('deployed dock (what it did)', rows.map((r) => (r.gt_ran ? 1 : 0)));
  score('wake-phrase rule', rows.map((r) => (WAKE.test(r.text) ? 1 : 0)));
  for (const k of [3, 5, 9]) score(`embedding kNN (k=${k}, LOO)`, rows.map((_, i) => knn(vecs, i, k)));

  // nearest centroid — the simpler alternative, for contrast
  score('embedding nearest-centroid', rows.map((_, i) => {
    if (!vecs[i]) return 0;
    const mean = (cls: number) => {
      const members = rows.map((_, j) => j).filter((j) => j !== i && vecs[j] && y[j] === cls);
      const m = new Float32Array(vecs[i]!.length);
      for (const j of members) for (let d = 0; d < m.length; d++) m[d]! += vecs[j]![d]!;
      for (let d = 0; d < m.length; d++) m[d]! /= members.length || 1;
      return m;
    };
    return cosine(vecs[i]!, mean(1)) > cosine(vecs[i]!, mean(0)) ? 1 : 0;
  }));

  console.log('\nkNN(5) mistakes — the context-dependent ones are the ceiling of text-alone:');
  rows.forEach((r, i) => {
    if (knn(vecs, i, 5) !== y[i]) console.log(`  ${y[i] ? 'MISSED  ' : 'FALSE +'} "${r.text.slice(0, 62)}"`);
  });
}

void main();
