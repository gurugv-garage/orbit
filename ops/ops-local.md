# ops-local — running the Brain on this Mac

> **Goal:** the full stack on your dev machine, with the MLX models. This is the
> richest configuration — everything else trades some of it away for portability.

The other two paths: [ops-docker.md](ops-docker.md) (verify the provisioning
scripts), [ops-remote.md](ops-remote.md) (a real cloud VM).

## What runs

| Process | Port | Needed for |
|---|---|---|
| **brain** (Node/TS) | 8099 | everything — WS hub, SFU, REST, console |
| **speech sidecar** (Python/MLX) | 8078 | 🎙 STT + 👤 voice fingerprinting |
| **vision sidecar** (Python/MLX) | 8080 | 👁 vision — **only if** `VISION_ENGINE=qwen` |
| addressed sidecar (optional) | 8081 | shadow tap, observe-only |

In-process (no extra process): face-api identity/emotion, the SFU, sqlite memory.

## Steps

### 1. Secrets

```bash
cp brain/.env.example brain/.env && $EDITOR brain/.env
```

Only `GEMINI_API_KEY` is truly required. Everything else has a working default;
the file documents each key and why you might change it.

### 2. Sidecars (Apple Silicon only)

Easiest from the console once the Brain is up — the Perception Studio's **⚙ Sidecars**
bar has ▶ start / ↻ restart / ■ stop per sidecar. By hand:

```bash
cd models/perception-sidecar
pip install -r requirements.txt          # MLX wheels — Apple Silicon only

# STT + voice fingerprinting on :8078
python3 sidecar.py --port 8078 --engine parakeet \
  --embed-model nemo_en_titanet_small.onnx &

# Vision on :8080 — ONLY if you set VISION_ENGINE=qwen (default is gemini, no sidecar)
python3 sidecar.py --port 8080 --temporal --no-stt &
```

**One model per process** — MLX/Metal is not thread-safe, so never load two in one.

### 3. The Brain

```bash
cd brain && npm install
npm run dev          # :8099, backend serves the UI, both rebuild on change
```

For a long test session prefer `npm run build && npm start` — faster, no hot-reload
churn. **Gotcha:** `main.ts` exits when stdin closes and it is not a TTY, so a
detached launch dies instantly. Use `tail -f /dev/null | npm start` if backgrounding.

### 4. Verify

```bash
curl -s localhost:8099/api/brain/bots      # Brain up
curl -s localhost:8078/health              # STT + which engine + embed model
open http://localhost:8099/#perception     # the Studio
```

## The choices you actually have

Both are switchable **live from the Perception Studio** — no restart, no edit.

### Vision engine — 👁 in the toolbar

| | `gemini` (default) | `qwen` |
|---|---|---|
| How | in-process API call, no sidecar | the MLX sidecar on :8080 |
| RAM | none | ~3.6 GB |
| Latency | ~2.3 s/window | ~3.0 s/window |
| Cost | ~₹76/month at the measured rate | ₹0 |

Accuracy is equivalent on the shipped prompt (both 100% on person present/absent
over 20 recorded windows), so this is a **capacity choice**, not a quality one.
Pick `qwen` when you want zero marginal cost or offline operation.

### STT engine — 🎙 in the ⚙ Sidecars panel

| | `parakeet` (default) | `whisper` |
|---|---|---|
| Speed / WER | won a live bot test, incl. Indian loanwords | slower here |
| Languages | English/European | multilingual variants exist |
| Gating | its own per-token confidence + repetition-loop | Whisper's logprob + no-speech rule, compression ratio |

Both are gated, just differently. Switching restarts the speech sidecar (one model
per process — it cannot hot-swap).

## Things worth knowing

- **Voice fingerprinting is engine-independent** — a separate sherpa-onnx TitaNet
  model via `--embed-model`. Drop the flag and speaker recognition silently stops
  while STT keeps working, which is a confusing failure to debug.
- **Vision runs behind gates**: ~98% of probe frames never reach a model
  (change-detect → embedding → reuse cache). Switching engines changes *who*
  interprets a window, never *how many*.
- **Cost** of any Gemini path lands in the console's Cost tab, tagged by role
  (`vision-snapshot`, `audio-enricher`, …) — check it rather than trusting an estimate.

## Shutdown

```bash
lsof -tiTCP:8099 -sTCP:LISTEN | xargs kill
pkill -f "sidecar.py"
```

Idle footprint: Brain ~610 MB, each sidecar ~350 MB.
