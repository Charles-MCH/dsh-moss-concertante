package com.mossconcertante.audio

import com.mossconcertante.net.ClientDiagnosticsMapper
import com.mossconcertante.protocol.ClientDiagnosticsReport
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-diagnostics tests for the output-route investigation:
 *  - every AudioManager/SCO action is recorded with a sample before/after (oldest -> newest,
 *    ring of 16, printable ASCII <= 96, no device names / Chinese text);
 *  - SCO broadcast state machine records CONNECTING (previously dropped), timestamps + counts;
 *  - attach evidence (btCandidateAtAttach / attachBranch) distinguishes the two branches;
 *  - every new wire key is ALWAYS written, with -1 sentinels where unknown.
 *
 * The recording is a pass-through decorator: the fake's call sequence is compared with the
 * controller's action count to prove no call was added, removed or reordered.
 */
class OutputRouteDiagnosticsTest {

    private class FakeRouteAudio : RouteAudioPort {
        val calls = ArrayList<String>()
        override var audioMode: Int = 0
        var speaker: Boolean = false
        var scoOnState: Boolean = false
        var comm: RouteDeviceRef? = null
        var routedType: Int = MicDeviceTypes.BUILTIN_EARPIECE
        var routedId: Int = 100
        val inputs = ArrayList<RouteDeviceRef>()
        val outputs = ArrayList<RouteDeviceRef>()

        override val speakerphoneActive: Boolean get() = speaker
        override val speakerphoneOn: Int get() = if (speaker) 1 else 0
        override val scoOn: Int get() = if (scoOnState) 1 else 0
        override val commDeviceType: Int get() = comm?.type ?: -1
        override val outputRoutedType: Int get() = routedType
        override val outputRoutedId: Int get() = routedId

        override fun inventory(): List<MicRouteEntry> = MicRouteInventory.build(inputs.toList(), outputs.toList())
        override fun outputInventory(): List<RouteDeviceRef> = outputs.toList()

        override fun setMode(mode: Int) {
            calls += "setMode($mode)"
            audioMode = mode
        }

        override fun setSpeakerphoneOn(on: Boolean) {
            calls += "setSpeakerphoneOn($on)"
            speaker = on
            routedType = if (on) MicDeviceTypes.BUILTIN_SPEAKER else MicDeviceTypes.BUILTIN_EARPIECE
            routedId = if (on) 101 else 100
        }

        override fun setCommunicationDevice(device: RouteDeviceRef): Boolean {
            calls += "setCommunicationDevice(${device.id})"
            comm = device
            routedType = device.type
            routedId = device.id
            return true
        }

        override fun clearCommunicationDevice() {
            calls += "clearCommunicationDevice"
            comm = null
            routedType = -1
            routedId = -1
        }

        override fun startBluetoothSco() {
            calls += "startBluetoothSco"
        }

        override fun stopBluetoothSco() {
            calls += "stopBluetoothSco"
            scoOnState = false
        }

        override fun setBluetoothScoOn(on: Boolean) {
            calls += "setBluetoothScoOn($on)"
            scoOnState = on
        }
    }

    private class NoopScheduler : MicRouteScheduler {
        private var next = 1L
        override fun postDelayed(delayMs: Long, task: () -> Unit): Long = next++
        override fun cancel(token: Long) {}
    }

    private class MemoryStorage : MicSelectionStorage {
        override fun readMicSelection(): String? = MicSelectionCodec.AUTO
        override fun writeMicSelection(value: String): Boolean = true
    }

    private class Fixture(api31: Boolean = false, withBluetooth: Boolean = true) {
        val clock = TestCaptureClock(1_766_300_000_000L)
        val audio = FakeRouteAudio()
        val updates = ArrayList<MicRouteUpdate>()
        val controller: MicRouteController

        init {
            audio.inputs += RouteDeviceRef(1, MicDeviceTypes.BUILTIN_MIC, "", "Built-in Mic")
            if (withBluetooth) {
                audio.outputs += RouteDeviceRef(20, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB:CC:DD:EE:01", "Buds")
            }
            controller = MicRouteController(
                api31 = api31,
                audioPort = audio,
                store = MicSelectionStore(MemoryStorage()),
                scheduler = NoopScheduler(),
                clock = { clock.now },
                bluetoothAllowed = { true },
                onSnapshot = {},
            )
            controller.init()
        }
    }

