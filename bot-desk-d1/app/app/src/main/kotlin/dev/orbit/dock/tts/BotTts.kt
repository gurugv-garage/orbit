package dev.orbit.dock.tts

import android.content.Context
import android.os.Build
import android.os.ParcelFileDescriptor
import android.media.AudioAttributes
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import dev.orbit.dock.perception.WebRtcAudio
import dev.orbit.dock.ui.face.FaceController
import dev.orbit.dock.ui.face.VoiceProfile
import timber.log.Timber
import java.io.File
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android TextToSpeech wrapper with sentence-level streaming.
 *
 * Producers call [enqueueSentence] as each chunk becomes ready
 * (after the LLM stream emits a sentence boundary). TTS plays them
 * back-to-back; gaps between sentences are usually < 100 ms with the
 * Android TTS engine.
 *
 * Lifecycle:
 *   - Init is async; until `ready` is true, enqueueSentence buffers.
 *   - On utterance completion, if the queue is empty we call
 *     [FaceController.silence] so the face returns to idle naturally.
 */
class BotTts(
    context: Context,
    private val face: FaceController,
    private val onSpeakingChanged: (Boolean) -> Unit = {},
    /** Periodic re-assert while speaking (see SPEAK_KEEPALIVE_MS). Separate from
     *  onSpeakingChanged: a keepalive is NOT an edge — routing it through the
     *  edge callback re-emitted Speaking(true) on the PerceptionBus every tick,
     *  resetting the barge-in grace window + counters each time. */
    private val onSpeakingKeepalive: () -> Unit = {},
    /** Observability tap (→ RemoteBrain.clientEvt): tts-pause / tts-resume /
     *  tts-auto-resume-timeout / tts-play-start + the gate's speak-edge. */
    private val onClientEvt: (event: String, detail: Map<String, Any?>) -> Unit = { _, _ -> },
) : Speaker {
    private val appCtx = context.applicationContext

    private val ready = AtomicBoolean(false)
    // STREAMED synthesis (API 30+): ids whose PCM arrives via a pipe reader, so
    // the progress listener's onDone must NOT feed them (the reader owns the
    // lifecycle). Read fds tracked so stop() can kill in-flight readers.
    private val streamedIds = java.util.Collections.synchronizedSet(mutableSetOf<String>())
    private val streamFds = ConcurrentHashMap<String, ParcelFileDescriptor>()
    // LIVE ENGINE STREAMING (API 24+, works on the API-28 dock): the engine
    // pushes PCM via onAudioAvailable DURING synthesizeToFile — first audio
    // ~200ms after synthesis starts instead of after the whole sentence. If an
    // engine never calls it, the file still lands and onDone's batch path
    // plays it — automatic fallback, no silence risk.
    private class LiveFeed(val srcRate: Int) {
        var fed = 0L; var fedFirst = false; var dead = false
        var pos = 0.0; var prev = 0 // resampler carry across chunks
    }
    private val liveFeeds = ConcurrentHashMap<String, LiveFeed>()
    /** enqueue wall time per utterance — sinceEnqueueMs on tts-play-start splits
     *  cold-engine/queue wait (restart lag) from synthesis time. */
    private val enqueuedAt = ConcurrentHashMap<String, Long>()
    /** Streamed ids that already burned their one batch retry (no-PCM readers). */
    private val retriedStreams = java.util.Collections.synchronizedSet(mutableSetOf<String>())
    /** Streamed id → sentence text, kept until playback is scheduled so the
     *  no-PCM fallback can re-synthesize through the batch path. */
    private val streamTexts = ConcurrentHashMap<String, String>()
    private val streamExec = Executors.newSingleThreadExecutor { r -> Thread(r, "tts-stream") }
    @Volatile private var lastSynthAt = 0L
    private val pending = mutableListOf<Triple<String, (() -> Unit)?, UtteranceMeta?>>()
    // The active per-face voice. Buffered until the engine is ready, then
    // (re-)applied whenever the face changes. setPitch/setSpeechRate affect
    // SUBSEQUENTLY queued utterances, so a mid-stream face swap takes effect
    // from the next sentence — the desired behaviour.
    @Volatile private var voice: VoiceProfile = VoiceProfile()
    private val activeUtterances = mutableSetOf<String>()
    // Speak-frame identity per queued utterance (id → turnId+seq), reported upstream
    // as `tts-spoken` when THAT sentence's audio finishes playing — the brain's
    // ground truth for "how much of the reply was actually spoken" (barge v2).
    // Entries for cut/errored utterances are dropped WITHOUT a report: unplayed
    // audio must never count as spoken.
    private val utterMeta = ConcurrentHashMap<String, UtteranceMeta>()
    // A1: per-utterance synth output files (id → wav) awaiting render, and a
    // scheduler that ends the speaking signal at the PCM's real playback duration.
    private val synthFiles = ConcurrentHashMap<String, File>()
    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()
    // Running playback clock: when the audio queued so far finishes (ms epoch).
    // Sentences synthesize near-simultaneously but play sequentially, so each new
    // utterance's end is scheduled relative to this, not `now`.
    private val playbackLock = Any()
    @Volatile private var playbackEndsAt = 0L
    // Rising/falling edges of the public "speaking" signal. Turn-aware so the
    // gap between streamed sentences never reads as "stopped speaking" — that
    // false edge mid-reply is what re-armed the mic over the dock's own voice.
    private val gate = SpeakingEdgeGate().apply {
        onEdge = { rising -> onClientEvt("speak-edge", mapOf("rising" to rising)) }
    }
    // Pause/continue (the barge-in "polite pause"). Playback is held at the PCM
    // drain (WebRtcAudio.pauseTtsRender) so resume is sample-exact. The speaking
    // signal must NOT fall while held — the station would read SpeakEnd, settle
    // the turn, and drain the busy queue over a reply that's still mid-flight —
    // so every utterance-finish timer is cancelled on pause and rescheduled
    // shifted by the held duration on resume. Synthesis completing DURING a
    // pause is deferred (pausedFeeds) so no timer is ever scheduled while held.
    private class FinishTimer(
        @Volatile var endsAtMs: Long,
        @Volatile var future: java.util.concurrent.ScheduledFuture<*>?,
    )
    private val finishTimers = ConcurrentHashMap<String, FinishTimer>()
    // Fix 5: per-utterance PLAYBACK-START hooks (a sentence's inline mood fires
    // when its audio begins, not when the station parsed it). Same pause/resume
    // discipline as the finish timers: held futures are cancelled and re-
    // scheduled shifted by the held duration, so a mood can't land mid-pause.
    private class StartTimer(
        @Volatile var atMs: Long,
        @Volatile var future: java.util.concurrent.ScheduledFuture<*>?,
        val run: () -> Unit,
    )
    private val startTimers = ConcurrentHashMap<String, StartTimer>()
    private val startHooks = ConcurrentHashMap<String, () -> Unit>()
    private val pauseLock = Any()
    @Volatile private var paused = false
    private var pausedAtMs = 0L
    private val pausedFeeds = mutableListOf<String>()
    // SAFETY: a hold whose release frame never arrives (WS blip, station
    // restart mid-hold — its bargeHolds map is in-memory, and #sendToVoice
    // silently drops frames to an offline dock) must not wedge the dock
    // paused forever: with the keepalive still re-asserting speaking, the
    // station's SPEAK_MAX_MS backstop would never fire either. Auto-resume
    // after HOLD_MAX_MS (> the station's 6s barge timeout).
    private var holdTimeout: java.util.concurrent.ScheduledFuture<*>? = null
    // SPEAKING KEEPALIVE: while the speaking signal is up (including a pause/hold),
    // re-assert it every SPEAK_KEEPALIVE_MS. The station's conversation state bounds
    // SPEAKING with a safety cap (SPEAK_MAX_MS, 30s) that a single rising edge never
    // refreshes — a reply whose real playback runs past the cap (long story, or a
    // hold stretching it) expired the mode mid-audio: the station settled the turn,
    // drained the busy queue, and a NEW reply queued behind the still-playing old
    // one (live 2026-07-15). The keepalive keeps the station's model tied to the
    // truth: speaking lasts exactly as long as audio actually plays. (The station's
    // STT echo-gate window, SPEAK_ON_WINDOW_MS=6s, always assumed this keepalive.)
    @Volatile private var speakingUp = false
    private var keepaliveTask: java.util.concurrent.ScheduledFuture<*>? = null

    private val tts: TextToSpeech = TextToSpeech(appCtx) { status ->
        if (status == TextToSpeech.SUCCESS) {
            Timber.d("TTS init success")
            // Try US English first; falls back if unavailable.
            val result = tts?.setLanguage(Locale.US) ?: TextToSpeech.LANG_NOT_SUPPORTED
            if (result == TextToSpeech.LANG_MISSING_DATA || result == TextToSpeech.LANG_NOT_SUPPORTED) {
                Timber.w("TTS lang not supported (result=$result) — using default")
            }
            // Apply the active face's voice (pitch/rate/engine voice). Defaults
            // reproduce the historical 1.0 rate / 1.05 pitch.
            applyVoiceLocked()
            // A1.2 AEC fix: play TTS on USAGE_VOICE_COMMUNICATION so it joins the
            // SAME audio world WebRTC's mic capture uses. Measured (with the
            // always-on-mic shift): the old USAGE_ASSISTANT/media routing was NOT
            // referenced by the voice-comm echo canceller, so the station's STT
            // transcribed the dock's own TTS verbatim. Putting playback on the
            // voice-comm path gives the echo canceller the reference it needs to
            // subtract our TTS from the streamed mic. (The old comment claimed
            // assistant output was cancelled "against the speaker mix" — empirically
            // false in the new path.) If routing ever goes to the earpiece on some
            // OEM, revisit by routing TTS PCM through WebRTC's ADM playout directly.
            tts?.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            ready.set(true)
            flushPending()
            // Engine just came up: pre-heat it (async; the engine queue is
            // serial, so any real sentences flushed above synthesize first).
            warmupNow()
        } else {
            Timber.e("TTS init failed (status=$status)")
        }
    }.apply {
        setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {
                // This is SYNTHESIS start (file being written), NOT playback. The
                // speaking-on edge + face.speak() now fire at PLAYBACK start, in
                // feedSynthesized(), so we don't mark speaking here.
                Timber.v("TTS synth start: $utteranceId")
            }

            override fun onBeginSynthesis(utteranceId: String?, sampleRateInHz: Int, audioFormat: Int, channelCount: Int) {
                if (utteranceId == null || utteranceId.startsWith(WARMUP_PREFIX)) return
                if (streamedIds.contains(utteranceId)) return // pipe path owns it (API 30+)
                if (audioFormat == android.media.AudioFormat.ENCODING_PCM_16BIT && channelCount == 1 && sampleRateInHz > 0) {
                    liveFeeds[utteranceId] = LiveFeed(sampleRateInHz)
                }
            }

            override fun onAudioAvailable(utteranceId: String?, audio: ByteArray?) {
                val id = utteranceId ?: return
                val feed = liveFeeds[id] ?: return
                if (feed.dead || audio == null || audio.isEmpty()) return
                // a pause before any audio fed → let the batch deferral own it
                if (!feed.fedFirst && paused) { feed.dead = true; return }
                if (!synchronized(activeUtterances) { activeUtterances.contains(id) }) { feed.dead = true; return }
                val out = resampleLive(feed, audio)
                if (out.isEmpty()) return
                if (!feed.fedFirst) {
                    feed.fedFirst = true
                    beginPlayback(id, mapOf("path" to "live",
                        "sinceEnqueueMs" to (System.currentTimeMillis() - (enqueuedAt.remove(id) ?: 0L)),
                        "loopbackStandupMs" to WebRtcAudio.lastLoopbackStandupMs))
                }
                WebRtcAudio.renderTtsPcm(appCtx, out)
                feed.fed += out.size
                val chunkMs = out.size.toLong() / 2 * 1000 / 16_000
                synchronized(playbackLock) {
                    playbackEndsAt = maxOf(playbackEndsAt, System.currentTimeMillis()) + chunkMs
                }
            }

            override fun onDone(utteranceId: String?) {
                Timber.v("TTS synth done: $utteranceId")
                if (utteranceId == null) return
                // Warm-up synth: engine+voice are hot now; the file is garbage.
                if (utteranceId.startsWith(WARMUP_PREFIX)) {
                    runCatching { synthFiles.remove(utteranceId)?.delete() }
                    return
                }
                // Streamed id: the pipe reader feeds playback; nothing to do here.
                if (streamedIds.contains(utteranceId)) return
                // LIVE-fed: audio already played as it synthesized — schedule the
                // finish off the accumulated playback clock and drop the file.
                val live = liveFeeds.remove(utteranceId)
                if (live != null && live.fedFirst && !live.dead) {
                    runCatching { synthFiles.remove(utteranceId)?.delete() }
                    val endsAt = synchronized(playbackLock) { playbackEndsAt }
                    scheduleFinish(utteranceId, endsAt + 150)
                    return
                }
                // Batch (file) path: the WAV is ready → render it through WebRTC.
                feedSynthesized(utteranceId)
            }

            // BOTH overloads route here: Android invokes the 2-arg form on
            // API 21+, and overriding it WITHOUT delegation would leave the
            // 1-arg cleanup dead — a failed streamed sentence would then never
            // close its pipe, wedging the single tts-stream reader thread and
            // silencing every later sentence (review finding, 2026-08-19).
            private fun synthError(utteranceId: String?) {
                if (utteranceId != null && utteranceId.startsWith(WARMUP_PREFIX)) {
                    runCatching { synthFiles.remove(utteranceId)?.delete() }
                    return
                }
                // A streamed utterance's reader is blocked on the pipe — close it
                // so the reader sees EOF and unwinds (its empty-output path runs
                // the same finishUtterance cleanup as below).
                utteranceId?.let { streamFds.remove(it) }?.let { runCatching { it.close() } }
                // Must run the same cleanup as onDone — otherwise a failed
                // utterance leaves the face stuck in Speaking and the agent
                // stuck in AgentState.Speaking, which keeps the wake-on-look
                // gate (state==Idle) closed forever. That's the "says
                // listening but doesn't listen until I tap" bug.
                finishUtterance(utteranceId)
            }

            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
                Timber.w("TTS error: $utteranceId")
                synthError(utteranceId)
            }

            override fun onError(utteranceId: String?, errorCode: Int) {
                Timber.w("TTS error: $utteranceId code=$errorCode")
                synthError(utteranceId)
            }

            override fun onStop(utteranceId: String?, interrupted: Boolean) {
                // tts.stop() routes the current utterance HERE, not onDone/
                // onError — without this override a stop left the utterance
                // forever "active" and the speaking signal never fell.
                Timber.v("TTS stopped: $utteranceId interrupted=$interrupted")
                finishUtterance(utteranceId)
            }
        })
    }

    /** Rising edge of the public speaking signal: assert it + start the keepalive. */
    private fun speakingRose() {
        synchronized(pauseLock) {
            speakingUp = true
            if (keepaliveTask == null) {
                keepaliveTask = scheduler.scheduleWithFixedDelay(
                    { if (speakingUp) onSpeakingKeepalive() },
                    SPEAK_KEEPALIVE_MS, SPEAK_KEEPALIVE_MS, java.util.concurrent.TimeUnit.MILLISECONDS,
                )
            }
        }
        onSpeakingChanged(true)
    }

    /** Falling edge: stop the keepalive FIRST so a late tick can't re-assert
     *  speaking after the signal fell. */
    private fun speakingFell() {
        synchronized(pauseLock) {
            speakingUp = false
            keepaliveTask?.cancel(false)
            keepaliveTask = null
        }
        onSpeakingChanged(false)
    }

    /**
     * Shared cleanup for an utterance ending (done / error / stopped). Removes
     * it from the active set; the speaking signal falls only when the gate
     * says the whole speech run is over (queue drained AND turn closed) — a
     * momentarily-empty queue mid-turn is just the LLM still streaming.
     */
    private fun finishUtterance(utteranceId: String?) {
        if (utteranceId != null) synchronized(activeUtterances) { activeUtterances.remove(utteranceId) }
        // An engine-side end (onStop/onError) may arrive while a playback finish
        // timer is still pending — kill it so it can't re-run finish later. The
        // start hook dies with it: a mood must not land for audio that never played.
        if (utteranceId != null) {
            finishTimers.remove(utteranceId)?.future?.cancel(false)
            startTimers.remove(utteranceId)?.future?.cancel(false)
            startHooks.remove(utteranceId)
            utterMeta.remove(utteranceId) // unplayed/cut → dropped WITHOUT a tts-spoken report
        }
        if (queueDrained() && gate.onQueueDrained()) {
            face.silence()
            speakingFell()
        }
    }

    private fun queueDrained(): Boolean =
        synchronized(activeUtterances) { activeUtterances.isEmpty() } &&
            synchronized(pending) { pending.isEmpty() }

    /** A turn opened: sentences will stream in; gaps are not end-of-speech. */
    override fun onTurnBegin() {
        // A stale barge hold must never leak into a NEW reply: a hold placed
        // just as the previous reply drained (station mode lags real playback)
        // would defer every sentence of this turn into pausedFeeds — a silent
        // reply until the hold times out. New turn ⇒ start unpaused.
        resume()
        // Same rule for a stale DUCK (barge v2): a new reply starts at full volume
        // — the brain's release timer + the failsafe cover most paths, this covers
        // the race where a new turn begins inside the dip.
        WebRtcAudio.duckTts(false)
        gate.onTurnOpened()
        // A turn is opening: the first speak frame is seconds away — re-heat a
        // cold engine NOW so that sentence doesn't pay the spin-up.
        warmup()
    }

    /** The turn's loop ended: once the queue drains (or if it already has),
     *  the speaking signal falls. */
    override fun onTurnEnd() {
        if (gate.onTurnClosed(queueDrained())) {
            face.silence()
            speakingFell()
        }
    }

    override fun enqueueSentence(text: String) = enqueueSentence(text, null, null)

    override fun enqueueSentence(text: String, onPlaybackStart: (() -> Unit)?) =
        enqueueSentence(text, onPlaybackStart, null)

    override fun enqueueSentence(text: String, onPlaybackStart: (() -> Unit)?, meta: UtteranceMeta?) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        if (!ready.get()) {
            synchronized(pending) { pending.add(Triple(trimmed, onPlaybackStart, meta)) }
            return
        }
        speakNow(trimmed, onPlaybackStart, meta)
    }

    override fun stop() {
        try {
            tts.stop()
            // A pause must not survive a stop: clear the hold + every held finish
            // timer BEFORE draining, so the next reply starts unpaused.
            // (stopTtsRender below also releases the PCM-drain hold.)
            synchronized(pauseLock) {
                paused = false
                holdTimeout?.cancel(false)
                holdTimeout = null
                finishTimers.values.forEach { it.future?.cancel(false) }
                finishTimers.clear()
                startTimers.values.forEach { it.future?.cancel(false) }
                startTimers.clear()
                startHooks.clear()
                pausedFeeds.clear()
            }
            // A1: also drop any TTS PCM still queued in the WebRTC render loopback,
            // else a barge-in/cancel would keep playing the already-synthesized tail.
            WebRtcAudio.stopTtsRender()
            synchronized(activeUtterances) { activeUtterances.clear() }
            synchronized(pending) { pending.clear() }
            utterMeta.clear() // queued-but-never-played sentences must not report as spoken
            // delete any orphaned synth WAVs (synthesized but not yet rendered) so a
            // barge-in mid-synthesis doesn't leak files in cacheDir; reset the clock.
            synthFiles.values.forEach { runCatching { it.delete() } }
            synthFiles.clear()
            // kill in-flight pipe readers: closing the read end unblocks them,
            // and the active() guard stops them from scheduling anything.
            streamFds.values.forEach { runCatching { it.close() } }
            streamFds.clear()
            streamedIds.clear()
            liveFeeds.clear()
            streamTexts.clear()
            retriedStreams.clear()
            synchronized(playbackLock) { playbackEndsAt = 0L }
        } catch (t: Throwable) {
            Timber.w(t, "TTS stop failed")
        }
        // A hard stop ends speech NOW (even mid-turn): without this falling
        // edge the pipeline kept believing the dock was talking after a
        // long-press/barge-in, which suppressed auto-listen until the next turn.
        if (gate.onStopped()) {
            face.silence()
            speakingFell()
        }
    }

    fun shutdown() {
        try {
            tts.stop()
            tts.shutdown()
        } catch (_: Throwable) {
        }
    }

    /**
     * Set the voice for subsequent speech (called when the active face changes).
     * Safe to call before the engine is ready — the profile is stored and
     * applied on init.
     */
    fun applyVoice(profile: VoiceProfile) {
        voice = profile
        if (ready.get()) applyVoiceLocked()
    }

    private fun applyVoiceLocked() {
        val v = voice
        runCatching {
            tts.setSpeechRate(v.rate)
            tts.setPitch(v.pitch)
            if (v.voiceName != null) {
                val match = tts.voices?.firstOrNull { it.name == v.voiceName }
                if (match != null) tts.voice = match
                else Timber.w("TTS voice '${v.voiceName}' not found — keeping default")
            }
        }.onFailure { Timber.w(it, "applyVoice failed") }
    }

    private fun flushPending() {
        synchronized(pending) {
            for ((chunk, hook, meta) in pending) speakNow(chunk, hook, meta)
            pending.clear()
        }
    }

    // A1 (always-on-mic AEC): speech is RENDERED THROUGH WebRTC, not played by
    // Android TTS directly. We synthesizeToFile → PCM → resample to 16k → feed
    // WebRtcAudio.renderTtsPcm, which plays it out the speaker AND makes it the
    // software-AEC reference, so the station's STT no longer transcribes the dock's
    // own voice. The speaking signal (face + the station gate) is driven by PLAYBACK
    // timing (PCM duration), NOT synthesis completion (synthesizeToFile's onDone
    // fires when the file is written, well before playback ends).
    private fun speakNow(text: String, onPlaybackStart: (() -> Unit)? = null, meta: UtteranceMeta? = null) {
        lastSynthAt = System.currentTimeMillis()
        val id = UUID.randomUUID().toString()
        enqueuedAt[id] = lastSynthAt
        synchronized(activeUtterances) { activeUtterances.add(id) }
        if (onPlaybackStart != null) startHooks[id] = onPlaybackStart
        if (meta != null) utterMeta[id] = meta
        val params = Bundle().apply {
            putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, id)
        }
        // STREAMED path: feed PCM to the render queue AS THE ENGINE PRODUCES IT
        // — first audio after ~2 chunks, not after the full sentence + a file
        // round-trip. API 30+ uses the synthesizeToFile(pfd) pipe; below that
        // (the dock's Redmi 6 Pro is API 28) the engine writes a file
        // progressively and TailFileInputStream chases its tail — same reader,
        // different transport. The batch file path below stays as the fallback.
        // Streaming is PIPE-ONLY (API 30+). A tail-the-growing-file transport
        // for API<30 was tried (build 66) and produced total SILENCE live on
        // the MIUI/API-28 dock (speak frames arrived, no tts-start ever came
        // back — suspected temp-file/rename engine writes, 2026-08-19); it was
        // deleted in review rather than left as dead lifecycle branches. Git
        // history (build 66) has it if a future engine warrants a retry.
        if (!paused && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            if (speakStreaming(text, params, id)) return
        }
        val file = File(appCtx.cacheDir, "tts-$id.wav")
        synthFiles[id] = file
        // onStart/onDone of synthesis are handled by the progress listener:
        //  - we tie the SPEAKING-ON edge + face.speak() to playback start (in
        //    feedSynthesized), not synth onStart;
        //  - synth onDone → read+resample+feed the loopback.
        tts.synthesizeToFile(text, params, file, id)
    }

    /** Pipe-fd synthesis: engine writes WAV into the pipe, the reader thread
     *  parses/resamples/feeds chunks. Playback-start edges fire on the FIRST
     *  chunk (the moment sound becomes imminent — the render prebuffer is
     *  120ms); the finish timer is scheduled at EOF when the true duration is
     *  known. Serial-synthesis guarantee: the engine finishes utterance N's
     *  pipe before starting N+1, so chunks can never interleave between
     *  sentences in the shared render queue.
     *
     *  A pause CAN land mid-stream (barge hold): the render queue holds audio
     *  sample-exact (pauseTtsRender) while chunks keep queueing, and
     *  scheduleStart/scheduleFinish store un-armed timers that resume() shifts
     *  — the same discipline the batch path's deferred feeds follow. A pause
     *  already active at speak time takes the batch path instead (speakNow),
     *  which defers the whole feed like it always has. */
    private fun speakStreaming(text: String, params: Bundle, id: String): Boolean {
        val synthT0 = System.currentTimeMillis()
        val pipe = runCatching { ParcelFileDescriptor.createPipe() }.getOrNull() ?: return false
        val (readFd, writeFd) = pipe[0] to pipe[1]
        streamedIds.add(id)
        streamFds[id] = readFd
        streamTexts[id] = text
        tts.synthesizeToFile(text, params, writeFd, id)
        // the engine holds its own dup of the write end (binder transfer): close
        // ours or the reader never sees EOF.
        runCatching { writeFd.close() }
        streamReaderTask(id, ParcelFileDescriptor.AutoCloseInputStream(readFd), synthT0, "pipe") {
            streamFds.remove(id)?.let { runCatching { it.close() } }
        }
        return true
    }


    /** The shared streamed-synthesis reader: parse/resample/feed chunks, fire
     *  playback edges on the first chunk, schedule the finish at EOF. Runs on
     *  the single [streamExec] thread — the engine synthesizes utterances
     *  serially, so utterance N is fully processed before N+1's task runs and
     *  chunks can never interleave in the shared render queue. */
    private fun streamReaderTask(id: String, input: java.io.InputStream, synthT0: Long, source: String, cleanup: () -> Unit) {
        streamExec.execute {
            var fedFirst = false
            var holding = false
            val heldChunks = mutableListOf<ByteArray>()
            val active = { synchronized(activeUtterances) { activeUtterances.contains(id) } }
            val total = runCatching {
                WavPcmStreamReader(input) { chunk ->
                    if (!active()) return@WavPcmStreamReader
                    // A pause that lands BEFORE any audio was fed: hold the whole
                    // utterance (the batch path's deferral contract) — buffer
                    // chunks and hand the assembled PCM to pausedFeeds at EOF.
                    if (holding || (!fedFirst && paused)) {
                        holding = true; heldChunks.add(chunk); return@WavPcmStreamReader
                    }
                    if (!fedFirst) {
                        fedFirst = true
                        beginPlayback(id, mapOf(
                            "path" to source,
                            "synthFirstChunkMs" to (System.currentTimeMillis() - synthT0),
                            "loopbackStandupMs" to WebRtcAudio.lastLoopbackStandupMs,
                        ))
                    }
                    WebRtcAudio.renderTtsPcm(appCtx, chunk)
                    // RESERVE the playback clock per chunk, not at EOF: a concurrent
                    // batch feed reads playbackEndsAt for its own base, and a
                    // pause/resume shifts it — an EOF-time write would clobber the
                    // shift and let another utterance schedule over in-flight audio.
                    // max(now, endsAt) also absorbs a slower-than-realtime engine:
                    // a late chunk re-anchors to now instead of underestimating.
                    val chunkMs = chunk.size.toLong() / 2 * 1000 / 16_000
                    synchronized(playbackLock) {
                        playbackEndsAt = maxOf(playbackEndsAt, System.currentTimeMillis()) + chunkMs
                    }
                }.readAll()
            }.getOrDefault(0L)
            cleanup()
            streamedIds.remove(id)
            if (!active()) return@execute // stop() already ran the edges + cleanup
            if (holding) {
                // Held under a pause: write the PCM as a 16k WAV and join the
                // batch path's deferred-feed contract (resume() re-feeds it).
                // The synthFiles/pausedFeeds writes stay INSIDE pauseLock with an
                // active() re-check: a stop() racing this EOF must not see a
                // cancelled utterance resurrected into the next turn's audio.
                val held = ByteArray(heldChunks.sumOf { it.size })
                var off = 0
                for (c in heldChunks) { c.copyInto(held, off); off += c.size }
                if (held.isEmpty()) { finishUtterance(id); return@execute }
                val file = File(appCtx.cacheDir, "tts-$id.wav")
                if (runCatching { file.writeBytes(wav16kHeader(held.size) + held) }.isFailure) {
                    finishUtterance(id); return@execute
                }
                val deferred = synchronized(pauseLock) {
                    if (!active()) { runCatching { file.delete() }; return@execute }
                    synthFiles[id] = file
                    if (paused) { pausedFeeds.add(id); true } else false
                }
                if (!deferred) feedSynthesized(id) // resumed while we were assembling
                return@execute
            }
            if (total == 0L || !fedFirst) {
                // The reader produced nothing (unsupported WAV shape, engine
                // error): retry ONCE through the proven batch file path rather
                // than dropping the sentence silently — the failure class that
                // silenced the dock on build 66.
                if (total == 0L && !fedFirst && retriedStreams.add(id)) {
                    Timber.w("streamed synth produced no audio for $id — batch retry")
                    val text = streamTexts.remove(id)
                    if (text != null) { speakFileFallback(text, id); return@execute }
                }
                finishUtterance(id); return@execute
            }
            streamTexts.remove(id)
            // Finish rides the accumulated playback clock (already pause-shifted
            // by doResume, already stall-corrected per chunk) — never base+playMs.
            val endsAt = synchronized(playbackLock) { playbackEndsAt }
            scheduleFinish(id, endsAt + 150) // + small tail (as the batch path)
        }
    }

    /** The playback-start edge, ONE copy for the streamed and batch paths (they
     *  drifted once — a gate fix must not land in only one): face, speaking
     *  edge, forensic client-evt, and the start-hook scheduled on the shared
     *  playback clock. */
    private fun beginPlayback(id: String, detail: Map<String, Any?>) {
        face.speak()
        if (gate.onUtteranceStarted()) {
            speakingRose()
            onClientEvt("tts-play-start", detail)
        }
        val base = synchronized(playbackLock) { maxOf(System.currentTimeMillis(), playbackEndsAt) }
        startHooks.remove(id)?.let { scheduleStart(id, base, it) }
    }

    /** Batch-path retry for a streamed synthesis that yielded no PCM: same id
     *  (activeUtterances/meta/hooks all still registered), same params shape. */
    private fun speakFileFallback(text: String, id: String) {
        val params = Bundle().apply { putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, id) }
        val file = File(appCtx.cacheDir, "tts-$id.wav")
        synthFiles[id] = file
        tts.synthesizeToFile(text, params, file, id)
    }

    /** Synthesis finished for [id]: read the WAV, resample to 16k, render through
     *  WebRTC, and schedule the utterance's end based on playback duration. */
    private fun feedSynthesized(id: String) {
        // Held mid-reply? Defer — the WAV stays in synthFiles and is fed on
        // resume, so its finish timer is computed against the resumed clock.
        synchronized(pauseLock) {
            if (paused) { pausedFeeds.add(id); return }
        }
        val file = synthFiles.remove(id) ?: return
        val pcm16 = runCatching { readWavResampledTo16k(file) }.getOrNull()
        runCatching { file.delete() }
        if (pcm16 == null || pcm16.isEmpty()) { finishUtterance(id); return }
        // playback-start edge (the real "now speaking").
        beginPlayback(id, mapOf(
            "path" to "file",
            "loopbackStandupMs" to WebRtcAudio.lastLoopbackStandupMs,
        ))
        WebRtcAudio.renderTtsPcm(appCtx, pcm16)
        // Schedule this utterance's end. Sentences synthesize near-simultaneously but
        // play SEQUENTIALLY from the shared render queue, so each finish must wait for
        // the audio queued AHEAD of it — schedule from a running playback clock, not
        // from `now` (else all timers fire at once and speaking falls mid-reply).
        val playMs = pcm16.size.toLong() / 2 * 1000 / 16_000
        val startAt = synchronized(playbackLock) {
            val base = maxOf(System.currentTimeMillis(), playbackEndsAt)
            playbackEndsAt = base + playMs
            base
        }
        // (Fix 5's playback-start hook was already scheduled by beginPlayback,
        // on the same clock this finish rides.)
        scheduleFinish(id, startAt + playMs + 150) // + small tail
    }

    /** Schedule an utterance's playback-start hook at the absolute [atMs],
     *  tracked so a pause can cancel it and a resume can reschedule it shifted
     *  (same discipline as the finish timers). */
    private fun scheduleStart(id: String, atMs: Long, run: () -> Unit) {
        synchronized(pauseLock) {
            val timer = StartTimer(atMs, null, run)
            startTimers[id] = timer
            if (!paused) timer.future = scheduleStartRunnable(id, timer)
        }
    }

    private fun scheduleStartRunnable(id: String, timer: StartTimer): java.util.concurrent.ScheduledFuture<*> {
        val delay = (timer.atMs - System.currentTimeMillis()).coerceAtLeast(0)
        return scheduler.schedule({
            // Same race guard as the finish path: a pause landing while this
            // task starts re-holds the hook (resume reschedules it) instead of
            // firing a mood into a held reply.
            synchronized(pauseLock) {
                if (paused) {
                    timer.future = null
                    return@schedule
                }
                startTimers.remove(id)
            }
            runCatching(timer.run).onFailure { Timber.w(it, "playback-start hook failed") }
        }, delay, java.util.concurrent.TimeUnit.MILLISECONDS)
    }

    /** Schedule [finishUtterance] at the absolute [endsAtMs], tracked so a
     *  pause can cancel it and a resume can reschedule it shifted. */
    private fun scheduleFinish(id: String, endsAtMs: Long) {
        synchronized(pauseLock) {
            val timer = FinishTimer(endsAtMs, null)
            finishTimers[id] = timer
            if (!paused) timer.future = scheduleFinishRunnable(id, endsAtMs)
        }
    }

    private fun scheduleFinishRunnable(id: String, endsAtMs: Long): java.util.concurrent.ScheduledFuture<*> {
        val delay = (endsAtMs - System.currentTimeMillis()).coerceAtLeast(0)
        return scheduler.schedule({
            // RACE GUARD: pause() cancels with cancel(false), which can't stop a
            // task that already started. Re-check under the lock — if a hold
            // landed while this task was starting, RE-HOLD the finish (resume
            // reschedules it) instead of dropping the speaking signal mid-pause,
            // which would let the station settle the turn over held audio.
            synchronized(pauseLock) {
                if (paused) {
                    finishTimers[id] = FinishTimer(System.currentTimeMillis(), null)
                    return@schedule
                }
                finishTimers.remove(id)
            }
            // NATURAL playback completion — the only path that may report this
            // sentence as SPOKEN (stop/error route through finishUtterance directly,
            // which drops the meta unreported: cut audio never counts as spoken).
            utterMeta.remove(id)?.let { m ->
                onClientEvt("tts-spoken", mapOf("turnId" to m.turnId, "seq" to m.seq))
            }
            finishUtterance(id)
        }, delay, java.util.concurrent.TimeUnit.MILLISECONDS)
    }

    /**
     * Hold speech mid-reply (the barge-in "polite pause"): playback goes silent
     * within one audio buffer, but the queue, the speaking signal, and the turn
     * all stay up — the station still sees SPEAKING, so an STT final arriving
     * during the pause routes through the stop-intent path ("wait"/"stop"), and
     * anything else queues for settle as usual. [resume] continues sample-exact.
     * A [stop] (station cancel / tap) while paused tears everything down.
     */
    override fun pause() {
        synchronized(pauseLock) {
            if (paused) return
            paused = true
            pausedAtMs = System.currentTimeMillis()
            WebRtcAudio.pauseTtsRender()
            for (t in finishTimers.values) { t.future?.cancel(false); t.future = null }
            for (t in startTimers.values) { t.future?.cancel(false); t.future = null }
            holdTimeout = scheduler.schedule({
                Timber.w("TTS hold exceeded ${HOLD_MAX_MS}ms with no release — auto-resuming")
                doResume(auto = true)
            }, HOLD_MAX_MS, java.util.concurrent.TimeUnit.MILLISECONDS)
            Timber.i("TTS paused (${finishTimers.size} finish timers held)")
        }
        onClientEvt("tts-pause", emptyMap())
    }

    /** Continue speech held by [pause], shifting the playback clock and every
     *  finish timer by the held duration, then feeding any synthesis that
     *  completed while held. */
    override fun resume() = doResume(auto = false)

    private fun doResume(auto: Boolean) {
        val deferred: List<String>
        val shift: Long
        synchronized(pauseLock) {
            if (!paused) return
            shift = System.currentTimeMillis() - pausedAtMs
            paused = false
            holdTimeout?.cancel(false)
            holdTimeout = null
            synchronized(playbackLock) { playbackEndsAt += shift }
            for ((id, t) in finishTimers) {
                t.endsAtMs += shift
                t.future = scheduleFinishRunnable(id, t.endsAtMs)
            }
            for ((id, t) in startTimers) {
                t.atMs += shift
                t.future = scheduleStartRunnable(id, t)
            }
            WebRtcAudio.resumeTtsRender()
            deferred = pausedFeeds.toList()
            pausedFeeds.clear()
            Timber.i("TTS resumed after ${shift}ms (${deferred.size} deferred feeds)")
        }
        onClientEvt(if (auto) "tts-auto-resume-timeout" else "tts-resume", mapOf("heldMs" to shift))
        // Feed on the scheduler, not the caller's thread — a release arrives on
        // the WS frame path (or the UI), and each feed is a WAV read + resample.
        deferred.forEach { id -> scheduler.execute { feedSynthesized(id) } }
    }

    /** Read a TTS-engine WAV (its own rate, e.g. 24k) → mono PCM-16 resampled to 16k. */
    private fun readWavResampledTo16k(file: File): ByteArray {
        val all = file.readBytes()
        if (all.size <= 44) return ByteArray(0)
        val srcRate = java.nio.ByteBuffer.wrap(all, 24, 4)
            .order(java.nio.ByteOrder.LITTLE_ENDIAN).int
        val pcm = all.copyOfRange(44, all.size)
        return if (srcRate == 16_000) pcm else resamplePcm16(pcm, srcRate, 16_000)
    }

    /** Linear-interpolation resample of mono PCM-16 LE. */
    private fun resamplePcm16(src: ByteArray, srcRate: Int, dstRate: Int): ByteArray {
        if (srcRate == dstRate) return src
        val sb = java.nio.ByteBuffer.wrap(src).order(java.nio.ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        val inN = src.size / 2
        val outN = (inN.toLong() * dstRate / srcRate).toInt()
        val out = java.nio.ByteBuffer.allocate(outN * 2).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        val step = srcRate.toDouble() / dstRate
        var pos = 0.0
        for (i in 0 until outN) {
            val idx = pos.toInt(); val frac = pos - idx
            val a = sb.get(idx.coerceIn(0, inN - 1)).toInt()
            val b = sb.get((idx + 1).coerceIn(0, inN - 1)).toInt()
            out.putShort((a + (b - a) * frac).toInt().toShort()); pos += step
        }
        return out.array()
    }

    /** Pre-heat the engine + active voice with a throwaway synthesis so the
     *  turn's first REAL sentence doesn't pay cold-engine cost (measured:
     *  speakToSound p90 ~4s cold vs ~550ms warm). Idle-gated: no-op when
     *  anything was synthesized in the last WARM_IDLE_MS. */
    fun warmup() {
        if (!ready.get()) return
        if (System.currentTimeMillis() - lastSynthAt < WARM_IDLE_MS) return
        warmupNow()
    }

    private fun warmupNow() {
        lastSynthAt = System.currentTimeMillis()
        // OFF the calling thread: this runs from TTS init (main thread) and
        // turn-open, and the loopback stand-up below is a synchronous
        // PeerConnectionFactory + SDP dance — an ANR on a cold device if run
        // inline. streamExec serialization is fine here (warm-ups are rare).
        streamExec.execute {
            // the OTHER cold path: the WebRTC TTS loopback (second factory + SDP
            // dance) — stand it up now, not under the first real sentence.
            runCatching { WebRtcAudio.warmTtsRender(appCtx) }
            val id = "$WARMUP_PREFIX${UUID.randomUUID()}"
            val params = Bundle().apply { putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, id) }
            // File, not pipe: nothing reads it. Registered in synthFiles so a
            // stop() sweep (or the onDone/onError branches) always deletes it —
            // an untracked WAV leaked per barged warm-up before.
            val f = File(appCtx.cacheDir, "$id.wav")
            synthFiles[id] = f
            tts.synthesizeToFile("hm", params, f, id)
        }
    }

    /** Incremental linear resample of a live PCM-16 chunk to 16k, carrying the
     *  fractional position + last sample across chunks (no boundary ticks). */
    private fun resampleLive(f: LiveFeed, bytes: ByteArray): ByteArray {
        val n = bytes.size / 2
        if (n == 0) return ByteArray(0)
        if (f.srcRate == 16_000) return bytes.copyOf(n * 2)
        val step = f.srcRate.toDouble() / 16_000.0
        val out = java.io.ByteArrayOutputStream(((n / step).toInt() + 2) * 2)
        var i = f.pos
        var prev = f.prev
        var idx = 0
        fun sample(k: Int): Int =
            if (k < 0) prev else ((bytes[2 * k + 1].toInt() shl 8) or (bytes[2 * k].toInt() and 0xff))
        while (i < n) {
            val k = kotlin.math.floor(i).toInt()
            val frac = i - k
            val a = sample(k)
            val b = if (k + 1 < n) sample(k + 1) else sample(k)
            val v = (a + (b - a) * frac).toInt()
            out.write(v and 0xff); out.write((v shr 8) and 0xff)
            i += step; idx++
        }
        f.pos = i - n
        f.prev = sample(n - 1)
        return out.toByteArray()
    }

    /** Minimal 44-byte WAV header for 16 kHz mono PCM-16 (the held-stream file
     *  hand-off — feedSynthesized reads rate from offset 24 and passes 16k through). */
    private fun wav16kHeader(dataLen: Int): ByteArray {
        val b = java.nio.ByteBuffer.allocate(44).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        b.put("RIFF".toByteArray()).putInt(36 + dataLen).put("WAVEfmt ".toByteArray())
        b.putInt(16).putShort(1).putShort(1).putInt(16_000).putInt(16_000 * 2).putShort(2).putShort(16)
        b.put("data".toByteArray()).putInt(dataLen)
        return b.array()
    }

    private companion object {
        // Re-assert speech-status while speaking. Must stay under the station's
        // echo-gate window (SPEAK_ON_WINDOW_MS=6s) and well under its SPEAKING
        // safety cap (SPEAK_MAX_MS=30s), both of which this keepalive refreshes.
        const val SPEAK_KEEPALIVE_MS = 5_000L
        // Max time a hold may sit without a release before auto-resuming.
        // Must exceed the station's BARGE_MAX_HOLD_MS (6s) so the station's
        // timeout normally wins and this only catches a LOST release.
        const val HOLD_MAX_MS = 8_000L
        // Warm-up: re-heat the engine when idle longer than this (engine +
        // voice unload/cold-start is the speakToSound p90 tail).
        const val WARM_IDLE_MS = 120_000L
        const val WARMUP_PREFIX = "warmup-"
    }
}
