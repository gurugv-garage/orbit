package dev.orbit.dock.agent

import dev.orbit.dock.BuildConfig
import dev.orbit.dock.perception.CameraFrameProvider
import dev.orbit.dock.station.BrainLink
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.floatOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import timber.log.Timber

/**
 * The dock's brain, remote edition — the phone-side half of the server brain
 * (docs/decision-traces/server-brain-impl.md §4). Replaces [BotAgent] behind the same public
 * surface (`respond`, `stop`, `state`, `events`, `setSpeaking`,
 * `setToolCalling`, `shutdown`, `isConfigured`) so the UI wiring is untouched —
 * but the LLM loop itself runs in brain: this class only ships the
 * trigger up and renders the brain's frames as dock UX.
 *
 *   up   (`agent` topic, critical send-or-fail): turn-request, tool-result,
 *        turn-cancel, speech-status; transcript partials ride telemetry.
 *   down (directed):  speak (one sentence per frame, streamed on
 *        sentence-close), tool-call (phone-surface tools: set_face),
 *        turn-status (accepted/thinking/acting/done/failed/cancelled),
 *        brain-status (resync handshake).
 *
 * Latency-critical UX stays LOCAL: [stop] silences TTS before telling the
 * station anything, and canned failure lines are phone-side strings (TTS is
 * local). Inbound frames are epoch-gated by turnId so a superseded turn's
 * stragglers can't speak over the new one.
 */