    @Test
    fun routeActionsRecordMeasuredBeforeAfterSamplesOldestToNewest() {
        val f = Fixture()
        // Start from a loudspeaker state so the first legacy off is observable as s=1/0, o=2/1.
        f.audio.speaker = true
        f.audio.routedType = MicDeviceTypes.BUILTIN_SPEAKER
        f.audio.routedId = 101
        f.controller.attach(MicRouteListener { f.updates += it })

        val snap = f.controller.routeDiagnostics()
        assertEquals(1, snap.btCandidateAtAttach)
        assertEquals("pending", snap.attachBranch)
        assertEquals(0, snap.speakerphoneOn)
        assertEquals(1, snap.isBluetoothScoOn)
        assertEquals(MicDeviceTypes.BUILTIN_EARPIECE, snap.outputRoutedDeviceType)
        assertEquals(100, snap.outputRoutedDeviceId)
        assertEquals(-1, snap.commDeviceType)

        val events = snap.routeEvents
        assertTrue("actions must be recorded: $events", events.size >= 5)
        // One event per fake call, same order, no extra/missing AudioManager call.
        assertEquals(
            listOf("mode", "spk-off", "sco-start", "sco-on", "mode"),
            events.map { it.substringAfter("|a=").substringBefore("|") },
        )
        assertEquals(events.size, f.audio.calls.size)
        // Exact legacy sequence was NOT changed by the diagnostics decorator.
        assertEquals(
            listOf("setMode(3)", "setSpeakerphoneOn(false)", "startBluetoothSco", "setBluetoothScoOn(true)", "setMode(3)"),
            f.audio.calls,
        )
        val off = events.first { it.contains("|a=spk-off|") }
        assertTrue("off event must carry measured before/after: $off",
            off.contains("|s=1/0|") && off.contains("|o=2/1"))
        assertTrue(off.startsWith("at=1766300000000|a=spk-off|"))
        for (e in events) {
            assertTrue("ASCII only: $e", e.all { it.code in 0x20..0x7E })
            assertTrue("bounded to 96 chars: ${e.length}", e.length <= 96)
            assertFalse(e.contains("Buds") || e.contains("AA:"))
        }
        // Timestamps are non-decreasing oldest -> newest.
        val ats = events.map { it.substringAfter("at=").substringBefore("|").toLong() }
        assertEquals(ats.sorted(), ats)
    }

