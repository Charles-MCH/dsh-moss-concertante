package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * H-2: a playback usage change must never disturb playback through the audio-focus path.
 * A held grant (granted or delayed) is kept; only an unheld cached request is dropped for
 * the next natural request. Neither action abandons focus or re-requests it, so no
 * REQUEST_FAILED / REQUEST_DELAYED transition can clear the queue or abandon open runs.
 */
class AudioFocusUsagePolicyTest {

    @Test
    fun heldFocusIsKeptAcrossAUsageChange() {
        assertEquals(
            AudioFocusUsageChangeAction.KEEP_HELD_REQUEST,
            AudioFocusUsagePolicy.actionForUsageChange(
                hasCachedRequest = true,
                cachedUsage = CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
                desiredUsage = CallAudioPathPolicy.USAGE_MEDIA,
                focusHeld = true,
            ),
        )
        assertEquals(
            AudioFocusUsageChangeAction.KEEP_HELD_REQUEST,
            AudioFocusUsagePolicy.actionForUsageChange(
                hasCachedRequest = true,
                cachedUsage = CallAudioPathPolicy.USAGE_MEDIA,
                desiredUsage = CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
                focusHeld = true,
            ),
        )
    }

    @Test
    fun unheldCachedRequestIsDroppedWithoutAbandoningFocus() {
        assertEquals(
            AudioFocusUsageChangeAction.DROP_UNHELD_CACHED_REQUEST,
            AudioFocusUsagePolicy.actionForUsageChange(
                hasCachedRequest = true,
                cachedUsage = CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
                desiredUsage = CallAudioPathPolicy.USAGE_MEDIA,
                focusHeld = false,
            ),
        )
    }

    @Test
    fun noChangeOrNoCachedRequestDoesNothing() {
        assertNull(
            AudioFocusUsagePolicy.actionForUsageChange(
                hasCachedRequest = true,
                cachedUsage = CallAudioPathPolicy.USAGE_MEDIA,
                desiredUsage = CallAudioPathPolicy.USAGE_MEDIA,
                focusHeld = true,
            ),
        )
        assertNull(
            AudioFocusUsagePolicy.actionForUsageChange(
                hasCachedRequest = false,
                cachedUsage = -1,
                desiredUsage = CallAudioPathPolicy.USAGE_MEDIA,
                focusHeld = false,
            ),
        )
        assertNull(
            AudioFocusUsagePolicy.actionForUsageChange(
                hasCachedRequest = false,
                cachedUsage = -1,
                desiredUsage = CallAudioPathPolicy.USAGE_MEDIA,
                focusHeld = true,
            ),
        )
    }

    @Test
    fun usageChangeNeverProducesADestructiveFocusTransition() {
        // Simulate the state machine used by CallSession: a usage change does not feed any
        // event, so an ACTIVE (or PAUSED_TRANSIENT delayed) session keeps its state and the
        // current playback/queue untouched.
        val active = AudioFocusStateMachine()
        active.onEvent(AudioFocusEvent.REQUEST_GRANTED)
        val action = AudioFocusUsagePolicy.actionForUsageChange(
            hasCachedRequest = true,
            cachedUsage = CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            desiredUsage = CallAudioPathPolicy.USAGE_MEDIA,
            focusHeld = true,
        )
        assertEquals(AudioFocusUsageChangeAction.KEEP_HELD_REQUEST, action)
        // KEEP_HELD_REQUEST maps to no event at all; the machine stays ACTIVE.
        assertEquals(AudioFocusState.ACTIVE, active.state)

        val delayed = AudioFocusStateMachine()
        delayed.onEvent(AudioFocusEvent.REQUEST_DELAYED)
        assertEquals(AudioFocusState.PAUSED_TRANSIENT, delayed.state)
        val delayedAction = AudioFocusUsagePolicy.actionForUsageChange(
            hasCachedRequest = true,
            cachedUsage = CallAudioPathPolicy.USAGE_MEDIA,
            desiredUsage = CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            focusHeld = true,
        )
        assertEquals(AudioFocusUsageChangeAction.KEEP_HELD_REQUEST, delayedAction)
        assertEquals("delayed request keeps waiting for its GAIN", AudioFocusState.PAUSED_TRANSIENT, delayed.state)
        // The real GAIN still resumes exactly as before.
        val resumed = delayed.onEvent(AudioFocusEvent.GAIN)
        assertEquals(AudioFocusState.ACTIVE, resumed.state)
        assertEquals(true, resumed.resumePlayback)
        assertEquals(false, resumed.abandonPlayback)
    }
}
