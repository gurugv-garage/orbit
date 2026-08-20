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

## Training a custom wake word (the next step — not yet done)

The pre-trained model failed far-field (1/15); a custom model trained on the
exact phrase is the known path. Using **openWakeWord** (Apache-2.0, ONNX/CPU):

1. **One-time setup** (~30-60 min, once ever): clone
   `github.com/dscripka/openWakeWord`; their training notebook downloads the
   augmentation corpora (room impulse responses + background noise, few GB).
   Their `automatic_model_training.ipynb` runs the whole pipeline on free
   Colab GPU — no hand-labeled data needed.
2. **Generate synthetic positives** (~30-60 min): the notebook synthesizes
   ~10-50k TTS variations of the phrase ("hey orbit") across voices/rates,
   mixed with the noise corpora at varied SNR/reverb. Add hard negatives:
   sentences with morgan/orban/organ/already (our observed STT confusions are
   phonetic neighbours — put the actual words in the negative text list).
3. **Train** (~30-60 min Colab GPU): output is a ~2MB `hey_orbit.onnx`.
4. **Judge on OUR audio, not their metrics** (~1 min): drop the model here and
   run it over `data/pos_real/` (18 real far-field clips incl. every
   Morgan-misheard one — ground truth via conv_events) and `data/neg_real/`
   (room-media). Pass bar: ≥13/18 real positives, 0 false alarms on the 40
   negatives (the pre-trained baseline: 1/15 and 0 — beat the recall, hold
   the precision). `bench_kws.py` shows the streaming-eval shape; openWakeWord's
   own `Model(...).predict_clip()` replaces the sherpa calls.
5. **Iterate**: each false-wake clip found live joins `data/neg_real/`, each
   missed wake joins `data/pos_real/`, retrain (~1h loop). 2-3 loops expected.
6. **Wiring (only after the bench passes)**: host the ONNX in the
   perception-sidecar (onnxruntime already there for TitaNet), tap the decoded
   PCM stream (same seam as the EOU link), emit timestamped wake hits; the
   addressed gate accepts a hit overlapping the utterance start, and stripWake
   strips by TIME overlap with the hit window instead of guessing STT's
   spelling. Wake then works for ANY voice/accent — the whole soundalike list
   becomes a fallback.

New wake word after the first: repeat steps 2-5 only (~1-2h, mostly unattended).
