package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure audio-focus policy tests: permanent AUDIOFOCUS_LOSS abandons focus and playback
 * until an explicit user resume re-requests focus; transient/can-duck losses pause and
 * recover on GAIN without losing the ledger.
 */
class AudioFocusStateMachineTest {

    private fun granted(): AudioFocusStateMachine =
        AudioFocusStateMachine().also {
            val t = it.onEvent(AudioFocusEvent.REQUEST_GRANTED)
            assertEquals(AudioFocusState.ACTIVE, t.state)
            assertFalse(t.resumePlayback)
        }

    @Test
    fun grantedFocusStartsActiveWithoutPlaybackSideEffects() {
        val m = AudioFocusStateMachine()
        assertEquals(AudioFocusState.NONE, m.state)
        val t = m.onEvent(AudioFocusEvent.REQUEST_GRANTED)
        assertEquals(AudioFocusState.ACTIVE, t.state)
        assertFalse(t.requestFocus)
        assertFalse(t.abandonFocus)
        assertFalse(t.pausePlayback)
        assertFalse(t.resumePlayback)
        assertFalse(t.abandonPlayback)
        assertEquals(null, t.notice)
        // A duplicate grant while active is a no-op.
        val again = m.onEvent(AudioFocusEvent.GAIN)
        assertEquals(AudioFocusState.ACTIVE, again.state)
        assertFalse(again.resumePlayback)
    }

    @Test
    fun transientLossPausesAndGainResumesWithoutAbandoningFocusOrPlayback() {
        for (loss in listOf(AudioFocusEvent.LOSS_TRANSIENT, AudioFocusEvent.LOSS_TRANSIENT_CAN_DUCK)) {
            val m = granted()
            val paused = m.onEvent(loss)
            assertEquals(AudioFocusState.PAUSED_TRANSIENT, paused.state)
            assertTrue(paused.pausePlayback)
            assertFalse(paused.abandonFocus)
            assertFalse(paused.abandonPlayback)
            assertFalse(paused.requestFocus)
            assertFalse(paused.resumePlayback)
            assertEquals(AudioFocusNotice.TRANSIENT_PAUSE, paused.notice)

            for (gain in listOf(AudioFocusEvent.GAIN, AudioFocusEvent.GAIN_TRANSIENT, AudioFocusEvent.GAIN_TRANSIENT_MAY_DUCK)) {
                val m2 = granted()
                m2.onEvent(loss)
                val resumed = m2.onEvent(gain)
                assertEquals(AudioFocusState.ACTIVE, resumed.state)
                assertTrue(resumed.resumePlayback)
                assertFalse(resumed.pausePlayback)
                assertFalse(resumed.abandonFocus)
                assertFalse(resumed.abandonPlayback)
                assertFalse(resumed.requestFocus)
            }
        }
    }

    @Test
    fun repeatedTransientLossStaysPausedUntilGain() {
        val m = granted()
        m.onEvent(AudioFocusEvent.LOSS_TRANSIENT)
        val again = m.onEvent(AudioFocusEvent.LOSS_TRANSIENT_CAN_DUCK)
        assertEquals(AudioFocusState.PAUSED_TRANSIENT, again.state)
        assertTrue(again.pausePlayback)
        assertFalse(again.abandonPlayback)
        assertFalse(again.abandonFocus)
        val resumed = m.onEvent(AudioFocusEvent.GAIN_TRANSIENT_MAY_DUCK)
        assertEquals(AudioFocusState.ACTIVE, resumed.state)
        assertTrue(resumed.resumePlayback)
    }

    @Test
    fun permanentLossAbandonsFocusAndPlaybackAndNotifiesUser() {
        val m = granted()
        val t = m.onEvent(AudioFocusEvent.LOSS_PERMANENT)
        assertEquals(AudioFocusState.LOST_PERMANENT, t.state)
        assertTrue(t.abandonFocus)
        assertTrue(t.pausePlayback)
        assertTrue(t.abandonPlayback)
        assertFalse(t.requestFocus)
        assertFalse(t.resumePlayback)
        assertEquals(AudioFocusNotice.PERMANENT_LOSS, t.notice)
        // Duplicate permanent loss does not re-run abandonment/notification.
        val dup = m.onEvent(AudioFocusEvent.LOSS_PERMANENT)
        assertEquals(AudioFocusState.LOST_PERMANENT, dup.state)
        assertFalse(dup.abandonFocus)
        assertFalse(dup.abandonPlayback)
        assertFalse(dup.pausePlayback)
        assertEquals(null, dup.notice)
    }

