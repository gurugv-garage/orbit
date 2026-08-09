/**
 * The ranker (memory-v2 §5.1) — pure scoring, so these are plain arithmetic
 * assertions with a fake embedder's vectors.
 *
 * The load-bearing test is the last one: the LIVE 2026-08-06 failure, where a
 * told birthday sat in the store and the bot said "I don't have any memories
 * matching that" twice. It must rank first under the exact query that failed,
 * and it must reach the passive slice with no query at all.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BeliefWithVector } from './belief.js';
import {
  rankBeliefs, passiveSlice, renderBeliefSlice, recencyScore, lexicalRelevance,
  RECENCY_FLOOR, NEUTRAL_RELEVANCE, PASSIVE_MIN_SCORE, W,
} from './ranker.js';

const NOW = 1_754_400_000_000;
const DAY = 24 * 3600_000;

/** Tiny bag-of-words embedder — shared words score higher, no network. */
const VOCAB = ['birthday', 'august', 'today', 'special', 'tea', 'coffee', 'flight', 'guru', 'stairs', 'movement'];
const embed = (text: string): Float32Array => {
  const t = text.toLowerCase();
  const v = new Float32Array(VOCAB.length);
  VOCAB.forEach((w, i) => { if (t.includes(w)) v[i] = 1; });
  return v;
};

let seq = 0;
function belief(over: Partial<BeliefWithVector> & { claim: string }): BeliefWithVector {
  const { claim, subject = 'guru', ...rest } = over;
  return {
    id: `b${++seq}`, botId: 'desk-1', type: 'fact', subject, claim, value: null,
    confidence: 0.7, importance: 0.5, derivation: 'derived', status: 'active',
    createdAt: NOW, validFrom: NOW, validTo: null, supersedes: null, lastRecalledAt: null,
    mediaRef: null, embedModel: 'fake', embedDim: VOCAB.length,
    vector: embed(`${subject}: ${claim}`),
    ...rest,
  };
}

test('recency decays to a FLOOR — old durables fade, never die', () => {
  assert.ok(Math.abs(recencyScore(NOW, NOW) - 1) < 1e-9);
  assert.ok(Math.abs(recencyScore(NOW - 7 * DAY, NOW) - (RECENCY_FLOOR + (1 - RECENCY_FLOOR) * 0.5)) < 1e-9);
  const ancient = recencyScore(NOW - 3650 * DAY, NOW);
  assert.ok(ancient >= RECENCY_FLOOR && ancient < RECENCY_FLOOR + 1e-6, 'a decade old still scores the floor');
});

test('hints BOOST, never filter — a wrong type hint cannot empty the result', () => {
  const rows = [belief({ claim: 'prefers tea' }), belief({ claim: 'prefers coffee' })];
  // every row is type 'fact'; the model asks for 'event' — v1 returned ZERO here
  const out = rankBeliefs(rows, null, { type: 'event' }, NOW, 12);
  assert.equal(out.length, 2, 'a non-matching hint still returns everything');
  assert.ok(out.every((r) => r.parts.hints === 0));
  // a MATCHING hint adds exactly one hint step
  const withHint = rankBeliefs(rows, null, { type: 'fact' }, NOW, 12);
  assert.ok(Math.abs(withHint[0]!.parts.hints - W.hint) < 1e-9);
  assert.ok(withHint[0]!.score > out[0]!.score, 'the matching hint reorders upward');
});

test('subject hint compares normalized (Guru === guru)', () => {
  const rows = [belief({ claim: 'prefers tea', subject: 'guru' }), belief({ claim: 'likes the balcony', subject: 'shwetha' })];
  const out = rankBeliefs(rows, null, { subject: '  GURU ' }, NOW, 12);
  assert.equal(out[0]!.belief.subject, 'guru');
  assert.ok(out[0]!.parts.hints > 0 && out[1]!.parts.hints === 0);
});

