"""live — EVERYTHING on the live phone stream, one loop, all latencies measured streaming.

Per decoded frame from the perception seam (/api/perception/frame/:streamId):
  1. backbone embed            (DINOv2-S stand-in; BACKBONE=dinov3 once weights land)
  2. change vs anchor + prev   (per-patch, 3x3 tolerance) → change-spike events
  3. view overlap vs prev      (mutual-NN patch matches — pans/cuts show as overlap drops)
  4. depth bands               (ridge probe SELF-TRAINED on the live stream's first frames,
                                teacher = Depth Anything V2-small, then the teacher is dropped)
  5. instance-find             (enrolled crops, contrastive bag-of-patches) → found/lost events
  6. text match                (standing queries scored per frame; SigLIP stand-in until dino.txt)

Everything posts to the Perception Studio timeline as 'probe' rows (Brain must run with
PERCEPTION_DEV_INGEST=1): events edge-triggered, one heartbeat with the full state + per-stage
latencies every 10s. Ends with a JSON of streaming percentiles.

Run:  python3 live.py [seconds] [--find name=path.jpg,bg=path.jpg ...]
      default enrollment: the ceiling fan crop; default queries below.
"""
import io
import json
import os
import sys
import time
import urllib.request

import numpy as np
import torch
from PIL import Image
from scipy.stats import spearmanr
from sklearn.linear_model import Ridge

from backbones import Backbone, cos_dist_map

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "out")
BASE = os.environ.get("BRAIN_URL", "http://127.0.0.1:8099")
DEVICE = "mps" if torch.backends.mps.is_available() else "cpu"

# The manual watch-list lives on the Brain (GET/POST /api/perception/dev/watch — edited
# from the Studio's 🧬 watch panel); we poll it every ~5s so UI edits go live in seconds.
WATCH_DEFAULTS = {"queries": ["a person"], "auto": True}
# auto-pick vocabulary: scored every frame (a few dot products — free once the frame is
# embedded); only z-score SPIKES report, so ever-present scenery never alarms.
VOCAB = [
    "a person", "a child", "a dog", "a cat", "a phone", "a laptop", "an open door",
    "a window", "curtains", "laundry hanging", "a cup", "a bag", "a box", "food",
    "a towel", "clothes on the floor", "a ladder", "a bicycle", "a broom", "a bucket",
    "a ceiling fan", "lights on", "darkness", "a plant", "shoes", "a book", "a chair",
    "a table", "a television", "stairs", "gymnastic rings", "a mirror", "a suitcase",
]
# text triggering is ADAPTIVE (per-query rolling z-score): dino.txt and SigLIP put raw
# similarities on different scales, so absolute thresholds don't transfer between engines.
TEXT_Z_HI, TEXT_Z_LO, TEXT_WARMUP = 3.5, 2.0, 12
INST_HI, INST_LO = 0.22, 0.18          # instance found / lost
CHANGE_SPIKE = 0.35                     # max patch dist vs prev frame
WARMUP_FRAMES = 15                      # live frames used to self-train the depth probe
HEARTBEAT_S = 10.0


def get(path, timeout=5):
    with urllib.request.urlopen(f"{BASE}{path}", timeout=timeout) as r:
        return r.read()


def post_probe(bot, sid, text, model, meta=None):
    try:
        body = json.dumps({"botId": bot, "streamId": sid, "text": text, "model": model,
                           "meta": meta or {}}).encode()
        req = urllib.request.Request(f"{BASE}/api/perception/dev/probe", data=body,
                                     headers={"content-type": "application/json"})
        urllib.request.urlopen(req, timeout=2).read()
    except Exception as e:
        print(f"[post] {e}")


class Lat:
    """Rolling window so a forever-run keeps constant memory + current percentiles."""
    def __init__(self, cap=2000):
        self.d = {}
        self.cap = cap
    def add(self, k, ms):
        xs = self.d.setdefault(k, [])
        xs.append(ms)
        if len(xs) > self.cap: xs.pop(0)
    def p(self, k, q):
        return round(float(np.percentile(self.d[k], q)), 1) if self.d.get(k) else None
    def line(self):
        return " ".join(f"{k} {self.p(k, 50)}ms" for k in self.d)


