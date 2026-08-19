package dev.orbit.dock.perception

import android.content.Context
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.Logging
import org.webrtc.MediaConstraints
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule
import timber.log.Timber
import java.util.concurrent.ConcurrentLinkedQueue

/**
 * The dock's on-device audio engine. A single [JavaAudioDeviceModule] captures the
 * mic through the device's `VOICE_COMMUNICATION` path and feeds BOTH the local
 * perception pipeline and the published WebRTC track — one capture, no time-share.
 *
 * ## ⚠️ Where the processing actually happens (verified in the shipped bytecode)
 *
 * The two builder flags below turn OFF the **hardware** audio effects
 * (`AcousticEchoCanceler`/`NoiseSuppressor` `AudioEffect`s attached inside the
 * `AudioRecord` session). They say nothing about WebRTC's **APM** (Audio Processing
 * Module: AEC3 + NS + AGC + high-pass), which is configured separately — see
 * [captureConstraints].
 *
 * And the APM is **not in the path of [sink]**. `WebRtcAudioRecord$AudioRecordThread.run()`
 * in `io.github.webrtc-sdk:android:125.6422.07` does, in order:
 *
 *   1. `AudioRecord.read(byteBuffer, …)`
 *   2. `audioBufferCallback.onBuffer(…)`        ← the TTS-injection hook
 *   3. `nativeDataIsRecorded(…)`                ← handoff to native; the APM runs
 *                                                 downstream of here, on native's OWN
 *                                                 copy (no write-back to this buffer)
 *   4. `samplesReadyCallback(Arrays.copyOfRange(byteBuffer …))`  ← **our [sink]**
 *
 * So [sink] delivers the **RAW** mic — no AEC, no NS, no AGC — and everything built on
 * it ([MicCapture] → [SileroVad], the RMS meter, the `MIC_LIVE` peak, the barge-in
 * check) sees the dock's own TTS at full acoustic level. Only the **published track**
 * gets the APM. Before this file switched to software AEC, the local tap DID get
 * cancellation, because the hardware effect sat upstream of the callback at step 1;
 * turning it off to fix the streamed path removed it from the local path. If the local
 * pipeline ever needs cancelled audio, the seam is `ExternalAudioProcessingFactory`
 * (`setCapturePostProcessing`) via `PeerConnectionFactory.Builder.setAudioProcessingFactory`
 * — that callback fires AFTER the APM. See [ApmProbe] to measure any of this.
 *
 * ## AEC reference
 *
 * Echo cancellation needs a clean copy of what's being played. TTS is therefore
 * rendered THROUGH this module's playout ([renderTtsPcm] → [TtsAecLoopback]) so it
 * lands on the same voice-comm endpoint the cancellers reference, instead of playing
 * out `android.speech.tts.TextToSpeech`'s own (media) path. NOTE: the residual numbers
 * in docs/findings/barge-in-findings.md were measured on the SamplesReadyCallback —
 * i.e. on the pre-APM signal — so they cannot be AEC3's work; the likeliest mechanism
 * is the device HAL's own voice-comm canceller finally getting TTS on its endpoint.
 * The routing is still right; the stated reason was not. Re-measure with [ApmProbe].
 *
 * **Streaming-ready by design:** the shared [PeerConnectionFactory] native init and
 * the single [JavaAudioDeviceModule] live here, owned once, so the factory outlives
 * PeerConnection rebuilds.
 */
object WebRtcAudio {

    /** Mic frames are delivered to WebRTC's ADM at this rate (mono PCM-16). */
    const val SAMPLE_RATE = 16_000

    private var nativeInitialized = false
    private var adm: JavaAudioDeviceModule? = null

    // MIC-GAIN-ON-RESTART FIX (Xiaomi/MIUI nabu): the VOICE_COMMUNICATION source
    // applies aggressive AGC whose gain calibration depends on the audio system
    // already being in COMMUNICATION mode + the route settled BEFORE the AudioRecord
    // opens. With no explicit setMode, a fresh app start opens the mic mid-route and
    // MIUI latches a collapsed input gain (VAD still trips on the residual, but
    // peakRms ~0.005 instead of ~0.14 → the station's STT hears near-silence). We
    // force MODE_IN_COMMUNICATION before requestStartRecording so the AGC calibrates
    // correctly, and restore the prior mode on full release.
    private var audioManager: AudioManager? = null
    private var savedAudioMode: Int? = null

    /** Shared EGL context for video encode/decode + the capturer's surface. */
    private var egl: EglBase? = null
    /** The one factory streaming attaches to (ADM + video). Built lazily. */
    private var factory: PeerConnectionFactory? = null

    /** A consumer of RAW (pre-APM) mic frames as PCM-16 little-endian bytes. */
    fun interface FrameSink {
        fun onFrame(pcm16: ByteArray, sampleRate: Int)
    }

    @Volatile private var sink: FrameSink? = null

    /** A SECOND, temporary tap on the same raw frames — [ApmProbe] uses it to dump what
     *  the on-device pipeline actually hears without disturbing [sink]. Null when idle. */
    @Volatile internal var probeSink: FrameSink? = null

