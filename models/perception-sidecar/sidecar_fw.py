#!/usr/bin/env python3
"""
sidecar_fw — the LINUX speech-to-text sidecar (faster-whisper / CTranslate2).

Drop-in replacement for the Apple-MLX sidecar.py on a Linux VM: SAME HTTP contract
(`GET /health`, `POST /transcribe`) so brain needs zero changes — point
PERCEPTION_SIDECAR_URL at this (default http://127.0.0.1:8078).

TWO engines, both CPU-only (no MLX, so both run on a Linux VM):

  --engine whisper (DEFAULT) — faster-whisper / CTranslate2. The only engine that
      exposes Whisper's confidence tells (avg_logprob, no_speech_prob,
      compression_ratio), which the station's hallucination gates READ. Under any
      other engine those come back null and the gates sit dormant.
  --engine parakeet — NVIDIA Parakeet-TDT via onnx-asr (INT8 ONNX on CPU). Same
      model family as the Mac's parakeet-mlx, so the VM can match the dev box.
      Returns no Whisper-style metrics, so confidenceTier() falls back to the
      repetition-loop check alone here (the Mac's parakeet-mlx also returns a
      per-token `confidence` that this ONNX path does not yet expose). Prefer it
      only if you have measured it as more accurate on YOUR audio.

Voice fingerprinting (speaker embedding) is engine-INDEPENDENT: it is a separate
sherpa-onnx TitaNet model (CPU ONNX), enabled with --embed-model. speech-watch.ts
asks for it with {"embed": true} on final commits; without it the station silently
loses speaker recognition.

Contract (matches modules/perception/processors/speech-watch.ts):
  GET  /health      -> {"ok": true, "stt_model": "<model>"}
  POST /transcribe   {"pcm_b64": "<base64 int16 mono PCM>", "sample_rate": 16000,
                      "embed": false}
                    -> {"text", "model", "avg_logprob", "no_speech_prob",
                        "compression_ratio", "latency_ms", "embedding"?}

Run:  python3 sidecar_fw.py --port 8078 --model small.en --device cpu --compute-type int8
Deps: pip install faster-whisper numpy          (+ onnx-asr for --engine parakeet)
      pip install sherpa-onnx                   (only for --embed-model)
"""
import argparse
import base64
import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import threading as _threading

import numpy as np

# Lazy import so --help works without the heavy dep installed.
_model = None
_model_name = "faster-whisper"
_engine = "whisper"
_embedder = None


class VoiceEmbedder:
    """Speaker-embedding extractor (voice fingerprinting) via sherpa-onnx — CPU
    onnxruntime, INDEPENDENT of the STT engine. Ported verbatim from the Apple
    sidecar.py so the Linux box keeps speaker recognition: without it the station
    asks for {"embed": true}, gets nothing back, and silently loses voice matching.
    A lock guards compute() because the HTTP server is threaded and the extractor
    is shared."""

    def __init__(self, model_path: str, threads: int = 2):
        import sherpa_onnx  # lazy: only needed when --embed-model is passed
        self._ex = sherpa_onnx.SpeakerEmbeddingExtractor(
            sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=model_path, num_threads=threads))
        self._lock = _threading.Lock()
        self.model = model_path.rsplit("/", 1)[-1]

    def embed(self, pcm: np.ndarray, sr: int) -> list:
        """pcm: int16 mono. Returns a unit-norm embedding as a plain list."""
        x = pcm.astype(np.float32) / 32768.0
        with self._lock:
            st = self._ex.create_stream()
            st.accept_waveform(sr, x)
            st.input_finished()
            e = np.array(self._ex.compute(st), dtype=np.float32)
        n = float(np.linalg.norm(e))
        return (e / n).tolist() if n > 0 else e.tolist()


def _load(model: str, device: str, compute_type: str, engine: str = "whisper"):
    global _model, _model_name, _engine
    _engine = engine
    if engine == "parakeet":
        # onnx-asr runs Parakeet-TDT as INT8 ONNX on CPU — no NEMO, no GPU, no MLX.
        # Measured elsewhere at ~26-54x real-time on 8 vCPU, so a 4-vCPU box is fine.
        import onnx_asr  # noqa: WPS433 (lazy — only for this engine)
        _model = onnx_asr.load_model(model)
        _model_name = f"onnx-asr/{model}"
    else:
        from faster_whisper import WhisperModel  # noqa: WPS433 (lazy on purpose)
        _model = WhisperModel(model, device=device, compute_type=compute_type)
        _model_name = f"faster-whisper/{model}"
    print(f"[sidecar_fw] loaded {_model_name} on {device}/{compute_type}", flush=True)


