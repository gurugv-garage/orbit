#!/usr/bin/env python3
"""
Export all-MiniLM-L6-v2 to ONNX for the in-process TEXT embedder (memory/local-embedder.ts
— the belief store's semantic recall). Run once; the station auto-runs this on boot if the
ONNX is missing, exactly like scripts/export-dino.py does for the vision change-gate.

Two outputs, both gitignored (deterministic exports from a pinned HF model, not source):
    models/embed/minilm-l6-v2.onnx   ~90MB — the sentence encoder
    models/embed/minilm-vocab.txt    ~230KB — the WordPiece vocabulary the TS tokenizer reads

MEAN POOLING AND L2 NORMALIZATION ARE BAKED INTO THE GRAPH. all-MiniLM is a
sentence-transformer: its published embeddings are the attention-masked mean of the token
outputs, then normalized. Doing that inside ONNX keeps the TS side to "tokenize → run →
Float32Array" with no chance of the two ends disagreeing about pooling, which is the classic
way local embeddings end up subtly wrong (and silently useless for cosine).

Requires torch + transformers (dev/build-time only — there is no Python at runtime).

    python3 scripts/export-minilm.py [out_path]
"""
import os
import sys
import warnings

warnings.filterwarnings("ignore")

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "models", "embed", "minilm-l6-v2.onnx")
OUT = os.path.abspath(OUT)
VOCAB_OUT = os.path.join(os.path.dirname(OUT), "minilm-vocab.txt")
os.makedirs(os.path.dirname(OUT), exist_ok=True)

if os.path.exists(OUT) and os.path.exists(VOCAB_OUT):
    print(f"[export-minilm] already present: {OUT} ({os.path.getsize(OUT)//1_000_000}MB)")
    sys.exit(0)

import torch
from transformers import AutoModel, AutoTokenizer

MODEL_ID = "sentence-transformers/all-MiniLM-L6-v2"
print(f"[export-minilm] loading {MODEL_ID}…")
tok = AutoTokenizer.from_pretrained(MODEL_ID)
base = AutoModel.from_pretrained(MODEL_ID).eval()


class SentenceEncoder(torch.nn.Module):
    """token ids → ONE normalized sentence vector (mask-aware mean pooling + L2)."""

    def __init__(self, m):
        super().__init__()
        self.m = m

    def forward(self, input_ids, attention_mask, token_type_ids):
        out = self.m(input_ids=input_ids, attention_mask=attention_mask,
                     token_type_ids=token_type_ids).last_hidden_state
        mask = attention_mask.unsqueeze(-1).to(out.dtype)          # [b, t, 1]
        summed = (out * mask).sum(dim=1)                            # ignore padding
        counts = mask.sum(dim=1).clamp(min=1e-9)
        return torch.nn.functional.normalize(summed / counts, p=2, dim=1)


enc = SentenceEncoder(base).eval()
sample = tok("a short sentence to trace the graph", return_tensors="pt")
args = (sample["input_ids"], sample["attention_mask"],
        sample.get("token_type_ids", torch.zeros_like(sample["input_ids"])))

with torch.no_grad():
    torch.onnx.export(
        enc, args, OUT,
        input_names=["input_ids", "attention_mask", "token_type_ids"],
        output_names=["embedding"],
        dynamic_axes={
            "input_ids": {0: "b", 1: "t"},
            "attention_mask": {0: "b", 1: "t"},
            "token_type_ids": {0: "b", 1: "t"},
            "embedding": {0: "b"},
        },
        opset_version=17,
    )

# The TS tokenizer reads this straight: one token per line, line number = id.
vocab = tok.get_vocab()
with open(VOCAB_OUT, "w", encoding="utf-8") as f:
    for token, _ in sorted(vocab.items(), key=lambda kv: kv[1]):
        f.write(token + "\n")

with torch.no_grad():
    dim = enc(*args).shape[1]
print(f"[export-minilm] wrote {OUT} ({os.path.getsize(OUT)//1_000_000}MB), dim={dim}")
print(f"[export-minilm] wrote {VOCAB_OUT} ({len(vocab)} tokens)")