class RemoteBrain(
    private val tools: BotTools,
    private val link: BrainLink,
    /** Camera frames — attached to the turn-request ONLY when [uploadFrame]
     *  says the brain can't grab one itself; the BRAIN gates whether the model
     *  actually sees it (brainVisionGate + its vision-intent check). */
    private val cameraFrame: CameraFrameProvider? = null,
    /** True → ship the camera JPEG with the turn-request. False (the normal
     *  case: the live SFU stream is up) → skip the upload; the brain grabs
     *  the frame from the stream it's already receiving. */
    private val uploadFrame: () -> Boolean = { true },
    /** Local belt-and-braces ceiling: the station enforces its own turn timeout
     *  and reports `failed (timeout)`; this only fires when the station itself
     *  went silent mid-turn (crash without a WS close). > server's 60s. */
    private val turnWatchdogMs: Long = TURN_WATCHDOG_MS,
    /** Injectable for tests (deterministic dispatch); owned + cancelled by
     *  [shutdown] either way. */
    private val scope: CoroutineScope = CoroutineScope(Dispatchers.IO + SupervisorJob()),
) {
    /** A blank STATION_URL means the dock has no brain at all. */
    val isConfigured: Boolean get() = link.enabled

    private val _state = MutableStateFlow<AgentState>(AgentState.Idle)
    val state: StateFlow<AgentState> = _state.asStateFlow()

    /** Rolling stream of brain frames as short lines for the on-screen live
     *  log. replay keeps recent history for late collectors (UI recompose). */
    private val _events = MutableSharedFlow<String>(replay = EVENT_LOG_REPLAY, extraBufferCapacity = 64)
    val events: SharedFlow<String> = _events.asSharedFlow()

    /** A pending CONFIRM request from a mutating code/file tool (write/edit/run).
     *  Non-null = the UI must show an approve/deny dialog; the tool is BLOCKED
     *  server-side until [resolveConfirm] acks. Only one is ever pending (the
     *  brain runs one tool at a time). */
    private val _pendingConfirm = MutableStateFlow<ConfirmRequest?>(null)
    val pendingConfirm: StateFlow<ConfirmRequest?> = _pendingConfirm.asStateFlow()

    /** DEBUG surface: the open session id + currently-running background tasks,
     *  pushed by the station (brain-status carries the session id, task-digest the
     *  tasks). Shown on the left so the session id is easy to read/quote. */
    private val _debugInfo = MutableStateFlow(DebugInfo())
    val debugInfo: StateFlow<DebugInfo> = _debugInfo.asStateFlow()

    /** The STATION's conversation mode (idle/listening/thinking/speaking/followup).
     *  The station is the sole owner; the phone renders this. */
    private val _convMode = MutableStateFlow("idle")
    val convMode: StateFlow<String> = _convMode.asStateFlow()

    /** Absolute epoch-ms the listening/followup window closes (0 when not in a timed
     *  window). The UI renders a live countdown from this so a screenshot shows BOTH
     *  that it's listening AND how long is left — the instrument for the "UI says
     *  listening but it didn't respond" bug. The station is the source of truth; the
     *  phone just counts down toward this value. */
    private val _windowUntil = MutableStateFlow(0L)
    val windowUntil: StateFlow<Long> = _windowUntil.asStateFlow()

    /** QUIET MODE (🤐). The station is the sole owner: while quiet it skips every
     *  reply and unprompted remark (the dock keeps watching/listening + its body
     *  still idles). The phone is a pure renderer — it shows a big 🤐 while
     *  `quiet` is true. `quietUntil` = the epoch-ms a TIMED quiet auto-unlocks (0
     *  = indefinite, until someone toggles it off), so the face counts down like
     *  the listening window. Pushed on every change AND on (re)connect resync, so
     *  a phone joining mid-quiet shows it immediately. */
    private val _quiet = MutableStateFlow(false)
    val quiet: StateFlow<Boolean> = _quiet.asStateFlow()
    private val _quietUntil = MutableStateFlow(0L)
    val quietUntil: StateFlow<Long> = _quietUntil.asStateFlow()

    /** LIVE interim (partial) user-speech transcript for the on-face caption. The
     *  station re-transcribes the in-progress utterance every ~800ms and streams the
     *  growing text here; the UI shows it dim/italic while the user talks, then clears
     *  it the moment the turn leaves listening/followup. Empty = nothing to show.
     *  Cosmetic only — the brain acts on the endpointed final, never on this. */
    private val _interimTranscript = MutableStateFlow("")
    val interimTranscript: StateFlow<String> = _interimTranscript.asStateFlow()
    // Drop a stale/out-of-order interim: the station stamps a per-utterance monotonic
    // seq, so we only render a seq strictly greater than the last shown. -1 = none yet.
    @Volatile private var lastInterimSeq = -1

    // ── turn epoch ────────────────────────────────────────────────────────
    // currentTurnId gates inbound frames; lastTurnId outlives the turn so the
    // post-turn TTS tail's speech-status still lands on the right turn
    // (TurnSettled attribution at the station).
    @Volatile private var currentTurnId = ""
    @Volatile private var lastTurnId = ""
    @Volatile private var turnActive = false
    // true only while a turn the USER started locally is in flight. A station turn
    // (autonomous/task) must NOT be vetoed by a stale `turnActive` — only by a real
    // local user turn — or its speak frames get dropped (see onTurnStatus adopt).
    @Volatile private var localUserTurn = false
    @Volatile private var spokeThisTurn = false
    @Volatile private var turnStartMs = 0L
    // The reply so far, for the live subtitle (sentences arrive pre-split; the
    // old per-token StreamingReplyExtractor subtitle path is gone).
    @Volatile private var replyAcc = ""
    private var watchdog: Job? = null

    // reqId dedupe for tool-calls (at-most-once on our side too: a re-routed
    // duplicate must not run the face change twice).
    private val seenReqIds = object : LinkedHashMap<String, Boolean>(64, 0.75f, false) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?) = size > 64
    }

    // State to restore when a tool finishes (same nuance as BotAgent:
    // onToolCall(null) must not stomp Waiting/Thinking/Speaking mid-turn).
    @Volatile private var stateBeforeTool: AgentState? = null

    @Volatile private var brainReady = false

    // throttle for spoken ambient dock-errors (don't repeat on every tap).
    @Volatile private var lastDockErrorCode = ""
    @Volatile private var lastDockErrorAt = 0L

    // Recent event-log lines, kept as a ring so a feedback flag can ship the
    // last bit of device-side history up with the dump (feedback-flow). Guarded
    // by its own lock — trace() runs on many threads.
    private val recentLines = ArrayDeque<String>()
    private val recentLock = Any()

    // transcript pre-warm throttling (≥100ms between partials, final always)
    @Volatile private var lastTranscriptSentAt = 0L
    @Volatile private var utteranceId = newUtteranceId()
    @Volatile private var utteranceClosed = false

    init {
        // A dropped link mid-turn = the turn is dead and no turn-status will
        // ever say so — fail it locally, visibly. On RECONNECT, reconcile the
        // status so a pill left mid-turn (ToolCalling/Thinking/Waiting) doesn't
        // stay stuck.
        scope.launch {
            link.connected.collect { up ->
                if (!up && turnActive) {
                    failLocally("station link lost", "I lost the link to my brain mid-thought — ask me again?")
                } else if (up) {
                    reconcileIdleState()
                }
            }
        }
        // FOOLPROOF self-heal: the status pill must never show a "working" state
        // (Waiting/Thinking/ToolCalling) when no turn is actually active. Any missed
        // terminal frame (dropped packet, reconnect, an autonomous turn that didn't
        // close cleanly) would otherwise wedge the pill. This sweep forces Idle a
        // short grace period after the turn goes inactive.
        scope.launch {
            while (true) {
                delay(STATE_HEAL_MS)
                if (!turnActive) reconcileIdleState()
            }
        }
    }

    /** If no turn is active but the pill still shows a transient working state,
     *  return it to Idle. The invariant: working states require turnActive. Safe to
     *  call any time; leaves Idle/Speaking/Failed untouched. */
    private fun reconcileIdleState() {
        if (turnActive) return
        val st = _state.value
        if (st is AgentState.Waiting || st is AgentState.Thinking || st is AgentState.ToolCalling) {
            _state.value = AgentState.Idle
            clientEvt("state-heal", mapOf("from" to st.javaClass.simpleName))
        }
    }

    // ── public surface (same as BotAgent) ─────────────────────────────────

    fun respond(userText: String) {
        if (!isConfigured) {
            tools.speak("I'm not configured with a station. Set STATION_URL in local.properties.")
            return
        }
        scope.launch { startTurn(userText) }
    }

    /** A1.2 (always-on-mic shift): the user TAPPED — mark the dock "addressed" so
     *  the station turns the next utterance (from the always-on server STT) into a
     *  turn. The mic is always listening; tap signals intent, not mic-on. The phone
     *  no longer builds turn-requests from speech — it adopts the station's turn
     *  (adoptAutonomousTurn) when the resulting turn-status arrives.
     *  Telemetry send: a dropped tap just means the user re-taps. */
    fun addressed() {
        if (!isConfigured) return
        link.publish("agent", "addressed", buildJsonObject {
            put("at", System.currentTimeMillis())
        })
        trace("ADDRESSED (tap) → station")
    }

    /** Address the dock OPEN-ONLY (the palm gesture): always "listen to me", never
     *  toggle listening off. The station handles `openOnly` with tapOpen() — unlike
     *  a tap, a palm shown in followup/listening can't close the window (which was
     *  dropping the user's next utterance after a palm-interrupt). */
    fun addressedOpenOnly() {
        if (!isConfigured) return
        link.publish("agent", "addressed", buildJsonObject {
            put("at", System.currentTimeMillis())
            put("openOnly", true)
        })
        trace("ADDRESSED (palm, open-only) → station")
    }

    /** QUIET MODE (🤐) toggled from the ON-FACE button. Publishes an `agent`/quiet
     *  frame; the STATION owns the state (it skips replies + remarks while quiet)
     *  and echoes a `quiet` frame back that flips [quiet]/[quietUntil], so the face
     *  reflects the real state, not an optimistic local guess. `on=false` (manual
     *  off) always wins over a timed/agent lock. The on-face button is always the
     *  INDEFINITE form — timed quiet comes only from the keep_quiet tool. */
    fun setQuiet(on: Boolean) {
        if (!isConfigured) return
        link.publish("agent", "quiet", buildJsonObject { put("on", on) })
        trace("QUIET ${if (on) "ON" else "OFF"} (on-face button) → station")
    }

    /** Flag FEEDBACK about this session (feedback-flow). Ships the user's reason +
     *  a verbatim snapshot of device-side context (the last turn's TurnLog, recent
     *  event-log lines, and the app version/SHA) up to the station, which bundles
     *  it with the full session trace into a markdown dump for offline review.
     *  Critical send (the flag must not be silently dropped); a failure traces. */
    fun sendFeedback(reason: String?) {
        if (!isConfigured) return
        scope.launch {
            val ok = link.publishCritical("agent", "feedback", buildJsonObject {
                reason?.takeIf { it.isNotBlank() }?.let { put("reason", it) }
                lastTurnId.takeIf { it.isNotEmpty() }?.let { put("turnId", it) }
                put("clientContext", buildClientContext())
            })
            trace(if (ok) "FEEDBACK → station${reason?.let { ": $it" } ?: ""}" else "FEEDBACK send FAILED")
        }
    }

    /** The device-side context embedded verbatim in a feedback dump: app version
     *  provenance + the most-recent turn's log + recent event lines. */
    private fun buildClientContext(): JsonObject = buildJsonObject {
        put("app", buildJsonObject {
            put("versionName", BuildConfig.VERSION_NAME)
            put("versionCode", BuildConfig.VERSION_CODE)
            put("gitSha", BuildConfig.GIT_SHA)
            put("bot", BuildConfig.DOCK_NAME)
        })
        TurnLog.current.value?.let { t ->
            put("lastTurn", buildJsonObject {
                put("transcript", t.transcript)
                t.reply?.let { put("reply", it) }
                t.winningModel?.let { put("winningModel", it) }
                t.latencyMs?.let { put("latencyMs", it) }
                put("attempts", JsonArray(t.attempts.map { a ->
                    buildJsonObject {
                        put("modelId", a.modelId)
                        put("attempt", a.attempt)
                        put("of", a.of)
                        put("success", a.success)
                        a.error?.let { put("error", it) }
                    }
                }))
                put("tools", JsonArray(t.tools.map { tc ->
                    buildJsonObject {
                        put("name", tc.name)
                        tc.arg?.let { put("arg", it) }
                        put("atMs", tc.atMs)
                    }
                }))
            })
        }
        val lines = synchronized(recentLock) { recentLines.toList() }
        put("eventLog", JsonArray(lines.map { JsonPrimitive(it) }))
    }

    // ── raw conversation events → the station (it owns the state machine) ──────
    // The phone is a pure sensor here: report what happened; the station decides.

    /** OBSERVABILITY: a small conversational event — trace it locally AND ship a
     *  LOSSY `client-evt` frame on the agent topic so the station can place phone
     *  events on a cross-component timeline. Telemetry publish (never critical):
     *  silently dropped when the link is down. */
    fun clientEvt(event: String, detail: Map<String, Any?> = emptyMap()) {
        trace("EVT $event" + if (detail.isEmpty()) "" else
            detail.entries.joinToString(" ", prefix = " ") { "${it.key}=${it.value}" })
        if (!isConfigured) return
        link.publish("agent", "client-evt", buildJsonObject {
            put("event", event)
            put("deviceTs", System.currentTimeMillis())
            for ((k, v) in detail) when (v) {
                null -> {}
                is Boolean -> put(k, v)
                is Number -> put(k, v)
                else -> put(k, v.toString())
            }
        })
    }

    /** Voice activity edge — active=true HOLDS the listening window open (no ceiling
     *  while talking); active=false (a real silence end) releases it to a short endpoint. */
    fun sendVad(active: Boolean) {
        if (!isConfigured) return
        link.publish("agent", "vad", buildJsonObject { put("active", active) })
        // trace only — the station already receives the vad frame itself.
        trace("EVT vad-edge active=$active")
    }

    /** A new face arrived in view (low-priority listen request). */
    fun sendFaceArrival() {
        if (isConfigured) link.publish("agent", "face-arrival", buildJsonObject {})
    }

    /** A face left view (releases only a face listen window, never tap/followup). */
    fun sendFaceLeft() {
        if (isConfigured) link.publish("agent", "face-left", buildJsonObject {})
    }

    fun stop() {
        // Silence is LOCAL FIRST — the user tapped to stop; the sound must die
        // this instant, not after a network round trip.
        tools.silence()
        val turnId = currentTurnId
        endTurnLocally()
        _state.value = AgentState.Idle
        if (turnId.isNotEmpty()) {
            trace("EVT turn-cancel turn=${turnId.take(8)}")
            scope.launch {
                link.publishCritical("agent", "turn-cancel", buildJsonObject { put("turnId", turnId) })
            }
        }
    }

    internal fun setToolCalling(name: String?) {
        if (name != null) {
            val cur = _state.value
            if (cur !is AgentState.ToolCalling) stateBeforeTool = cur
            _state.value = AgentState.ToolCalling(name)
        } else if (_state.value is AgentState.ToolCalling) {
            _state.value = stateBeforeTool ?: AgentState.Idle
        }
    }

    internal fun setSpeaking(speaking: Boolean) {
        if (speaking) _state.value = AgentState.Speaking
        else if (_state.value is AgentState.Speaking) _state.value = AgentState.Idle
        clientEvt("speech-status", mapOf("speaking" to speaking))
        // The brain derives SpeakStart/SpeakEnd/TurnSettled obs markers from
        // these — keyed to the turn whose speech this is (lastTurnId: the TTS
        // tail outlives the turn).
        val turnId = lastTurnId
        if (turnId.isEmpty()) return
        scope.launch {
            link.publishCritical("agent", "speech-status", buildJsonObject {
                put("turnId", turnId); put("speaking", speaking)
            })
        }
    }

    /** Playback KEEPALIVE (~5s while audio actually plays or is held): flagged so
     *  the station only refreshes its SPEAK_MAX_MS cap — a keepalive must never
     *  read as a SpeakStart edge (a late in-flight one after a dismiss would
     *  yank the conversation back to 'speaking' for 30s). */
    internal fun speakingKeepalive() {
        val turnId = lastTurnId
        if (turnId.isEmpty()) return
        // trace only — this already ships a speech-status frame every ~5s.
        trace("EVT speech-keepalive turn=${turnId.take(8)}")
        scope.launch {
            link.publishCritical("agent", "speech-status", buildJsonObject {
                put("turnId", turnId); put("speaking", true); put("keepalive", true)
            })
        }
    }

    fun shutdown() {
        watchdog?.cancel()
        scope.cancel()
    }

    // ── transcript pre-warm (wired from the PerceptionBus in BotScreen) ────

    /** Stream STT transcripts to the brain so it pre-warms (session + profile
     *  load) while the user is still talking. Telemetry path — losing partials
     *  is fine; they never trigger a turn. */
    fun noteTranscript(text: String, isFinal: Boolean) {
        if (!isConfigured) return
        val now = System.currentTimeMillis()
        if (!isFinal && now - lastTranscriptSentAt < TRANSCRIPT_THROTTLE_MS) return
        if (utteranceClosed) {
            utteranceId = newUtteranceId()
            utteranceClosed = false
        }
        lastTranscriptSentAt = now
        if (isFinal) utteranceClosed = true
        link.publish("agent", "transcript", buildJsonObject {
            put("utteranceId", utteranceId)
            put("text", text)
            put("isFinal", isFinal)
        })
    }

    // ── inbound (wired to StationLink.onAgentFrame) ─────────────────────────

    fun onAgentFrame(kind: String, payload: JsonObject) {
        when (kind) {
            "brain-status" -> {
                brainReady = payload.bool("ready")
                val sid = payload.str("sessionId")
                if (sid.isNotEmpty()) _debugInfo.value = _debugInfo.value.copy(sessionId = sid)
                trace("brain-status ready=$brainReady") // session shown in the HUD, not here
            }
            "task-digest" -> onTaskDigest(payload)
            "tool-call" -> onToolCall(payload)
            "speak" -> onSpeak(payload)
            "heard-during-turn" -> {
                // mid-turn speech got captured (merge/queue) — acknowledge it
                // visibly+audibly; without this the user talks to a silent robot.
                tools.heardCue()
                trace("HEARD-DURING-TURN (${payload.str("via")})")
            }
            "show-image" -> {
                // visual_search's found-view reveal: float the station-sent JPEG
                // over the face for ttlMs (default 10s), then it fades on its own.
                val b64 = payload.str("jpegB64")
                val ttl = payload.long("ttlMs").takeIf { it > 0 } ?: 10_000L
                if (b64.isNotEmpty()) {
                    tools.showImage(b64, ttl)
                    trace("SHOW-IMAGE ${b64.length / 1024}KB for ${ttl}ms")
                }
            }
            "turn-status" -> onTurnStatus(payload)
            "conversation" -> {
                // The STATION is the sole owner of conversation state (listening/
                // speaking/idle/followup). The phone is a pure RENDERER: reflect the
                // mode it sends. (docs/findings/conversation-state-design.md)
                val to = payload.str("to")
                Timber.i("conversation → $to (${payload.str("reason")})")
                _convMode.value = to
                // carry the window-close time so the UI can show a live countdown.
                _windowUntil.value = if (to == "listening" || to == "followup") payload.long("windowUntil") else 0L
                // Leaving the listening window (thinking/speaking/idle) ends this
                // utterance's caption — the interim has done its job; the reply (or
                // silence) takes over. Clear so a stale partial doesn't linger.
                if (to != "listening" && to != "followup") clearInterim()
            }
            "quiet" -> {
                // QUIET MODE (🤐) toggle from the station (UI toggle, keep_quiet
                // tool, or timed auto-unlock). Pure render: reflect it on the face.
                // until = epoch-ms a timed quiet unlocks (0 = indefinite / off).
                val on = payload.bool("quiet")
                _quiet.value = on
                _quietUntil.value = if (on) payload.long("until") else 0L
                Timber.i("quiet → $on (until=${_quietUntil.value})")
                trace("QUIET $on")
            }
            "transcript-interim" -> onTranscriptInterim(payload)
            "tts-duck" -> {
                // Barge v2: someone may be talking over the reply — taper the volume
                // down while the sustain gate decides (on=false ramps it back; a
                // confirmed barge arrives as `cancelled` instead, which resets gain
                // via stopTtsRender). The phone keeps its own failsafe restore.
                // Depth is BRAIN policy: `level` (0..1) rides the ON frame; absent
                // (older brain) → the app's compiled-in default.
                val on = payload.bool("on")
                val level = (payload["level"] as? JsonPrimitive)?.content?.toFloatOrNull()
                tools.duckSpeech(on, level)
                trace("tts-duck on=$on level=${level ?: "default"}")
            }
            "tts-hold" -> {
                // Station-driven pause/continue of the reply mid-flight (the
                // barge-in "polite pause"). hold=true silences playback but keeps
                // the queue + speaking signal + turn up; hold=false continues
                // sample-exact. A later `cancelled` (voice "wait"/"stop") still
                // tears everything down via tools.silence().
                val hold = payload.bool("hold")
                tools.holdSpeech(hold)
                trace("tts-hold hold=$hold")
            }
            "dock-error" -> onDockError(payload)
            "cancelled" -> {
                // A STATION-initiated cancel (spoken "stop"/"wait", station tap,
                // supersede). For a LOCAL stop, stop() already silenced; but when
                // the station starts the cancel, the sound must die HERE — the TTS
                // queue would otherwise play out every already-delivered sentence
                // (live 2026-07-13: "stop" cancelled the turn, the dock kept
                // talking to the end of its buffer).
                val cid = payload.str("turnId")
                if (cid.isEmpty() || cid == currentTurnId || cid == lastTurnId) {
                    tools.silence()
                    trace("cancelled by station → silenced")
                } else trace("cancelled (stale turn ${cid.take(8)})")
            }
            else -> Timber.d("RemoteBrain: unhandled agent frame '$kind'")
        }
    }

    /** LIVE interim (partial) user-speech transcript from the station's mid-utterance
     *  re-transcription. Render the growing text dim while the user talks. Guards:
     *   - blank text is ignored (don't flash an empty caption);
     *   - a seq not strictly greater than the last shown is dropped (a slow re-transcribe
     *     under GPU contention can land out of order) — UNLESS seq==0, which marks the
     *     start of a NEW utterance (the station resets seq per utterance), so seq==0
     *     always wins and re-arms the counter. */
    private fun onTranscriptInterim(payload: JsonObject) {
        val text = payload.str("text")
        if (text.isBlank()) return
        val seq = payload.int("seq")
        if (seq == 0) {
            lastInterimSeq = 0
        } else if (seq <= lastInterimSeq) {
            return // stale / out-of-order
        } else {
            lastInterimSeq = seq
        }
        _interimTranscript.value = text
    }

    /** Clear the interim caption + reset the seq gate (utterance ended / turn moved on). */
    private fun clearInterim() {
        if (_interimTranscript.value.isNotEmpty()) _interimTranscript.value = ""
        lastInterimSeq = -1
    }

    /** A station-reported AMBIENT error (not tied to a turn) — e.g. the STT
     *  sidecar is down so the dock is deaf. The station sends this when the user
     *  tries to talk (the addressed tap); we just SPEAK the real reason so the
     *  user knows what's wrong instead of being met with silence. Throttled so a
     *  repeated condition doesn't repeat the line on every tap. */
    private fun onDockError(payload: JsonObject) {
        val code = payload.str("code")
        val message = payload.str("message")
        if (message.isBlank()) return
        val now = System.currentTimeMillis()
        if (code == lastDockErrorCode && now - lastDockErrorAt < DOCK_ERROR_THROTTLE_MS) return
        lastDockErrorCode = code
        lastDockErrorAt = now
        trace("DOCK-ERROR $code: $message")
        tools.speakSystem(message)
    }

    // ── turn lifecycle ──────────────────────────────────────────────────────

    private suspend fun startTurn(userText: String) {
        val turnId = java.util.UUID.randomUUID().toString()
        currentTurnId = turnId
        lastTurnId = turnId
        turnActive = true
        localUserTurn = true
        spokeThisTurn = false
        replyAcc = ""
        turnStartMs = System.currentTimeMillis()
        tools.beginTurn()
        // Camera frame: uploaded only when the brain can't grab it from the
        // live SFU stream (uploadFrame = stream down / not streaming). Vision
        // gating stays the brain's call either way.
        val image = if (uploadFrame()) cameraFrame?.latestJpegBase64() else null
        trace("TURN_REQUEST \"$userText\"" + if (image != null) " (+frame)" else "")
        TurnLog.startTurn(userText)
        _state.value = AgentState.Waiting(BRAIN_LABEL)
        // the HEARD cue: your endpoint fired and the turn is shipping — the
        // across-the-room "I got you, working on it" (double pip + face flash).
        tools.heardCue()
        val sent = link.publishCritical("agent", "turn-request", buildJsonObject {
            put("turnId", turnId)
            put("trigger", buildJsonObject { put("kind", "user"); put("text", userText) })
            put("context", buildJsonObject { put("state", tools.currentContext()) })
            if (image != null) {
                put("imageBase64", image)
                put("imageMime", "image/jpeg")
            }
        })
        if (!sent) {
            failLocally("station unreachable", "I can't reach my brain right now — is the station up?")
            return
        }

        watchdog?.cancel()
        watchdog = scope.launch {
            delay(turnWatchdogMs)
            if (turnActive && currentTurnId == turnId) {
                Timber.e("RemoteBrain: no terminal turn-status after ${turnWatchdogMs}ms")
                failLocally("brain went silent", "That took too long, sorry — ask me again?")
            }
        }
    }

    /** Adopt a station-originated turn (a background task speaking): open the
     *  local turn window so the subsequent speak/done frames pass the turnId gate
     *  and drive TTS exactly like a user turn — minus the outbound turn-request
     *  (the station already started it). Mirrors startTurn's local bookkeeping. */
    private fun adoptAutonomousTurn(turnId: String) {
        currentTurnId = turnId
        lastTurnId = turnId
        turnActive = true
        localUserTurn = false
        spokeThisTurn = false
        replyAcc = ""
        turnStartMs = System.currentTimeMillis()
        tools.beginTurn()
        trace("🔔 task update (turn ${turnId.take(8)})")
        _state.value = AgentState.Waiting(BRAIN_LABEL)
        watchdog?.cancel()
        watchdog = scope.launch {
            delay(turnWatchdogMs)
            if (turnActive && currentTurnId == turnId) {
                Timber.e("RemoteBrain: no terminal turn-status after ${turnWatchdogMs}ms (autonomous)")
                failLocally("brain went silent", "")
            }
        }
    }

    private fun onSpeak(p: JsonObject) {
        if (p.str("turnId") != currentTurnId) {
            Timber.d("RemoteBrain: dropped stale speak (turn ${p.str("turnId").take(8)})")
            return
        }
        val text = p.str("text")
        if (text.isEmpty()) return
        if (!spokeThisTurn) {
            spokeThisTurn = true
            _state.value = AgentState.Speaking
        }
        trace("+${System.currentTimeMillis() - turnStartMs}ms SPEAK \"$text\"")
        replyAcc = if (replyAcc.isEmpty()) text else "$replyAcc $text"
        // SUBTITLE SYNCS TO PLAYBACK, not frame arrival: on the batch TTS path a
        // sentence's audio starts a full synthesis AFTER its text arrives, so
        // rendering at arrival made text lead sound by seconds — the felt
        // "laggy" gap (2026-08-20). Each sentence reveals its text the moment
        // ITS audio starts, on the same playback clock the moods ride.
        val shownAtPlayback = replyAcc
        // Fix 5: the sentence's inline mood rides its speak frame; it goes LIVE
        // when THIS utterance's audio starts (BotTts playback clock), and the
        // station is told so it can play the paired gesture + trace it.
        // ack:true (motion-speech timing): the station wants a playback-start
        // report for this sentence — it releases a [move]-anchored body motion
        // on the same audio clock the moods ride.
        val mood = p.str("mood")
        val wantsAck = p.bool("ack")
        // Speak-frame identity → TTS, so each sentence's PLAYBACK completion reports
        // upstream (tts-spoken). The brain needs it on every sentence — a barge can
        // cut any reply — so it rides both branches below.
        val frameMeta = (p["seq"] as? JsonPrimitive)?.content?.toIntOrNull()
            ?.let { dev.orbit.dock.tts.UtteranceMeta(p.str("turnId"), it) }
        if (mood.isEmpty() && !wantsAck) {
            tools.speakSentence(text, { tools.onLiveText(shownAtPlayback) }, frameMeta)
        } else {
            val turnId = p.str("turnId")
            val seq = (p["seq"] as? JsonPrimitive)?.content?.toIntOrNull()
            val onStart: () -> Unit = {
                tools.onLiveText(shownAtPlayback)
                if (mood.isNotEmpty()) {
                    tools.moodLive(mood)
                    link.publish("agent", "mood-active", buildJsonObject {
                        put("turnId", turnId)
                        if (seq != null) put("seq", seq)
                        put("expression", mood)
                    })
                    trace("MOOD live: $mood (seq ${seq ?: "?"})")
                }
                if (wantsAck) {
                    link.publish("agent", "utterance-active", buildJsonObject {
                        put("turnId", turnId)
                        if (seq != null) put("seq", seq)
                    })
                    trace("UTTERANCE live (seq ${seq ?: "?"})")
                }
            }
            tools.speakSentence(text, onStart, frameMeta)
        }
    }

    /** Station's running-tasks digest → the debug surface (left side) + an event
     *  log line, so background task activity is visible on the device. */
    private fun onTaskDigest(p: JsonObject) {
        val sid = p.str("sessionId").ifEmpty { _debugInfo.value.sessionId }
        val arr = (p["tasks"] as? JsonArray) ?: JsonArray(emptyList())
        val tasks = arr.mapNotNull { it as? JsonObject }.map {
            TaskInfo(
                instanceId = it.str("instanceId"),
                name = it.str("name"),
                state = it.str("state"),
                lastSignal = it.str("lastSignal"),
                target = it.str("target"),
            )
        }
        _debugInfo.value = DebugInfo(sessionId = sid, tasks = tasks)
        // The digest re-arrives every few seconds (failproof refresh); only LOG to
        // the event feed when the task set actually CHANGES, so the periodic sweep
        // doesn't spam "tasks: none" forever. The HUD (above) still updates silently.
        val summary = if (tasks.isEmpty()) "none" else tasks.joinToString { "${it.name}(${it.instanceId})=${it.state}" }
        if (summary != lastTaskSummary) {
            lastTaskSummary = summary
            trace("tasks: $summary")
        }
    }
    @Volatile private var lastTaskSummary: String = "—"

    private fun onToolCall(p: JsonObject) {
        val reqId = p.str("reqId")
        val turnId = p.str("turnId")
        // TEST HOOKS are turn-LESS by nature: a probe/screenshot observes the dock
        // between turns, while idle, or mid-turn, and invents its own turnId — so
        // the staleness guard below would silently drop every one of them (it did:
        // the first live probe returned "no response from dock"). They mutate no
        // turn state, so exempt them explicitly. See docs/testing/face-harness.md.
        val isTestHook = p.str("name") in setOf("face_probe", "face_force", "face_shot")
        if (!isTestHook && turnId != currentTurnId) {
            Timber.d("RemoteBrain: dropped stale tool-call ${p.str("name")} (turn ${turnId.take(8)})")
            return
        }
        synchronized(seenReqIds) {
            if (seenReqIds.put(reqId, true) != null) return // duplicate
        }
        val name = p.str("name")
        val args = p["args"] as? JsonObject ?: buildJsonObject {}
        trace("TOOL_CALL $name $args")

        // CONFIRM: a mutating code/file tool (write/edit/run) needs the user's
        // OK. Don't ack now — park the request, show a dialog, ack on the tap
        // (resolveConfirm). The brain's tool is blocked until then.
        if (name == "confirm") {
            val req = ConfirmRequest(
                reqId = reqId, toolCallId = p.str("toolCallId"), turnId = turnId,
                summary = args["summary"]?.jsonPrimitive?.content ?: "Allow this action?",
                detail = args["detail"]?.jsonPrimitive?.content.orEmpty(),
            )
            TurnLog.toolCalled(name, args.toString())
            _pendingConfirm.value = req
            return
        }

        // TEST HOOK: screenshot. ASYNC — PixelCopy hops to the main looper, so
        // it can't sit in the synchronous dispatch below without blocking it.
        // Own early return + its own ack, exactly like `confirm`. The face state
        // rides along so one sample is self-describing: the picture AND what the
        // dock believed it was showing, from the same instant.
        // visual_search's identity escalation: a fresh high-res still, returned
        // as base64 in the tool-result content. ASYNC like face_shot (capture
        // hops threads); ~200-400KB payload, a few times per search at most.
        if (name == "capture_still") {
            scope.launch {
                val maxEdge = args["maxEdge"]?.jsonPrimitive?.content?.toIntOrNull() ?: 1280
                val quality = args["quality"]?.jsonPrimitive?.content?.toIntOrNull() ?: 80
                val b64 = try { tools.captureStill(maxEdge, quality) } catch (t: Throwable) {
                    Timber.w(t, "capture_still failed"); null
                }
                link.publishCritical("agent", "tool-result", buildJsonObject {
                    put("reqId", reqId); put("toolCallId", p.str("toolCallId")); put("turnId", turnId)
                    put("content", b64 ?: "capture failed — no camera or capture error")
                    put("isError", b64 == null)
                })
                trace("CAPTURE_STILL ${if (b64 != null) "${b64.length / 1024}KB" else "FAILED"}")
            }
            return
        }

        if (name == "face_shot") {
            scope.launch {
                val jpeg = dev.orbit.dock.debug.ScreenCapture.jpegBase64(
                    maxWidth = args["maxWidth"]?.jsonPrimitive?.content?.toIntOrNull() ?: 480,
                    quality = args["quality"]?.jsonPrimitive?.content?.toIntOrNull() ?: 70,
                )
                link.publishCritical("agent", "tool-result", buildJsonObject {
                    put("reqId", reqId); put("toolCallId", p.str("toolCallId")); put("turnId", turnId)
                    put("content", if (jpeg == null) "screenshot failed" else tools.faceProbe())
                    if (jpeg != null) put("imageBase64", jpeg)
                    put("isError", jpeg == null)
                })
            }
            return
        }

        // Fire-and-forget contract: dispatch NOW, ack instantly — the brain's
        // loop never waits on actuation, only on this dispatch ack.
        val (content, isError) = when (name) {
            "set_face" -> {
                val expr = args["expression"]?.jsonPrimitive?.content.orEmpty()
                // The model's own "why" (schemas.setFaceSchema.reason) — absent on
                // inline [face:] tags, which are one token by design.
                val reason = args["reason"]?.jsonPrimitive?.content.orEmpty()
                val r = tools.setFace(expr, reason)
                r to r.startsWith("unknown")
            }
            "set_face_style" -> {
                val style = args["style"]?.jsonPrimitive?.content.orEmpty()
                val r = tools.setFaceStyle(style)
                r to r.startsWith("unknown")
            }
            "set_zoom" -> {
                val ratio = args["ratio"]?.jsonPrimitive?.floatOrNull ?: 1f
                val r = tools.zoom(ratio)
                // success replies start with "zoom set to"; anything else is an error
                // (no camera bound / zoom unavailable) the brain should hear as such.
                r to !r.startsWith("zoom set to")
            }
            // ── TEST HOOK (face-behavior-spec §harness) ────────────────────
            // The phone's face state was UNOBSERVABLE from anywhere: no adb on
            // this dock, and nothing reported up. Two bugs shipped because of it
            // (a wake regression, a sweat bead that rendered as a tear). This is
            // the eye: ask the phone what it is ACTUALLY showing, right now.
            // Read-only, no side effects — safe to leave in.
            "face_probe" -> tools.faceProbe() to false
            // (the face_emotion test hook was removed with on-device FER; the station
            // reads emotion from the SFU stream now.)
            // Drive a face from the station WITHOUT the LLM, so a test can set a
            // known mood and then probe it (the dev panel needs a human finger).
            // The reason must say SO: routing this through setFace's default made
            // the dock claim source=llm / "it matched what I was saying" for a
            // mood a test hook had forced — a confabulation, planted by the very
            // fix meant to end confabulation. The dull truth is the whole point.
            "face_force" -> {
                val expr = args["expression"]?.jsonPrimitive?.content.orEmpty()
                val r = tools.setFace(
                    expr,
                    reason = args["reason"]?.jsonPrimitive?.content
                        ?: "someone forced this face from a debug tool — I don't have a feeling behind it",
                    source = "debug",
                )
                r to r.startsWith("unknown")
            }
            else -> "unknown tool on phone: $name" to true
        }
        TurnLog.toolCalled(name, args.toString())
        scope.launch {
            link.publishCritical("agent", "tool-result", buildJsonObject {
                put("reqId", reqId); put("toolCallId", p.str("toolCallId")); put("turnId", turnId)
                put("content", content); put("isError", isError)
            })
        }
    }

    /** The user's choice on a [pendingConfirm] dialog. `approveAll` latches
     *  session-wide auto-approval at the station (no more prompts this session);
     *  `approved` is a one-shot yes; otherwise deny. */
    fun resolveConfirm(approved: Boolean, approveAll: Boolean = false) {
        val req = _pendingConfirm.value ?: return
        _pendingConfirm.value = null
        val content = when { approveAll -> "approved-all"; approved -> "approved"; else -> "denied" }
        trace("CONFIRM $content ${req.summary}")
        scope.launch {
            link.publishCritical("agent", "tool-result", buildJsonObject {
                put("reqId", req.reqId); put("toolCallId", req.toolCallId); put("turnId", req.turnId)
                put("content", content); put("isError", false)
            })
        }
    }

    private fun onTurnStatus(p: JsonObject) {
        val turnId = p.str("turnId")
        // ADOPT a station-originated (task) turn this phone didn't initiate
        // (docs/tasks.md §7b): an `accepted` frame flagged autonomous:true is
        // the brain speaking on its own. Without this the speak frames would be
        // dropped by the turnId gate below. Adopt only when no LOCAL user turn is
        // in flight — if one is, the station's supersede logic sorts it out.
        if (p.str("state") == "accepted" && p.bool("autonomous") && turnId.isNotEmpty()) {
            // Adopt UNLESS the user has a real turn of their own in flight (the
            // station's supersede logic handles that case). A stale `turnActive`
            // left by a turn that never got its terminal status (e.g. the model
            // hung) must NOT veto an autonomous turn — otherwise its speak frames
            // are dropped by the turnId gate and the reminder is never spoken.
            if (localUserTurn && turnActive) return
            adoptAutonomousTurn(turnId)
            // the HEARD cue for the ALWAYS-ON MIC path: the station transcribed
            // your speech, judged it addressed, and this turn is it — the flash
            // was previously wired only to phone-local turns, so the main way
            // of talking to the dock never flashed. Tasks/self turns (kind !=
            // user) are the robot acting alone: no flash.
            if (p.str("kind") == "user") tools.heardCue()
            return
        }
        if (turnId != currentTurnId) return
        val status = p.str("state")
        trace("turn-status $status${p.str("code").takeIf { it.isNotEmpty() }?.let { " ($it)" } ?: ""}")
        when (status) {
            "accepted" -> {} // already Waiting
            "thinking" -> if (_state.value is AgentState.Waiting) _state.value = AgentState.Thinking(BRAIN_LABEL)
            "acting" -> setToolCalling(actingLabel(p.str("detail")))
            "done" -> {
                endTurnLocally()
                // Clear any transient working state (Waiting/Thinking/ToolCalling)
                // back to Idle — previously this only reset when the turn did NOT
                // speak, so a tool-then-speak turn (e.g. stop_task → "I've stopped
                // the task") left the pill stuck on the tool name. Speaking clears
                // on speech-end; Failed is left alone.
                reconcileIdleState()
            }
            "failed" -> {
                val code = p.str("code")
                val detail = p.str("detail")
                val rawError = p.str("error")
                endTurnLocally()
                TurnLog.attemptFailed(rawError.ifEmpty { code })
                // Diagnose the ACTUAL provider error so the dock can say what's
                // really wrong (quota, no credits, bad key, …) instead of a
                // blanket "couldn't reach my model".
                val diag = diagnoseTurnFailure(code, detail, rawError)
                _state.value = AgentState.Failed(diag.label)
                // Canned lines are local (TTS is on the phone).
                tools.speakSystem(diag.spoken)
            }
            "cancelled" -> {
                // Local stop() already silenced; a STATION-initiated cancel must
                // silence HERE too — endTurnLocally() only closes bookkeeping and
                // lets the TTS queue drain (the "kept talking after stop" bug).
                tools.silence()
                endTurnLocally()
                if (_state.value !is AgentState.Failed && !spokeThisTurn) _state.value = AgentState.Idle
            }
        }
    }

    /** Close the local turn window (idempotent): epoch off, watchdog off,
     *  BotTools turn bookkeeping closed, TurnLog record closed (every exit
     *  path — done/failed/cancelled/stop — not just the happy one). */
    private fun endTurnLocally() {
        if (!turnActive && currentTurnId.isEmpty()) return
        turnActive = false
        localUserTurn = false
        currentTurnId = ""
        watchdog?.cancel()
        watchdog = null
        try { tools.endTurn() } catch (_: Throwable) {}
        TurnLog.endTurn(tools.lastSpokenReplyOrNull())
    }

    private fun failLocally(label: String, spokenLine: String) {
        Timber.w("RemoteBrain: $label")
        trace("FAILED $label")
        endTurnLocally()
        TurnLog.attemptFailed(label)
        _state.value = AgentState.Failed(label)
        tools.speakSystem(spokenLine)
    }

    /** Human label for the live status line while the brain runs a tool that
     *  doesn't surface on the phone (move/compute/face tools run station-side;
     *  only `acting` + the tool name reaches us). */
    private fun actingLabel(toolName: String): String = when (toolName) {
        "move" -> "moving"
        "compute" -> "thinking"
        "set_face" -> "expression"
        "remember_face" -> "remembering"
        "recollect_face" -> "recognizing"
        "confirm_face", "forget_face" -> "updating memory"
        else -> toolName.ifEmpty { "acting" }
    }

    private fun trace(line: String) {
        _events.tryEmit(line)
        synchronized(recentLock) {
            recentLines.addLast(line)
            while (recentLines.size > RECENT_LINES_CAP) recentLines.removeFirst()
        }
        Timber.tag(EVT).i(line)
    }

    private fun JsonObject.str(key: String): String =
        (this[key] as? JsonPrimitive)?.content.orEmpty()

    private fun JsonObject.bool(key: String): Boolean =
        (this[key] as? JsonPrimitive)?.content == "true"

    private fun JsonObject.int(key: String): Int =
        (this[key] as? JsonPrimitive)?.content?.toIntOrNull() ?: 0

    private fun JsonObject.long(key: String): Long =
        (this[key] as? JsonPrimitive)?.content?.toLongOrNull() ?: 0L

    private companion object {
        /** What the AgentState short label shows while the station thinks. */
        const val BRAIN_LABEL = "station"
        const val EVT = "DOCK_EVT"
        const val EVENT_LOG_REPLAY = 40
        /** how many recent event-log lines a feedback dump ships up. */
        const val RECENT_LINES_CAP = 60
        /** don't repeat the same spoken ambient-error within this window. */
        const val DOCK_ERROR_THROTTLE_MS = 30_000L
        const val TRANSCRIPT_THROTTLE_MS = 100L
        /** Local silence ceiling — longer than the station's own 60s turn
         *  timeout, so it only fires when the station truly vanished. */
        const val TURN_WATCHDOG_MS = 75_000L
        /** How often the status self-heals to Idle when no turn is active — short
         *  enough that a wedged pill clears in ~a second, not noticeable otherwise. */
        const val STATE_HEAL_MS = 1_000L
        fun newUtteranceId() = "u-" + java.util.UUID.randomUUID().toString().take(8)
    }
}