    // ── APM (WebRTC's Audio Processing Module) ───────────────────────────────────
    // AEC3 / NS / AGC / high-pass, applied to the PUBLISHED audio track only. These are
    // NOT set by the JavaAudioDeviceModule builder flags (those are the hardware effects);
    // they come from the constraints handed to createAudioSource.
    //
    // MEASURED on a Redmi 6 Pro 2026-07-30, with libwebrtc's own logging enabled from init
    // (see ensureNativeInit): the engine applies its OWN defaults at startup — the init-time
    // ApplyOptions line reads `AudioOptions {aec: 1, agc: 1, ns: 1, hf: 1, swap: 0, …}` on a
    // BARE MediaConstraints() too. Setting the four keys below therefore mostly makes the
    // config EXPLICIT and greppable rather than changing it. (An earlier read claimed the
    // bare path left everything off — that was an artefact of enabling logging only after
    // init, which hides the defaults; MediaStreamer.apmConstraintsExplicit carries the same
    // correction.)
    //
    // Changing one of these is still a MEASURED decision, not a free knob — NS gates quiet
    // room audio the perception pipeline may want, and AGC sits in front of every RMS
    // threshold the Brain tunes (speech-watch's SILENCE_RMS et al). Re-check with [ApmProbe].
    internal const val APM_AEC = true
    internal const val APM_NS = true
    internal const val APM_AGC = true
    internal const val APM_HPF = true

    /** Constraints for the published mic track's audio source — the APM config, explicit.
     *  Use this instead of a bare `MediaConstraints()` for any source that carries the MIC. */
    fun captureConstraints(): MediaConstraints = MediaConstraints().apply {
        mandatory.add(MediaConstraints.KeyValuePair("googEchoCancellation", "$APM_AEC"))
        mandatory.add(MediaConstraints.KeyValuePair("googNoiseSuppression", "$APM_NS"))
        mandatory.add(MediaConstraints.KeyValuePair("googAutoGainControl", "$APM_AGC"))
        mandatory.add(MediaConstraints.KeyValuePair("googHighpassFilter", "$APM_HPF"))
        Timber.tag("APM").i(
            "capture constraints requested: aec=$APM_AEC ns=$APM_NS agc=$APM_AGC hpf=$APM_HPF " +
                "(what the engine APPLIED prints from its own ApplyOptions line — run ApmProbe)",
        )
    }

