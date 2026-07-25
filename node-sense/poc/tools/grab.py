#!/usr/bin/env python3
"""sense-node POC grabber — watch the board's USB console, save the dumps.

Reads the serial port, echoes the firmware's log lines, and when a
---JPEG-BEGIN--- / ---PCM16-BEGIN--- block arrives, decodes the base64 and
writes photo-<cycle>.jpg / mic-<cycle>.wav into --out (default ./poc-out).

Run with PlatformIO's python (it has pyserial):
    ~/.platformio/penv/bin/python tools/grab.py [--port /dev/cu.usbmodem2101]
Stop with Ctrl-C.
"""
import argparse, base64, glob, os, re, struct, sys

import serial  # pyserial (ships in the PlatformIO penv)

RATE = 16000
BEGIN = re.compile(r"^---(JPEG|PCM16)-BEGIN cycle=(\d+) len=(\d+)---\s*$")
END = re.compile(r"^---(JPEG|PCM16)-END---\s*$")


def wav_wrap(pcm: bytes) -> bytes:
    hdr = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", 36 + len(pcm), b"WAVE", b"fmt ", 16,
        1, 1, RATE, RATE * 2, 2, 16, b"data", len(pcm))
    return hdr + pcm


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", default=None)
    ap.add_argument("--out", default="poc-out")
    args = ap.parse_args()

    port = args.port
    if not port:
        cands = glob.glob("/dev/cu.usbmodem*")
        if not cands:
            sys.exit("no /dev/cu.usbmodem* port found")
        port = cands[0]
    os.makedirs(args.out, exist_ok=True)
    print(f"listening on {port}, saving to {args.out}/")

    ser = serial.Serial(port, 115200, timeout=5)
    collecting = None  # (kind, cycle, [b64 lines])
    while True:
        try:
            line = ser.readline().decode("utf-8", "replace").rstrip("\r\n")
        except KeyboardInterrupt:
            break
        if not line:
            continue
        m = BEGIN.match(line)
        if m:
            collecting = (m.group(1), int(m.group(2)), [])
            continue
        if collecting and END.match(line):
            kind, cycle, chunks = collecting
            collecting = None
            try:
                raw = base64.b64decode("".join(chunks))
            except Exception as e:
                print(f"!! bad base64 for {kind} cycle {cycle}: {e}")
                continue
            if kind == "JPEG":
                path = os.path.join(args.out, f"photo-{cycle}.jpg")
                data = raw
            else:
                path = os.path.join(args.out, f"mic-{cycle}.wav")
                data = wav_wrap(raw)
            with open(path, "wb") as f:
                f.write(data)
            print(f">> saved {path} ({len(data)} bytes)")
            continue
        if collecting:
            collecting[2].append(line.strip())
        else:
            print(line)


if __name__ == "__main__":
    main()