    @Test
    fun lateGainAfterPermanentLossNeverAutoResumes() {
        for (gain in listOf(AudioFocusEvent.GAIN, AudioFocusEvent.GAIN_TRANSIENT, AudioFocusEvent.GAIN_TRANSIENT_MAY_DUCK)) {
            val m = granted()
            m.onEvent(AudioFocusEvent.LOSS_PERMANENT)
            val t = m.onEvent(gain)
            assertEquals("$gain must not resume an abandoned focus", AudioFocusState.LOST_PERMANENT, t.state)
            assertFalse(t.resumePlayback)
            assertFalse(t.requestFocus)
            assertFalse(t.pausePlayback)
        }
        // A transient loss after permanent loss also cannot downgrade the state.
        val m = granted()
        m.onEvent(AudioFocusEvent.LOSS_PERMANENT)
        val t = m.onEvent(AudioFocusEvent.LOSS_TRANSIENT_CAN_DUCK)
        assertEquals(AudioFocusState.LOST_PERMANENT, t.state)
        assertFalse(t.resumePlayback)
        assertFalse(t.abandonFocus)
    }

    @Test
    fun userResumeRequestsFocusAndOnlyGrantResumesPlayback() {
        val m = granted()
        m.onEvent(AudioFocusEvent.LOSS_PERMANENT)
        val resume = m.onEvent(AudioFocusEvent.USER_RESUME)
        assertEquals(AudioFocusState.LOST_PERMANENT, resume.state)
        assertTrue(resume.requestFocus)
        assertFalse(resume.resumePlayback)
        assertFalse(resume.abandonFocus)
        assertFalse(resume.pausePlayback)
        assertFalse(resume.abandonPlayback)

        val grantedAgain = m.onEvent(AudioFocusEvent.REQUEST_GRANTED)
        assertEquals(AudioFocusState.ACTIVE, grantedAgain.state)
        assertTrue(grantedAgain.resumePlayback)
        assertFalse(grantedAgain.requestFocus)
        assertFalse(grantedAgain.abandonFocus)
        assertEquals(null, grantedAgain.notice)
        // Once active again, a plain GAIN is a no-op (no repeated resume).
        val idleGain = m.onEvent(AudioFocusEvent.GAIN)
        assertEquals(AudioFocusState.ACTIVE, idleGain.state)
        assertFalse(idleGain.resumePlayback)
    }

    @Test
    fun failedResumeRequestStaysLostAndAllowsAnotherUserResume() {
        val m = granted()
        m.onEvent(AudioFocusEvent.LOSS_PERMANENT)
        m.onEvent(AudioFocusEvent.USER_RESUME)
        val denied = m.onEvent(AudioFocusEvent.REQUEST_FAILED)
        assertEquals(AudioFocusState.LOST_PERMANENT, denied.state)
        assertTrue(denied.pausePlayback)
        // Already LOST_PERMANENT: a failed (re)request is a retry failure and must NOT
        // abandon playback / clear audio queued in the meantime.
        assertFalse(denied.abandonPlayback)
        assertFalse(denied.abandonFocus)
        assertFalse(denied.resumePlayback)
        assertEquals(AudioFocusNotice.REQUEST_FAILED, denied.notice)

        val retry = m.onEvent(AudioFocusEvent.USER_RESUME)
        assertTrue(retry.requestFocus)
        assertFalse(retry.resumePlayback)
        val ok = m.onEvent(AudioFocusEvent.REQUEST_GRANTED)
        assertEquals(AudioFocusState.ACTIVE, ok.state)
        assertTrue(ok.resumePlayback)
    }

