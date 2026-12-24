package com.mossconcertante.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * N3: injected-clock behavioural tests for the WebSocket reconnect backoff state.
 *
 * Regression: opening a socket immediately cleared the failure counter and a health recycle
 * never raised it, so a socket that attached and died again ~150 ms later reconnected every
 * ~150 ms forever (battery drain + gateway load), while a connection that failed shortly after
 * a successful attach restarted the normal backoff at 1 s every time.
 */
class ReconnectRetryPolicyTest {

    private class FakeClock(var now: Long = 100_000L) {
        fun advance(ms: Long) {
            now += ms
        }
    }

    private fun policy(clock: FakeClock): ReconnectRetryPolicy = ReconnectRetryPolicy(
        clock = { clock.now },
        stableOnlineMs = 5_000L,
        maxFastRecycles = 3,
        fastRecycleDelayMs = 150L,
        delayForAttempt = { attempt -> 1_000L shl (attempt - 1).coerceIn(0, 10) },
    )

    @Test
    fun fastRecyclesKeepTheShortDelayOnlyWithinTheCapAndThenEscalateToNormalBackoff() {
        val clock = FakeClock()
        val p = policy(clock)
        // A connection that attaches and is health-recycled 150 ms later, repeatedly.
        repeat(3) { i ->
            p.onOpened()
            clock.advance(150)
            val plan = p.onDisconnected(fastRecycle = true)
            assertTrue("cycle $i stays fast within the cap", plan.fastRecycle)
            assertEquals(150L, plan.delayMs)
            assertEquals("failure counter untouched by a fast recycle within the cap", 0, p.attempts)
            assertEquals(i + 1, p.fastRecycles)
            assertEquals("fast recycle keeps scheduleKey tied to the failure counter", 0, plan.scheduleKey)
            assertEquals("displayed attempt stays on the next normal attempt", 1, plan.attemptNumber)
        }
        // 4th health recycle: the cap is exhausted -> escalate to normal exponential backoff.
        p.onOpened()
        clock.advance(150)
        val escalated = p.onDisconnected(fastRecycle = true)
        assertFalse(escalated.fastRecycle)
        assertEquals(1_000L, escalated.delayMs)
        assertEquals(1, p.attempts)
        assertEquals(1, escalated.attemptNumber)
        assertEquals(1, escalated.scheduleKey)

        // Further short-lived connections never reset attempts on open: the backoff keeps growing.
        p.onOpened()
        clock.advance(150)
        val second = p.onDisconnected(fastRecycle = true)
        assertFalse(second.fastRecycle)
        assertEquals(2_000L, second.delayMs)
        assertEquals(2, p.attempts)
        assertEquals(2, second.scheduleKey)
        p.onOpened()
        clock.advance(400)
        val third = p.onDisconnected(fastRecycle = false)
        assertEquals(4_000L, third.delayMs)
        assertEquals(3, p.attempts)
    }

    @Test
    fun openingAloneNeverClearsTheFailureCounterOnlyStableOnlineTimeDoes() {
        val clock = FakeClock()
        val p = policy(clock)
        // Handshake failure before any open: attempt 1 -> 1 s.
        val failedHandshake = p.onDisconnected(fastRecycle = false)
        assertEquals(1_000L, failedHandshake.delayMs)
        assertEquals(1, p.attempts)

        // Open, then die after 4999 ms (just short of stable): the counter is retained -> 2 s.
        p.onOpened()
        clock.advance(4_999)
        val stillShort = p.onDisconnected(fastRecycle = false)
        assertEquals(2_000L, stillShort.delayMs)
        assertEquals(2, p.attempts)

        // Open, stay online >= 5000 ms: stable -> the failure history is cleared and this new
        // failure counts as attempt 1 again (1 s, not 4 s).
        p.onOpened()
        clock.advance(5_000)
        val afterStable = p.onDisconnected(fastRecycle = false)
        assertEquals(1_000L, afterStable.delayMs)
        assertEquals(1, p.attempts)
    }

    @Test
    fun stableHeartbeatTickClearsAttemptsAndFastRecycleStreak() {
        val clock = FakeClock()
        val p = policy(clock)
        repeat(2) {
            p.onOpened()
            clock.advance(150)
            p.onDisconnected(fastRecycle = true)
        }
        assertEquals(2, p.fastRecycles)
        p.onOpened()
        clock.advance(2_000)
        assertFalse("2 s online is not yet stable", p.onStableTick())
        assertEquals(2, p.fastRecycles)
        clock.advance(3_000) // total 5 s since open
        assertTrue("5 s online is stable", p.onStableTick())
        assertEquals(0, p.attempts)
        assertEquals(0, p.fastRecycles)
        // After the reset the health-recycle allowance is fresh again.
        clock.advance(150)
        val plan = p.onDisconnected(fastRecycle = true)
        assertTrue(plan.fastRecycle)
        assertEquals(150L, plan.delayMs)
        assertEquals(1, p.fastRecycles)
    }

    @Test
    fun resetForgetsAllHistoryForTerminalFailureOrNewSocket() {
        val clock = FakeClock()
        val p = policy(clock)
        p.onDisconnected(fastRecycle = false)
        p.onOpened()
        clock.advance(100)
        p.onDisconnected(fastRecycle = true)
        assertEquals(1, p.attempts)
        assertEquals(1, p.fastRecycles)
        p.reset()
        assertEquals(0, p.attempts)
        assertEquals(0, p.fastRecycles)
        val plan = p.onDisconnected(fastRecycle = false)
        assertEquals(1_000L, plan.delayMs)
        assertEquals(1, p.attempts)
    }

    @Test
    fun defaultsMatchTheAgreedThresholds() {
        assertEquals(5_000L, ReconnectRetryPolicy.DEFAULT_STABLE_ONLINE_MS)
        assertEquals(3, ReconnectRetryPolicy.DEFAULT_MAX_FAST_RECYCLES)
        assertEquals(150L, ReconnectRetryPolicy.DEFAULT_FAST_RECYCLE_DELAY_MS)
    }
}
