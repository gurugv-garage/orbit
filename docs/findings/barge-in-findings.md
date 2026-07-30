# Voice barge-in on bot-desk-d1 — the solved approach

**Status:** the hard problem is **SOLVED on-device** (no server). Proven, not yet
productionized. This doc records the architecture so it can be built cleanly.

## The problem

The dock's speaker is centimeters from its mic, so its own TTS reaches the mic
*louder* than the user. To barge-in (talk over the dock), the dock must detect
the user's voice while it's speaking — which requires cancelling its own voice
from the mic well enough that VAD only fires on the user. The phone's **hardware
AEC is too weak**: it leaves the dock's voice as **clearly intelligible speech**
in the mic (verified by ear), so VAD fires on the dock itself → self-interrupt.

## Why hardware AEC fails, and what fixes it

Echo cancellation needs a **reference signal** — a clean copy of "what am I
playing." The phone's hardware AEC has to *guess* the reference from the mic
alone (TTS plays via Android `TextToSpeech` → speaker, outside WebRTC). Weak.

**WebRTC's software AEC (AEC3) is far stronger — IF it gets the reference.** It
gets the reference automatically when the audio is **played through WebRTC's own
render path**. So the fix: route TTS *through* WebRTC so its render is the AEC
reference, and capture the mic through the same WebRTC ADM.

## The on-device architecture (PROVEN — see EchoLoopTest.kt)

No server needed. A **local loopback** of two PeerConnections, in-process:

```
 TTS PCM ──► [senderADM.AudioBufferCallback overwrites the captured buffer with
              TTS] ──► pcA (factory fTts) ──audio track──►  loopback
                                                              │
 pcB (factory fAec) ◄─────────────────────────────────────────┘
   • renders the received TTS through fAec's ADM → out the speaker
   • that render is the AEC REFERENCE
   • fAec's ADM also captures the real mic (software AEC on, HW AEC off)
   • SamplesReadyCallback → the AEC'd mic (what VAD would see)
```

### Key implementation facts (all validated on a Redmi 6 Pro)

- **Loopback works**: two PeerConnections peer in-process, no network/STUN.
- **Render-through-WebRTC works**: the received track plays out the speaker
  (heard by ear).
- **PCM injection point**: `JavaAudioDeviceModule.Builder.setAudioBufferCallback`
  — `onBuffer(ByteBuffer, …)` lets you **overwrite the captured buffer** before
  WebRTC reads it (verified in bytecode: the same buffer is passed to
  `nativeDataIsRecorded`). This is how TTS becomes the sent track.
- **Two factories are required**: one ADM injects TTS (sender), a separate ADM
  captures real mic + renders TTS as reference (AEC). They can't share one ADM
  because injection overwrites that ADM's mic.
- **Cross-factory deadlock fix**: never call one PeerConnection from the other's
  native signaling-thread callback — marshal **all** SDP/ICE calls onto a single
  neutral executor, or it hangs natively in `setRemoteDescription`.
- **Capture won't start unless pcB also sends a track**: pcB must `addTrack` a
  mic track so its ADM actually begins capturing (a receive-only PC never starts
  recording).
- **Force software AEC**: `setUseHardwareAcousticEchoCanceler(false)` so WebRTC's
  AEC3 runs instead of the weak hardware one.

### The result (measured)

8 s of the dock speaking, user silent, mic recorded:

| | peak | overall RMS | by ear |
|---|---|---|---|
| Hardware AEC (`mic-residual.wav`) | 0.541 | 0.0383 | **clearly intelligible** |
| TTS-through-WebRTC (`echo-loop-residual.wav`) | **0.088** | **0.0072** | **unintelligible / much fainter** |

~6× lower peak, ~5× lower RMS, and the dock's voice is no longer recognizable
speech → VAD won't fire on it → **barge-in stops self-interrupting**.

