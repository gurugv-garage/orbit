/**
 * Try-out — run what you have labelled against a model, right now.
 *
 * The point of the whole workflow is a better bot, not a bigger dataset. Until
 * you can see your labelled cases actually failing, harvesting is data entry
 * with an invisible payoff. This makes the payoff arrive after ~10 reviewed
 * cases instead of after 300.
 *
 * It runs the SAME runner the bench uses, on the same case shape, so a try-out
 * and a benchmark cannot disagree about what a pass is. It deliberately does
 * NOT write a snapshot: this is a look, not a record.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModel } from '../bench/runner.js';
import type { BenchCase, BenchModelSpec } from '../bench/types.js';
import { items } from './store.js';

const DIR = dirname(fileURLToPath(import.meta.url));
const MODELS_FILE = join(DIR, '..', 'bench', 'models.json');

export interface TryoutCase {
  id: string; tag: string; prompt: string; pass: boolean;
  said: string; tools: string[]; failReasons: string[]; ms: number;
}
export interface TryoutResult {
  model: string; total: number; passed: number; cases: TryoutCase[]; skippedUnlabelled: number;
}

export function models(): BenchModelSpec[] {
  return JSON.parse(readFileSync(MODELS_FILE, 'utf8')) as BenchModelSpec[];
}

/** Labelled eval items only — an unlabelled one has nothing to score against. */
export function runnableCases(datasetId: string): BenchCase[] {
  return items(datasetId, 'eval')
    .filter((i) => i.reviewed && i.expect)
    .map((i) => ({
      id: i.id.replace(/[^a-zA-Z0-9_-]+/g, '-'), capability: i.tag,
      prompt: i.input.prompt, image: null, expect: i.expect as never,
    }));
}

export async function tryout(datasetId: string, modelName?: string, limit = 25): Promise<TryoutResult> {
  const roster = models();
  const spec = roster.find((m) => m.name === modelName) ?? roster[0];
  if (!spec) throw new Error('no models configured (bench/models.json)');

  const all = items(datasetId, 'eval');
  const cases = runnableCases(datasetId).slice(0, limit);
  if (!cases.length) throw new Error('nothing labelled yet — review some eval items first');

  // one attempt each: this is a look, not a measurement
  const res = await runModel(spec, cases, { noGrade: true, runsPerCase: 1 });
  const out: TryoutCase[] = res.cases.map((c) => {
    const r = c.runs[0]!;
    return {
      id: c.id, tag: c.capability, prompt: c.prompt, pass: r.pass,
      said: r.output, tools: r.toolCalls.map((t) => t.name),
      failReasons: r.failReasons ?? [], ms: r.ms,
    };
  });
  return {
    model: spec.name, total: out.length, passed: out.filter((c) => c.pass).length,
    cases: out.sort((a, b) => Number(a.pass) - Number(b.pass)),   // failures first — that is the point
    skippedUnlabelled: all.length - runnableCases(datasetId).length,
  };
}
