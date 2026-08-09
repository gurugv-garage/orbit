"""Tier 1 — capabilities that are free with embeddings alone (no training, no text).

  a) latency bench          — the number the whole POC hangs on
  b) change LOCALIZATION    — per-patch distance map: not "something changed" but WHERE
  c) instance-find          — enroll a crop once ("the fan"), find it in other frames
  d) correspondence         — mutual-NN patch matches between two frames

Run:  python3 tier1.py            (BACKBONE=dinov2 default; =dinov3 once access granted)
Outputs: out/t1_*.png + printed numbers.
"""
import json
import os
import time

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from PIL import Image

from backbones import Backbone, cos_dist_map

HERE = os.path.dirname(os.path.abspath(__file__))
FRAMES = os.path.join(HERE, "out", "frames")
OUT = os.path.join(HERE, "out")

load = lambda n: Image.open(os.path.join(FRAMES, n)).convert("RGB")
results: dict = {}


def overlay(ax, img, heat, title):
    ax.imshow(img)
    ax.imshow(
        np.array(Image.fromarray((heat * 255).astype(np.uint8)).resize(img.size, Image.BILINEAR)),
        cmap="inferno", alpha=0.55, vmin=0, vmax=255,
    )
    ax.set_title(title, fontsize=9)
    ax.axis("off")


# ---------------------------------------------------------------- a) latency
def bench(bb_name: str):
    img = load("long_010.jpg")
    rows = []
    for device in ["cpu", "mps"]:
        bb = Backbone(bb_name, device=device)
        for res in [224, 448 if bb.patch == 14 else 512]:
            bb.embed(img, res)  # warmup (compile/alloc)
            bb.embed(img, res)
            ts = []
            for _ in range(15):
                t0 = time.perf_counter()
                bb.embed(img, res)
                ts.append((time.perf_counter() - t0) * 1000)
            rows.append({"device": device, "res": bb.snap_res(res), "ms_median": round(float(np.median(ts)), 1)})
            print(f"  {bb_name} {device} @{bb.snap_res(res)}: {np.median(ts):.1f}ms median")
    return rows


# ------------------------------------------------------- b) change heatmaps
def change(bb: Backbone):
    base = bb.embed(load("long_010.jpg"))["patches"]
    ctrl = bb.embed(load("long_011.jpg"))["patches"]   # same scene 6s later, still empty
    person = bb.embed(load("long_060.jpg"))["patches"]  # person standing mid-room

    d_ctrl = cos_dist_map(base, ctrl, tol=1)
    d_person = cos_dist_map(base, person, tol=1)

    fig, axs = plt.subplots(1, 3, figsize=(12, 3.2))
    axs[0].imshow(load("long_010.jpg")); axs[0].set_title("baseline", fontsize=9); axs[0].axis("off")
    overlay(axs[1], load("long_011.jpg"), d_ctrl / max(d_person.max(), 1e-6), f"control (+6s): max {d_ctrl.max():.3f}")
    overlay(axs[2], load("long_060.jpg"), d_person / max(d_person.max(), 1e-6), f"person entered: max {d_person.max():.3f}")
    fig.tight_layout(); fig.savefig(os.path.join(OUT, "t1_change.png"), dpi=120); plt.close(fig)

    r = {
        "control_mean": round(float(d_ctrl.mean()), 4), "control_p99": round(float(np.percentile(d_ctrl, 99)), 4),
        "person_mean": round(float(d_person.mean()), 4), "person_max": round(float(d_person.max()), 4),
        "patches_over_control_p99": int((d_person > np.percentile(d_ctrl, 99)).sum()),
    }
    print(f"  change: control mean/p99 {r['control_mean']}/{r['control_p99']} | "
          f"person mean/max {r['person_mean']}/{r['person_max']} | {r['patches_over_control_p99']} patches flag")
    return r


# ------------------------------------------------------- c) instance-find
FAN_BOX = (95, 0, 215, 42)   # (x0,y0,x1,y1) in the 320x240 frame — the ceiling fan
BG_BOX = (240, 0, 320, 42)   # plain ceiling right of the fan — the contrastive negative