def siglip_load():
    from transformers import AutoModel, AutoProcessor
    m = AutoModel.from_pretrained("google/siglip-base-patch16-224").eval().to(DEVICE)
    proc = AutoProcessor.from_pretrained("google/siglip-base-patch16-224")

    @torch.no_grad()
    def img_vec(img):
        x = proc(images=[img], return_tensors="pt").to(DEVICE)
        v = m.get_image_features(**x)
        v = getattr(v, "pooler_output", v)
        return torch.nn.functional.normalize(v, dim=-1).cpu().numpy()[0]

    @torch.no_grad()
    def txt_vecs(texts):
        x = proc(text=texts, padding="max_length", return_tensors="pt").to(DEVICE)
        v = m.get_text_features(**x)
        v = getattr(v, "pooler_output", v)
        return torch.nn.functional.normalize(v, dim=-1).cpu().numpy()

    return img_vec, txt_vecs


def dinotxt_load():
    """The REAL text engine — DINOv3 ViT-L dino.txt (Meta-portal weights), ~37ms/frame MPS."""
    model, tok = torch.hub.load(os.path.join(HERE, "dinov3-repo"),
                                "dinov3_vitl16_dinotxt_tet1280d20h24l", source="local",
                                weights=os.path.join(HERE, "weights", "dinov3_vitl16_dinotxt.pth"),
                                backbone_weights=os.path.join(HERE, "weights",
                                                              "dinov3_vitl16_pretrain_lvd1689m-8aa4cbdd.pth"))
    model = model.eval().to(DEVICE)
    from backbones import preprocess_wh

    @torch.no_grad()
    def img_vec(img):
        x = preprocess_wh(img, 224, 224, DEVICE)
        return model.encode_image(x, normalize=True).cpu().numpy()[0]

    @torch.no_grad()
    def txt_vecs(texts):
        return model.encode_text(tok.tokenize(texts).to(DEVICE), normalize=True).cpu().numpy()

    return img_vec, txt_vecs


def default_enrollments(bb):
    """Fan crop from the same room the phone watches (cut from an old capture)."""
    src = os.path.join(OUT, "frames", "long_010.jpg")
    if not os.path.exists(src):
        return []
    img = Image.open(src).convert("RGB")
    pos = bb.embed(img.crop((95, 0, 215, 42)), square=False)["patches"].reshape(-1, 384)
    neg = bb.embed(img.crop((240, 0, 320, 42)), square=False)["patches"].reshape(-1, 384)
    return [{"name": "the fan", "pos": pos, "neg": neg, "on": False}]