/** A diagnosed turn failure: [label] is the short on-screen status; [spoken] is
 *  the (local TTS) line the dock says — specific to the actual cause. */
data class TurnFailure(val label: String, val spoken: String)

/** A parked confirm request from a mutating code/file tool — shown as an
 *  approve/deny dialog; the user's choice acks the [reqId] tool-result. */
data class ConfirmRequest(
    val reqId: String,
    val toolCallId: String,
    val turnId: String,
    val summary: String,
    val detail: String,
)

/** A running background task, as the station reports it in a task-digest. */
data class TaskInfo(
    val instanceId: String,
    val name: String,
    val state: String,
    val lastSignal: String = "",
    /** optional task target label from the station digest (unused by current tasks). */
    val target: String = "",
)

/** The device's debug surface: the open session id + currently-running tasks. */
data class DebugInfo(
    val sessionId: String = "",
    val tasks: List<TaskInfo> = emptyList(),
)

/**
 * Turn the station's `failed` turn-status into a SPECIFIC, human explanation.
 *
 * The station forwards the provider's real message in `error` (e.g. a 429
 * quota body, a 402 "needs credits", a 401 bad key). The phone used to ignore
 * it and always say "I couldn't reach my model" — unhelpful when the truth is
 * "your Gemini free quota is used up for today". This classifies the raw error
 * so the dock tells you what's actually wrong and what to do about it.
 *
 * Pure + top-level so it's unit-tested (RemoteBrainTest) against real provider
 * error strings.
 */
