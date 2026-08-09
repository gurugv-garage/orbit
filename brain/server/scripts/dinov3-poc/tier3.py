"""Tier 3 — language over the visual memory: text -> frame search, no VLM, no captions.

Two engines:
  siglip   — google/siglip-base-patch16-224, OPEN weights. A STAND-IN that proves the
             pipeline + UX today (it is not DINOv3; its features are its own).
  dinotxt  — DINOv3 ViT-L/16 dino.txt, the real thing: text aligned to BOTH the CLS
             and the patch tokens (so it can also do open-vocab segmentation later).
             Weights are Meta-portal-only (not on HF): request at the dinov3 GitHub
             page, then set DINOTXT_WEIGHTS=/path/to/dinov3_vitl16_dinotxt*.pth and
             DINOV3_REPO_DIR=/path/to/cloned/dinov3. This path is written but
             UNTESTED until those weights exist locally.

Run:  python3 tier3.py [engine]     Outputs: out/t3_search_<engine>.png + numbers.
"""
import json
import os
import sys

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import torch
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
FRAMES = os.path.join(HERE, "out", "frames")
OUT = os.path.join(HERE, "out")
DEVICE = "mps" if torch.backends.mps.is_available() else "cpu"

QUERIES = [
    "a ceiling fan",
    "a staircase with a railing",
    "a person standing in a room",
    "curtains on a window",
    "a red sports car",  # negative control — nothing like this exists in the frames
]


def siglip_engine():
    from transformers import AutoModel, AutoProcessor
    name = "google/siglip-base-patch16-224"
    model = AutoModel.from_pretrained(name).eval().to(DEVICE)
    proc = AutoProcessor.from_pretrained(name)

    @torch.no_grad()
    def embed_images(paths):
        vecs = []
        for i in range(0, len(paths), 16):
            batch = [Image.open(p).convert("RGB") for p in paths[i:i + 16]]
            x = proc(images=batch, return_tensors="pt").to(DEVICE)
            v = model.get_image_features(**x)
            v = getattr(v, "pooler_output", v)  # transformers v5 wraps in a ModelOutput
            vecs.append(torch.nn.functional.normalize(v, dim=-1).cpu().numpy())
        return np.vstack(vecs)

    @torch.no_grad()
    def embed_texts(texts):
        x = proc(text=texts, padding="max_length", return_tensors="pt").to(DEVICE)
        v = model.get_text_features(**x)
        v = getattr(v, "pooler_output", v)
        return torch.nn.functional.normalize(v, dim=-1).cpu().numpy()

    return embed_images, embed_texts


def dinotxt_engine():
    weights = os.environ.get("DINOTXT_WEIGHTS")
    repo = os.environ.get("DINOV3_REPO_DIR")
    if not weights or not repo:
        sys.exit("dinotxt needs Meta-portal weights: clone github.com/facebookresearch/dinov3, "
                 "request weights on that page, then set DINOV3_REPO_DIR + DINOTXT_WEIGHTS "
                 "(+ optionally DINOV3_L_WEIGHTS for backbone_weights).")
    kw = {}
    if os.environ.get("DINOV3_L_WEIGHTS"):
        kw["backbone_weights"] = os.environ["DINOV3_L_WEIGHTS"]
    model = torch.hub.load(repo, "dinov3_vitl16_dinotxt_tet1280d20h24l", source="local",
                           weights=weights, **kw).eval().to(DEVICE)
    from dinov3.data.transforms import make_classification_eval_transform  # from the cloned repo
    tf = make_classification_eval_transform()
    from dinov3.hub.dinotxt import get_tokenizer
    tok = get_tokenizer()

    @torch.no_grad()
    def embed_images(paths):
        vecs = []
        for p in paths:
            x = tf(Image.open(p).convert("RGB")).unsqueeze(0).to(DEVICE)
            v = model.encode_image(x)
            vecs.append(torch.nn.functional.normalize(v, dim=-1).cpu().numpy()[0])
        return np.vstack(vecs)

    @torch.no_grad()
    def embed_texts(texts):
        v = model.encode_text(tok.tokenize(texts).to(DEVICE))
        return torch.nn.functional.normalize(v, dim=-1).cpu().numpy()

    return embed_images, embed_texts


if __name__ == "__main__":
    engine = sys.argv[1] if len(sys.argv) > 1 else "siglip"
    print(f"== Tier 3: text→frame search over {len(os.listdir(FRAMES))} frames, engine={engine} ==")
    embed_images, embed_texts = siglip_engine() if engine == "siglip" else dinotxt_engine()

    names = sorted(os.listdir(FRAMES))
    paths = [os.path.join(FRAMES, n) for n in names]
    V = embed_images(paths)
    T = embed_texts(QUERIES)
    S = T @ V.T  # [queries, frames]

    results = {}
    fig, axs = plt.subplots(len(QUERIES), 3, figsize=(9, 2.4 * len(QUERIES)))
    for qi, q in enumerate(QUERIES):
        order = np.argsort(-S[qi])[:3]
        results[q] = [{"frame": names[i], "score": round(float(S[qi, i]), 3)} for i in order]
        print(f"  '{q}' → " + ", ".join(f"{names[i]} ({S[qi, i]:.3f})" for i in order))
        for k, i in enumerate(order):
            axs[qi][k].imshow(Image.open(paths[i]))
            axs[qi][k].set_title(f"{names[i]}  {S[qi, i]:.3f}", fontsize=8)
            axs[qi][k].axis("off")
        axs[qi][0].set_ylabel(q, fontsize=8)
        axs[qi][0].text(-0.1, 0.5, q, transform=axs[qi][0].transAxes, fontsize=9,
                        rotation=90, va="center", ha="right")
    fig.suptitle(f"text → frame search ({engine})", fontsize=11)
    fig.tight_layout(); fig.savefig(os.path.join(OUT, f"t3_search_{engine}.png"), dpi=120); plt.close(fig)

    with open(os.path.join(OUT, f"t3_results_{engine}.json"), "w") as f:
        json.dump(results, f, indent=2)
    print(f"done → out/t3_search_{engine}.png")
