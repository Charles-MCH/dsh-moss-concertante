package com.mossconcertante.audio

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * fix-sco-first-drop B: the output-route diagnostics sample ONLY the REAL playback track
 * (registered by AndroidPcmSink / PlaybackEngine), never a separate probe track. When no real
 * playback track exists at the sampling moment the fields are -1 (unknown).
 *
 * [AndroidRouteAudioPort] with a null AudioManager is the production port with every
 * AudioManager call safely disabled; only the real-track registry is exercised.
 */
class PlaybackOutputRouteDiagnosticsTest {

    private class FakePlaybackSource(
        @Volatile var device: RouteDeviceRef?,
    ) : PlaybackOutputSource {
        @Volatile
        var failing: Boolean = false

        override fun routedOutput(): RouteDeviceRef? {
            if (failing) throw IllegalStateException("routedDevice unavailable")
            return device
        }
    }

    private class NoopScheduler : MicRouteScheduler {
        private var next = 1L
        override fun postDelayed(delayMs: Long, task: () -> Unit): Long = next++
        override fun cancel(token: Long) {}
    }

    private class MemoryStorage : MicSelectionStorage {
        var raw: String? = MicSelectionCodec.AUTO
        override fun readMicSelection(): String? = raw
        override fun writeMicSelection(value: String): Boolean {
            raw = value
            return true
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
    fun noRealPlaybackTrackWritesMinusOneForTypeAndId() {
        val port = AndroidRouteAudioPort(null)
        val sample = port.measure()
        assertEquals("no real playback track -> type unknown", -1, sample.outputRoutedType)
        assertEquals("no real playback track -> id unknown", -1, sample.outputRoutedId)
        assertEquals(-1, port.outputRoutedType)
        assertEquals(-1, port.outputRoutedId)
        assertNull(PlaybackOutputRoute.sample())
    }

    @Test
    fun existingRealPlaybackTrackWritesItsRoutedDeviceTypeAndId() {
        val source = FakePlaybackSource(RouteDeviceRef(id = 977, type = MicDeviceTypes.BLUETOOTH_A2DP))
        PlaybackOutputRoute.attach(source)
        val port = AndroidRouteAudioPort(null)

        val sample = port.measure()
        assertEquals("getRoutedDevice() of the real track, not a probe value", MicDeviceTypes.BLUETOOTH_A2DP, sample.outputRoutedType)
        assertEquals("getRoutedDevice() id of the real track", 977, sample.outputRoutedId)
        assertEquals(MicDeviceTypes.BLUETOOTH_A2DP, port.outputRoutedType)
        assertEquals(977, port.outputRoutedId)

        // Route changes on the SAME real track are reflected on the next sample.
        source.device = RouteDeviceRef(id = 37, type = MicDeviceTypes.BUILTIN_EARPIECE)
        val after = port.measure()
        assertEquals(MicDeviceTypes.BUILTIN_EARPIECE, after.outputRoutedType)
        assertEquals(37, after.outputRoutedId)

        // A released real track leaves no source -> unknown (-1), never the old/probe value.
        PlaybackOutputRoute.detach(source)
        val gone = port.measure()
        assertEquals(-1, gone.outputRoutedType)
        assertEquals(-1, gone.outputRoutedId)
    }

    @Test
    fun onlyTheActiveRealPlaybackTrackCounts_andReadFailureIsUnknown() {
        val older = FakePlaybackSource(RouteDeviceRef(id = 101, type = MicDeviceTypes.BUILTIN_SPEAKER))
        val newer = FakePlaybackSource(RouteDeviceRef(id = 977, type = MicDeviceTypes.BLUETOOTH_SCO))
        PlaybackOutputRoute.attach(older)
        PlaybackOutputRoute.attach(newer)
        assertEquals(RouteDeviceRef(id = 977, type = MicDeviceTypes.BLUETOOTH_SCO), PlaybackOutputRoute.sample())

        // Releasing the older track must not clear the newer active one.
        PlaybackOutputRoute.detach(older)
        assertEquals(977, PlaybackOutputRoute.sample()?.id)

        newer.failing = true
        assertNull("read failure -> unknown, not a stale/probe value", PlaybackOutputRoute.sample())
        val port = AndroidRouteAudioPort(null)
        assertEquals(-1, port.measure().outputRoutedType)
        assertEquals(-1, port.measure().outputRoutedId)

        newer.failing = false
        newer.device = null
        assertNull("real track without a routed device -> unknown", PlaybackOutputRoute.sample())
        PlaybackOutputRoute.detach(newer)
        assertNull(PlaybackOutputRoute.sample())
    }

    @Test
    fun controllerSnapshotRefreshesOutputFieldsFromTheRealPlaybackTrack() {
        val controller = MicRouteController(
            api31 = false,
            audioPort = AndroidRouteAudioPort(null),
            store = MicSelectionStore(MemoryStorage()),
            scheduler = NoopScheduler(),
            clock = { 1_000L },
            bluetoothAllowed = { true },
            onSnapshot = {},
        )
        controller.init()
        controller.attach(MicRouteListener {})

        // No playback track exists yet (attach happens before TTS starts playing).
        var snap = controller.routeDiagnostics()
        assertEquals(-1, snap.outputRoutedDeviceType)
        assertEquals(-1, snap.outputRoutedDeviceId)

        // Real playback track appears and is routed to the headset device.
        val real = FakePlaybackSource(RouteDeviceRef(id = 977, type = MicDeviceTypes.BLUETOOTH_A2DP))
        PlaybackOutputRoute.attach(real)
        snap = controller.routeDiagnostics()
        assertEquals(977, snap.outputRoutedDeviceId)
        assertEquals(MicDeviceTypes.BLUETOOTH_A2DP, snap.outputRoutedDeviceType)

        // The real track is routed to the built-in earpiece (the reported bug's actual route).
        real.device = RouteDeviceRef(id = 37, type = MicDeviceTypes.BUILTIN_EARPIECE)
        snap = controller.routeDiagnostics()
        assertEquals(
            "snapshot must follow the real track, not a probe/probe-like value",
            MicDeviceTypes.BUILTIN_EARPIECE,
            snap.outputRoutedDeviceType,
        )
        assertEquals(37, snap.outputRoutedDeviceId)
        assertTrue(snap.routeEvents.all { it.all { c -> c.code in 0x20..0x7E } && it.length <= 96 })

        // Real track released -> back to unknown (-1), not the stale earpiece/A2DP value.
        PlaybackOutputRoute.detach(real)
        snap = controller.routeDiagnostics()
        assertEquals(-1, snap.outputRoutedDeviceType)
        assertEquals(-1, snap.outputRoutedDeviceId)
    }
}
