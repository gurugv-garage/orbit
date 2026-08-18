/**
 * The two behaviours the harvest screen is steered by, and which are easy to
 * break silently: duplicate collapsing, and reachability of a target
 * distribution. Pure functions only — no obs, no DB.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dedupKey, tagOf } from './candidates.js';
import type { CoverageRow } from './types.js';

test('dedupKey collapses punctuation, case and spacing', () => {
  assert.equal(dedupKey('Look UP a bit more!'), dedupKey('look up a bit  more'));
  assert.equal(dedupKey('  Yeah.  '), 'yeah');
  // but genuinely different utterances stay distinct
  assert.notEqual(dedupKey('look up'), dedupKey('look down'));
});

test('tag is the first real tool, else chat', () => {
  assert.equal(tagOf(['compute', 'move']), 'compute');
  assert.equal(tagOf([]), 'chat');
});

/** Mirrors coverage()'s reachability rule without needing a database. */
const unreachable = (rows: CoverageRow[]): string[] =>
  rows.filter((r) => r.targetCount > r.available).map((r) => r.tag);

const row = (tag: string, targetCount: number, available: number): CoverageRow =>
  ({ tag, targetPct: 0, targetCount, available, harvested: 0, synthesised: 0, total: 0 });

test('a production-proportional target is reachable by construction', () => {
  // targets derived from the same histogram can never exceed availability —
  // which is why the reachability check only says anything once you deviate.
  const rows = [row('chat', 943, 8188), row('compute', 15, 138), row('move', 14, 122)];
  assert.deepEqual(unreachable(rows), []);
});

test('a balanced target exposes tools that real traffic cannot fill', () => {
  // the case that matters: equal examples per tool, which is what training
  // wants so rare tools are not drowned by chat.
  const rows = [row('compute', 28, 138), row('get_date_time', 28, 27), row('confirm_face', 28, 1)];
  assert.deepEqual(unreachable(rows), ['get_date_time', 'confirm_face']);
});

test('synthesised items are counted apart from harvested', () => {
  // a meter that let authored examples satisfy a quota would report coverage
  // of real traffic that does not exist.
  const r: CoverageRow = { tag: 'get_date_time', targetPct: 0.02, targetCount: 28,
    harvested: 4, synthesised: 24, total: 28, available: 27 };
  assert.equal(r.harvested + r.synthesised, r.total);
  assert.ok(r.harvested < r.targetCount, 'quota is not met by real traffic alone');
});

test('a decorative tool does not swallow the meaningful one', () => {
  // set_face fires alongside almost anything; if it won the tag, filtering by
  // `compute` to fill that quota would add items tagged set_face, and the
  // quota would never move.
  assert.equal(tagOf(['set_face', 'compute']), 'compute');
  assert.equal(tagOf(['set_face', 'move', 'compute']), 'move');
  // still tagged set_face when it is genuinely the only thing that happened
  assert.equal(tagOf(['set_face']), 'set_face');
});

test('speech comes from the steps, not turn.speech', async () => {
  // turn.speech is a list of TTS timing records with no text in it. Reading it
  // made every proposal assert silence and every training target empty.
  const { propose } = await import('./propose.js');
  const spoke = propose({
    id: 'x', datasetId: 'd', split: 'eval', tag: 'chat', provenance: 'harvested',
    input: { prompt: 'hi', sessionId: 's', turnId: 't', ts: 0 },
    target: { speech: '[face:happy] Glad to hear it!', tools: [] },
    expect: null, expectSource: null, reviewed: false, addedAt: 0,
  });
  assert.equal(spoke.expect.silent, undefined, 'a turn that spoke must not be labelled silent');
  assert.equal(spoke.expect.moodTag, true, 'the [face:] tag should be asserted');
  assert.ok((spoke.expect.maxSpeechChars as number) >= 120);
});
