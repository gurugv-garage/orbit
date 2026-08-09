"""Tier 2 — a DIY head on frozen patch tokens: monocular DEPTH as a linear probe.

The claim being tested: frozen backbone features are good enough that a task head
is just a ridge regression, trained in seconds on a handful of frames. Teacher =
Depth Anything V2-small (open weights) run once per frame; student = linear map
patch-token -> depth. If the probe tracks the teacher on HELD-OUT frames, the
"one backbone pass, many cheap heads" architecture is real on our data.

Run:  python3 tier2.py     Outputs: out/t2_depth.png + printed Spearman/band numbers.
"""
import json
import os

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import torch
from PIL import Image
from scipy.stats import spearmanr
from sklearn.linear_model import Ridge

from backbones import Backbone

HERE = os.path.dirname(os.path.abspath(__file__))
FRAMES = os.path.join(HERE, "out", "frames")
OUT = os.path.join(HERE, "out")
RES = 224  # square embed -> 16x16 patch grid for p14


def teacher_depth(names):
    """DA-V2-small once per frame -> per-frame 0..1 relative depth at patch-grid res."""
    from transformers import pipeline
    pipe = pipeline("depth-estimation", model="depth-anything/Depth-Anything-V2-Small-hf",
                    device="mps" if torch.backends.mps.is_available() else -1)
    out = {}
    for n in names:
        pred = pipe(Image.open(os.path.join(FRAMES, n)).convert("RGB"))["predicted_depth"]
        d = pred.squeeze().numpy()
        d = (d - d.min()) / (np.ptp(d) + 1e-6)
        out[n] = d
    return out


def to_grid(depth: np.ndarray, g: int) -> np.ndarray:
    return np.asarray(Image.fromarray((depth * 255).astype(np.uint8)).resize((g, g), Image.BILINEAR),
                      dtype=np.float32) / 255.0


if __name__ == "__main__":
    bb = Backbone()
    names = sorted(os.listdir(FRAMES))
    rng = np.random.default_rng(7)
    test = set(rng.choice(names, size=max(4, len(names) // 5), replace=False))
    print(f"== Tier 2: linear depth probe on {bb.name} features — "
          f"{len(names) - len(test)} train / {len(test)} held-out frames ==")

    print("[teacher] Depth Anything V2-small on every frame …")
    depths = teacher_depth(names)

    grid = None
    feats, targs = {}, {}
    for n in names:
        p = bb.embed(Image.open(os.path.join(FRAMES, n)), RES)["patches"]
        grid = p.shape[0]
        feats[n] = p.reshape(-1, p.shape[-1])
        targs[n] = to_grid(depths[n], grid).reshape(-1)

    Xtr = np.vstack([feats[n] for n in names if n not in test])
    ytr = np.concatenate([targs[n] for n in names if n not in test])
    probe = Ridge(alpha=1.0).fit(Xtr, ytr)
    print(f"[probe] trained: ridge {Xtr.shape[0]} patches x {Xtr.shape[1]}d")

    rhos, band_accs = [], []
    for n in sorted(test):
        pred = probe.predict(feats[n])
        rhos.append(spearmanr(pred, targs[n]).statistic)
        # near/mid/far terciles — the L6-style "band" claim
        bands_t = np.digitize(targs[n], np.quantile(targs[n], [1 / 3, 2 / 3]))
        bands_p = np.digitize(pred, np.quantile(pred, [1 / 3, 2 / 3]))
        band_accs.append((bands_t == bands_p).mean())
    r = {"heldout_frames": len(test), "spearman_mean": round(float(np.mean(rhos)), 3),
         "spearman_min": round(float(np.min(rhos)), 3), "band_acc_mean": round(float(np.mean(band_accs)), 3)}
    print(f"[result] held-out Spearman mean {r['spearman_mean']} (min {r['spearman_min']}), "
          f"near/mid/far band accuracy {r['band_acc_mean']:.0%}")

    show = sorted(test)[:4]
    fig, axs = plt.subplots(3, len(show), figsize=(3.2 * len(show), 7))
    for k, n in enumerate(show):
        img = Image.open(os.path.join(FRAMES, n))
        axs[0][k].imshow(img); axs[0][k].set_title(n, fontsize=8)
        axs[1][k].imshow(targs[n].reshape(grid, grid), cmap="turbo")
        axs[2][k].imshow(probe.predict(feats[n]).reshape(grid, grid), cmap="turbo")
        for row in axs: row[k].axis("off")
    axs[0][0].set_ylabel("frame"); axs[1][0].set_ylabel("teacher"); axs[2][0].set_ylabel("probe")
    fig.suptitle(f"held-out frames — teacher (DA-V2) vs {bb.name}+ridge probe", fontsize=10)
    fig.tight_layout(); fig.savefig(os.path.join(OUT, "t2_depth.png"), dpi=120); plt.close(fig)

    with open(os.path.join(OUT, f"t2_results_{bb.name}.json"), "w") as f:
        json.dump(r, f, indent=2)
    print("done → out/t2_depth.png")
