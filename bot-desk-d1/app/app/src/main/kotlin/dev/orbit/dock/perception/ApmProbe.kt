package dev.orbit.dock.perception

import android.content.Context
import org.webrtc.Logging
import timber.log.Timber
import java.io.ByteArrayOutputStream
import java.io.File

/**
 * APM probe — answers, with logged numbers instead of belief:
 *
 *  1. **Is WebRTC's APM actually on, and with what — and does asking change it?** Enables
 *     libwebrtc's own INFO logging and restarts the stream ONCE PER MODE, so
 *     `WebRtcVoiceEngine::ApplyOptions: AudioOptions {aec: …, ns: …, agc: …}` prints the
 *     RESOLVED config for both the inherited defaults (a bare `MediaConstraints()`, what
 *     has always shipped) and [WebRtcAudio.captureConstraints]. Constraints are a REQUEST,
 *     not a switch — the engine can decline one (on Android it skips a software block when
 *     the ADM reports the built-in effect in use) — so the two lines together are the
 *     answer, not the constraints we wrote.
 *  2. **How much is the echo canceller removing?** [MediaStreamer.logApmStats] reads
 *     `echoReturnLoss` / `echoReturnLossEnhancement` off the published audio source —
 *     present only while the AEC runs, and a dB number when it does.
 *  3. **Is the on-device tap raw?** Dumps [WebRtcAudio.probeSink] (the same
 *     SamplesReadyCallback frames [MicCapture] consumes) to a WAV and logs its peak/RMS.
 *     Compare against the Brain's turn-audio for the same span: if the Brain's recording
 *     is materially cleaner, the APM is real AND the local pipeline is behind it —
 *     the split the class KDoc in [WebRtcAudio] describes, with a number on it.
 *
 * **Run it while the dock is speaking** — a probe over a silent room measures nothing.
 * It restarts the media stream (~1s of stream downtime) to force step 1.
 *
 *   adb shell am broadcast -a dev.orbit.dock.debug.APMPROBE
 *   adb logcat -s APM:* libwebrtc:*
 *   adb pull /sdcard/Android/data/dev.orbit.dock/files/apm-raw-mic.wav
 */
object ApmProbe {

    private const val TAG = "APM"
    private const val SR = WebRtcAudio.SAMPLE_RATE

    @Volatile private var running = false

    /** @param streamer the live streamer (for the restart + the getStats read); may be null. */
    fun run(context: Context, streamer: MediaStreamer?, seconds: Int = 40) {
        if (running) {
            Timber.tag(TAG).w("probe already running")
            return
        }
        running = true
        Thread {
            try { probe(context, streamer, seconds) } catch (t: Throwable) {
                Timber.tag(TAG).e(t, "probe failed")
            } finally {
                WebRtcAudio.probeSink = null
                Logging.enableLogToDebugOutput(Logging.Severity.LS_NONE)
                running = false
            }
        }.start()
    }

    private fun probe(context: Context, streamer: MediaStreamer?, seconds: Int) {
        Timber.tag(TAG).i("── probe start — SPEAK NOW (a silent room measures nothing) ──")

        // ⚠️ NO STREAM RESTARTS HERE. An earlier version of this probe flipped the
        // constraint mode by calling MediaStreamer.restart() three times in ~15s to force a
        // fresh ApplyOptions line per mode. On a Redmi 6 Pro that wedged the capture:
        // AudioRecord.read went to `failed: 0` in a tight spin (~30k logcat lines), MIC_LIVE
        // stopped, and only a force-stop recovered it. The A/B now comes from two BUILDS
        // (MediaStreamer.apmConstraintsExplicit's default), each measured on a clean cold
        // start — which is also the honest condition, since that is how the app really runs.
        Logging.enableLogToDebugOutput(Logging.Severity.LS_INFO)
        Timber.tag(TAG).i(
            "mode=${if (streamer?.apmConstraintsExplicit == true) "EXPLICIT (captureConstraints)"
            else "INHERIT (bare MediaConstraints)"} — the ApplyOptions line for this run " +
                "printed at stream start; grep webrtc_voice_engine.cc",
        )

        // What the APM's canceller is removing on the PUBLISHED track. Only meaningful with
        // audio actually flowing, which is why this is a separate, restart-free entry point.
        streamer?.logApmStats() ?: Timber.tag(TAG).w("no streamer — no APM to ask")
        Thread.sleep(1_000)

        // 3. What the LOCAL pipeline hears, which the APM never touches.
        val buf = ByteArrayOutputStream()
        var peak = 0f
        var sumSq = 0.0
        var samples = 0L
        WebRtcAudio.probeSink = WebRtcAudio.FrameSink { pcm16, _ ->
            buf.write(pcm16)
            var i = 0
            while (i + 1 < pcm16.size) {
                val s = ((pcm16[i + 1].toInt() shl 8) or (pcm16[i].toInt() and 0xff)).toShort()
                val v = s / 32768f
                if (kotlin.math.abs(v) > peak) peak = kotlin.math.abs(v)
                sumSq += (v * v).toDouble()
                samples++
                i += 2
            }
        }
        Timber.tag(TAG).i("recording the RAW (pre-APM) mic for ${seconds}s…")
        Thread.sleep(seconds * 1_000L)
        WebRtcAudio.probeSink = null

        val pcm = buf.toByteArray()
        if (pcm.isEmpty()) {
            Timber.tag(TAG).w("no mic frames captured — is the ADM recording?")
            return
        }
        val rms = if (samples > 0) kotlin.math.sqrt(sumSq / samples).toFloat() else 0f
        val out = File(context.getExternalFilesDir(null), "apm-raw-mic.wav")
        writeWav(out, pcm, SR)
        Timber.tag(TAG).i(
            "RAW mic (what MicCapture/Silero/the meter see): peak=%.4f rms=%.4f %.1fs → %s"
                .format(peak, rms, samples / SR.toFloat(), out.absolutePath),
        )
        Timber.tag(TAG).i(
            "── probe done. Compare rms above against the Brain's turn-audio for this span " +
                "(GET /api/observability/turn/<id>/audio). Brain materially quieter ⇒ APM real, " +
                "local tap raw. ──",
        )
    }

    /** Minimal 16-bit mono PCM WAV. */
    private fun writeWav(file: File, pcm: ByteArray, sampleRate: Int) {
        val header = java.nio.ByteBuffer.allocate(44).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        header.put("RIFF".toByteArray())
        header.putInt(36 + pcm.size)
        header.put("WAVE".toByteArray())
        header.put("fmt ".toByteArray())
        header.putInt(16)          // PCM chunk size
        header.putShort(1)         // format = PCM
        header.putShort(1)         // channels
        header.putInt(sampleRate)
        header.putInt(sampleRate * 2)  // byte rate (mono, 2 bytes/sample)
        header.putShort(2)         // block align
        header.putShort(16)        // bits per sample
        header.put("data".toByteArray())
        header.putInt(pcm.size)
        file.outputStream().use { it.write(header.array()); it.write(pcm) }
    }
}
