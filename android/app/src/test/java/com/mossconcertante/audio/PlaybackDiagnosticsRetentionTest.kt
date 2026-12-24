package com.mossconcertante.audio

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

/**
 * End-of-call diagnostic retention: teardown restores MODE_NORMAL and releases the real
 * playback track before the final snapshot, so the last REAL output route sample and the last
 * in-call AudioManager mode must be kept instead of falling back to -1 / 0.
 */
class PlaybackDiagnosticsRetentionTest {

    private class FakeSource(@Volatile var device: RouteDeviceRef?) : PlaybackOutputSource {
        @Volatile
        var fail: Boolean = false

        override fun routedOutput(): RouteDeviceRef? {
            if (fail) throw IllegalStateException("routedDevice unavailable")
            return device
        }
    }

    @Before
    fun setUp() {
        PlaybackOutputRoute.resetForTest()
    }

    @After
    fun tearDown() {
        PlaybackOutputRoute.resetForTest()
    }

    @Test
    fun lastRealOutputSampleIsRetainedAfterTheTrackIsReleased() {
        assertNull("never sampled -> unknown", PlaybackOutputRoute.lastKnown())
        val source = FakeSource(RouteDeviceRef(id = 977, type = MicDeviceTypes.BLUETOOTH_SCO))
        PlaybackOutputRoute.attach(source)

        val live = PlaybackOutputRoute.sample()
        assertEquals(RouteDeviceRef(id = 977, type = MicDeviceTypes.BLUETOOTH_SCO), live)
        assertEquals(live, PlaybackOutputRoute.lastKnown())

        // Track released at teardown: the LIVE sample is null (never a stale/probe route), but
        // the last real sample of this call stays available for diagnostics.
        PlaybackOutputRoute.detach(source)
        assertNull("live sample must stay live-only", PlaybackOutputRoute.sample())
        assertEquals(
            "retained last real sample survives release",
            RouteDeviceRef(id = 977, type = MicDeviceTypes.BLUETOOTH_SCO),
            PlaybackOutputRoute.lastKnown(),
        )

        // A later read failure must not erase the last successful real sample.
        val failing = FakeSource(null)
        failing.fail = true
        PlaybackOutputRoute.attach(failing)
        assertNull(PlaybackOutputRoute.sample())
        assertEquals(977, PlaybackOutputRoute.lastKnown()?.id)

        // A new call resets the retained value (never sampled -> -1 on the wire).
        PlaybackOutputRoute.resetRetainedForNewCall()
        assertNull(PlaybackOutputRoute.lastKnown())
    }

    @Test
    fun aNewRealSampleUpdatesTheRetainedOutputAndSampleAndRetainWorksOnAReleasedSink() {
        val old = FakeSource(RouteDeviceRef(id = 37, type = MicDeviceTypes.BUILTIN_EARPIECE))
        PlaybackOutputRoute.attach(old)
        PlaybackOutputRoute.sample()
        assertEquals(MicDeviceTypes.BUILTIN_EARPIECE, PlaybackOutputRoute.lastKnown()?.type)

        val newer = FakeSource(RouteDeviceRef(id = 977, type = MicDeviceTypes.BLUETOOTH_SCO))
        PlaybackOutputRoute.attach(newer)
        PlaybackOutputRoute.sample()
        assertEquals(MicDeviceTypes.BLUETOOTH_SCO, PlaybackOutputRoute.lastKnown()?.type)
        assertEquals(977, PlaybackOutputRoute.lastKnown()?.id)

        // sampleAndRetain can sample a track just before it is released even if it is no
        // longer the registered active source.
        val justReleased = FakeSource(RouteDeviceRef(id = 55, type = MicDeviceTypes.BLUETOOTH_A2DP))
        assertEquals(
            RouteDeviceRef(id = 55, type = MicDeviceTypes.BLUETOOTH_A2DP),
            PlaybackOutputRoute.sampleAndRetain(justReleased),
        )
        assertEquals(55, PlaybackOutputRoute.lastKnown()?.id)
        // null source / null result never erase the last real sample.
        assertNull(PlaybackOutputRoute.sampleAndRetain(null))
        assertNull(PlaybackOutputRoute.sampleAndRetain(FakeSource(null)))
        assertEquals(55, PlaybackOutputRoute.lastKnown()?.id)
        // resetForTest also clears the retained value (test isolation).
        PlaybackOutputRoute.resetForTest()
        assertNull(PlaybackOutputRoute.lastKnown())
    }

    @Test
    fun inCallAudioModeIsRetainedAfterTeardownRestoresNormalMode() {
        val d = RetainedAudioModeDiagnostic()
        // Fresh call still in MODE_NORMAL: fresh value, not "retained".
        val normal = d.observe(CallAudioPathPolicy.MODE_NORMAL)
        assertEquals(CallAudioPathPolicy.MODE_NORMAL, normal.audioMode)
        assertEquals(false, normal.retained)

        val inCall = d.observe(CallAudioPathPolicy.MODE_IN_COMMUNICATION)
        assertEquals(CallAudioPathPolicy.MODE_IN_COMMUNICATION, inCall.audioMode)
        assertEquals(false, inCall.retained)

        // Teardown restores MODE_NORMAL before the final snapshot: keep MODE_IN_COMMUNICATION.
        val afterTeardown = d.observe(CallAudioPathPolicy.MODE_NORMAL)
        assertEquals(CallAudioPathPolicy.MODE_IN_COMMUNICATION, afterTeardown.audioMode)
        assertEquals(true, afterTeardown.retained)

        // A read failure after the in-call mode was seen also keeps it (retained flag set).
        val afterFailure = d.observe(-1)
        assertEquals(CallAudioPathPolicy.MODE_IN_COMMUNICATION, afterFailure.audioMode)
        assertEquals(true, afterFailure.retained)

        // A fresh call that never saw a non-normal mode or a successful read stays unknown.
        val fresh = RetainedAudioModeDiagnostic()
        assertEquals(-1, fresh.observe(-1).audioMode)
        assertEquals(false, fresh.observe(-1).retained)
    }
}
