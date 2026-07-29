package dev.orbit.dock.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.platform.LocalContext
import dev.orbit.dock.tts.Speaker
import dev.orbit.dock.ui.face.FaceController
import dev.orbit.dock.ui.face.FaceExpression
import dev.orbit.dock.ui.face.FaceState
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import timber.log.Timber

/**
 * Wires [BatteryWatch] to the dock's face and mouth — the sibling of
 * [IdleDimmer]: one self-contained composable owning one ambient concern, added
 * with a single line in `BotScreen`.
 *
 * Policy lives in [BatteryWatch] (pure, unit-tested); this file is only the
 * plumbing: subscribe, apply the mood, speak the line, expose the level.
 *
 * ## The re-assert loop, and why it exists
 *
 * A low battery is a CONDITION, not a mood, but the only channel for a facial
 * expression is [FaceController]'s mood system — which is built to forget. Two
 * mechanisms would erase a battery face within seconds:
 *
 *  - **decay** — a mood from a decaying source resets to Neutral after ~15s of
 *    quiet (`moodTtlMs`);
 *  - **wake()** — every time you get the dock's attention it CLEARS the current
 *    mood outright, by design, so a stale mood doesn't colour a fresh turn.
 *
 * Both are right for a mood and wrong for a condition. Rather than teach the
 * controller a new class of sticky expression (which would touch the decay
 * machinery every existing test pins), this re-asserts the battery mood on a
 * slow tick whenever the face has drifted off it and the dock is at REST. The
 * source is `"battery"` — not in `decayingSources`, so nothing we write ever
 * decays on its own; the tick only has to undo `wake()`'s clear.
 *
 * Re-asserting only at rest ([FaceState.Idle]) is the important half: mid-turn
 * the reply's own expression must win — a dock that snapped back to `Concerned`
 * in the middle of a happy sentence would look broken, and the LLM's mood is the
 * more informative signal in that moment. The condition simply reappears when
 * the turn settles.
 *
 * ## Honesty
 *
 * The `why` string is the dock's own account of the mood ([FaceController]'s
 * MoodReason), which is what lets it answer "why do you look tired?" truthfully
 * — "my battery is at 8%" — instead of confabulating, the exact failure that
 * motivated MoodReason existing at all.
 */
@Composable
fun BatteryWatcher(
    controller: FaceController,
    speaker: Speaker?,
    /** Publish a reading upward (Brain telemetry). Null = local-only. */
    onReading: ((BatteryWatch.Reading) -> Unit)? = null,
    /** How often to re-assert a cleared battery mood. */
    reassertEveryMs: Long = 10_000L,
) {
    val ctx = LocalContext.current

    DisposableEffect(ctx) {
        val cancel = BatteryWatch.observe(ctx) { reading ->
            BatteryState.onReading(reading, controller, speaker, onReading)
        }
        onDispose { cancel() }
    }

    // Re-assert the condition after wake() clears it (see the KDoc above).
    LaunchedEffect(reassertEveryMs) {
        while (true) {
            delay(reassertEveryMs)
            BatteryState.reassert(controller)
        }
    }
}

/**
 * The battery condition as state — a singleton so non-UI callers (tools,
 * grounding, the debug HUD) can read the level without a composition, and so the
 * spoken-tier latch survives a recomposition.
 *
 * Deliberately NOT a Compose-only `remember`: the latch must not reset when the
 * screen rotates or the face is rebuilt, or the dock re-announces "five percent"
 * every time the UI churns.
 */
object BatteryState {

    private val _reading = MutableStateFlow<BatteryWatch.Reading?>(null)

    /** Latest battery reading, or null before the first broadcast lands. */
    val reading: StateFlow<BatteryWatch.Reading?> = _reading.asStateFlow()

    /** High-water mark of the most severe tier already spoken this discharge. */
    @Volatile private var lastSpokenTier: Int? = null

    /** The expression the battery condition currently wants, or null if fine. */
    @Volatile private var wantedExpression: FaceExpression? = null

    /** Reset for tests. */
    fun resetForTest() {
        _reading.value = null
        lastSpokenTier = null
        wantedExpression = null
    }

    fun onReading(
        reading: BatteryWatch.Reading,
        controller: FaceController,
        speaker: Speaker?,
        publish: ((BatteryWatch.Reading) -> Unit)?,
    ) {
        val prev = _reading.value
        _reading.value = reading

        val decision = BatteryWatch.decide(reading.level, reading.charging, lastSpokenTier)
        lastSpokenTier = decision.newLastSpokenTier

        val tier = if (reading.charging) null else BatteryWatch.tierFor(reading.level)
        wantedExpression = tier?.expression

        // Plugged back in → drop the battery mood immediately. The relief should
        // be visible at the moment the cable goes in, not 10s later on the tick.
        if (tier == null) {
            if (controller.moodReason.value.source == BATTERY_SOURCE) {
                controller.setExpression(
                    FaceExpression.Neutral,
                    if (reading.charging) "I'm charging again, so I stopped worrying about my battery"
                    else "my battery came back up, so I stopped worrying about it",
                    BATTERY_SOURCE,
                )
            }
        } else {
            applyMood(controller, tier, reading.level)
        }

        decision.speak?.let { t ->
            Timber.i("battery: ${reading.level}% → speaking tier ${t.atOrBelow}%")
            speaker?.enqueueSentence(t.line)
        }

        // Publish on a CHANGE only — the sticky broadcast re-fires often and a
        // per-delivery publish would be pure noise on the wire.
        if (publish != null && (prev == null || prev.level != reading.level || prev.charging != reading.charging)) {
            publish(reading)
        }
    }

    /**
     * Put the battery mood back if the face has drifted off it while at rest —
     * undoing `wake()`'s mood clear. No-op when the battery is fine, when the
     * dock is mid-turn, or when the face already shows what we want.
     */
    fun reassert(controller: FaceController) {
        val want = wantedExpression ?: return
        val level = _reading.value?.level ?: return
        if (controller.state.value != FaceState.Idle) return // the reply's mood wins
        if (controller.expression.value == want) return
        // Don't stomp a mood the LLM/user set moments ago — only reclaim the face
        // once it has settled back to Neutral (which is what wake()/decay leave).
        if (controller.expression.value != FaceExpression.Neutral) return
        val tier = BatteryWatch.tierFor(level) ?: return
        applyMood(controller, tier, level)
    }

    private fun applyMood(controller: FaceController, tier: BatteryWatch.Tier, level: Int) {
        if (controller.expression.value == tier.expression &&
            controller.moodReason.value.source == BATTERY_SOURCE
        ) return
        controller.setExpression(
            tier.expression,
            "my battery is at $level percent and I'm running out of power",
            BATTERY_SOURCE,
        )
    }

    /** Not in FaceController.decayingSources — a condition must not decay. */
    const val BATTERY_SOURCE = "battery"
}
