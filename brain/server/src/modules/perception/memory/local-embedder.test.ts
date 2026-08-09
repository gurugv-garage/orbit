/**
 * The local text embedder + its tokenizer. The tokenizer tests are pure and
 * always run; the MODEL tests are skipped when the ONNX hasn't been exported
 * (a fresh clone, or CI without python) so the suite never depends on a 90MB
 * artifact — but when it IS present they assert the thing that actually matters:
 * that the vectors are semantically meaningful, not merely well-shaped.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basicTokenize, WordPiece } from './wordpiece.js';
import { localEmbedder, LOCAL_EMBED_MODEL } from './local-embedder.js';
import { cosine } from './belief.js';

const VOCAB_PATH = fileURLToPath(new URL('../../../../models/embed/minilm-vocab.txt', import.meta.url));
const MODEL_PATH = fileURLToPath(new URL('../../../../models/embed/minilm-l6-v2.onnx', import.meta.url));
const haveModel = existsSync(MODEL_PATH) && existsSync(VOCAB_PATH);

test('basicTokenize: lowercases, strips accents, splits punctuation off words', () => {
  assert.deepEqual(basicTokenize('Guru prefers TEA.'), ['guru', 'prefers', 'tea', '.']);
  assert.deepEqual(basicTokenize('café'), ['cafe'], 'the uncased vocab has no accents');
  assert.deepEqual(basicTokenize("guru's birthday"), ['guru', "'", 's', 'birthday']);
  assert.deepEqual(basicTokenize('  spaced \n out  '), ['spaced', 'out']);
});

test('WordPiece: greedy subwords, ## continuations, UNK for the unmatchable', () => {
  // a toy vocabulary: enough to prove the algorithm without the 30k file
  const vocab = ['[PAD]', '[UNK]', '[CLS]', '[SEP]', 'birth', '##day', 'guru', 'tea', '.'];
  const wp = new WordPiece(vocab);
  const { ids, attention } = wp.encode('birthday guru');
  //           [CLS] birth ##day guru [SEP]
  assert.deepEqual(ids, [2, 4, 5, 6, 3]);
  assert.deepEqual(attention, [1, 1, 1, 1, 1]);
  assert.deepEqual(wp.encode('zzzz').ids, [2, 1, 3], 'an unmatchable word is a single [UNK]');
  assert.throws(() => new WordPiece(['a', 'b']), /special token/, 'a vocab without [CLS] is a hard error');
});

test('WordPiece: truncates to the model window', () => {
  const vocab = ['[PAD]', '[UNK]', '[CLS]', '[SEP]', 'tea'];
  const wp = new WordPiece(vocab);
  const { ids } = wp.encode(Array(500).fill('tea').join(' '), 16);
  assert.equal(ids.length, 16);
  assert.equal(ids.at(-1), 3, 'still terminated with [SEP]');
});

test('the real vocabulary loads and encodes a sentence', { skip: !haveModel }, () => {
  const wp = new WordPiece(readFileSync(VOCAB_PATH, 'utf8').split('\n'));
  assert.equal(wp.size, 30522, 'bert-base-uncased vocabulary');
  const { ids } = wp.encode("guru's birthday is August 6th");
  assert.ok(ids.length > 6 && ids[0] === 101 && ids.at(-1) === 102, '[CLS]…[SEP] with the standard ids');
});

test('local embedder: 384-d unit vectors, and MEANING survives the round trip',
  { skip: !haveModel }, async () => {
    const emb = localEmbedder();
    const v = await emb.embed('guru prefers tea over coffee');
    assert.ok(v, 'the model produced a vector');
    assert.equal(v!.length, 384);
    assert.equal(emb.model, LOCAL_EMBED_MODEL);
    // the graph normalizes, so every vector is unit length — cosine is just a dot
    const norm = Math.sqrt(v!.reduce((s, x) => s + x * x, 0));
    assert.ok(Math.abs(norm - 1) < 1e-3, `expected a unit vector, got ‖v‖=${norm}`);

    // THE test that matters: related text must score higher than unrelated. A
    // tokenizer bug (wrong pooling, missing [CLS], accent handling) yields
    // perfectly-shaped vectors that fail exactly here.
    const [birthday, question, unrelated] = await Promise.all([
      emb.embed("guru's birthday is August 6th"),
      emb.embed('when is my birthday?'),
      emb.embed('the router blinked amber in the hallway'),
    ]);
    const near = cosine(question!, birthday!);
    const far = cosine(question!, unrelated!);
    assert.ok(near > far + 0.2, `birthday ${near.toFixed(3)} must clearly beat unrelated ${far.toFixed(3)}`);
    assert.ok(near > 0.4, `a direct question about the fact should score well, got ${near.toFixed(3)}`);
  });

test('local embedder: empty input is null, not a zero vector', { skip: !haveModel }, async () => {
  assert.equal(await localEmbedder().embed('   '), null);
});
