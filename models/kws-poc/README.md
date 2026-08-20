# kws-poc — acoustic wake-word spotting (bench only, NOT wired)

**Question:** can an off-the-shelf KWS model replace post-STT wake-word text
matching (the Morgan/Orban/Orden problem — STT spelling lottery on "orbit")?

**Bench (2026-08-19):** `bench_kws.py` over a labeled eval set:
- `data/pos_real/` — 15 real far-field dock clips whose audio IS "hey orbit"
  (including every clip STT misheard as Morgan/Orban/Orden — ground truth via
  conv_events). PERSONAL AUDIO — gitignored, never commit.
- `data/pos_synth/` / `neg_synth/` — 14 macOS voices (incl. Rishi en-IN +
  novelty voices as stress), spoken-Morgan hard negatives.
- `data/neg_real/` — 40 room-media clips (podcast playing near the dock).

**Model:** sherpa-onnx-kws-zipformer-gigaspeech-3.3M (int8 + fp32).

**Results:**
| set | best recall/precision |
|---|---|
| real far-field positives | **1/15** (fp32, thr 0.05, boost 3) — FAIL |
| synth positives (clean) | 18/27 (novelty voices account for most misses) |
| room-media negatives | **0 false alarms** in every config |
| overhead | RTF ~0.012 (≈1% of one core) — negligible |

**Verdict:** precision and cost are exactly what the architecture wants; recall
on real far-field audio is nowhere near usable. The pre-trained gigaspeech
model is the wrong tool for reverb + speaker playback + Opus. NOT plugged in.

**Next lever (if pursued):** a custom-trained "hey orbit" model —
openWakeWord's synthetic-TTS training pipeline is built for exactly this
(far-field wake on one fixed phrase), or Porcupine custom keyword (commercial).
This eval harness is reusable as-is for either; the time-based stripWake design
(strip by hit-window overlap, not spelling) is written up in the session notes.