    /** One-time native library init for the WebRTC factory. Idempotent. */
    @Synchronized
    private fun ensureNativeInit(context: Context) {
        if (nativeInitialized) return
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions
                .builder(context.applicationContext)
                .createInitializationOptions(),
        )
        // Debug builds turn on libwebrtc's OWN logging, so the `WebRtcVoiceEngine::
        // ApplyOptions: AudioOptions {…}` line — the only place the engine states which APM
        // blocks it actually enabled — is on the record from a plain cold start. Without it
        // the line appears only if something enables logging later, which is how "is AEC
        // on?" stayed unanswerable for so long. INFO is ~tens of lines per stream start,
        // well under the OEM logcat rate caps.
        //
        // ORDER MATTERS: Logging is a native method, and the .so is not loaded until
        // initialize() above has run. Calling it first throws UnsatisfiedLinkError inside
        // startCapture → the mic flow dies and the dock goes deaf with only a buried stack
        // trace to show for it (done exactly once, 2026-07-30).
        if (dev.orbit.dock.BuildConfig.DEBUG) {
            runCatching { Logging.enableLogToDebugOutput(Logging.Severity.LS_INFO) }
                .onFailure { Timber.w(it, "libwebrtc log enable failed — continuing without it") }
        }
        nativeInitialized = true
        Timber.d("WebRtcAudio native init done")
    }

    /**
     * Build (once) and start the audio device module recording, routing every
     * processed mic frame to [sink]. Safe to call repeatedly — only the first
     * call builds + starts; later calls just swap the sink.
     */
    @Synchronized
    fun startCapture(context: Context, sink: FrameSink) {
        this.sink = sink
        if (adm != null) {
            adm?.requestStartRecording()
            return
        }
        ensureNativeInit(context)

        // Force communication audio mode BEFORE the mic opens so MIUI's voice-comm
        // AGC calibrates against the right route (see field comment) — fixes the
        // collapsed-gain-after-restart bug. Save the prior mode to restore on release.
        runCatching {
            val am = context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            audioManager = am
            if (savedAudioMode == null) savedAudioMode = am.mode
            if (am.mode != AudioManager.MODE_IN_COMMUNICATION) {
                am.mode = AudioManager.MODE_IN_COMMUNICATION
                Timber.i("WebRtcAudio: set AudioManager mode → IN_COMMUNICATION (was $savedAudioMode)")
            }
        }.onFailure { Timber.w(it, "WebRtcAudio: could not set communication audio mode") }

        // A1 AEC (docs/perception-to-brain.md): detach the HARDWARE effects so WebRTC's
        // software APM owns cancellation on the published track. HW AEC referenced only
        // the device's vague "speaker mix" and left the dock's voice in the WebRTC stream
        // (the station transcribed itself); rendering TTS through THIS module's playout
        // (the loopback fed by BotTts, see [renderTtsPcm]) puts it on the endpoint the
        // cancellers actually reference.
        //
        // ⚠️ These two flags ONLY disable the hardware effects. They do not configure the
        // APM (that's [captureConstraints]), and the APM does not reach [sink] at all —
        // see the class KDoc. Turning HW AEC off left the LOCAL pipeline with no
        // cancellation of any kind.
        Timber.i("WebRtcAudio: source=VOICE_COMMUNICATION, HW AEC/NS off (APM owns the sent track)")

        val module = JavaAudioDeviceModule.builder(context.applicationContext)
            .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
            .setSampleRate(SAMPLE_RATE)
            .setUseHardwareAcousticEchoCanceler(false) // ← WebRTC software AEC (see above)
            .setUseHardwareNoiseSuppressor(false)
            .setSamplesReadyCallback { samples ->
                // 10 ms mono PCM-16 frames, RAW (pre-APM — see the class KDoc).
                this.sink?.onFrame(samples.data, samples.sampleRate)
                this.probeSink?.onFrame(samples.data, samples.sampleRate)
            }
            .setAudioRecordErrorCallback(object : JavaAudioDeviceModule.AudioRecordErrorCallback {
                override fun onWebRtcAudioRecordInitError(msg: String) =
                    Timber.e("ADM record init error: $msg")
                override fun onWebRtcAudioRecordStartError(
                    code: JavaAudioDeviceModule.AudioRecordStartErrorCode,
                    msg: String,
                ) = Timber.e("ADM record start error: $code $msg")
                override fun onWebRtcAudioRecordError(msg: String) =
                    Timber.e("ADM record error: $msg")
            })
            .createAudioDeviceModule()

        adm = module
        module.requestStartRecording()
        Timber.d("WebRtcAudio capture started")
    }

    /**
     * Fully release the audio device module — not just stop the recording
     * thread. Releasing detaches the hardware AEC/NS audio effects and frees the
     * native AudioRecord, which is required so the **next** mic consumer
     * (Android SpeechRecognizer) gets a clean input path. Keeping the ADM alive
     * with `requestStopRecording()` left the AEC effect attached and starved
     * SpeechRecognizer of audio (it heard pure silence → "no match"). The next
     * [startCapture] rebuilds the ADM from scratch.
     *
     * NOTE (streaming, plan Option B): this release is what makes the live
     * stream's audio glitch during STT — the [factory]'s audio source draws from
     * this ADM. We accept the glitch for now (video keeps flowing); the next
     * [startCapture] rebuilds the ADM and the existing audio track resumes. The
     * shared [factory]/[egl] are deliberately NOT torn down here, so the
     * PeerConnection + tracks survive an ADM rebuild.
     */
    @Synchronized
    fun stopCapture() {
        sink = null
        // Tear down the TTS-AEC loopback (its own second PeerConnectionFactory +
        // speaker-routing listener). This is the genuine capture-ending point
        // (MicCapture.awaitClose), NOT a per-STT-turn pause — those use
        // pause/resumeRecording. Null it so renderTtsPcm rebuilds it lazily next
        // time TTS plays. Drop any queued TTS PCM first so the drain stops.
        stopTtsRender()
        loopback?.let { try { it.stop() } catch (t: Throwable) { Timber.w(t, "loopback stop failed") } }
        loopback = null
        adm?.let {
            try { it.requestStopRecording() } catch (_: Throwable) {}
            try { it.release() } catch (t: Throwable) { Timber.w(t, "ADM release failed") }
        }
        adm = null
        // Restore the audio mode we changed in startCapture (full release only).
        runCatching {
            savedAudioMode?.let { mode -> audioManager?.let { am -> if (am.mode != mode) am.mode = mode } }
        }.onFailure { Timber.w(it, "WebRtcAudio: could not restore audio mode") }
        savedAudioMode = null
        Timber.d("WebRtcAudio capture released")
    }

    /**
     * Pause the ADM's AudioRecord capture thread (without releasing the ADM). MUST
     * be called BEFORE disposing any audio source / PeerConnection that draws from
     * the shared ADM (e.g. [MediaStreamer.stop]/[MediaStreamer.restart]): otherwise
     * the still-running capture thread delivers a buffer into the freed native sink
     * via nativeDataIsRecorded → SIGSEGV (the AudioRecordThread crash). Resume with
     * [resumeRecording] after the native objects are gone + rebuilt. No-op if no ADM.
     */
    @Synchronized
    fun pauseRecording() {
        try { adm?.requestStopRecording() } catch (t: Throwable) { Timber.w(t, "pauseRecording failed") }
    }

    /** Resume the ADM's capture thread after a safe teardown/rebuild. */
    @Synchronized
    fun resumeRecording() {
        try { adm?.requestStartRecording() } catch (t: Throwable) { Timber.w(t, "resumeRecording failed") }
    }

    /** The shared EGL base (for video encoder + the capturer's SurfaceTextureHelper). */
    @Synchronized
    fun eglBase(context: Context): EglBase {
        ensureNativeInit(context)
        return egl ?: EglBase.create().also { egl = it }
    }

    /**
     * The single [PeerConnectionFactory] the live stream attaches to — built once
     * with **this** module's AEC'd [JavaAudioDeviceModule] as its ADM (so an audio
     * track carries the echo-cancelled mic) plus HW video encode/decode. Requires
     * [startCapture] to have run so the ADM exists. Lazily built and reused.
     *
     * Owning the factory here (not in the streamer) keeps the "one factory/ADM,
     * owned once" invariant: the factory outlives ADM rebuilds across STT turns.
     */
    @Synchronized
    fun sharedFactory(context: Context): PeerConnectionFactory? {
        factory?.let { return it }
        val module = adm ?: run {
            Timber.w("sharedFactory before startCapture — no ADM; call startCapture first")
            return null
        }
        ensureNativeInit(context)
        val e = eglBase(context)
        return PeerConnectionFactory.builder()
            .setAudioDeviceModule(module)
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(e.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(e.eglBaseContext))
            .createPeerConnectionFactory()
            .also { factory = it; Timber.d("WebRtcAudio shared factory created") }
    }

    // ── TTS-as-AEC-reference loopback (A1) ──────────────────────────────────────
    // To let the software AEC cancel the dock's own TTS from the streamed mic, the
    // TTS must be RENDERED through the production ADM's playout (the AEC reference).
    // There's no API to push PCM straight into playout, so we loop it back as a
    // WebRTC track: a sender PC (its own injecting ADM) → a receiver PC on the
    // SHARED factory; the received track is rendered through the production ADM,
    // which both plays it out the speaker AND uses it as the AEC reference.
    // Proven by AecPocTest (residual 0.0002). BotTts calls [renderTtsPcm].

    // TTS PCM awaiting render, as whole byte CHUNKS (not boxed per-byte — that
    // allocated + GC-churned inside the real-time audio callback and made the voice
    // grainy). The ADM pull callback drains chunks in bulk, sample-aligned.
    private val ttsChunks = ConcurrentLinkedQueue<ByteArray>()
    private var ttsHead: ByteArray? = null   // current chunk being drained
    private var ttsHeadPos = 0               // offset into ttsHead
    private val ttsLock = Any()

    // ── DUCK (barge v2) ── the brain lowers the reply's volume the moment someone
    // starts talking over it (tts-duck frame), and either cuts the reply (sustained
    // voice → `cancelled`) or restores it (a cough/door → tts-duck off). A gain
    // ramp applied INSIDE the drain callback: playback keeps moving under the dip
    // (nothing pauses, no state machine), and the taper is sample-clock-accurate.
    //
    // SAFETY (explicit requirement): the volume must ALWAYS come back. Three
    // independent restores — the brain's off-frame, [stopTtsRender] (a cut reply
    // resets gain for the NEXT reply), and a dumb 6s failsafe timer armed at every
    // duck-on. A lost frame or a dead brain can cost at most 6s of quiet tail.
    // FALLBACK depth only — the brain ships `level` on every ON frame (its
    // BARGE_DUCK_LEVEL policy, hot-tunable server-side); this constant covers
    // older brains and local callers. 0.40 = a polite lean-back, not a mute.
    private const val DUCK_LEVEL = 0.40f
    private const val DUCK_DOWN_STEP = 0.02f  // per 10ms callback ≈ full→duck in ~450ms ("slowly taper")
    private const val DUCK_UP_STEP = 0.05f    // ≈ duck→full in ~180ms (coming back should feel prompt)
    private const val DUCK_FAILSAFE_MS = 6_000L
    @Volatile private var ttsGainTarget = 1f
    private var ttsGain = 1f                  // audio-callback thread only
    private val duckHandler by lazy { Handler(android.os.Looper.getMainLooper()) }
    private var duckFailsafe: Runnable? = null

    /** Brain-driven duck on/off. Idempotent; every ON re-arms the failsafe.
     *  `level` = the brain's duck depth for THIS dip (0..1); null (older brain,
     *  local callers) → [DUCK_LEVEL]. Clamped — a bad frame must not mute or boost. */
    fun duckTts(on: Boolean, level: Float? = null) {
        ttsGainTarget = if (on) (level ?: DUCK_LEVEL).coerceIn(0.05f, 1f) else 1f
        duckHandler.post {
            duckFailsafe?.let { duckHandler.removeCallbacks(it) }
            duckFailsafe = null
            if (on) {
                val r = Runnable {
                    Timber.tag("DUCK").w("failsafe restore — no un-duck arrived in ${DUCK_FAILSAFE_MS}ms")
                    ttsGainTarget = 1f
                    duckFailsafe = null
                }
                duckFailsafe = r
                duckHandler.postDelayed(r, DUCK_FAILSAFE_MS)
            }
        }
        Timber.tag("DUCK").i(if (on) "duck → $ttsGainTarget" else "duck → restore")
    }

    /** Snap gain to full instantly (stop/cancel/new-reply paths — audio there is
     *  gone or new, a ramp would be wrong) and disarm the failsafe. */
    private fun resetTtsDuck() {
        ttsGainTarget = 1f
        synchronized(ttsLock) { ttsGain = 1f }
        duckHandler.post {
            duckFailsafe?.let { duckHandler.removeCallbacks(it) }
            duckFailsafe = null
        }
    }

    /** Ramp [ttsGain] one 10ms step toward [ttsGainTarget] and scale the PCM16
     *  region [from, to) of `dst` in place. Little-endian, clamped. Fast-path
     *  no-op at steady full volume. Caller holds [ttsLock] (audio thread). */
    private fun applyTtsGain(dst: java.nio.ByteBuffer, from: Int, to: Int) {
        val target = ttsGainTarget
        if (ttsGain == 1f && target == 1f) return
        ttsGain = when {
            ttsGain < target -> minOf(target, ttsGain + DUCK_UP_STEP)
            ttsGain > target -> maxOf(target, ttsGain - DUCK_DOWN_STEP)
            else -> ttsGain
        }
        if (ttsGain == 1f) return
        var i = from
        while (i + 1 < to) {
            val lo = dst.get(i).toInt() and 0xff
            val hi = dst.get(i + 1).toInt()
            val s = ((hi shl 8) or lo) * ttsGain
            val v = s.toInt().coerceIn(-32768, 32767)
            dst.put(i, (v and 0xff).toByte())
            dst.put(i + 1, ((v shr 8) and 0xff).toByte())
            i += 2
        }
    }
    // JITTER BUFFER (anti-blip). TTS is enqueued one SENTENCE at a time; the next
    // sentence is still being synthesized+resampled when the previous one finishes
    // playing, so the queue briefly runs dry AT SENTENCE BOUNDARIES → the drain
    // silence-pads → an audible blip (worse on long, multi-sentence replies). Fix:
    // when the queue empties, enter PRIMING (output silence) and don't resume
    // draining until a small PREBUFFER cushion has accumulated — so playback
    // resumes smoothly with margin instead of stuttering at each boundary. The
    // start of a reply primes the same way (first sentence builds the cushion).
    private var ttsPriming = true            // true → withhold drain until prebuffered
    // PAUSE (barge-in "polite pause"): while true, output silence WITHOUT consuming
    // the queue — playback resumes sample-exact from where it stopped. Distinct from
    // priming (which auto-clears once the cushion fills); this holds until released.
    private var ttsPaused = false
    // Reusable zero buffer for silence output (paused / priming / pad): the ADM
    // callback must not loop per-byte puts (the grainy-voice lesson above) —
    // one bulk copy instead. Grown lazily to the largest `want` seen.
    private var silenceBuf = ByteArray(0)
    private fun putSilence(dst: java.nio.ByteBuffer, n: Int) {
        if (n <= 0) return
        if (silenceBuf.size < n) silenceBuf = ByteArray(n)
        dst.put(silenceBuf, 0, n)
    }
    /** Total bytes currently queued (head remainder + all pending chunks). */
    private fun queuedBytesLocked(): Int {
        var n = (ttsHead?.size ?: 0) - ttsHeadPos
        for (c in ttsChunks) n += c.size
        return n
    }
    private var loopback: TtsAecLoopback? = null

    /** Feed a chunk of TTS PCM-16 mono @16 kHz to be rendered through WebRTC (so it
     *  becomes the AEC reference + plays out the speaker). Lazily stands up the
     *  loopback on first use. Safe to call repeatedly; chunks are queued + drained. */
    /** How long the last lazy [TtsAecLoopback] stand-up took (0 = it was already
     *  up). The loopback is a second PeerConnectionFactory + local SDP dance —
     *  a multi-second cold cost that lands on the FIRST TTS after a capture
     *  teardown; surfaced so tts-play-start can report where cold time went. */
    @Volatile var lastLoopbackStandupMs: Long = 0L
        private set

    @Synchronized
    fun renderTtsPcm(context: Context, pcm16: ByteArray) {
        val f = sharedFactory(context) ?: run {
            Timber.w("renderTtsPcm before sharedFactory — dropping ${pcm16.size}B"); return
        }
        if (pcm16.isNotEmpty()) ttsChunks.add(pcm16)
        if (loopback == null) {
            val t0 = System.currentTimeMillis()
            loopback = TtsAecLoopback(context, f) { dst, want -> drainTts(dst, want) }
                .also { it.start() }
            lastLoopbackStandupMs = System.currentTimeMillis() - t0
            Timber.i("TtsAecLoopback stood up in ${lastLoopbackStandupMs}ms")
        } else {
            lastLoopbackStandupMs = 0 // honest contract: 0 = already up
        }
    }

    /** Pre-warm: stand the TTS loopback up with NO audio queued, so the first
     *  real sentence after an idle/capture-teardown doesn't pay its SDP dance.
     *  Safe no-op when already up. */
    fun warmTtsRender(context: Context) = renderTtsPcm(context, ByteArray(0))

    /** Fill `dst` with up to `want` bytes from the chunk queue; zero-pad on underrun.
     *  Bulk array copies, no per-byte boxing — smooth for the audio callback. */
    private fun drainTts(dst: java.nio.ByteBuffer, want: Int) {
        synchronized(ttsLock) {
            val regionStart = dst.position()
            try {
                drainTtsLocked(dst, want)
            } finally {
                // Duck gain over EVERYTHING this callback emitted (audio + padding —
                // scaling silence is free and keeps the region arithmetic trivial).
                applyTtsGain(dst, regionStart, dst.position())
            }
        }
    }

    /** The fill half of [drainTts]. Caller holds [ttsLock]. */
    private fun drainTtsLocked(dst: java.nio.ByteBuffer, want: Int) {
        if (ttsPaused) { putSilence(dst, want); return }
        // PRIMING: while withholding playback to build the jitter cushion, output
        // pure silence. Resume draining only once enough is queued (or the tail
        // is so small it's clearly the final bit — don't strand the last words).
        if (ttsPriming) {
            val q = queuedBytesLocked()
            if (q >= PREBUFFER_BYTES) ttsPriming = false
            else { putSilence(dst, want); return }
        }
        var filled = 0
        while (filled < want) {
            var head = ttsHead
            if (head == null || ttsHeadPos >= head.size) {
                head = ttsChunks.poll()
                ttsHead = head; ttsHeadPos = 0
                if (head == null) {
                    // Queue ran dry mid-playback (a sentence boundary, the next
                    // sentence not yet synthesized). Re-enter priming so we wait
                    // for a fresh cushion before resuming — turning a stutter into
                    // a slightly later, smooth resume instead of a blip.
                    ttsPriming = true
                    break
                }
            }
            val n = minOf(want - filled, head.size - ttsHeadPos)
            dst.put(head, ttsHeadPos, n)
            ttsHeadPos += n; filled += n
        }
        putSilence(dst, want - filled) // pad this callback's remainder
    }

    /** Drop any TTS PCM not yet rendered (barge-in / stop). Playback goes silent
     *  within one ADM buffer; the loopback PCs stay up for the next utterance. */
    fun stopTtsRender() {
        synchronized(ttsLock) {
            ttsChunks.clear(); ttsHead = null; ttsHeadPos = 0; ttsPriming = true
            ttsPaused = false
        }
        // A cut/stopped reply must not leave a duck behind for the NEXT reply.
        resetTtsDuck()
    }

    /** Hold TTS playback (silence within one ADM buffer) without dropping the
     *  queue — [resumeTtsRender] continues sample-exact. See BotTts.pause(). */
    fun pauseTtsRender() {
        synchronized(ttsLock) { ttsPaused = true }
    }

    fun resumeTtsRender() {
        synchronized(ttsLock) { ttsPaused = false }
    }

    // Jitter cushion before (re)starting TTS drain. ~120 ms @ 16 kHz mono 16-bit —
    // enough to ride out the inter-sentence synthesis gap without a noticeable
    // startup delay. Tune if blips persist (raise) or the reply feels laggy to start
    // (lower). (SAMPLE_RATE * 0.12 s * 2 bytes/sample.)
    private val PREBUFFER_BYTES = (SAMPLE_RATE * 0.12 * 2).toInt()
}