test('importance ranks, confidence does NOT (the v1 crowding bug)', () => {
  // v1 sorted by confidence: certain-but-worthless chatter beat a told fact
  const chatter = belief({ claim: 'guru asked what is up', confidence: 0.9, importance: 0.2 });
  const durable = belief({ claim: 'guru birthday august', confidence: 0.7, importance: 0.9, derivation: 'observed' });
  const out = rankBeliefs([chatter, durable], null, {}, NOW, 12);
  assert.equal(out[0]!.belief.claim, 'guru birthday august');
});

test('observed beats derived, all else equal', () => {
  const d = belief({ claim: 'guru prefers tea', derivation: 'derived' });
  const o = belief({ claim: 'guru prefers tea', derivation: 'observed' });
  const out = rankBeliefs([d, o], null, {}, NOW, 12);
  assert.equal(out[0]!.belief.derivation, 'observed');
  assert.ok(Math.abs(out[0]!.score - out[1]!.score - W.observed / (W.importance + W.recency + W.observed)) < 1e-9);
});

test('an unembedded / model-mismatched row scores NEUTRAL, not zero', () => {
  const embedded = belief({ claim: 'guru prefers tea' });
  const unembedded = belief({ claim: 'guru birthday august', vector: null, embedModel: null });
  const otherModel = belief({ claim: 'guru birthday august', vector: new Float32Array([1, 2]) }); // wrong dim
  const q = embed('when is the birthday');
  const out = rankBeliefs([embedded, unembedded, otherModel], q, {}, NOW, 12);
  const byId = new Map(out.map((r) => [r.belief.id, r]));
  const wRel = W.relevance / (W.relevance + W.importance + W.recency + W.observed);
  for (const b of [unembedded, otherModel]) {
    assert.ok(Math.abs(byId.get(b.id)!.parts.relevance - wRel * NEUTRAL_RELEVANCE) < 1e-9,
      'a row we cannot compare must not be buried at 0 — that hid the whole store on a model swap');
  }
});

test('no query: the relevance term drops and weights renormalize', () => {
  const rows = [belief({ claim: 'guru prefers tea', importance: 1, confidence: 1, derivation: 'observed' })];
  const out = rankBeliefs(rows, null, {}, NOW, 12)[0]!;
  assert.equal(out.parts.relevance, 0);
  assert.ok(Math.abs(out.score - 1) < 1e-9, 'a perfect row still scores ~1 without a query');
});

test('passive slice: caps at 6 and drops everything under the floor', () => {
  const strong = Array.from({ length: 8 }, (_, i) =>
    belief({ claim: `guru fact ${i}`, importance: 0.9, derivation: 'observed' }));
  const weak = belief({ claim: 'a faint old guess', importance: 0, validFrom: NOW - 400 * DAY });
  const out = passiveSlice([...strong, weak], undefined, NOW);
  assert.equal(out.length, 6);
  assert.ok(out.every((r) => r.score >= PASSIVE_MIN_SCORE));
  assert.ok(!out.some((r) => r.belief.claim === 'a faint old guess'));
});

// ── the LEXICAL tier: query-awareness with no network (measured 2026-08-09:
// a Gemini embed takes 580–745ms, which cannot sit in front of every reply) ──

test('lexicalRelevance: shared content words score, stopwords and noise do not', () => {
  assert.equal(lexicalRelevance('when is my birthday', 'guru', "guru's birthday is August 6th"), 1,
    'the one content word in the question is in the claim');
  assert.ok(lexicalRelevance('what about the kettle', 'kitchen', 'the kettle in the kitchen is broken') > 0.5);
  assert.equal(lexicalRelevance('when is the thing', '', 'the kettle is broken'), 0, 'stopwords alone match nothing');
  assert.equal(lexicalRelevance('', 'guru', 'anything'), 0, 'no query → no relevance term');
  // prefix match so plurals/inflections still hit
  assert.ok(lexicalRelevance('birthdays', 'guru', "guru's birthday is August 6th") > 0);
});

