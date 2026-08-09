"""Tier 4 — the POC plugged into the LIVE perception stream, latencies measured on streaming.

Reads frames from the running Brain at the exact seam the perception processors read
(GET /api/perception/frame/:streamId = the current decoded frame), runs the full
tier-1 stack per frame — embed → change-vs-anchor with neighborhood tolerance —
and reports per-stage latency percentiles, the achieved unique-frame rate, and a
live change-distance timeline.

This is a SIDECAR measurement (how a DINOv3 embedder would deploy first, like the
MLX STT/vision sidecars) — it does not modify the Brain. The production in-process
path (embed.ts, ONNX CPU @224) is the comparison line.

Run:  python3 tier4_stream.py [streamId] [seconds]      (defaults: auto-pick, 60s)
      BACKBONE=dinov3 … once weights are accessible.
Outputs: out/t4_stream.png + out/t4_results_<backbone>.json
"""
import io
import json
import os
import sys
import time
import urllib.request

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from PIL import Image

from backbones import Backbone, cos_dist_map

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "out")
BASE = os.environ.get("BRAIN_URL", "http://127.0.0.1:8099")


def get(path: str, timeout=5):
    with urllib.request.urlopen(f"{BASE}{path}", timeout=timeout) as r:
        return r.read()


def pick_stream(want: str | None = None) -> tuple[str, str]:
    live = json.loads(get("/api/perception/live"))
    vids = [s for s in live if "video" in str(s.get("kinds", s)).lower()] or live
    if not vids:
        sys.exit(f"no active perception sources at {BASE}/api/perception/live — is the phone streaming?")
    src = next((s for s in vids if s.get("streamId") == want), vids[0])
    sid = src.get("streamId") or src.get("id") or str(src)
    bot = src.get("botId") or "unknown"
    print(f"[stream] sources: {[v.get('streamId', v) for v in live]} → using '{sid}' (bot {bot})")
    return sid, bot


def post_probe(bot: str, sid: str, text: str, model: str, meta: dict) -> None:
    """Publish a row into the Perception Studio timeline (kind 'probe'; needs the Brain
    started with PERCEPTION_DEV_INGEST=1). Best-effort — measurement never dies on UI."""
    try:
        body = json.dumps({"botId": bot, "streamId": sid, "text": text, "model": model,
                           "meta": meta}).encode()
        req = urllib.request.Request(f"{BASE}/api/perception/dev/probe", data=body,
                                     headers={"content-type": "application/json"})
        urllib.request.urlopen(req, timeout=2).read()
    except Exception as e:
        global _post_warned
        if not _post_warned:
            print(f"[probe-post] not landing in console: {e}")
            _post_warned = True


_post_warned = False
EVENT_THRESH = 0.35   # max patch dist vs prev frame that counts as a visible change spike
HEARTBEAT_S = 10.0


def pct(xs, p):
    return round(float(np.percentile(xs, p)), 1) if xs else None