> ### ⚠️ Correction (2026-07-30): the numbers are real, the mechanism above is not
>
> Both WAVs in that table were written from `SamplesReadyCallback`
> (`EchoLoopTest.kt:108`) — and that callback is **upstream of WebRTC's APM**, so
> AEC3 provably never touched either recording. Verified in the shipped bytecode
> (`io.github.webrtc-sdk:android:125.6422.07`,
> `WebRtcAudioRecord$AudioRecordThread.run()`): `AudioRecord.read` @366 →
> `audioBufferCallback.onBuffer` @584 → `nativeDataIsRecorded` @630 (native copies
> into its own buffer; the APM runs downstream, no write-back) →
> `samplesReadyCallback(Arrays.copyOfRange(byteBuffer…))` @684.
>
> So "WebRTC's software AEC (AEC3) is far stronger — IF it gets the reference" is
> not what this table shows. The 5× is more likely the **device HAL's own**
> voice-comm canceller: rendering TTS through WebRTC moved it onto the voice-comm
> playout endpoint the HAL references, where `TextToSpeech` on the media path was
> not (this doc's own "same endpoint" rule). Render level/route is a second
> candidate. Neither has been isolated.
>
> **What this changes.** Routing TTS through WebRTC's render is still right — it
> is what makes the *published* track clean, and the APM does run on that track.
> But step 2 of "productionize" below **cannot work as written**: feeding
> `SamplesReadyCallback` into `MicCapture` yields the raw mic no matter how the
> loopback is arranged, so local VAD keeps hearing the dock at ~0.98 and
> `BARGE_IN_ENABLED` must stay false. A post-APM tap needs
> `ExternalAudioProcessingFactory.setCapturePostProcessing` (wired via
> `PeerConnectionFactory.Builder.setAudioProcessingFactory`, both present in this
> AAR), or the trigger moves Brain-side onto the streamed audio.
>
> Re-measure with `ApmProbe` (`adb shell am broadcast -a
> dev.orbit.dock.debug.APMPROBE`, run while the dock is speaking): it prints
> libwebrtc's resolved `ApplyOptions` line, the APM's `echoReturnLoss`/ERLE off the
> published source, and the raw-tap RMS to compare against the Brain's turn-audio
> for the same span.

## What's left: productionize

Make the dock's **real** TTS + mic run through this loopback permanently (not
just the test):
1. Route live `DockTts` audio into the sender ADM's `AudioBufferCallback` as a
   PCM stream (instead of `TextToSpeech` → speaker). Keep it streaming
   (per-sentence) to preserve responsiveness.
2. Feed the AEC'd mic from `fAec`'s `SamplesReadyCallback` into the existing
   `MicCapture` → VAD path (replacing the current `WebRtcAudio` single-ADM).
3. The existing VAD-during-TTS barge-in trigger (PerceptionPipeline.runVad) then
   works as designed — now that the dock's voice is cancelled below VAD's
   threshold.
4. Re-run the automated self-interrupt test (AecSelfTest) — should pass at real
   reply volume now.

Debug harness lives in `EchoLoopTest.kt` + `LoopbackProbe.kt`
(`adb shell am broadcast -a dev.orbit.dock.ECHO_LOOP` / `…LOOPBACK_PROBE`).

---

## v2 SHIPPED: duck → confirm → stop (2026-07-30)

The polite-pause hold machine (pause TTS on onset, then resolve resume/cancel/
yield with timers, a cooldown and a words-heard split) is REPLACED. The wrong
case is now cheap instead of managed:

```
onset  (240ms contiguous ≥ ONSET_RMS, unchanged clap-reject gate)
   → DUCK: taper playback volume to 12% over ~450ms (WebRtcAudio gain ramp
     inside the TTS drain — nothing pauses, playback keeps moving)
sustained  (BARGE_SUSTAIN_MS=700ms CUMULATIVE loud in the same utterance —
     word gaps don't reset it; vad-endpoint `onSpeechSustained`)
   → CONFIRMED: cut the reply outright + open listening (barge-yield). The
     final then runs as a NORMAL turn; stop-intent stays only as the cheap
     pre-gate — the LLM answers "stop" itself if that misses.
neither
   → release timer (BARGE_DUCK_RELEASE_MS=1500) fades volume back. No
     cooldown, no yield, no timeout split: noise can't stop a reply because
     nothing stops on noise.
```

**Honest history:** the phone reports each sentence's PLAYBACK completion
(`tts-spoken`, echoing the speak frame's turnId+seq); on a confirmed barge the
session rewrites the cut reply's assistant message to the spoken prefix +
`[interrupted here — the rest was never spoken aloud]` (sanitizeHistory seam).
Verified sentence-exact live: 10 tts-spoken reports ⇒ history reads "One. …
Ten. [interrupted …]".

**Volume always comes back** (explicit requirement): the release frame, a gain
reset on every cut/stop/new-reply, and a 6s failsafe timer on the phone.

Live rounds (laptop-speaker driver, conv-events ground truth): 2/2 sustained
barges confirmed at loudMs=720 and cut ~0.85s after duck (barge text ran as a
turn at conf .98); 2/2 short "hey" bursts left the reply playing (one duck →
timeout release, one no-onset at all). A quiet "Hey." at conf .886 was
withheld by the STT_MIN_CONFIDENCE=0.90 floor (records + Studio row, never a
turn) — the accepted tradeoff: a sub-90% "stop" transcript can't dismiss, the
sustain path cuts instead.

**Status: shipped + first human test positive; still under observation** —
open watch items: sustained ROOM chatter over a reply WILL cut it (accepted
for now; `BARGE_SUSTAIN_MS` or the addressed score are the levers), and the
one-word duck is deliberately coin-flip at laptop-replay levels.
