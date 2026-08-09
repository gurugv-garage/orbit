/**
 * A minimal BERT WordPiece tokenizer — just enough to feed all-MiniLM-L6-v2
 * (local-embedder.ts). Ported from the reference `BasicTokenizer` +
 * `WordpieceTokenizer` behaviour for a `bert-base-uncased` vocabulary:
 * lowercase, strip accents, split on whitespace and punctuation, then
 * greedy longest-match-first subword matching with `##` continuations.
 *
 * Why hand-rolled rather than a dependency: this is ~80 lines against a fixed,
 * pinned vocabulary, and it keeps the station free of a tokenizer library whose
 * own model downloads and version drift would be a second thing to reason
 * about. The exported vocab.txt is the contract (scripts/export-minilm.py
 * writes it next to the ONNX).
 *
 * The pieces that MATTER for correctness — getting these subtly wrong yields
 * plausible-looking vectors that quietly cluster wrong:
 *   • lowercase + NFD accent stripping (the uncased vocab has no accents)
 *   • punctuation split BEFORE wordpiece (so "birthday," ≠ an [UNK])
 *   • [CLS] … [SEP] wrapping, which the model was trained with
 */

export interface Encoded { ids: number[]; attention: number[] }

/** Fixed ids in every bert-base-uncased vocabulary (asserted on load). */
export const SPECIAL = { pad: '[PAD]', unk: '[UNK]', cls: '[CLS]', sep: '[SEP]' } as const;

const isPunct = (c: string): boolean => {
  const n = c.codePointAt(0)!;
  return (n >= 33 && n <= 47) || (n >= 58 && n <= 64) || (n >= 91 && n <= 96) || (n >= 123 && n <= 126)
    || /\p{P}|\p{S}/u.test(c);
};
const isSpace = (c: string): boolean => /\s/.test(c);

/** Lowercase, strip accents, then split into words and standalone punctuation. */
export function basicTokenize(text: string): string[] {
  const cleaned = text.normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase();
  const out: string[] = [];
  let cur = '';
  for (const ch of cleaned) {
    if (isSpace(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else if (isPunct(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      out.push(ch);
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export class WordPiece {
  #vocab: Map<string, number>;
  #unk: number;
  #cls: number;
  #sep: number;
  /** longest token in the vocab — bounds the greedy match */
  #maxToken = 0;

  constructor(vocabLines: string[]) {
    this.#vocab = new Map();
    vocabLines.forEach((tok, i) => {
      const t = tok.trim();
      if (t) { this.#vocab.set(t, i); this.#maxToken = Math.max(this.#maxToken, t.length); }
    });
    const need = (t: string): number => {
      const id = this.#vocab.get(t);
      if (id === undefined) throw new Error(`vocab is missing the required special token ${t}`);
      return id;
    };
    this.#unk = need(SPECIAL.unk);
    this.#cls = need(SPECIAL.cls);
    this.#sep = need(SPECIAL.sep);
  }

  get size(): number { return this.#vocab.size; }

  /** One word → its subword ids (greedy longest-match-first, `##` continuations). */
  #wordPieces(word: string): number[] {
    if (word.length > 100) return [this.#unk];        // reference impl's guard
    const pieces: number[] = [];
    let start = 0;
    while (start < word.length) {
      let end = Math.min(word.length, start + this.#maxToken);
      let id: number | undefined;
      while (start < end) {
        const sub = start === 0 ? word.slice(start, end) : `##${word.slice(start, end)}`;
        id = this.#vocab.get(sub);
        if (id !== undefined) break;
        end--;
      }
      if (id === undefined) return [this.#unk];        // any unmatched piece → whole word is UNK
      pieces.push(id);
      start = end;
    }
    return pieces;
  }

  /** Text → `[CLS] … [SEP]` ids, truncated to `maxLen` (MiniLM's window is 256). */
  encode(text: string, maxLen = 256): Encoded {
    const ids: number[] = [this.#cls];
    for (const word of basicTokenize(text)) {
      for (const id of this.#wordPieces(word)) {
        if (ids.length >= maxLen - 1) break;
        ids.push(id);
      }
      if (ids.length >= maxLen - 1) break;
    }
    ids.push(this.#sep);
    return { ids, attention: ids.map(() => 1) };
  }
}
