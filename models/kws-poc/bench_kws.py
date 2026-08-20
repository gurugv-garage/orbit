#!/usr/bin/env python3
"""KWS POC bench: sherpa-onnx zipformer KWS over the labeled eval set.
Positives = clips whose AUDIO contains 'hey orbit' (incl. real far-field clips
STT misheard as Morgan/Orban/Orden). Negatives = room media + spoken 'Morgan'
sentences + novelty-voice speech. Reports hit/false rates + RTF (overhead)."""
import sys, time, wave, glob
import numpy as np
import sherpa_onnx

D = 'model/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01'
kws = sherpa_onnx.KeywordSpotter(
    tokens=f'{D}/tokens.txt',
    encoder=f'{D}/encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
    decoder=f'{D}/decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
    joiner=f'{D}/joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
    num_threads=1,
    keywords_file='keywords_orbit.txt',
    keywords_threshold=float(sys.argv[1]) if len(sys.argv) > 1 else 0.25,
)

def run(path):
    with wave.open(path) as w:
        sr = w.getframerate()
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
        if w.getnchannels() == 2: pcm = pcm.reshape(-1, 2).mean(axis=1)
    if sr != 16000:
        n = int(len(pcm) * 16000 / sr)
        pcm = np.interp(np.linspace(0, len(pcm), n, endpoint=False), np.arange(len(pcm)), pcm).astype(np.float32)
        sr = 16000
    s = kws.create_stream()
    t0 = time.time()
    hits = []
    # stream in 100ms chunks like live
    for i in range(0, len(pcm), 1600):
        s.accept_waveform(sr, pcm[i:i+1600])
        while kws.is_ready(s):
            kws.decode_stream(s)
            r = kws.get_result(s)
            if r:
                hits.append(r)
                kws.reset_stream(s)
    s.input_finished()
    while kws.is_ready(s):
        kws.decode_stream(s)
        r = kws.get_result(s)
        if r: hits.append(r); kws.reset_stream(s)
    dt = time.time() - t0
    return hits, dt, len(pcm) / 16000.0

def bench(pattern, expect):
    files = sorted(glob.glob(pattern))
    ok = 0; total_dt = 0; total_audio = 0; misses = []
    for f in files:
        hits, dt, dur = run(f)
        total_dt += dt; total_audio += dur
        fired = len(hits) > 0
        if fired == expect: ok += 1
        else: misses.append(f.split('/')[-1])
        # false-positive detail on negatives
    return ok, len(files), total_dt, total_audio, misses

for name, pat, expect in [
    ('POS real (far-field, incl Morgan-misheard)', 'data/pos_real/*.wav', True),
    ('POS synth (14 voices incl novelty)', 'data/pos_synth/*.wav', True),
    ('NEG real (room media)', 'data/neg_real/*.wav', False),
    ('NEG synth (Morgan sentences etc)', 'data/neg_synth/*.wav', False),
]:
    ok, n, dt, audio, misses = bench(pat, expect)
    rtf = dt / audio if audio else 0
    print(f'{name}: {ok}/{n} correct  (RTF {rtf:.3f})')
    if misses and len(misses) <= 8: print('   wrong:', ', '.join(misses))