    @Test
    fun requestFailureAbandonsPlaybackOnlyOnFirstFailureFromANonLostState() {
        // Initial failure from NONE: abandons once (nothing is owned yet).
        val m0 = AudioFocusStateMachine()
        val first = m0.onEvent(AudioFocusEvent.REQUEST_FAILED)
        assertEquals(AudioFocusState.LOST_PERMANENT, first.state)
        assertTrue(first.abandonPlayback)
        assertTrue(first.pausePlayback)
        assertEquals(AudioFocusNotice.REQUEST_FAILED, first.notice)
        // Every automatic retry tick failing afterwards only refreshes pause/notice/counters.
        for (i in 1..4) {
            val retry = m0.onEvent(AudioFocusEvent.REQUEST_FAILED)
            assertEquals(AudioFocusState.LOST_PERMANENT, retry.state)
            assertFalse("retry #$i must keep queued audio", retry.abandonPlayback)
            assertTrue(retry.pausePlayback)
            assertFalse(retry.abandonFocus)
            assertEquals(AudioFocusNotice.REQUEST_FAILED, retry.notice)
        }

        // Same from ACTIVE: the first failure abandons, later retry failures do not.
        val m = granted()
        m.onEvent(AudioFocusEvent.USER_RESUME)
        val failedFromActive = m.onEvent(AudioFocusEvent.REQUEST_FAILED)
        // prev is ACTIVE (USER_RESUME while ACTIVE is a no-op) -> this is the first failure.
        assertTrue(failedFromActive.abandonPlayback)
        val retryFailed = m.onEvent(AudioFocusEvent.REQUEST_FAILED)
        assertFalse(retryFailed.abandonPlayback)
        assertTrue(retryFailed.pausePlayback)

        // A DELAYED retry result keeps the queue; a later failure while still
        // PAUSED_TRANSIENT is NOT a retry-from-LOST_PERMANENT, so it may abandon once.
        val m2 = AudioFocusStateMachine()
        m2.onEvent(AudioFocusEvent.REQUEST_FAILED)
        val delayed = m2.onEvent(AudioFocusEvent.REQUEST_DELAYED)
        assertFalse(delayed.abandonPlayback)
        assertTrue(delayed.pausePlayback)
        assertEquals(AudioFocusState.PAUSED_TRANSIENT, delayed.state)
    }

    @Test
    fun transientPauseEscalatedToPermanentLossIsHandledAsPermanent() {
        val m = granted()
        m.onEvent(AudioFocusEvent.LOSS_TRANSIENT)
        val t = m.onEvent(AudioFocusEvent.LOSS_PERMANENT)
        assertEquals(AudioFocusState.LOST_PERMANENT, t.state)
        assertTrue(t.abandonFocus)
        assertTrue(t.abandonPlayback)
        assertTrue(t.pausePlayback)
        assertEquals(AudioFocusNotice.PERMANENT_LOSS, t.notice)
        // GAIN after the escalation must not auto-resume.
        assertEquals(AudioFocusState.LOST_PERMANENT, m.onEvent(AudioFocusEvent.GAIN).state)
        // User resume re-requests focus and succeeds.
        assertTrue(m.onEvent(AudioFocusEvent.USER_RESUME).requestFocus)
        assertTrue(m.onEvent(AudioFocusEvent.REQUEST_GRANTED).resumePlayback)
    }

    @Test
    fun initialRequestFailureWaitsForUserResumeWithoutAbandoningUnownedFocus() {
        val m = AudioFocusStateMachine()
        val t = m.onEvent(AudioFocusEvent.REQUEST_FAILED)
        assertEquals(AudioFocusState.LOST_PERMANENT, t.state)
        assertFalse(t.abandonFocus)
        assertTrue(t.abandonPlayback)
        assertTrue(t.pausePlayback)
        assertEquals(AudioFocusNotice.REQUEST_FAILED, t.notice)
        val resume = m.onEvent(AudioFocusEvent.USER_RESUME)
        assertTrue(resume.requestFocus)
        assertEquals(AudioFocusState.ACTIVE, m.onEvent(AudioFocusEvent.REQUEST_GRANTED).state)
    }

    @Test
    fun sessionEndAbandonsHeldFocusAndIgnoresLaterEvents() {
        val active = granted()
        val ended = active.onEvent(AudioFocusEvent.SESSION_END)
        assertEquals(AudioFocusState.RELEASED, ended.state)
        assertTrue(ended.abandonFocus)
        assertTrue(ended.pausePlayback)

        val paused = granted()
        paused.onEvent(AudioFocusEvent.LOSS_TRANSIENT)
        assertTrue(paused.onEvent(AudioFocusEvent.SESSION_END).abandonFocus)

        // Already lost: focus was already abandoned.
        val lost = granted()
        lost.onEvent(AudioFocusEvent.LOSS_PERMANENT)
        assertFalse(lost.onEvent(AudioFocusEvent.SESSION_END).abandonFocus)

        // Nothing is emitted after release, even for a late GAIN or USER_RESUME.
        val after = active.onEvent(AudioFocusEvent.GAIN)
        assertEquals(AudioFocusState.RELEASED, after.state)
        assertFalse(after.resumePlayback)
        assertFalse(after.requestFocus)
        assertFalse(active.onEvent(AudioFocusEvent.USER_RESUME).requestFocus)
    }

