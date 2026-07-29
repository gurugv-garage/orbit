package dev.orbit.dock.ui

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import dev.orbit.dock.ui.face.FaceExpression

/**
 * The dock's sense of its own body: how much charge is left, and what that
 * should do to its face and its mouth.
 *
 * A desk companion lives on a phone that is often NOT plugged in, and the phone
 * dying is the one failure the dock can see coming and nobody else can. So it
 * gets an honest tell: as the battery falls the face visibly tires, and at a few
 * escalating thresholds it says so out loud.
 *
 * ## Why tiers and not "warn on every % below 15"
 *
 * The obvious spec — a spoken line at every 1% under 15 — produces ~15 spoken
 * interruptions, and Android's battery broadcast can't deliver it cleanly
 * anyway: [Intent.ACTION_BATTERY_CHANGED] fires irregularly, can SKIP levels
 * (12% → 10% in one delivery) and can BOUNCE (12 → 13 → 12 as load varies), so a
 * naive per-% trigger both misses warnings and repeats them. Tiers with a
 * high-water latch ([lastSpokenTier]) fix both: crossing 12→10 in one jump still
 * fires the 10% line, and bouncing back up never re-fires one already spoken.
 *
 * ## Why the face is separate from the voice
 *
 * The face tracks the level CONTINUOUSLY (every delivered %) while the voice
 * only speaks at tier edges — a granular visual tell with a quiet mouth. The
 * voice is deliberately the rarer channel.
 *
 * Everything here is LOCAL: no Brain round-trip, no LLM, no network. That is the
 * point — a dying phone is exactly the moment the link is least trustworthy, and
 * the warning that matters most must still work with the Brain down. The Brain
 * is told (see BotScreen's publish) but is never in the path.
 */
object BatteryWatch {

    /**
     * One escalation step. [atOrBelow] is the level that ARMS it; the highest
     * armed tier wins, so a jump past several tiers speaks only the most severe.
     *
     * [expression] is deliberately NOT [FaceExpression.Sleepy] until the very
     * bottom: `Sleepy` is already owned by FaceController's 90 s idle timer, and
     * if low battery used it too you could not tell a resting dock from a dying
     * one — and the idle timer would fight the battery state for the same slot.
     * Tiredness here reads as `Concerned` → `Sad`, which no timer writes.
     */
    data class Tier(
        val atOrBelow: Int,
        val expression: FaceExpression,
        val line: String,
        /** Face dim factor (1 = normal, lower = visibly drained). */
        val drain: Float,
    )

    /**
     * Ordered most-severe FIRST, so [tierFor] can take the first match.
     *
     * The lines escalate in register, not just in volume: a mention, a request,
     * a plea, and finally a statement of fact about imminent death. They are
     * canned strings on purpose — an LLM call to phrase "I am about to die" is
     * precisely the call that fails when the battery is about to die.
     */
    val tiers: List<Tier> = listOf(
        Tier(2, FaceExpression.Sad, "I'm about to shut down. Two percent left. Please plug me in now.", 0.35f),
        Tier(5, FaceExpression.Sad, "This is really bad — five percent. I need power right now.", 0.5f),
        Tier(10, FaceExpression.Concerned, "I'm down to ten percent. I'd really like to be plugged in.", 0.7f),
        Tier(15, FaceExpression.Concerned, "Heads up — my battery's under fifteen percent.", 0.85f),
    )

    /** The most severe tier armed at [level], or null if the battery is fine. */
    fun tierFor(level: Int): Tier? = tiers.firstOrNull { level <= it.atOrBelow }

    /**
     * How drained the face should look at [level] — 1.0 above the first tier,
     * falling toward the bottom tier's [Tier.drain]. Continuous rather than
     * stepped so the face keeps tiring between spoken warnings.
     */
    fun drainFor(level: Int, charging: Boolean): Float {
        if (charging) return 1f
        val top = tiers.last() // the 15% tier — the shallowest
        if (level > top.atOrBelow) return 1f
        val t = tierFor(level) ?: return 1f
        return t.drain
    }

    /**
     * Decide what a battery reading should DO — the whole policy, as a pure
     * function, so the escalation is unit-testable without a device, a
     * broadcast, or a TTS engine.
     *
     * [lastSpokenTier] is the high-water mark: the `atOrBelow` of the most
     * severe tier already announced this discharge, or null if none. Returns the
     * tier to SPEAK (null = stay quiet) plus the new high-water mark to persist.
     *
     * Rules, in order:
     *  - Charging resets the latch to null and speaks nothing. Plugging in is the
     *    fix; nagging after the fix is noise, and the reset is what re-arms the
     *    whole ladder for the NEXT discharge.
     *  - Speak only when the armed tier is strictly MORE severe than the last one
     *    spoken. This is what makes a 12→10 jump fire once and a 12→13→12 bounce
     *    fire not at all.
     */
    data class Decision(val speak: Tier?, val newLastSpokenTier: Int?)

    fun decide(level: Int, charging: Boolean, lastSpokenTier: Int?): Decision {
        if (charging) return Decision(speak = null, newLastSpokenTier = null)
        val armed = tierFor(level) ?: return Decision(null, lastSpokenTier)
        // More severe == a LOWER atOrBelow threshold.
        val moreSevere = lastSpokenTier == null || armed.atOrBelow < lastSpokenTier
        return if (moreSevere) Decision(armed, armed.atOrBelow) else Decision(null, lastSpokenTier)
    }

    /** A battery reading, normalised out of the raw sticky broadcast. */
    data class Reading(val level: Int, val charging: Boolean)

    /**
     * Parse [Intent.ACTION_BATTERY_CHANGED] extras into a percentage.
     *
     * EXTRA_LEVEL is a raw count out of EXTRA_SCALE (usually but NOT always 100),
     * so it must be scaled, not read directly. Returns null on the malformed /
     * missing case rather than guessing a level — a wrong low reading would make
     * the dock beg for power it doesn't need.
     */
    fun read(intent: Intent?): Reading? {
        if (intent == null) return null
        val raw = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
        if (raw < 0 || scale <= 0) return null
        val status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL
        return Reading(level = (raw * 100 / scale).coerceIn(0, 100), charging = charging)
    }

    /**
     * Subscribe to battery changes. Returns a cancel function.
     *
     * ACTION_BATTERY_CHANGED is a STICKY broadcast: registerReceiver returns the
     * current value immediately, so the dock knows its charge at startup without
     * waiting for the next change. It is also the one battery signal that cannot
     * be registered in the manifest — a runtime receiver is the only option.
     *
     * No permission is required for any of this.
     */
    fun observe(ctx: Context, onReading: (Reading) -> Unit): () -> Unit {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context?, intent: Intent?) {
                read(intent)?.let(onReading)
            }
        }
        val sticky = ctx.registerReceiver(receiver, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        read(sticky)?.let(onReading)
        return {
            runCatching { ctx.unregisterReceiver(receiver) }
        }
    }
}