test('the passive slice is query-aware WITHOUT an embedding', () => {
  const birthday = belief({ claim: "guru's birthday is August 6th", importance: 0.6, derivation: 'observed', vector: null });
  const others = ['guru is a robotics engineer', 'guru prefers tea', 'the router blinked amber']
    .map((c) => belief({ claim: c, importance: 0.6, derivation: 'observed', vector: null }));
  const out = passiveSlice([...others, birthday], 'when is my birthday again?', NOW);
  assert.equal(out[0]!.belief.claim, "guru's birthday is August 6th");
  assert.ok(out[0]!.parts.relevance > 0, 'relevance engaged with no vector and no network');
});

test('renderBeliefSlice shows BOTH axes (hedging needs confidence)', () => {
  const block = renderBeliefSlice([{ subject: 'guru', claim: "guru's birthday is August 6th", confidence: 0.95, importance: 0.8 }]);
  assert.match(block, /What you already know/);
  assert.match(block, /guru: guru's birthday is August 6th \(belief — conf 0\.95, matters 0\.80\)/);
  assert.equal(renderBeliefSlice([]), '', 'nothing to say → no section at all');
});

// ── the live regression (session s-5t8k, 2026-08-06) ────────────────────────
// Split by ownership, deliberately: the RANKER owns "never dead-end" and "rank
// by importance + provenance"; the EMBEDDER owns "'what's special about today'
// is semantically near 'birthday'". The toy embedder above cannot model that
// (zero shared words), so faking it here would be a green test proving nothing
// — the end-to-end claim is the §7 replay against the real store + real
// embedder. What is asserted below is only what this file's code decides.
const BIRTHDAY = "guru's birthday is August 6th";

/** The live shape: one told birthday among a day of extractor ephemera that is
 *  NEWER and MORE CONFIDENT — the exact conditions under which v1 buried it. */
function liveStore() {
  const birthday = belief({
    claim: BIRTHDAY, subject: 'guru', type: 'fact',
    confidence: 0.95, importance: 0.8, derivation: 'observed', validFrom: NOW - 3 * DAY,
  });
  const junk = [
    'guru asked what day it is today', 'movement on the stairs', 'guru asked something special',
    'someone was near the stairs today', 'guru said hello', 'movement seen today',
  ].map((c) => belief({ claim: c, confidence: 0.9, importance: 0.25, derivation: 'derived' }));
  return { birthday, all: [...junk, birthday] };
}

test('REGRESSION ①: the typed recall that dead-ended twice now returns rows', () => {
  const { all } = liveStore();
  // the transcript's exact call: type 'event' against a store holding only 'fact'
  const pulled = rankBeliefs(all, embed('what is so special about today'), { type: 'event' }, NOW, 12);
  assert.equal(pulled.length, all.length, 'a non-matching type hint must not remove a single row');
  assert.ok(pulled.some((r) => r.belief.claim === BIRTHDAY),
    'the belief the bot said it did not have is in the result set');
});

test('REGRESSION ②: with no query, importance + provenance carry the birthday first', () => {
  const { all } = liveStore();
  const passive = passiveSlice(all, undefined, NOW);
  assert.equal(passive[0]!.belief.claim, BIRTHDAY,
    'six newer, more-confident junk rows must not outrank one told fact');
});

test('REGRESSION ③: given a working embedder, relevance puts it first', () => {
  const { birthday, all } = liveStore();
  // Hand-set vectors standing in for what a real embedder returns for
  // "what is so special about today?": the birthday is the closest row.
  const q = new Float32Array([1, 0]);
  const withVectors = all.map((b) => ({
    ...b,
    embedDim: 2,
    vector: b.id === birthday.id ? new Float32Array([1, 0.1]) : new Float32Array([0.2, 1]),
  }));
  const out = passiveSlice(withVectors, undefined, NOW, q);
  assert.equal(out[0]!.belief.claim, BIRTHDAY);
});
