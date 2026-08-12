# personaplex-poc — can PersonaPlex-7B hold real time on the M3 Pro?

**Hypothesis under test:** nvidia/personaplex-7b-v1 (Moshi architecture — Mimi
codec @ 12.5 Hz frames + 7B temporal/depth transformer), 4-bit quantized via
the community MLX port, sustains **RTF ≥ 1.0 with margin** on this M3 Pro /
36 GB.

**The bar (set before measuring, after the VoiceChat-11B kill):** RTF ≤ 1.0
(compute ÷ audio — the standard speech convention, lower is better) with real
margin (≤ ~0.85) on the *offline step loop including the Mimi codec* — or
this dies here, unwired. A full-duplex model above 1.0 drifts behind
unboundedly, silence included (the 40 s-drift failure). VoiceChat-11B 4-bit
measured RTF ≈ 1.7 on the realtime path; reference point for this box.
Prior art: personaplex-mlx reported ~68 ms/step on an **M2 Max** (~2.7× this
Mac's memory bandwidth) — barely real time there, so M3 Pro is genuinely open.

## Method

- Port: [mu-hashmi/personaplex-mlx](https://github.com/mu-hashmi/personaplex-mlx)
  cloned at `port/` (offline WAV mode + `-q 4` on-the-fly quantization);
  step-loop timers patched into `port/personaplex_mlx/offline.py` (loop only —
  model load/quantize excluded; Mimi encode/decode steps INCLUDED, the
  realtime path pays them too).
- Weights: `kp-forks/personaplex-7b-v1` — ungated full mirror of the gated
  nvidia repo (identical layout incl. `model.safetensors`; NVIDIA Open Model
  License applies regardless of which mirror serves the bytes).
- Fixture: `fixtures/q_capital.wav`, 5.1 s @ 24 kHz mono (macOS `say`).

```sh
.venv/bin/python -m personaplex_mlx.offline -q 4 \
  --hf-repo kp-forks/personaplex-7b-v1 \
  --voice NATF2 --text-prompt "You are orbit, a friendly desk robot. Be concise." \
  --input-wav fixtures/q_capital.wav --output-wav out/reply.wav \
  --output-text out/reply.json
```

## Measured (M3 Pro, 36 GB, q4, 5.1 s fixture = 64 steps)

RTF here uses the standard speech convention: **compute ÷ audio, real-time
needs ≤ 1.0** (lower is better). Backlog grows at (RTF − 1) s per second live.

| run | loop wall | ms per 80 ms step | RTF (compute/audio) |
|---|---|---|---|
| 1 | 12.27 s | 191.8 | **2.40** |
| 2 | 11.37 s | 177.6 | **2.22** |

Reproducible (±8%). Cross-check: the port's own M2 Max number (68 ms/step =
RTF 0.85, barely real-time) scaled by the memory-bandwidth ratio (M3 Pro
≈150 GB/s vs M2 Max ≈400) predicts ~181 ms/step — we measured 178-192.
**Bandwidth-bound; this is physics, not a tuning gap.** Model quality itself was fine: the persona prompt was honored
("Hey, I'm orbit. …") and reply audio decoded cleanly (`out/reply.wav`).

Gotchas for anyone re-running:
- The gated nvidia repo isn't needed: `kp-forks/personaplex-7b-v1` is an
  ungated full mirror. But the port's `get_lm_config` silently falls back to
  the SMALL Moshi config for any repo not literally named
  `nvidia/personaplex-7b-v1` → shape-mismatch crash; patched in `port/`.
- The loader supports pre-quantized `model.q4.safetensors` in a repo —
  publishing one would skip the 16.7 GB bf16 load (moot here).

## Verdict

**DEAD at the bar (2026-08-12): RTF ≈ 2.3 q4 on the M3 Pro (compute/audio;
needs ≤ 1.0) — a 2.3× gap. Not wired, per the pre-registered bar.** Worse
than VoiceChat-11B's realtime path (≈1.7) despite fewer params — Moshi pays a
7B temporal step per 80 ms frame with no Mamba discount. On this box, real-time full-duplex needs a
≤ ~3B temporal model at q4, or Max-class bandwidth (M2/M3/M4 Max would clear
1.0 with margin), or a datacenter GPU. PersonaPlex remains the right
*reference feel* (170 ms turn-taking / 240 ms interruption on A100) and its
persona-via-text-prompt maps cleanly onto orbit's persona-as-Brain-config —
revisit only on better hardware.