def instance_find(bb: Backbone):
    """Contrastive bag-of-patches: score = max sim to fan-crop patches minus max sim
    to plain-ceiling patches. A mean-pooled crop embedding fails here (thin dark
    blades diluted by white ceiling) — worth knowing in itself."""
    src = load("long_010.jpg")
    crop = src.crop(FAN_BOX)
    pos = bb.embed(crop, square=False)["patches"].reshape(-1, 384)
    neg = bb.embed(src.crop(BG_BOX), square=False)["patches"].reshape(-1, 384)

    targets = ["long_010.jpg", "long_060.jpg", "hi_05.jpg"]  # self, person-in-scene, DIFFERENT room (no fan)
    fig, axs = plt.subplots(1, len(targets) + 1, figsize=(14, 3.0))
    axs[0].imshow(crop); axs[0].set_title("enrolled crop: 'the fan'", fontsize=9); axs[0].axis("off")
    r = {}
    for ax, name in zip(axs[1:], targets):
        img = load(name)
        p = bb.embed(img)["patches"]
        h, w, _ = p.shape
        flat = p.reshape(-1, 384)
        sim = ((flat @ pos.T).max(1) - (flat @ neg.T).max(1)).reshape(h, w)
        iy, ix = np.unravel_index(sim.argmax(), sim.shape)
        # argmax patch center, in original pixel coords
        px, py = (ix + 0.5) / w * img.size[0], (iy + 0.5) / h * img.size[1]
        overlay(ax, img, (sim - sim.min()) / (np.ptp(sim) + 1e-6), f"{name}: peak {sim.max():.2f}")
        ax.plot(px, py, "c+", markersize=14, markeredgewidth=2)
        inside = FAN_BOX[0] <= px <= FAN_BOX[2] and FAN_BOX[1] <= py <= FAN_BOX[3]
        r[name] = {"peak_sim": round(float(sim.max()), 3), "peak_xy": [round(px), round(py)],
                   **({"peak_inside_box": bool(inside)} if name == "long_010.jpg" else {})}
        print(f"  find-fan in {name}: peak {sim.max():.2f} at ({px:.0f},{py:.0f})"
              + (f" inside_box={inside}" if name == "long_010.jpg" else ""))
    fig.tight_layout(); fig.savefig(os.path.join(OUT, "t1_instance.png"), dpi=120); plt.close(fig)
    return r


# ------------------------------------------------------- d) correspondence
def correspondence(bb: Backbone, a_name: str, b_name: str, tag: str, sim_floor=0.6):
    A, B = load(a_name), load(b_name)
    pa = bb.embed(A)["patches"].reshape(-1, 384)
    pb = bb.embed(B)["patches"].reshape(-1, 384)
    S = pa @ pb.T
    ab, ba = S.argmax(1), S.argmax(0)
    mutual = [(i, ab[i]) for i in range(len(pa)) if ba[ab[i]] == i and S[i, ab[i]] > sim_floor]
    n = len(mutual)
    print(f"  correspondence {tag}: {n} mutual matches > {sim_floor}")

    h = w = int(np.sqrt(len(pa)))
    fig, ax = plt.subplots(figsize=(10, 4))
    canvas = np.hstack([np.asarray(A.resize((320, 240))), np.asarray(B.resize((320, 240)))])
    ax.imshow(canvas); ax.axis("off")
    ax.set_title(f"{tag}: {n} mutual patch matches (top 40 shown)", fontsize=9)
    for i, j in sorted(mutual, key=lambda m: -S[m[0], m[1]])[:40]:
        y0, x0 = divmod(i, w); y1, x1 = divmod(int(j), w)
        ax.plot([(x0 + 0.5) / w * 320, 320 + (x1 + 0.5) / w * 320],
                [(y0 + 0.5) / h * 240, (y1 + 0.5) / h * 240], lw=0.6, alpha=0.7)
    fig.tight_layout(); fig.savefig(os.path.join(OUT, f"t1_corr_{tag}.png"), dpi=120); plt.close(fig)
    return n


if __name__ == "__main__":
    name = os.environ.get("BACKBONE", "dinov2")
    print(f"== Tier 1 with backbone={name} ==")
    print("[a] latency")
    results["latency"] = bench(name)
    bb = Backbone(name)  # mps for the rest
    print("[b] change localization")
    results["change"] = change(bb)
    print("[c] instance-find")
    results["instance"] = instance_find(bb)
    print("[d] correspondence")
    results["correspondence"] = {
        "same_scene": correspondence(bb, "long_010.jpg", "long_070.jpg", "same-scene"),
        "different_room": correspondence(bb, "long_010.jpg", "hi_05.jpg", "different-room"),
    }
    with open(os.path.join(OUT, f"t1_results_{name}.json"), "w") as f:
        json.dump(results, f, indent=2)
    print(f"done → out/t1_*.png, out/t1_results_{name}.json")