/**
 * A local WebRTC loopback that renders injected PCM through a target factory's ADM
 * (the production capture ADM) so it becomes the software-AEC reference. The sender
 * side runs on its own factory with an ADM whose capture buffer is filled from
 * [pull]; the receiver runs on [renderFactory] (the shared production factory) so
 * its received track is played out through the production ADM. See AecPocTest.
 */
private class TtsAecLoopback(
    context: Context,
    private val renderFactory: PeerConnectionFactory,
    /** fill `dst` with up to `want` bytes of PCM (zero-pad past end). */
    private val pull: (dst: java.nio.ByteBuffer, want: Int) -> Unit,
) {
    private val ctx = context.applicationContext
    // The SDP offer/answer dance was previously posted to the MAIN Looper, which
    // blocked the UI for ~500 ms on setup (profiled: "Skipped 31 frames", stack
    // pointing here). Nothing in the handshake needs the main thread — it only
    // needs SERIALIZED ordering of the WebRTC callbacks (which arrive on the
    // signaling thread). A dedicated HandlerThread gives that serialization off
    // the UI thread. AudioManager routing calls are thread-safe.
    private val sdpThread = android.os.HandlerThread("tts-aec-sdp").apply { start() }
    private val main = Handler(sdpThread.looper)
    private var senderFactory: PeerConnectionFactory? = null
    private var pcSend: PeerConnection? = null
    private var pcRecv: PeerConnection? = null
    // Re-pins TTS to the speaker whenever the OS drifts routing off it (API 31+).
    //
    // ⚠️ Typed `Any?`, and every mention of the API-31 listener type is quarantined in
    // [CommDeviceWatcher]. Naming `AudioManager.OnCommunicationDeviceChangedListener` as a
    // FIELD TYPE here made ART fail to resolve it on API < 31 — the SDK_INT guards protect
    // the calls, but a field's type is resolved when the class loads, before any guard runs.
    // The resulting NoClassDefFoundError killed TtsAecLoopback at CONSTRUCTION, so TTS was
    // never rendered through WebRTC, the AEC had NO REFERENCE SIGNAL, and the station was
    // fed the dock's own voice at peak 0.84 while the local mic saw only 0.16.
    // Measured on a Redmi 6 Pro (API 28) 2026-07-30 — it had been silently broken on every
    // pre-Android-12 device since the listener landed.
    private var commDeviceWatcher: Any? = null

    fun start() {
        // Pin speaker routing for the LIFE of the session, not just once on the first
        // TTS track. setCommunicationDevice(SPEAKER) is not sticky: a later mic-focus /
        // AEC re-init / presence re-listen silently reverts comm-audio to the earpiece
        // (the Redmi default), so TTS "drifts" quiet over a session. A listener snaps it
        // back the moment it moves off the speaker — self-healing, no per-utterance hook.
        pinSpeakerRouting(ctx)
        val senderAdm = JavaAudioDeviceModule.builder(ctx)
            .setSampleRate(WebRtcAudio.SAMPLE_RATE)
            .setUseHardwareAcousticEchoCanceler(false)
            .setUseHardwareNoiseSuppressor(false)
            .setAudioBufferCallback { buffer, _, _, _, bytesRead, captureTimeNs ->
                buffer.clear()
                pull(buffer, bytesRead.coerceAtMost(buffer.capacity()))
                buffer.position(0); captureTimeNs
            }
            .createAudioDeviceModule()
        val fSend = PeerConnectionFactory.builder().setAudioDeviceModule(senderAdm).createPeerConnectionFactory()
        senderFactory = fSend

        val rtc = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
        }
        val holder = object { var s: PeerConnection? = null; var r: PeerConnection? = null }
        val recv = renderFactory.createPeerConnection(rtc, object : LoopObs("ttsRecv") {
            override fun onIceCandidate(c: IceCandidate?) { c?.let { x -> main.post { holder.s?.addIceCandidate(x) } } }
            override fun onAddTrack(r: RtpReceiver?, s: Array<out org.webrtc.MediaStream>?) {
                // Moderate gain: high enough to be audible + a clean AEC reference,
                // low enough not to overdrive/clip (10.0 was rough). Tune if quiet.
                (r?.track() as? org.webrtc.AudioTrack)?.setVolume(2.0)
                // Speaker routing is pinned for the whole session in start()/pinSpeakerRouting
                // (a listener re-asserts it if the OS drifts back to the earpiece). Assert
                // once more here in case the track arrives after a routing change.
                assertSpeaker(ctx)
                Timber.i("TtsAecLoopback: recv TTS track → rendering through production ADM (speaker-routed)")
            }
        }) ?: return
        val send = fSend.createPeerConnection(rtc, object : LoopObs("ttsSend") {
            override fun onIceCandidate(c: IceCandidate?) { c?.let { x -> main.post { holder.r?.addIceCandidate(x) } } }
        }) ?: return
        pcRecv = recv; pcSend = send; holder.s = send; holder.r = recv

        send.addTrack(fSend.createAudioTrack("tts-aec", fSend.createAudioSource(MediaConstraints())))

        send.createOffer(object : LoopSdp("offer") {
            override fun onCreateSuccess(o: SessionDescription?) {
                o ?: return
                main.post { send.setLocalDescription(LoopSdp("sLocal"), o) }
                main.post { recv.setRemoteDescription(object : LoopSdp("rRemote") {
                    override fun onSetSuccess() {
                        main.post { recv.createAnswer(object : LoopSdp("answer") {
                            override fun onCreateSuccess(a: SessionDescription?) {
                                a ?: return
                                main.post { recv.setLocalDescription(LoopSdp("rLocal"), a) }
                                main.post { send.setRemoteDescription(LoopSdp("sRemote"), a) }
                            }
                        }, MediaConstraints()) }
                    }
                }, o) }
            }
        }, MediaConstraints())
    }

    /** Assert speaker routing once AND register a listener that re-asserts it whenever
     *  the OS drifts comm-audio off the built-in speaker (the root cause of TTS going
     *  quiet mid-session: setCommunicationDevice is not sticky). Idempotent — the
     *  listener is registered at most once. Earpiece-less devices: effectively a no-op. */
    private fun pinSpeakerRouting(context: Context) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        assertSpeaker(context)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && commDeviceWatcher == null) {
            // Constructing CommDeviceWatcher is the FIRST touch of the API-31 type, and it
            // happens only inside this guard — that is the whole point (see the field).
            runCatching {
                commDeviceWatcher = CommDeviceWatcher(
                    am,
                    java.util.concurrent.Executor { main.post(it) },
                ) { assertSpeaker(context) }
            }.onFailure { Timber.w(it, "comm-device watcher unavailable — speaker pin is one-shot") }
        }
    }

    /** Force the VOICE_COMMUNICATION playout (the TTS) to the built-in SPEAKER, not the
     *  earpiece. On API 31+ uses setCommunicationDevice(BUILTIN_SPEAKER); older devices
     *  use the (deprecated but functional) setSpeakerphoneOn. No-op if already on speaker. */
    private fun assertSpeaker(context: Context) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val speaker = am.availableCommunicationDevices.firstOrNull {
                    it.type == android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
                }
                if (speaker != null && am.communicationDevice?.type != speaker.type) {
                    am.setCommunicationDevice(speaker)
                }
            } else {
                @Suppress("DEPRECATION")
                if (!am.isSpeakerphoneOn) am.isSpeakerphoneOn = true
            }
        } catch (t: Throwable) {
            Timber.w(t, "assertSpeaker failed (leaving default routing)")
        }
    }

    /** Unregister the comm-device listener. Call when the loopback is torn down. */
    fun releaseSpeakerPin() {
        val w = commDeviceWatcher ?: return
        commDeviceWatcher = null
        // Same quarantine rule as the field: only cast to the API-31-touching type once
        // we know we are on API 31+, or resolving it throws on older devices.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { (w as CommDeviceWatcher).unregister() }
                .onFailure { Timber.w(it, "removeOnCommunicationDeviceChangedListener failed") }
        }
    }

    /**
     * Fully tear down the loopback: unpin the speaker listener, dispose both
     * PeerConnections + the sender-side factory, and quit the SDP thread. The
     * loopback held a SECOND PeerConnectionFactory (its own threads + native
     * buffers) for the life of the process with no teardown path — bounded (it's
     * built once) but never reclaimed on capture release. [WebRtcAudio.stopCapture]
     * calls this so a full release leaves nothing behind. Idempotent.
     */
    fun stop() {
        releaseSpeakerPin()
        try { pcSend?.dispose() } catch (_: Throwable) {}
        pcSend = null
        try { pcRecv?.dispose() } catch (_: Throwable) {}
        pcRecv = null
        try { senderFactory?.dispose() } catch (_: Throwable) {}
        senderFactory = null
        sdpThread.quitSafely()
    }

    private open class LoopObs(val n: String) : PeerConnection.Observer {
        override fun onSignalingChange(p0: PeerConnection.SignalingState?) {}
        override fun onIceConnectionChange(s: PeerConnection.IceConnectionState?) { Timber.d("TtsAecLoopback $n ice=$s") }
        override fun onIceConnectionReceivingChange(p0: Boolean) {}
        override fun onIceGatheringChange(p0: PeerConnection.IceGatheringState?) {}
        override fun onIceCandidate(p0: IceCandidate?) {}
        override fun onIceCandidatesRemoved(p0: Array<out IceCandidate>?) {}
        override fun onAddStream(p0: org.webrtc.MediaStream?) {}
        override fun onRemoveStream(p0: org.webrtc.MediaStream?) {}
        override fun onDataChannel(p0: org.webrtc.DataChannel?) {}
        override fun onRenegotiationNeeded() {}
        override fun onAddTrack(p0: RtpReceiver?, p1: Array<out org.webrtc.MediaStream>?) {}
    }
    private open class LoopSdp(val w: String) : SdpObserver {
        override fun onCreateSuccess(p0: SessionDescription?) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(e: String?) { Timber.w("TtsAecLoopback $w createFail $e") }
        override fun onSetFailure(e: String?) { Timber.w("TtsAecLoopback $w setFail $e") }
    }
}

