# dinov3-poc — can one frozen backbone unlock Tier 1/2/3 on OUR frames?

**Status (2026-08-05 EOD): REAL DINOv3 running everywhere.** Meta-portal weights
downloaded (`weights/fetch.sh`: ViT-S/B/L + dino.txt; URLs expire ~24h after grant),
loaded via the vendored `dinov3-repo/` (torch.hub source=local). The live pipeline
(`live.py`) runs DINOv3-S + the real dino.txt ViT-L text engine on the phone stream,
and the **Brain's in-process change gate itself now loads a DINOv3-S ONNX**
(`export-dinov3-onnx.py` → `models/embed/dinov3_vits16.onnx`; `embed.ts` prefers it,
falls back to the old dinov2 export on clones without portal weights; threshold 0.06
verified to hold — static 0.011 vs person 0.165). Earlier stand-in results below are
kept as the dinov2 baseline for comparison.

**Archive note (2026-08-09): POC closed, branch archived (never merged).** The
gate swap was a wash vs dinov2 (same threshold, no better margin) so main keeps
dinov2. Only the scripts + this README are committed — gitignored: `weights/`
(3.6GB Meta-portal gated; `fetch.sh` carries personal signed URLs that expire
~24h after grant, so revival needs a fresh grant), `dinov3-repo/` (vendored
clone of github.com/facebookresearch/dinov3), and `out/` (frames cut from home
captures — personal, never commit). Measured results are preserved below and in
docs/research/spatial-understanding.md's update log.

**Live, all-DINOv3, measured on the phone stream (90s, 576×432 @ ~1.9fps seam):**
per frame — backbone embed 25.8ms, change 1.5ms, overlap 0.2ms, depth probe 0.2ms
(after self-training on 15 live frames), instance 0.1ms, dino.txt text 53ms →
**e2e p50 89ms, 11.2fps sustainable ≈ 6× headroom**. Events + heartbeats land in the
Perception Studio as `probe` rows (model `dinov3+dinotxt-live/mps`).

**Test data:** 95 real frames cut from the WebRTC capture bundles in
`brain/server/data/captures/` (a 454s living-room clip with a person walking
through, + a staircase scene) — `python3`-free extraction, see `out/frames/`.
Honest caveat: these are 320×240/576×432 live-call frames, LOWER quality than the
dock's 512px vision stills — numbers should only improve on real snapshot frames.

## Standing setup (as left running 2026-08-05)

Two tmux sessions (`tmux attach -t <name>` to inspect, `tmux kill-session -t <name>` to stop):
- **orbit-brain** — `PERCEPTION_DEV_INGEST=1 npm run dev` (log: /tmp/brain-dev.log)
- **dinov3-live** — `BACKBONE=dinov3 python3 live.py forever` (log: /tmp/dinov3-live.log):
  the full live pipeline, rolling stats, auto re-resolves the stream when the phone or
  Brain bounces. Probe rows flow into the Studio for as long as both run. NOTE the
  snapshot ring is in-memory: a Brain restart clears past rows; the forever pipeline
  repopulates within seconds.

## Run

```bash
cd brain/server/scripts/dinov3-poc
python3 tier1.py            # latency + change localization + instance-find + correspondence
python3 tier2.py            # linear depth probe distilled from Depth Anything V2-small
python3 tier3.py siglip     # text→frame search (open-weights stand-in engine)
BACKBONE=dinov3 python3 tier1.py   # ← after HF access is granted; same for tier2
```

Outputs: `out/t1_*.png`, `out/t2_depth.png`, `out/t3_search_*.png` + `out/*_results_*.json`.

## Measured results (backbone = dinov2 ViT-S/14 stand-in, M-series MPS/CPU)

