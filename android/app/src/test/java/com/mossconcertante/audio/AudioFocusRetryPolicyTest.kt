package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure bounded auto-retry bookkeeping for failed audio-focus requests: the first failure
 * schedules retry #1 after 1 s, up to 10 retries, then stops until a grant or an explicit
 * user/foreground resume starts a fresh budget.
 */
class AudioFocusRetryPolicyTest {

    @Test
    fun defaultPolicySchedulesTenRetriesOneSecondApartThenExhausts() {
        val policy = AudioFocusRetryPolicy()
        assertEquals(10, policy.maxRetries)
        assertEquals(1_000L, policy.delayMs)
        assertEquals(0, policy.retries)

        for (n in 1..10) {
            val decision = policy.onRequestFailed()
            assertTrue("retry $n should be scheduled, got $decision", decision is AudioFocusRetryDecision.Retry)
            decision as AudioFocusRetryDecision.Retry
            assertEquals(n, decision.retryNumber)
            assertEquals(1_000L, decision.delayMs)
            assertEquals(n, policy.retries)
        }
        val exhausted = policy.onRequestFailed()
        assertTrue(exhausted is AudioFocusRetryDecision.Exhausted)
        assertEquals(10, (exhausted as AudioFocusRetryDecision.Exhausted).retries)
        // Remains exhausted until a grant/reset.
        assertTrue(policy.onRequestFailed() is AudioFocusRetryDecision.Exhausted)
        assertEquals(10, policy.retries)
    }

    @Test
    fun grantClearsTheRetryBudgetAndCount() {
        val policy = AudioFocusRetryPolicy(maxRetries = 3, delayMs = 250L)
        policy.onRequestFailed()
        policy.onRequestFailed()
        assertEquals(2, policy.retries)

        policy.onGranted()
        assertEquals(0, policy.retries)
        val retry = policy.onRequestFailed()
        assertEquals(AudioFocusRetryDecision.Retry(1, 250L), retry)
    }

    @Test
    fun userOrForegroundResumeStartsAFreshBudgetAfterExhaustion() {
        val policy = AudioFocusRetryPolicy(maxRetries = 2, delayMs = 500L)
        assertEquals(AudioFocusRetryDecision.Retry(1, 500L), policy.onRequestFailed())
        assertEquals(AudioFocusRetryDecision.Retry(2, 500L), policy.onRequestFailed())
        assertEquals(AudioFocusRetryDecision.Exhausted(2), policy.onRequestFailed())

        policy.onUserResume()
        assertEquals(0, policy.retries)
        assertEquals(AudioFocusRetryDecision.Retry(1, 500L), policy.onRequestFailed())
    }

    @Test
    fun zeroRetriesExhaustsImmediatelyAndResetClearsEverything() {
        val none = AudioFocusRetryPolicy(maxRetries = 0, delayMs = 100L)
        assertEquals(AudioFocusRetryDecision.Exhausted(0), none.onRequestFailed())
        assertEquals(0, none.retries)

        val policy = AudioFocusRetryPolicy(maxRetries = 4, delayMs = 100L)
        policy.onRequestFailed()
        policy.reset()
        assertEquals(0, policy.retries)
        assertEquals(AudioFocusRetryDecision.Retry(1, 100L), policy.onRequestFailed())
    }
}