if __name__ == "__main__":
    sid, bot = pick_stream(sys.argv[1] if len(sys.argv) > 1 else None)
    seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 60.0
    bb = Backbone()
    model = f"{bb.name}-poc/{bb.device}"
    last_beat = 0.0
    last_event = 0.0
    print(f"== Tier 4: streaming from '{sid}' for {seconds:.0f}s, backbone={bb.name} on {bb.device} ==")

    anchor = None
    prev = None
    last_bytes = None
    lat = {"fetch": [], "pre_embed": [], "change": [], "e2e": []}
    dists_anchor, dists_prev, stamps = [], [], []
    frames_seen = 0
    polls = 0
    t_start = time.time()

    while time.time() - t_start < seconds:
        t0 = time.perf_counter()
        try:
            raw = get(f"/api/perception/frame/{sid}", timeout=3)
        except Exception as e:
            time.sleep(0.25)
            continue
        t_fetch = time.perf_counter()
        polls += 1
        if raw == last_bytes:  # same decoded frame still current — poll again
            time.sleep(0.02)
            continue
        last_bytes = raw
        frames_seen += 1

        img = Image.open(io.BytesIO(raw)).convert("RGB")
        e = bb.embed(img, 224)
        t_embed = time.perf_counter()

        p = e["patches"]
        if anchor is None:
            anchor = p
        d_a = cos_dist_map(p, anchor, tol=1)
        d_p = cos_dist_map(p, prev, tol=1) if prev is not None else d_a * 0
        prev = p
        t_change = time.perf_counter()

        lat["fetch"].append((t_fetch - t0) * 1000)
        lat["pre_embed"].append((t_embed - t_fetch) * 1000)
        lat["change"].append((t_change - t_embed) * 1000)
        lat["e2e"].append((t_change - t0) * 1000)
        dists_anchor.append(float(d_a.mean()))
        dists_prev.append(float(d_p.max()))
        now_s = time.time() - t_start
        stamps.append(now_s)

        # → Perception Studio timeline (kind 'probe'): change spikes as events, plus a
        #   heartbeat with the running stats — events, not a 1.6fps flood.
        if dists_prev[-1] > EVENT_THRESH and (now_s - last_event) > 2.0:
            last_event = now_s
            post_probe(bot, sid, f"change spike: Δprev(max patch) {dists_prev[-1]:.2f}, "
                       f"Δanchor(mean) {dists_anchor[-1]:.2f}, embed {lat['pre_embed'][-1]:.0f}ms",
                       model, {"distPrev": round(dists_prev[-1], 3), "distAnchor": round(dists_anchor[-1], 3)})
        if now_s - last_beat > HEARTBEAT_S:
            last_beat = now_s
            post_probe(bot, sid, f"streaming: {frames_seen / max(now_s, 1e-6):.1f} fps at seam, "
                       f"embed p50 {np.percentile(lat['pre_embed'], 50):.0f}ms, "
                       f"e2e p50 {np.percentile(lat['e2e'], 50):.0f}ms, Δanchor {dists_anchor[-1]:.3f}",
                       model, {"fps": round(frames_seen / max(now_s, 1e-6), 2),
                               "embedP50": round(float(np.percentile(lat["pre_embed"], 50)), 1)})

    dur = time.time() - t_start
    r = {
        "backbone": bb.name, "device": bb.device, "stream": sid, "seconds": round(dur, 1),
        "frame_size": list(img.size) if frames_seen else None,
        "unique_frames": frames_seen, "unique_fps": round(frames_seen / dur, 2),
        "polls": polls,
        "latency_ms": {k: {"p50": pct(v, 50), "p95": pct(v, 95), "max": pct(v, 100)} for k, v in lat.items()},
        "sustainable_fps_at_e2e_p50": round(1000 / np.percentile(lat["e2e"], 50), 1) if lat["e2e"] else None,
        "dist_anchor_mean_last10": round(float(np.mean(dists_anchor[-10:])), 4) if dists_anchor else None,
    }
    print(json.dumps(r, indent=2))
    with open(os.path.join(OUT, f"t4_results_{bb.name}.json"), "w") as f:
        json.dump(r, f, indent=2)

    if frames_seen:
        fig, axs = plt.subplots(1, 2, figsize=(11, 3.2))
        axs[0].hist(lat["e2e"], bins=30)
        axs[0].set_title(f"end-to-end ms/frame (p50 {r['latency_ms']['e2e']['p50']}, p95 {r['latency_ms']['e2e']['p95']})", fontsize=9)
        axs[1].plot(stamps, dists_anchor, label="mean dist vs anchor")
        axs[1].plot(stamps, dists_prev, label="max patch dist vs prev frame", alpha=0.7)
        axs[1].legend(fontsize=8); axs[1].set_xlabel("s"); axs[1].set_title("live change signal", fontsize=9)
        fig.suptitle(f"streaming '{sid}' — {bb.name}/{bb.device}, {r['unique_fps']} unique fps at the seam", fontsize=10)
        fig.tight_layout(); fig.savefig(os.path.join(OUT, "t4_stream.png"), dpi=120); plt.close(fig)
        print("done → out/t4_stream.png")
