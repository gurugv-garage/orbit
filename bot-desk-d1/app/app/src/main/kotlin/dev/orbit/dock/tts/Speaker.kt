package dev.orbit.dock.tts

/**
 * The minimal speech surface the agent/tools depend on. [BotTts] is the
 * Android implementation; tests use a fake that records spoken text without
 * touching the platform TextToSpeech engine.
 */
interface Speaker {
    /** Queue a sentence to be spoken aloud. */
    fun enqueueSentence(text: String)

    /**
     * Queue a sentence with a hook that fires when ITS audio actually starts
     * playing (Fix 5: a sentence's mood must land with its words, not at parse
     * — audio lags the LLM stream by seconds). [BotTts] honours the playback
     * clock, pause/resume shifts and stop; the default ignores the hook so
     * fakes and simple speakers are unaffected.
     */
    fun enqueueSentence(text: String, onPlaybackStart: (() -> Unit)?) = enqueueSentence(text)

    /**
     * Queue a sentence carrying its speak-frame identity (turnId + seq), so the
     * implementation can report playback progress upstream — the brain uses those
     * reports to know exactly how much of a barge-cut reply was actually spoken.
     * The default drops the meta; fakes and simple speakers are unaffected.
     */
    fun enqueueSentence(text: String, onPlaybackStart: (() -> Unit)?, meta: UtteranceMeta?) =
        enqueueSentence(text, onPlaybackStart)

    /** Stop speaking immediately and drop anything queued. */
    fun stop()

    /**
     * Hold speech mid-reply without dropping anything (the barge-in "polite
     * pause"): the queue and the speaking signal stay up; [resume] continues
     * where playback left off. Default no-ops keep fakes unaffected.
     */
    fun pause() {}
    fun resume() {}

    /**
     * A turn opened/closed: between these, more sentences may still stream in,
     * so a momentarily-empty TTS queue must NOT be treated as "stopped
     * speaking" (see [SpeakingEdgeGate]). Default no-ops keep test fakes and
     * simple speakers unaffected.
     */
    fun onTurnBegin() {}
    fun onTurnEnd() {}
}

/** A sentence's speak-frame identity: which turn and which sentence within it.
 *  Echoed back to the brain in `tts-spoken` progress reports. */
data class UtteranceMeta(val turnId: String, val seq: Int)