    @Test
    fun scoBroadcastStatesRecordConnectingTimestampsAndCounts() {
        val f = Fixture()
        f.controller.attach(MicRouteListener { f.updates += it })
        val t0 = 1_766_300_000_000L

        f.clock.advance(100)
        f.controller.onScoConnecting()
        f.clock.advance(50)
        f.controller.onScoDisconnected() // pending jitter: recorded, but still not a failure
        f.clock.advance(50)
        f.controller.onScoConnecting()
        f.clock.advance(25)
        f.audio.inputs += RouteDeviceRef(21, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB:CC:DD:EE:01", "Buds")
        f.controller.onAudioDevicesChanged("devices-added")
        f.controller.onScoConnected()
        var snap = f.controller.routeDiagnostics()
        assertEquals(4, snap.scoLastState)
        assertEquals(t0 + 225, snap.scoLastStateAt)
        assertEquals("latest CONNECTING timestamp", t0 + 200, snap.scoConnectingAt)
        assertEquals(t0 + 225, snap.scoConnectedAt)
        assertEquals(t0 + 150, snap.scoDisconnectedAt)
        assertEquals(0L, snap.scoErrorAt)
        assertEquals(2L, snap.scoConnectingCount)
        assertEquals(1L, snap.scoConnectedCount)
        assertEquals(1L, snap.scoDisconnectedCount)
        assertEquals(0L, snap.scoErrorCount)

        // READY link drops: the dropped retry cycle records another DISCONNECTED.
        f.clock.advance(100)
        f.controller.onScoDisconnected()
        snap = f.controller.routeDiagnostics()
        assertEquals(2, snap.scoLastState)
        assertEquals(t0 + 325, snap.scoLastStateAt)
        assertEquals(2L, snap.scoDisconnectedCount)
        assertEquals("sco-dropped-1-of-3", f.updates.last().routeFailReason)

        f.clock.advance(50)
        f.controller.onScoError()
        snap = f.controller.routeDiagnostics()
        assertEquals(1, snap.scoLastState)
        assertEquals(t0 + 375, snap.scoErrorAt)
        assertEquals(1L, snap.scoErrorCount)
        assertEquals(t0 + 375, snap.scoLastStateAt)

        val actions = snap.routeEvents.map { it.substringAfter("|a=").substringBefore("|") }
        assertTrue("CONNECTING must be recorded: $actions", actions.contains("sco-cing"))
        assertTrue(actions.contains("sco-conn"))
        assertTrue(actions.contains("sco-disc"))
        assertTrue(actions.contains("sco-err"))
        for (e in snap.routeEvents) {
            assertTrue(e.all { it.code in 0x20..0x7E })
            assertTrue(e.length <= 96)
        }
    }

    @Test
    fun attachEvidenceDistinguishesPendingFromBuiltinBranch() {
        val withBt = Fixture(withBluetooth = true)
        withBt.controller.attach(MicRouteListener { withBt.updates += it })
        val btSnap = withBt.controller.routeDiagnostics()
        assertEquals(1, btSnap.btCandidateAtAttach)
        assertEquals("pending", btSnap.attachBranch)
        assertTrue(withBt.updates.last().bluetoothPending)

        val noBt = Fixture(withBluetooth = false)
        noBt.controller.attach(MicRouteListener { noBt.updates += it })
        val builtinSnap = noBt.controller.routeDiagnostics()
        assertEquals(0, builtinSnap.btCandidateAtAttach)
        assertEquals("builtin", builtinSnap.attachBranch)
        assertFalse(noBt.updates.last().bluetoothPending)
    }

    @Test
    fun recorderRingKeepsLatestSixteenOldestFirst() {
        val recorder = OutputRouteDiagnosticsRecorder { 0L }
        val sample = OutputRouteSample(audioMode = 3, speakerphoneOn = 0, commDeviceType = -1, scoOn = 1, outputRoutedType = 1, outputRoutedId = 100)
        for (i in 0 until 20) recorder.recordAction("mode", sample, sample, i.toLong())
        val events = recorder.snapshot().routeEvents
        assertEquals(16, events.size)
        assertTrue(events.first().startsWith("at=4|a=mode|"))
        assertTrue(events.last().startsWith("at=19|a=mode|"))
        val ats = events.map { it.substringAfter("at=").substringBefore("|").toLong() }
        assertEquals(ats.sorted(), ats)
    }

    @Test
    fun wireMapperAlwaysWritesEveryNewKeyWithSentinelsAndSanitizes() {
        val empty = ClientDiagnosticsMapper.capture(CaptureDiagnostics())
        assertEquals(0L, empty.sdkInt)
        assertEquals("", empty.appVersion)
        assertEquals(-1L, empty.speakerphoneOn)
        assertEquals(-1L, empty.commDeviceType)
        assertEquals(-1L, empty.isBluetoothScoOn)
        assertEquals(-1L, empty.outputRoutedDeviceType)
        assertEquals(-1L, empty.outputRoutedDeviceId)
        assertEquals(-1L, empty.btCandidateAtAttach)
        assertEquals("", empty.attachBranch)
        assertEquals(0L, empty.scoLastState)
        assertEquals(0L, empty.scoLastStateAt)
        assertEquals(0L, empty.scoConnectingAt)
        assertEquals(0L, empty.scoConnectedAt)
        assertEquals(0L, empty.scoDisconnectedAt)
        assertEquals(0L, empty.scoErrorAt)
        assertEquals(0L, empty.scoConnectingCount)
        assertEquals(0L, empty.scoConnectedCount)
        assertEquals(0L, empty.scoDisconnectedCount)
        assertEquals(0L, empty.scoErrorCount)
        assertEquals(0L, empty.routeEvCount)
        assertEquals("", empty.routeEv0)
        assertEquals("", empty.routeEv15)

        val emptyJson = JSONObject(ClientDiagnosticsReport(capture = empty).encode()).getJSONObject("capture")
        for (key in listOf(
            "sdkInt", "appVersion", "speakerphoneOn", "commDeviceType", "isBluetoothScoOn",
            "outputRoutedDeviceType", "outputRoutedDeviceId", "btCandidateAtAttach", "attachBranch",
            "scoLastState", "scoLastStateAt", "scoConnectingAt", "scoConnectedAt",
            "scoDisconnectedAt", "scoErrorAt", "scoConnectingCount", "scoConnectedCount",
            "scoDisconnectedCount", "scoErrorCount", "routeEvCount",
        )) {
            assertTrue("$key must be written even when empty/unknown", emptyJson.has(key))
        }
        for (i in 0..15) {
            assertTrue("routeEv$i must be written even when empty", emptyJson.has("routeEv$i"))
            assertEquals("", emptyJson.getString("routeEv$i"))
        }
        assertEquals(-1L, emptyJson.getLong("speakerphoneOn"))
        assertEquals(-1L, emptyJson.getLong("btCandidateAtAttach"))
        assertEquals("", emptyJson.getString("attachBranch"))

        val dirtyEvents = (0 until 20).map { "at=$it|a=mode|蓝牙" + "z".repeat(200) }
        val dirty = CaptureDiagnostics(
            sdkInt = 30,
            appVersion = "1.0.0+067e2cd 蓝牙\u0007" + "x".repeat(200),
            attachBranch = "pending\u0007/蓝牙" + "b".repeat(100),
            speakerphoneOn = 9,
            commDeviceType = -9,
            isBluetoothScoOn = -2,
            outputRoutedDeviceType = -7,
            outputRoutedDeviceId = 123,
            btCandidateAtAttach = 5,
            scoLastState = 99,
            scoLastStateAt = -5L,
            scoConnectingAt = 100L,
            scoConnectedAt = 200L,
            scoDisconnectedAt = 300L,
            scoErrorAt = 400L,
            scoConnectingCount = 2L,
            scoConnectedCount = 3L,
            scoDisconnectedCount = 4L,
            scoErrorCount = 5L,
            routeEvents = dirtyEvents,
        )
        val c = ClientDiagnosticsMapper.capture(dirty)
        assertEquals(30L, c.sdkInt)
        assertTrue(c.appVersion.all { it.code in 0x20..0x7E })
        assertTrue(c.appVersion.length <= 96)
        assertTrue(c.appVersion.startsWith("1.0.0+067e2cd"))
        assertFalse(c.appVersion.contains("蓝"))
        assertTrue(c.attachBranch.all { it.code in 0x20..0x7E })
        assertTrue(c.attachBranch.length <= 32)
        assertTrue(c.attachBranch.startsWith("pending"))
        assertEquals(1L, c.speakerphoneOn)
        assertEquals(-1L, c.commDeviceType)
        assertEquals(-1L, c.isBluetoothScoOn)
        assertEquals(-1L, c.outputRoutedDeviceType)
        assertEquals(123L, c.outputRoutedDeviceId)
        assertEquals(1L, c.btCandidateAtAttach)
        assertEquals(4L, c.scoLastState)
        assertEquals(0L, c.scoLastStateAt)
        assertEquals(100L, c.scoConnectingAt)
        assertEquals(200L, c.scoConnectedAt)
        assertEquals(300L, c.scoDisconnectedAt)
        assertEquals(400L, c.scoErrorAt)
        assertEquals(2L, c.scoConnectingCount)
        assertEquals(3L, c.scoConnectedCount)
        assertEquals(4L, c.scoDisconnectedCount)
        assertEquals(5L, c.scoErrorCount)
        assertEquals(16L, c.routeEvCount)
        assertTrue(c.routeEv0.startsWith("at=0|a=mode|"))
        assertTrue(c.routeEv15.startsWith("at=15|a=mode|"))
        for (i in 0..15) {
            val ev = when (i) {
                0 -> c.routeEv0; 1 -> c.routeEv1; 2 -> c.routeEv2; 3 -> c.routeEv3
                4 -> c.routeEv4; 5 -> c.routeEv5; 6 -> c.routeEv6; 7 -> c.routeEv7
                8 -> c.routeEv8; 9 -> c.routeEv9; 10 -> c.routeEv10; 11 -> c.routeEv11
                12 -> c.routeEv12; 13 -> c.routeEv13; 14 -> c.routeEv14; else -> c.routeEv15
            }
            assertTrue(ev.all { it.code in 0x20..0x7E })
            assertTrue(ev.length <= 96)
            assertFalse(ev.contains("蓝"))
        }
        val json = JSONObject(ClientDiagnosticsReport(capture = c).encode()).getJSONObject("capture")
        assertEquals(16L, json.getLong("routeEvCount"))
        assertEquals(c.routeEv15, json.getString("routeEv15"))
        assertTrue(json.getString("attachBranch").startsWith("pending"))
        assertEquals(30L, json.getLong("sdkInt"))
    }
}