    @Test
    fun delayedRequestPausesPlaybackKeepsQueueAndGainAutoResumes() {
        val m = AudioFocusStateMachine()
        val delayed = m.onEvent(AudioFocusEvent.REQUEST_DELAYED)
        assertEquals(AudioFocusState.PAUSED_TRANSIENT, delayed.state)
        assertTrue("delayed focus must pause playback", delayed.pausePlayback)
        assertFalse("delayed focus must NOT abandon the queue/ledger", delayed.abandonPlayback)
        assertFalse("delayed focus is still pending, not abandoned", delayed.abandonFocus)
        assertFalse(delayed.requestFocus)
        assertFalse(delayed.resumePlayback)
        assertEquals(AudioFocusNotice.DELAYED, delayed.notice)

        // A duplicate delayed result while already waiting stays paused without notice churn.
        val again = m.onEvent(AudioFocusEvent.REQUEST_DELAYED)
        assertEquals(AudioFocusState.PAUSED_TRANSIENT, again.state)
        assertTrue(again.pausePlayback)
        assertFalse(again.abandonPlayback)
        assertFalse(again.abandonFocus)
        assertEquals(null, again.notice)

        for (gain in listOf(AudioFocusEvent.GAIN, AudioFocusEvent.GAIN_TRANSIENT, AudioFocusEvent.GAIN_TRANSIENT_MAY_DUCK)) {
            val m2 = AudioFocusStateMachine()
            m2.onEvent(AudioFocusEvent.REQUEST_DELAYED)
            val resumed = m2.onEvent(gain)
            assertEquals("$gain should resume a delayed focus request", AudioFocusState.ACTIVE, resumed.state)
            assertTrue(resumed.resumePlayback)
            assertFalse(resumed.pausePlayback)
            assertFalse(resumed.abandonPlayback)
            assertFalse(resumed.abandonFocus)
            assertEquals(null, resumed.notice)
        }
    }

    @Test
    fun delayedFocusAfterFailedRetryPausesSoftlyAndStillResumesOnGain() {
        val m = AudioFocusStateMachine()
        val failed = m.onEvent(AudioFocusEvent.REQUEST_FAILED)
        assertEquals(AudioFocusState.LOST_PERMANENT, failed.state)
        assertTrue(failed.abandonPlayback)

        // Automatic retry gets a DELAYED result: no further abandonment, keep queue, wait.
        val delayed = m.onEvent(AudioFocusEvent.REQUEST_DELAYED)
        assertEquals(AudioFocusState.PAUSED_TRANSIENT, delayed.state)
        assertTrue(delayed.pausePlayback)
        assertFalse(delayed.abandonPlayback)
        assertFalse(delayed.abandonFocus)
        assertEquals(AudioFocusNotice.DELAYED, delayed.notice)

        val gain = m.onEvent(AudioFocusEvent.GAIN)
        assertEquals(AudioFocusState.ACTIVE, gain.state)
        assertTrue(gain.resumePlayback)
        assertFalse(gain.pausePlayback)
    }

    @Test
    fun delayedRequestTwiceStillAutoResumesAndReleasedStateIgnoresIt() {
        val m = granted()
        val delayed = m.onEvent(AudioFocusEvent.REQUEST_DELAYED)
        assertEquals(AudioFocusState.PAUSED_TRANSIENT, delayed.state)
        assertTrue(delayed.pausePlayback)
        assertFalse(delayed.abandonPlayback)
        assertFalse(delayed.abandonFocus)
        assertEquals(AudioFocusNotice.DELAYED, delayed.notice)
        assertEquals(AudioFocusState.ACTIVE, m.onEvent(AudioFocusEvent.GAIN).state)

        val released = granted()
        released.onEvent(AudioFocusEvent.SESSION_END)
        val late = released.onEvent(AudioFocusEvent.REQUEST_DELAYED)
        assertEquals(AudioFocusState.RELEASED, late.state)
        assertFalse(late.pausePlayback)
        assertFalse(late.abandonPlayback)
        assertFalse(late.requestFocus)
        assertEquals(null, late.notice)
    }
}