| Tier | Capability | Number |
|---|---|---|
| 1a | Latency, ViT-S | **7.7ms** MPS @224 · 20ms CPU @224 · 36ms MPS @448 · 85ms CPU @448 (median of 15) |
| 1b | Change **localization** (person entered vs +6s control) | control mean/p99 **0.026/0.18** vs person mean/max **0.13/0.92**; 50 patches flag over control-p99; heatmap sits ON the person |
| 1c | Instance-find ("the fan", contrastive bag-of-patches) | peak lands on the fan in both same-scene frames (sanity `inside_box=True`); present **0.29–0.30** vs absent-room **0.14** (≈2× margin) |
| 1d | Correspondence (mutual-NN patches > 0.6) | same scene **204** matches vs different room **22** |
| 2 | Depth linear probe (ridge on frozen patches, teacher = DA-V2-small, 76 train / 19 held-out frames) | held-out Spearman **0.88** mean (min 0.49); near/mid/far band accuracy **77%**; trains in seconds |
| 3 | Text→frame search (SigLIP stand-in) | fan / staircase / person queries → correct frames top-3 ("person" finds exactly the frames where someone stands); "curtains" weak+ambiguous (0.049); negative control ("red sports car") scores **below zero** |
| 4 | **LIVE streaming** (tier4_stream.py, sidecar polling `/api/perception/frame/:streamId` on the running Brain, phone `dock-redmi` @576×432, 60s) | seam delivers **1.65 unique fps**; full stack per frame e2e **p50 26.8ms / p95 33.9ms** (fetch 1.2 + embed-MPS 23.1 + tol-change 2.5) → **37 fps sustainable ≈ 4% duty cycle**; the live anchor-distance trace caught a real scene change at t≈47s (0.0→0.5 step) |

Two method notes worth keeping:
- **Mean-pooled crop embeddings FAIL instance-find** (thin fan blades diluted by
  ceiling — peak off-target). The working recipe is contrastive bag-of-patches:
  `max sim to object patches − max sim to background patches`, aspect-preserving
  crop embed. Same lesson as the survey's "patch features, not pooled CLS".
- **Viewpoint-jitter tolerance matters**: change maps use min-distance over a 3×3
  patch neighborhood (`cos_dist_map(tol=1)`) — without it, 1-patch camera drift
  reads as change everywhere.

## Seeing it in the Perception Studio

`tier4_stream.py` publishes its output into the **console timeline** as kind
`probe` rows (generic style, its own filter toggle): change-spike events + a
10s heartbeat with fps/latency, labelled with the backbone (`dinov2-poc/mps`).
Plumbing: a dev-gated route `POST /api/perception/dev/probe` (Brain must run
with `PERCEPTION_DEV_INGEST=1`) writes SnapshotStore rows with the new dev kind
`'probe'` — **excluded from grounding (default-out) and from stitch** so probe
rows can never reach the agent or a summary. Open `http://localhost:8099/#perception`,
pick the bot, watch rows arrive while the bench runs.

**The 🧬 watch panel** (above the timeline, self-hiding when ingest is off) edits
the live pipeline's text watch-list: chips add/remove standing queries, and
**auto-pick** additionally scores a ~33-term household vocabulary every frame and
reports terms that z-spike. Backing state: `GET/POST /api/perception/dev/watch`
(persisted in `data/dev-watch.json`); `live.py` polls it every ~5s, so panel edits
go live in seconds without restarting anything.

## The two gates (both need a human click, then everything above re-runs on the real thing)

1. **DINOv3 backbone** (`facebook/dinov3-vits16-pretrain-lvd1689m`): gated on HF —
   open the model page, accept the DINOv3 License, wait for the grant, done.
   `backbones.py` already loads it via `transformers`; `BACKBONE=dinov3`.
2. **dino.txt (text-aligned ViT-L)**: NOT on HF at all — Meta-portal download
   linked from github.com/facebookresearch/dinov3. Then
   `DINOV3_REPO_DIR=… DINOTXT_WEIGHTS=… python3 tier3.py dinotxt`
   (that code path is written but untested until weights exist locally).
   Unlike SigLIP, dino.txt aligns text to **patch** tokens too → open-vocab
   heatmaps ("which pixels are 'curtain'"), not just frame ranking.

## What switching to DINOv3 is expected to change (verify, don't trust)

Tier 1b/c/d and Tier 2 all live on **dense patch features** — exactly what DINOv3's
Gram anchoring improved over DINOv2 — so the margins (instance-find 2×, same-vs-
different-scene 204-vs-22, depth Spearman 0.88) are the numbers to re-measure.
Latency should be a wash for ViT-S (same weight class, slightly fewer tokens at
224). Tier 3 with dino.txt replaces a stand-in with the real capability.

## Files

- `backbones.py` — one interface over dinov2 (torch.hub) / dinov3 (transformers); patch-map cosine distance with neighborhood tolerance
- `tier1.py` — latency bench, change localization, contrastive instance-find, mutual-NN correspondence
- `tier2.py` — DA-V2-small teacher → ridge probe on frozen patches → held-out Spearman + near/mid/far bands
- `tier3.py` — text→frame search; engines: `siglip` (open, runs today) / `dinotxt` (portal weights, untested)
- `out/` — frames + PNGs + result JSONs (regenerable; not for commit)