/**
 * QUARANTINE for `AudioManager.OnCommunicationDeviceChangedListener` — an **API 31** type.
 *
 * Every reference to that type lives in this class and nowhere else, so it is resolved only
 * when this class is first loaded, which [TtsAecLoopback] does exclusively behind an
 * `SDK_INT >= S` check. Mentioning it in [TtsAecLoopback] itself (even as a field type, with
 * every *call* correctly guarded) is enough to make ART fail resolution on older devices:
 * a class's field types resolve at load time, before any runtime guard executes. That failure
 * took the whole TTS→WebRTC render path down on API < 31, leaving the echo canceller with no
 * reference signal — see the note on [TtsAecLoopback.commDeviceWatcher].
 */
@androidx.annotation.RequiresApi(Build.VERSION_CODES.S)
private class CommDeviceWatcher(
    private val am: AudioManager,
    executor: java.util.concurrent.Executor,
    private val onDrift: () -> Unit,
) {
    private val listener = AudioManager.OnCommunicationDeviceChangedListener { dev ->
        // If routing moved off the speaker (e.g. back to the earpiece), snap it back.
        if (dev?.type != android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
            Timber.i("TtsAecLoopback: comm routing drifted to ${dev?.type} → re-pinning speaker")
            onDrift()
        }
    }

    init { am.addOnCommunicationDeviceChangedListener(executor, listener) }

    fun unregister() { am.removeOnCommunicationDeviceChangedListener(listener) }
}