fun diagnoseTurnFailure(code: String, detail: String, error: String): TurnFailure {
    // structural cases first (these don't carry a provider body)
    if (code == "timeout") {
        return TurnFailure("timed out", "That took too long, sorry — ask me again?")
    }
    if (detail == "lost-train-of-thought") {
        return TurnFailure("lost the thread", "Sorry, I lost my train of thought there.")
    }
    if (code == "link_lost") {
        return TurnFailure("link lost", "I lost my connection to the station. Let me reconnect.")
    }

    val e = error.lowercase()
    fun has(vararg needles: String) = needles.any { it in e }

    return when {
        error.isBlank() ->
            TurnFailure("model error", "I couldn't reach my brain just now. Mind trying again?")

        // rate limit / quota exhausted (429 / RESOURCE_EXHAUSTED)
        has("429", "resource_exhausted", "rate limit", "rate-limit", "too many requests", "quota") -> {
            val daily = has("perday", "per day", "requestsperday", "daily")
            if (daily)
                TurnFailure("daily quota used up",
                    "I've hit my model's daily free limit. It'll reset later, or someone can add credits or switch my model.")
            else
                TurnFailure("rate limited",
                    "I'm being rate-limited right now — too many requests in a row. Give me a few seconds and ask again.")
        }

        // out of credits / billing (402)
        has("402", "more credits", "insufficient", "billing", "payment", "afford") ->
            TurnFailure("out of credits",
                "My model account is out of credits. Someone needs to top it up or switch me to another model.")

        // bad / missing API key (401 / 403)
        has("401", "403", "api key", "api_key", "unauthorized", "permission denied", "invalid key", "no api key") ->
            TurnFailure("bad API key",
                "My model key looks wrong or missing. Check the provider key in the station settings.")

        // model name not found / unavailable (404 / model not found)
        has("404", "not found", "no such model", "does not exist", "unknown model") ->
            TurnFailure("model not found",
                "The model I'm set to use wasn't found. Check the brain model name in the station settings.")

        // provider overloaded / down (500 / 503)
        has("503", "500", "overloaded", "unavailable", "high demand", "service unavailable", "internal error") ->
            TurnFailure("model overloaded",
                "My model provider is overloaded right now. That's usually temporary — try again in a moment.")

        // network to the provider
        has("timeout", "timed out", "econn", "network", "fetch failed", "socket", "dns", "getaddrinfo") ->
            TurnFailure("network error",
                "I couldn't reach my model over the network. Check the station's internet connection.")

        // fallback: surface a trimmed version of whatever the provider said
        else -> {
            val gist = providerGist(error)
            TurnFailure("model error",
                if (gist.isNotBlank()) "My model errored: $gist" else "My model hit an error I didn't recognize. Try again?")
        }
    }
}

/** Pull a short, speakable gist out of a raw provider error (often a nested
 *  JSON blob). Best-effort: find a "message": "..." or fall back to the first
 *  line, trimmed to a sentence-ish length. */
private fun providerGist(error: String): String {
    val m = Regex("\"message\"\\s*:\\s*\"([^\"]{3,200})\"").find(error)?.groupValues?.get(1)
    val raw = (m ?: error.lineSequence().firstOrNull { it.isNotBlank() } ?: "").trim()
    val cleaned = raw.replace(Regex("\\s+"), " ").take(140)
    return cleaned
}
