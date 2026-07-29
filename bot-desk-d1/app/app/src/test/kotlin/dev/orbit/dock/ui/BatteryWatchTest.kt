package dev.orbit.dock.ui

import dev.orbit.dock.ui.face.FaceExpression
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The battery escalation policy. Pure — no device, no broadcast, no TTS engine.
 *
 * These pin the three failure modes that a naive "warn on every % below 15"
 * implementation hits on real hardware, where ACTION_BATTERY_CHANGED is
 * irregular: SKIPPED levels, BOUNCING levels, and nagging after the user has
 * already plugged in.
 */
class BatteryWatchTest {

    // ── tier selection ──────────────────────────────────────────────

    @Test
    fun `no tier armed above 15 percent`() {
        assertNull(BatteryWatch.tierFor(100))
        assertNull(BatteryWatch.tierFor(16))
    }

    @Test
    fun `tier boundaries are inclusive`() {
        assertEquals(15, BatteryWatch.tierFor(15)?.atOrBelow)
        assertEquals(10, BatteryWatch.tierFor(10)?.atOrBelow)
        assertEquals(5, BatteryWatch.tierFor(5)?.atOrBelow)
        assertEquals(2, BatteryWatch.tierFor(2)?.atOrBelow)
    }

    @Test
    fun `most severe armed tier wins`() {
        // 11 is under 15 but not under 10 → the 15% tier.
        assertEquals(15, BatteryWatch.tierFor(11)?.atOrBelow)
        // 0 is under all of them → the most severe.
        assertEquals(2, BatteryWatch.tierFor(0)?.atOrBelow)
    }

    @Test
    fun `low battery never shows Sleepy — that expression belongs to the idle timer`() {
        // If the battery used Sleepy too, a resting dock and a dying one would be
        // indistinguishable, and FaceController's 90s idle timer would fight it
        // for the same slot.
        assertTrue(BatteryWatch.tiers.none { it.expression == FaceExpression.Sleepy })
    }

    @Test
    fun `severity escalates monotonically as charge falls`() {
        val drains = listOf(15, 10, 5, 2).map { BatteryWatch.drainFor(it, charging = false) }
        assertEquals(drains.sortedDescending(), drains)
        assertEquals(1f, BatteryWatch.drainFor(50, charging = false))
        // Plugged in → the face is never drained, whatever the level.
        assertEquals(1f, BatteryWatch.drainFor(3, charging = true))
    }

    // ── the speaking latch ──────────────────────────────────────────

    @Test
    fun `speaks once on first crossing`() {
        val d = BatteryWatch.decide(level = 14, charging = false, lastSpokenTier = null)
        assertEquals(15, d.speak?.atOrBelow)
        assertEquals(15, d.newLastSpokenTier)
    }

    @Test
    fun `does not repeat the same tier on every delivery`() {
        // The sticky broadcast re-fires constantly; 14 → 13 → 12 are all the 15%
        // tier and must produce exactly ONE spoken line between them.
        var latch: Int? = null
        val spoken = mutableListOf<Int>()
        for (level in listOf(14, 13, 12, 11)) {
            val d = BatteryWatch.decide(level, charging = false, lastSpokenTier = latch)
            latch = d.newLastSpokenTier
            d.speak?.let { spoken.add(it.atOrBelow) }
        }
        assertEquals(listOf(15), spoken)
    }

    @Test
    fun `a skipped level still fires the tier it jumped past`() {
        // Real deliveries drop 2+ points at once. Going 12 → 4 must not silently
        // skip BOTH the 10% and 5% warnings — it speaks the most severe armed.
        var latch: Int? = 15 // 15% already announced
        val d = BatteryWatch.decide(level = 4, charging = false, lastSpokenTier = latch)
        assertEquals(5, d.speak?.atOrBelow)
        assertEquals(5, d.newLastSpokenTier)
    }

    @Test
    fun `a bounce back up never re-fires an already spoken tier`() {
        // 12 → 13 → 12 as load varies. The 15% line was already said.
        var latch: Int? = null
        val spoken = mutableListOf<Int>()
        for (level in listOf(12, 13, 12, 13, 12)) {
            val d = BatteryWatch.decide(level, charging = false, lastSpokenTier = latch)
            latch = d.newLastSpokenTier
            d.speak?.let { spoken.add(it.atOrBelow) }
        }
        assertEquals(listOf(15), spoken)
    }

    @Test
    fun `full ladder speaks each tier exactly once on the way down`() {
        var latch: Int? = null
        val spoken = mutableListOf<Int>()
        for (level in 20 downTo 0) {
            val d = BatteryWatch.decide(level, charging = false, lastSpokenTier = latch)
            latch = d.newLastSpokenTier
            d.speak?.let { spoken.add(it.atOrBelow) }
        }
        assertEquals(listOf(15, 10, 5, 2), spoken)
    }

    // ── charging ────────────────────────────────────────────────────

    @Test
    fun `charging is silent and resets the latch`() {
        val d = BatteryWatch.decide(level = 3, charging = true, lastSpokenTier = 5)
        assertNull("plugging in is the fix — nagging after it is noise", d.speak)
        assertNull("the reset re-arms the ladder for the next discharge", d.newLastSpokenTier)
    }

    @Test
    fun `after a charge the ladder re-arms for the next discharge`() {
        var latch: Int? = null
        // Discharge to 4% — speaks 15, 10, 5.
        for (level in listOf(14, 9, 4)) {
            latch = BatteryWatch.decide(level, charging = false, latch).newLastSpokenTier
        }
        assertEquals(5, latch)
        // Plug in, charge up.
        latch = BatteryWatch.decide(60, charging = true, latch).newLastSpokenTier
        assertNull(latch)
        // Unplug, fall again — the 15% line must come back.
        val again = BatteryWatch.decide(14, charging = false, latch)
        assertEquals(15, again.speak?.atOrBelow)
    }

    // ── parsing the raw broadcast ───────────────────────────────────

    @Test
    fun `null intent yields no reading`() {
        assertNull(BatteryWatch.read(null))
    }

    // ── the lines themselves ────────────────────────────────────────

    @Test
    fun `every tier has a distinct non-empty line`() {
        val lines = BatteryWatch.tiers.map { it.line }
        assertEquals(lines.size, lines.toSet().size)
        assertTrue(lines.all { it.isNotBlank() })
        // The bottom tier must actually convey severity, per the ask.
        assertNotNull(BatteryWatch.tierFor(2))
        assertTrue(BatteryWatch.tierFor(2)!!.line.contains("shut down", ignoreCase = true))
    }
}