def _transcribe(pcm_b64: str, sample_rate: int):
    """int16 PCM (base64) -> (text, avg_logprob, no_speech_prob, compression_ratio).

    faster-whisper wants float32 mono @ 16k in [-1, 1]. The station already sends
    16 kHz; if a caller ever sends another rate we still feed it (Whisper resamples
    internally via its feature extractor expecting 16k — we assert the common case)."""
    raw = base64.b64decode(pcm_b64)
    if _engine == "parakeet":
        # Parakeet returns text only here — no per-segment confidence. Returning None
        # (not 0) is what tells speech-watch.ts "unknown": confidenceTier() then relies
        # on the repetition-loop check rather than scoring every utterance as perfect.
        pcm = np.frombuffer(raw, dtype=np.int16)
        text = _model.recognize(pcm.astype(np.float32) / 32768.0, sample_rate=sample_rate)
        return (text or "").strip(), None, None, None
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0

    # condition_on_previous_text=False + a low temperature keep it from looping on
    # near-silence (the same anti-hallucination posture as the MLX sidecar). The VAD
    # gating already happens station-side, so we transcribe the whole utterance once.
    segments, _info = _model.transcribe(
        audio,
        language="en",
        beam_size=1,
        condition_on_previous_text=False,
        vad_filter=False,
    )

    texts, logprobs, no_speech, compression = [], [], [], []
    for s in segments:
        texts.append(s.text)
        logprobs.append(s.avg_logprob)
        no_speech.append(s.no_speech_prob)
        compression.append(s.compression_ratio)

    text = "".join(texts).strip()
    # Aggregate per-segment metrics into the single-utterance shape the station reads:
    # mean logprob, MAX no_speech (most-silent segment wins → conservative), max
    # compression (a repetition loop in any segment should flag).
    avg_logprob = float(np.mean(logprobs)) if logprobs else None
    no_speech_prob = float(np.max(no_speech)) if no_speech else None
    compression_ratio = float(np.max(compression)) if compression else None
    return text, avg_logprob, no_speech_prob, compression_ratio


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, obj: dict):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802 (http.server API)
        if self.path == "/health":
            self._send(200, {
                "ok": _model is not None, "stt_model": _model_name,
                "engine": _engine,
                "embed_model": _embedder.model if _embedder is not None else None,
            })
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        if self.path != "/transcribe":
            self._send(404, {"error": "not found"})
            return
        try:
            n = int(self.headers.get("content-length", 0))
            req = json.loads(self.rfile.read(n) or b"{}")
            pcm_b64 = req.get("pcm_b64")
            if not pcm_b64:
                self._send(400, {"error": "missing pcm_b64"})
                return
            t0 = time.time()
            sr = int(req.get("sample_rate", 16000))
            text, alp, nsp, cr = _transcribe(pcm_b64, sr)
            out = {
                "text": text,
                "model": _model_name,
                "avg_logprob": alp,
                "no_speech_prob": nsp,
                "compression_ratio": cr,
                "latency_ms": (time.time() - t0) * 1000.0,
            }
            # Voice fingerprint, only when ASKED (final commits, never interims) and
            # only if an embedder was configured. Best-effort: a failed embed must not
            # cost us the transcript we already have.
            if req.get("embed") and _embedder is not None:
                try:
                    pcm = np.frombuffer(base64.b64decode(pcm_b64), dtype=np.int16)
                    out["embedding"] = _embedder.embed(pcm, sr)
                except Exception as e:  # noqa: BLE001
                    print(f"[sidecar_fw] embed failed: {e}", flush=True)
            self._send(200, out)
        except Exception as e:  # noqa: BLE001 — never crash the server on a bad request
            self._send(500, {"error": str(e)})

    def log_message(self, *_args):  # silence per-request stderr spam
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8078)
    ap.add_argument("--model", default="small.en",
                    help="faster-whisper model id (tiny.en/base.en/small.en/medium.en/...)")
    ap.add_argument("--device", default="cpu", help="cpu or cuda")
    ap.add_argument("--compute-type", default="int8",
                    help="int8 (cpu), float16/int8_float16 (cuda)")
    ap.add_argument("--engine", default="whisper", choices=["whisper", "parakeet"],
                    help="whisper (default; the only engine with confidence metrics) "
                         "or parakeet (onnx-asr, INT8 CPU, no confidence metrics)")
    ap.add_argument("--embed-model", default=None,
                    help="sherpa-onnx speaker-embedding model (e.g. nemo_en_titanet_small.onnx). "
                         "Without it, {'embed': true} returns no embedding and the station "
                         "silently loses voice fingerprinting.")
    args = ap.parse_args()

    # A parakeet run needs its own model id — the whisper default (small.en) is not
    # a valid onnx-asr repo, and the failure would otherwise be a confusing 404.
    model = args.model
    if args.engine == "parakeet" and model in ("small.en", "base.en", "medium.en", "tiny.en"):
        model = "nemo-parakeet-tdt-0.6b-v3"
        print(f"[sidecar_fw] --engine parakeet: using '{model}' (not the whisper default)", flush=True)

    _load(model, args.device, args.compute_type, args.engine)
    if args.embed_model:
        global _embedder
        _embedder = VoiceEmbedder(args.embed_model)
        print(f"[sidecar_fw] voice embedder: {_embedder.model}", flush=True)
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"[sidecar_fw] listening on 127.0.0.1:{args.port}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
