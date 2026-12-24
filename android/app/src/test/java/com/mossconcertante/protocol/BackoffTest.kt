package com.mossconcertante.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

class BackoffTest {
    @Test
    fun baseScheduleIsOneTwoFourEightThenCappedAtThirtySeconds() {
        assertEquals(
            listOf(1000L, 2000L, 4000L, 8000L, 16000L, 30000L, 30000L, 30000L, 30000L),
            (1..9).map { Backoff.baseDelayMs(it) },
        )
        // attempt 0 is treated as the first attempt (defensive clamp).
        assertEquals(1000L, Backoff.baseDelayMs(0))
        assertEquals(30_000L, Backoff.MAX_MS)
    }

    @Test
    fun jitterStaysWithinBoundsAndNeverExceedsThirtySeconds() {
        val random = Random(1234)
        for (attempt in 1..12) {
            val base = Backoff.baseDelayMs(attempt)
            repeat(50) {
                val delay = Backoff.delayMs(attempt, random)
                assertTrue("delay $delay < base $base for attempt $attempt", delay >= base)
                assertTrue("delay $delay > max", delay <= Backoff.MAX_MS)
                if (base == Backoff.MAX_MS) assertEquals(Backoff.MAX_MS, delay)
                else assertTrue("delay $delay > 1.2*base", delay <= base + base / 5 + 1)
            }
        }
    }
}