if __name__ == "__main__":
    arg = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("-") else "forever"
    seconds = float("inf") if arg == "forever" else float(arg)
    live = json.loads(get("/api/perception/live"))
    vids = [s for s in live if "video" in str(s.get("kinds", s)).lower()]
    if not vids:
        sys.exit("no live video source — is the phone streaming?")
    sid, bot = vids[0]["streamId"], vids[0]["botId"]
    bb = Backbone()
    have_dinotxt = os.path.exists(os.path.join(HERE, "weights", "dinov3_vitl16_dinotxt.pth"))
    text_engine = os.environ.get("TEXT_ENGINE", "dinotxt" if have_dinotxt else "siglip")
    model = f"{bb.name}+{text_engine}-live/{bb.device}"
    print(f"== LIVE everything on '{sid}' (bot {bot}) for {seconds:.0f}s — {model} ==")

    img_vec, txt_vecs = dinotxt_load() if text_engine == "dinotxt" else siglip_load()

    def fetch_watch():
        try:
            return json.loads(get("/api/perception/dev/watch", timeout=2))
        except Exception:
            return None

    watch = fetch_watch() or dict(WATCH_DEFAULTS)
    manual: dict = {}

    def sync_manual(queries):
        for q in [q for q in manual if q not in queries]:
            del manual[q]
        new = [q for q in queries if q not in manual]
        if new:
            for q, v in zip(new, txt_vecs(new)):
                manual[q] = {"q": q, "v": v, "on": False, "hist": []}

    sync_manual(watch.get("queries", []))
    vstate = [{"q": q, "v": v, "on": False, "hist": []} for q, v in zip(VOCAB, txt_vecs(VOCAB))]
    last_watch_poll = 0.0

    def score_one(fv, st, tag):
        """One query against the current frame: rolling z-score, edge-triggered events.
        Matched frames stay OUT of the baseline so a standing match doesn't normalize."""
        global events
        s = float(fv @ st["v"])
        hist = st["hist"]
        z = None
        if len(hist) >= TEXT_WARMUP:
            mu, sd = float(np.mean(hist)), float(np.std(hist)) + 1e-4
            z = (s - mu) / sd
            if not st["on"] and z > TEXT_Z_HI:
                st["on"] = True; events += 1
                post_probe(bot, sid, f"{tag} match: '{st['q']}' ({s:.3f}, z={z:.1f})", model,
                           {"score": round(s, 4), "z": round(z, 2)})
            elif st["on"] and z < TEXT_Z_LO:
                st["on"] = False
                post_probe(bot, sid, f"{tag} cleared: '{st['q']}' ({s:.3f})", model, {"score": round(s, 4)})
        if not st["on"]:
            hist.append(s)
            if len(hist) > 60: hist.pop(0)
        return s, z

    enrolls = default_enrollments(bb)

    # depth teacher only exists during warmup
    from transformers import pipeline as hfpipe
    teacher = hfpipe("depth-estimation", model="depth-anything/Depth-Anything-V2-Small-hf",
                     device=DEVICE)
    warm_feats, warm_targs = [], []
    probe = None

    lat = Lat()
    anchor = prev = None
    last_bytes = None
    frames = 0
    events = 0
    last_beat = last_event = 0.0
    t_start = time.time()
    post_probe(bot, sid, f"live pipeline START — change/overlap/depth/instance/text on every "
               f"frame; depth probe self-training on first {WARMUP_FRAMES} frames", model)

    misses = 0
    while time.time() - t_start < seconds:
        t0 = time.perf_counter()
        try:
            raw = get(f"/api/perception/frame/{sid}", timeout=3)
            misses = 0
        except Exception:
            misses += 1
            if misses % 40 == 0:   # ~10s dead — phone or Brain bounced; re-resolve the stream
                try:
                    sid, bot = pick_stream(None)
                    anchor = prev = last_bytes = None   # new stream/epoch → fresh anchors
                except SystemExit:
                    pass
            time.sleep(0.25); continue
        if raw == last_bytes:
            time.sleep(0.02); continue
        last_bytes = raw
        frames += 1
        now_s = time.time() - t_start
        img = Image.open(io.BytesIO(raw)).convert("RGB")
        lat.add("fetch", (time.perf_counter() - t0) * 1000)

        t1 = time.perf_counter()
        e = bb.embed(img, 224)
        p = e["patches"]; h, w, D = p.shape
        flat = p.reshape(-1, D)
        lat.add("embed", (time.perf_counter() - t1) * 1000)

        # ---- change vs anchor + prev
        t1 = time.perf_counter()
        if anchor is None: anchor = p
        d_anchor = float(cos_dist_map(p, anchor, tol=1).mean())
        d_prev = float(cos_dist_map(p, prev, tol=1).max()) if prev is not None else 0.0
        lat.add("change", (time.perf_counter() - t1) * 1000)

        # ---- view overlap vs prev (mutual-NN patch matches)
        t1 = time.perf_counter()
        overlap = None
        if prev is not None:
            S = flat @ prev.reshape(-1, D).T
            ab, ba = S.argmax(1), S.argmax(0)
            mut = sum(1 for i in range(len(flat)) if ba[ab[i]] == i and S[i, ab[i]] > 0.6)
            overlap = mut / len(flat)
        prev = p
        lat.add("overlap", (time.perf_counter() - t1) * 1000)

        # ---- depth: warmup-train, then per-frame bands
        t1 = time.perf_counter()
        bands = None
        if probe is None:
            d = teacher(img)["predicted_depth"].squeeze().numpy()
            d = (d - d.min()) / (np.ptp(d) + 1e-6)
            g = np.asarray(Image.fromarray((d * 255).astype(np.uint8)).resize((w, h)),
                           dtype=np.float32).reshape(-1) / 255.0
            warm_feats.append(flat); warm_targs.append(g)
            if len(warm_feats) >= WARMUP_FRAMES:
                Xtr = np.vstack(warm_feats[:-3]); ytr = np.concatenate(warm_targs[:-3])
                probe = Ridge(alpha=1.0).fit(Xtr, ytr)
                rho = np.mean([spearmanr(probe.predict(f), t).statistic
                               for f, t in zip(warm_feats[-3:], warm_targs[-3:])])
                del teacher, warm_feats, warm_targs
                post_probe(bot, sid, f"depth probe SELF-TRAINED on {WARMUP_FRAMES} live frames "
                           f"— held-out Spearman {rho:.2f}; teacher dropped, probe is now "
                           f"{D}d→1 linear per patch", model, {"spearman": round(float(rho), 3)})
        else:
            pred = probe.predict(flat)
            qs = np.quantile(pred, [1 / 3, 2 / 3])
            bands = [float((pred < qs[0]).mean()), float(((pred >= qs[0]) & (pred < qs[1])).mean()),
                     float((pred >= qs[1]).mean())]
        lat.add("depth", (time.perf_counter() - t1) * 1000)

        # ---- instance-find (edge-triggered found/lost)
        t1 = time.perf_counter()
        inst_line = []
        for en in enrolls:
            score = float(((flat @ en["pos"].T).max(1) - (flat @ en["neg"].T).max(1)).max())
            inst_line.append(f"{en['name']} {score:.2f}")
            if not en["on"] and score > INST_HI:
                en["on"] = True; events += 1
                post_probe(bot, sid, f"FOUND {en['name']} ({score:.2f})", model, {"score": round(score, 3)})
            elif en["on"] and score < INST_LO:
                en["on"] = False
                post_probe(bot, sid, f"lost {en['name']} ({score:.2f})", model, {"score": round(score, 3)})
        lat.add("instance", (time.perf_counter() - t1) * 1000)

        # ---- text match (edge-triggered per standing query)
        t1 = time.perf_counter()
        fv = img_vec(img)
        txt_line = []
        for st in list(manual.values()):
            s, z = score_one(fv, st, "watch")
            txt_line.append(f"'{st['q']}' {s:.3f}" + (f"(z{z:+.1f})" if z is not None else ""))
        auto_line = "auto off"
        if watch.get("auto"):
            zs = []
            for st in vstate:
                s, z = score_one(fv, st, "auto")
                if z is not None: zs.append((abs(z), z, st["q"]))
            top = sorted(zs, reverse=True)[:3]
            auto_line = ("auto top: " + " ".join(f"'{q}' z{z:+.1f}" for _, z, q in top)) if top else "auto warming up"

        # UI edits (the Studio 🧬 watch panel) go live within ~5s of a save
        if now_s - last_watch_poll > 5:
            last_watch_poll = now_s
            cfg = fetch_watch()
            if cfg:
                if set(cfg.get("queries", [])) != set(manual):
                    sync_manual(cfg["queries"])
                    post_probe(bot, sid, f"watch-list updated: {', '.join(cfg['queries']) or '(empty)'}"
                               + (" + auto" if cfg.get("auto") else ""), model)
                watch = cfg
        lat.add("text", (time.perf_counter() - t1) * 1000)
        lat.add("e2e", (time.perf_counter() - t0) * 1000)

        # ---- change-spike event + heartbeat
        if d_prev > CHANGE_SPIKE and now_s - last_event > 2.0:
            last_event = now_s; events += 1
            post_probe(bot, sid, f"change spike: Δprev {d_prev:.2f}, Δanchor {d_anchor:.2f}", model,
                       {"distPrev": round(d_prev, 3), "distAnchor": round(d_anchor, 3)})
        if now_s - last_beat > HEARTBEAT_S:
            last_beat = now_s
            bit = f"depth near/mid/far {'/'.join(f'{b:.0%}' for b in bands)}" if bands else "depth warming up"
            post_probe(bot, sid,
                       f"live: {frames / now_s:.1f}fps | {lat.line()} | Δanchor {d_anchor:.3f} | "
                       f"overlap {overlap:.0%} | {bit} | {' '.join(inst_line)} | {' '.join(txt_line)} | {auto_line}",
                       model, {"fps": round(frames / now_s, 2)})
            print(f"  [{now_s:5.1f}s] {frames / now_s:.1f}fps  {lat.line()}")

    dur = time.time() - t_start
    r = {"model": model, "stream": sid, "seconds": round(dur, 1), "unique_frames": frames,
         "unique_fps": round(frames / dur, 2), "events_posted": events,
         "latency_ms": {k: {"p50": lat.p(k, 50), "p95": lat.p(k, 95)} for k in lat.d},
         "sustainable_fps": round(1000 / lat.p("e2e", 50), 1) if lat.p("e2e", 50) else None}
    post_probe(bot, sid, f"live pipeline END — {frames} frames @ {r['unique_fps']}fps, "
               f"e2e p50 {lat.p('e2e', 50)}ms (sustainable {r['sustainable_fps']}fps)", model)
    print(json.dumps(r, indent=2))
    with open(os.path.join(OUT, f"live_results_{bb.name}.json"), "w") as f:
        json.dump(r, f, indent=2)
