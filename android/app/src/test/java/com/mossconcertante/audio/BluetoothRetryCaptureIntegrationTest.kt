package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Behaviour tests for the H1 / M1 / M3 / L2 / L4 fixes that must be proven at the seams:
 *  - pure mapping from a [MicRouteUpdate] to [CaptureTarget] (scoReady carried, effective source
 *    preference normalized);
 *  - a full controller→mapper→CaptureEngine failure/retry cycle must NOT rebuild capture for
 *    redundant pending↔fallback flips (M3) and must rebuild exactly once when SCO becomes ready;
 *  - a SCO-ready target is deferred (not dropped) when the 3/10 s rebuild budget is exhausted;
 *  - an in-thread AudioRecord rebuild writes its actual source/rate back to the engine (L2b);
 *  - a rebuild record uses the new unit's own routed snapshot, not the global diagnostics one
 *    that an overlapping old unit can overwrite (L2a).
 *
 * These are still JVM fakes: they prove call sequences and state transitions, not that a real
 * Android 11 SCO link actually establishes on the first call (see H2 in the report).
 */
class BluetoothRetryCaptureIntegrationTest {

    private class FakeAudioPort : RouteAudioPort {
        val calls = ArrayList<String>()
        override var audioMode: Int = 0
        override var speakerphoneActive: Boolean = false
        val inputs = ArrayList<RouteDeviceRef>()
        val outputs = ArrayList<RouteDeviceRef>()

        override fun inventory(): List<MicRouteEntry> =
            MicRouteInventory.build(inputs.toList(), outputs.toList())

        override fun setMode(mode: Int) {
            calls += "setMode($mode)"
            audioMode = mode
        }

        override fun setSpeakerphoneOn(on: Boolean) {
            calls += "setSpeakerphoneOn($on)"
            speakerphoneActive = on
        }

        override fun setCommunicationDevice(device: RouteDeviceRef): Boolean {
            calls += "setCommunicationDevice(${device.id})"
            return false
        }

        override fun clearCommunicationDevice() {
            calls += "clearCommunicationDevice"
        }

        override fun startBluetoothSco() {
            calls += "startBluetoothSco"
        }

        override fun stopBluetoothSco() {
            calls += "stopBluetoothSco"
        }

        override fun setBluetoothScoOn(on: Boolean) {
            calls += "setBluetoothScoOn($on)"
        }

        fun count(call: String): Int = calls.count { it == call }
    }

    private class VirtualScheduler(private val clock: TestCaptureClock) : MicRouteScheduler {
        private data class Entry(val id: Long, val dueAtMs: Long, val task: () -> Unit)
        private val entries = ArrayList<Entry>()
        private var nextId = 1L

        override fun postDelayed(delayMs: Long, task: () -> Unit): Long {
            val id = nextId++
            entries += Entry(id, clock.now + delayMs, task)
            return id
        }

        override fun cancel(token: Long) {
            entries.removeAll { it.id == token }
        }

        fun nextDueMs(): Long? = entries.minOfOrNull { it.dueAtMs }

        fun runDue() {
            while (true) {
                val next = entries.filter { it.dueAtMs <= clock.now }.minByOrNull { it.dueAtMs } ?: break
                entries.remove(next)
                clock.now = maxOf(clock.now, next.dueAtMs)
                next.task()
            }
        }
    }

    private class MemoryStorage(var raw: String? = MicSelectionCodec.AUTO) : MicSelectionStorage {
        override fun readMicSelection(): String? = raw
        override fun writeMicSelection(value: String): Boolean {
            raw = value
            return true
        }
    }

    /** Real MicRouteController + real CaptureEngine (through captureTargetOfRoute) on one clock. */
    private class Fixture(api31: Boolean = false) {
        val harness = CaptureHarness()
        val clock = harness.clock
        val scheduler = VirtualScheduler(clock)
        val audio = FakeAudioPort()
        val storage = MemoryStorage()
        val updates = ArrayList<MicRouteUpdate>()
        var controller: MicRouteController
            private set
        private var engineWired = false

        private val listener = MicRouteListener { update ->
            updates += update
            if (engineWired) {
                val reason = when {
                    update.scoReady -> "route-sco-ready:${update.deviceName}"
                    update.bluetoothPending -> "route-sco-pending:${update.deviceName}"
                    update.routeFailReason.isNotEmpty() -> "route-fail-${update.routeFailReason}:${update.deviceName}"
                    else -> "route:${update.deviceName}"
                }
                harness.engine.onTarget(captureTargetOfRoute(update), reason)
            }
        }

        init {
            audio.inputs += RouteDeviceRef(1, MicDeviceTypes.BUILTIN_MIC, "", "Built-in Mic")
            audio.outputs += RouteDeviceRef(20, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB:CC:DD:EE:01", "Buds")
            harness.factory.configure = { unit ->
                val t = unit.target
                val routedType = when {
                    t.scoReady -> MicDeviceTypes.BLUETOOTH_SCO
                    t.preferredDeviceType != 0 -> t.preferredDeviceType
                    else -> MicDeviceTypes.BUILTIN_MIC
                }
                unit.actualConfigOverride =
                    CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
                unit.routedDeviceOverride = RoutedDevice(
                    routedType,
                    if (routedType == MicDeviceTypes.BLUETOOTH_SCO) 21 else 1,
                )
            }
            controller = MicRouteController(
                api31 = api31,
                audioPort = audio,
                store = MicSelectionStore(storage),
                scheduler = scheduler,
                clock = { clock.now },
                bluetoothAllowed = { true },
                onSnapshot = {},
                retryPolicy = BluetoothRouteFailurePolicy(
                    timeoutMs = 6_000L,
                    cooldownMs = 8_000L,
                    maxAttempts = 3,
                ),
            )
            controller.init()
        }

        fun attachAndGoLive() {
            engineWired = false
            val initial = controller.attach(listener)
            engineWired = true
            harness.engine.onTarget(captureTargetOfRoute(initial), "route-initial", immediate = true)
            harness.drain()
            val unit = harness.factory.last()
            clock.advance(20)
            harness.emit(unit, 0x11)
        }

        fun addScoInput() {
            audio.inputs += RouteDeviceRef(21, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB:CC:DD:EE:01", "Buds")
            controller.onAudioDevicesChanged("devices-added")
        }

        /** Advances the controller's virtual timers AND the engine's timers in time order. */
        fun advanceTo(targetMs: Long) {
            var guard = 0
            while (guard++ < 100_000) {
                val nextScheduler = scheduler.nextDueMs()
                val nextEngine = harness.engine.nextDeadlineMs()
                val next = listOfNotNull(nextScheduler, nextEngine).filter { it <= targetMs }.minOrNull() ?: break
                if (next > clock.now) clock.now = next
                scheduler.runDue()
                harness.drain()
                val d = harness.engine.nextDeadlineMs()
                if (d != null && d <= clock.now) {
                    harness.engine.onTick()
                    harness.drain()
                }
            }
            if (clock.now < targetMs) clock.now = targetMs
        }
    }

    @Test
    fun routeMapperCarriesScoReadyAndNormalizesTheEffectiveSourcePreference() {
        val device = RouteDeviceRef(21, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB", "Buds")
        val ready = MicRouteUpdate(
            revision = 3,
            restartRevision = 2,
            selectionKey = MicSelectionCodec.AUTO,
            deviceKey = "bt",
            deviceName = "Buds",
            deviceType = MicDeviceTypes.BLUETOOTH_SCO,
            devices = emptyList(),
            forced = true,
            preferredDevice = device,
            routeLabel = "bt",
            notice = null,
            bluetoothRoute = true,
            bluetoothPending = false,
            preferCommunicationSource = true,
            aecRequired = true,
            scoReady = true,
            noticeCode = "",
            routeFailReason = "",
        )
        val readyTarget = captureTargetOfRoute(ready)
        assertTrue("L4: scoReady must reach CaptureTarget", readyTarget.scoReady)
        assertEquals(21, readyTarget.preferredDeviceId)
        assertEquals(MicDeviceTypes.BLUETOOTH_SCO, readyTarget.preferredDeviceType)
        assertEquals("AA:BB", readyTarget.preferredDeviceAddress)
        assertEquals("Buds", readyTarget.preferredDeviceProductName)
        assertTrue(readyTarget.aecRequired)
        assertFalse("M3: raw preference is normalized away when AEC already forces comm-first",
            readyTarget.preferCommunicationSource)
        assertTrue(readyTarget.identity.contains("sco=ready"))
        // N1: AndroidCaptureUnit forwards this enablement to AudioCapture. The normalized raw
        // flag is false here, so only scoReady can re-enable the probe on a real SCO route.
        assertTrue("N1: SCO-ready target must enable the SCO bandwidth probe", readyTarget.scoBandwidthProbeEnabled)
        assertTrue(readyTarget.preferCommunicationSource || readyTarget.scoReady)

        val pending = ready.copy(
            bluetoothRoute = false,
            bluetoothPending = true,
            scoReady = false,
            preferredDevice = null,
            noticeCode = "bt-sco-route-failed",
        )
        val fallback = ready.copy(
            bluetoothRoute = false,
            bluetoothPending = false,
            scoReady = false,
            preferCommunicationSource = false,
            preferredDevice = null,
        )
        val pendingTarget = captureTargetOfRoute(pending)
        val fallbackTarget = captureTargetOfRoute(fallback)
        assertFalse(pendingTarget.scoReady)
        assertEquals("M3: pending and fallback share the same effective capture target", fallbackTarget, pendingTarget)
        assertNotEquals("scoReady (and the preferred device) alone must change the target", pendingTarget, readyTarget)
        // N1: built-in / pending / fallback routes stay probe-disabled (no extra per-frame
        // getRoutedDevice() cost on the built-in AEC route).
        assertFalse("N1: pending SCO (capturing on the built-in mic) must not enable the probe",
            pendingTarget.scoBandwidthProbeEnabled)
        assertFalse("N1: built-in fallback must not enable the probe", fallbackTarget.scoBandwidthProbeEnabled)

        // A non-AEC headset keeps the raw preference (VOICE_RECOGNITION-first unless asked).
        val headset = ready.copy(
            aecRequired = false,
            preferredDevice = null,
            scoReady = false,
            bluetoothRoute = false,
            bluetoothPending = false,
        )
        assertTrue(captureTargetOfRoute(headset).preferCommunicationSource)
        assertFalse(captureTargetOfRoute(headset).scoReady)
        assertEquals(CaptureTarget.SYSTEM_DEFAULT, captureTargetOfRoute(null))
    }

    @Test
    fun failedScoRetryCycleDoesNotRebuildCaptureUntilScoIsReallyReady() {
        val f = Fixture()
        f.attachAndGoLive()
        val engine = f.harness.engine
        assertEquals("initial unit", 1, f.harness.factory.units.size)
        assertEquals("no rebuild for the initial start", 0, f.harness.snapshot().rebuildCount)
        assertTrue(f.updates.last().bluetoothPending)
        assertFalse(f.updates.last().scoReady)
        assertFalse(f.audio.speakerphoneActive)
        assertFalse("N1: pending capture runs on the built-in mic, probe stays off",
            f.harness.engine.desired?.scoBandwidthProbeEnabled ?: false)
        val targetBefore = engine.desired
        val unit0 = f.harness.factory.unit(0)

        // t=6s timeout -> built-in fallback + loudspeaker. Same effective capture target: no rebuild.
        f.advanceTo(6_000L)
        assertFalse(f.updates.last().bluetoothPending)
        assertTrue(f.audio.speakerphoneActive)
        assertFalse("N1: fallback target keeps the probe off",
            captureTargetOfRoute(f.updates.last()).scoBandwidthProbeEnabled)
        assertEquals(1, f.harness.factory.units.size)
        assertEquals("M3: fallback after timeout must not rebuild", 0, f.harness.snapshot().rebuildCount)
        assertEquals(targetBefore, engine.desired)

        // t=7.0s (1.0 s short first cooldown) automatic retry pending: H1 keeps the
        // loudspeaker; M3 keeps the same unit.
        f.advanceTo(7_000L)
        assertTrue(f.updates.last().bluetoothPending)
        assertTrue("H1: automatic retry keeps the loudspeaker active", f.audio.speakerphoneActive)
        assertEquals(2, f.audio.count("startBluetoothSco"))
        assertEquals("M3: retry pending must not rebuild", 1, f.harness.factory.units.size)
        assertEquals(0, f.harness.snapshot().rebuildCount)

        // t=13.0s timeout again -> fallback; t=21.0s retry (later retries keep the 8 s
        // cooldown); t=27.0s exhausted: still no capture rebuild.
        f.advanceTo(13_000L)
        assertFalse(f.updates.last().bluetoothPending)
        assertTrue(f.audio.speakerphoneActive)
        assertEquals(1, f.harness.factory.units.size)
        assertEquals(0, f.harness.snapshot().rebuildCount)
        f.advanceTo(21_000L)
        assertTrue(f.updates.last().bluetoothPending)
        assertTrue(f.audio.speakerphoneActive)
        assertEquals(3, f.audio.count("startBluetoothSco"))
        f.advanceTo(27_000L)
        assertEquals("sco-timeout-3-exhausted", f.updates.last().routeFailReason)
        // A: per-call failure history is kept independently of the cleared-on-ready token.
        assertEquals("sco-timeout-3-exhausted", f.updates.last().lastRouteFailure)
        assertEquals(27_000L, f.updates.last().lastRouteFailureAt)
        f.advanceTo(100_000L)
        assertEquals(1, f.harness.factory.units.size)
        assertEquals(0, f.harness.snapshot().rebuildCount)
        assertEquals(3, f.audio.count("startBluetoothSco"))

        // Manual re-select re-arms the budget; pending is still the same effective target.
        f.controller.onSelect(true)
        assertTrue(f.updates.last().bluetoothPending)
        assertEquals(4, f.audio.count("startBluetoothSco"))
        assertEquals(1, f.harness.factory.units.size)
        assertEquals(0, f.harness.snapshot().rebuildCount)

        // SCO input + connected broadcast: NOW the target really changes (scoReady/preferred).
        f.addScoInput()
        f.controller.onScoConnected()
        val readyUpdate = f.updates.last()
        assertTrue(readyUpdate.scoReady)
        assertTrue("L1: failure token cleared on ready: '${readyUpdate.routeFailReason}'",
            readyUpdate.routeFailReason.isEmpty())
        assertEquals("A: failure history survives ready", "sco-timeout-3-exhausted", readyUpdate.lastRouteFailure)
        assertEquals(27_000L, readyUpdate.lastRouteFailureAt)
        assertFalse("ready switches the output to the headset", f.audio.speakerphoneActive)
        assertEquals("debounce 300 ms: the candidate is not built yet", 1, f.harness.factory.units.size)
        assertEquals(0, f.harness.snapshot().rebuildCount)

        f.advanceTo(100_300L)
        assertEquals("SCO ready is the only rebuild of the whole cycle", 2, f.harness.factory.units.size)
        val candidate = f.harness.factory.last()
        assertEquals(captureTargetOfRoute(readyUpdate), candidate.target)
        assertTrue(candidate.target.scoReady)
        assertTrue("N1: the SCO-ready capture target enables the bandwidth probe",
            candidate.target.scoBandwidthProbeEnabled)
        assertEquals("make-before-break: enough candidates for old + new", 2, f.harness.factory.units.size)
        assertFalse(unit0.stopped)

        f.clock.advance(10)
        f.harness.emit(unit0, 0x11)
        f.clock.advance(10)
        f.harness.emit(candidate, 0x22)
        assertTrue("old unit retired only after the candidate was validated", unit0.stopped)
        assertSame(candidate, engine.currentUnit)
        assertEquals(1, f.harness.snapshot().rebuildCount)
        val rec = f.harness.snapshot().rebuilds.single()
        assertTrue(rec.reason.startsWith("route-sco-ready"))
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, rec.prevSource)
        assertEquals(16_000, rec.prevRate)
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, rec.nextSource)
        assertEquals(16_000, rec.nextRate)
        assertEquals(MicDeviceTypes.BLUETOOTH_SCO, rec.routedDeviceType)
        assertEquals(21, rec.routedDeviceId)
    }

    @Test
    fun scoReadyTargetIsDeferredUntilTheRebuildBudgetFreesUp() {
        val h = CaptureHarness()
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
        }
        val builtin = CaptureTarget(aecRequired = true)
        val wired = CaptureTarget(11, MicDeviceTypes.WIRED_HEADSET, "USB1", "Wired 1")
        val wired2 = CaptureTarget(12, MicDeviceTypes.WIRED_HEADSET, "USB2", "Wired 2")
        val ready = CaptureTarget(21, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB", "Buds", scoReady = true)

        val u0 = h.startInitial(builtin, "initial-route")
        h.clock.advance(20)
        h.emit(u0, 0x11)

        // Commit #2 at t=1000.
        h.clock.now = 1_000
        h.engine.onTarget(wired, "route-wired", immediate = true)
        h.drain()
        val u1 = h.factory.last()
        assertEquals(2, h.factory.units.size)
        h.clock.advance(10)
        h.emit(u0, 0x11)
        h.clock.advance(10)
        h.emit(u1, 0x22)
        assertTrue(u0.stopped)

        // Commit #3 at t=2000: the 3/10 s budget is now exhausted ([0, 1000, 2000]).
        h.clock.now = 2_000
        h.engine.onTarget(wired2, "route-wired2", immediate = true)
        h.drain()
        val u2 = h.factory.last()
        assertEquals(3, h.factory.units.size)
        h.clock.advance(10)
        h.emit(u1, 0x22)
        h.clock.advance(10)
        h.emit(u2, 0x33)
        assertTrue(u1.stopped)
        val unitsBeforeReady = h.factory.units.size
        val rebuildsBeforeReady = h.snapshot().rebuildCount

        // SCO ready arrives at t=3000: deferred until the oldest commit leaves the window.
        h.clock.now = 3_000
        h.engine.onTarget(ready, "route-sco-ready", immediate = true)
        h.drain()
        assertEquals("ready must wait for the sliding window, never be dropped", unitsBeforeReady, h.factory.units.size)
        assertEquals("desired target is already the ready target", ready, h.engine.desired)
        assertEquals(rebuildsBeforeReady, h.snapshot().rebuildCount)

        h.advanceTo(9_999L)
        assertEquals("still rate-limited just before the window frees", unitsBeforeReady, h.factory.units.size)
        assertEquals(rebuildsBeforeReady, h.snapshot().rebuildCount)

        h.advanceTo(10_000L)
        assertEquals("ready target is applied when the oldest commit leaves", unitsBeforeReady + 1, h.factory.units.size)
        val candidate = h.factory.last()
        assertEquals(ready, candidate.target)
        // The candidate already exists; give it the Bluetooth routed snapshot it should report.
        candidate.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BLUETOOTH_SCO, 21)
        h.clock.advance(10)
        h.emit(u2, 0x33)
        h.clock.advance(10)
        h.emit(candidate, 0x44)
        assertEquals("ready target becomes the live producer", ready, h.engine.currentUnit?.target)
        assertEquals(rebuildsBeforeReady + 1, h.snapshot().rebuildCount)
        assertTrue(h.snapshot().rebuilds.last().reason.startsWith("route-sco-ready"))
    }

    @Test
    fun inThreadRecordRebuildWritesBackActualSourceAndRateForTheNextSwitch() {
        val h = CaptureHarness()
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
        }
        val initial = CaptureTarget(aecRequired = true)
        val u0 = h.startInitial(initial, "initial-route")
        h.clock.advance(20)
        h.emit(u0, 0x11)

        // AudioCapture in-thread rebuild (read-error fallback) moves the SAME unit to 48k/source 6
        // without any engine-level unit switch.
        h.clock.advance(20)
        u0.simulateInThreadConfigChange(CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION, 48_000)
        h.drain()

        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.USB_HEADSET, 11)
        }
        val next = CaptureTarget(11, MicDeviceTypes.USB_HEADSET, "USB", "Headset")
        h.clock.now = 200
        h.engine.onTarget(next, "route-wired")
        h.drain()
        assertEquals("debounced: no candidate yet", 1, h.factory.units.size)
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        val u1 = h.factory.last()
        assertEquals(2, h.factory.units.size)
        h.clock.advance(10)
        h.emit(u0, 0x11)
        h.clock.advance(10)
        h.emit(u1, 0x22)

        val rec = h.snapshot().rebuilds.single()
        assertEquals("L2b: prev source is the in-thread rebuilt actual source",
            CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION, rec.prevSource)
        assertEquals("L2b: prev rate is the in-thread rebuilt actual rate", 48_000, rec.prevRate)
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, rec.nextSource)
        assertEquals(16_000, rec.nextRate)
        assertTrue(RebuildReasonSummary.of(rec).contains("src=6/48000->src=7/16000"))
    }

    @Test
    fun rebuildRecordUsesTheNewUnitsOwnRoutedSnapshotNotTheGlobalDiagnostics() {
        val h = CaptureHarness()
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
        }
        val builtin = CaptureTarget(aecRequired = true)
        val u0 = h.startInitial(builtin, "initial-route")
        h.clock.advance(20)
        h.emit(u0, 0x11)

        val bt = CaptureTarget(
            21, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB", "Buds",
            preferCommunicationSource = false, aecRequired = false, scoReady = true,
        )
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BLUETOOTH_SCO, 21)
        }
        h.clock.now = 200
        h.engine.onTarget(bt, "route-sco-ready:蓝牙耳机")
        h.drain()
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        val u1 = h.factory.last()
        assertEquals(bt, u1.target)
        h.clock.advance(10)
        h.emit(u0, 0x11)

        // Candidate frame is queued; while it is pending, the OLD unit's routing callback writes
        // its built-in device into the global diagnostics recorder (the overlap race).
        h.clock.advance(10)
        u1.emitFrame(0x22)
        h.diagnostics.onRoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
        h.drain()

        assertTrue(u0.stopped)
        val rec = h.snapshot().rebuilds.single()
        assertEquals("L2a: routed type must come from the new unit's own snapshot",
            MicDeviceTypes.BLUETOOTH_SCO, rec.routedDeviceType)
        assertEquals(21, rec.routedDeviceId)
        // The global diagnostics snapshot at that moment still says built-in: the record did not read it.
        assertEquals(MicDeviceTypes.BUILTIN_MIC, h.snapshot().routedDeviceType)
        assertEquals(1, h.snapshot().routedDeviceId)
    }

    @Test
    fun rebuildRecordRefreshesRoutedSnapshotAtFirstFrameWhenStartReportedNoRoute() {
        val h = CaptureHarness()
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            // HAL cannot report the routed input right when startRecording() returns.
            unit.routedDeviceOverride = null
            unit.routedDeviceIdOverride = null
            unit.routedTypeOverride = null
        }
        val builtin = CaptureTarget(aecRequired = true)
        val u0 = h.startInitial(builtin, "initial-route")
        h.clock.advance(20)
        h.emit(u0, 0x11)
        assertEquals("LIVE", h.engine.phaseName())

        // Whole-unit failure: the retry opens a pending-rebuild chain. The replacement unit
        // reports no routed device at start (getRoutedDevice() == null at that instant).
        u0.fail("read-error -6 x9")
        h.drain()
        assertEquals("RETRY_WAIT", h.engine.phaseName())
        h.tick()
        val u1 = h.factory.last()
        assertEquals(2, h.factory.units.size)
        assertNull("HAL reports nothing right after startRecording()", u1.routedDevice())
        assertEquals("AWAITING_FIRST_FRAME", h.engine.phaseName())

        // Before the first frame is recorded the HAL starts reporting the real route.
        h.clock.advance(20)
        u1.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 7)
        h.emit(u1, 0x22)

        val snap = h.snapshot()
        val rec = snap.rebuilds.single()
        assertEquals("N2: routed type must be refreshed at the first frame", MicDeviceTypes.BUILTIN_MIC, rec.routedDeviceType)
        assertEquals("N2: routed id must be refreshed at the first frame", 7, rec.routedDeviceId)
        assertTrue(RebuildReasonSummary.of(rec).contains("routed=15"))
    }

    @Test
    fun validatedCandidateInThreadRebuildDuringOldDrainRefreshesRoutedSnapshotForFinishDrain() {
        val h = CaptureHarness()
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
        }
        val builtin = CaptureTarget(aecRequired = true)
        val u0 = h.startInitial(builtin, "initial-route")
        h.clock.advance(20)
        h.emit(u0, 0x11)

        // Candidate is built for a ready SCO route but at validation still reports the built-in
        // input (HAL has not yet switched getRoutedDevice() to the SCO input).
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
        }
        val bt = CaptureTarget(21, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB", "Buds", aecRequired = true, scoReady = true)
        h.clock.now = 200
        h.engine.onTarget(bt, "route-sco-ready:蓝牙耳机")
        h.drain()
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        val u1 = h.factory.last()
        assertEquals(bt, u1.target)

        // While old.stop() drains, the validated candidate's in-thread rebuild (read error)
        // moves it onto the real SCO route and posts onConfigChanged AHEAD of finishDrain.
        u0.duringStop = {
            u1.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BLUETOOTH_SCO, 21)
            u1.simulateInThreadConfigChange(CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION, 48_000)
        }
        h.clock.advance(10)
        h.emit(u1, 0x22)

        val rec = h.snapshot().rebuilds.single()
        assertTrue(u0.stopped)
        assertSame(u1, h.engine.currentUnit)
        assertEquals("N2: finishDrain records the route refreshed by the in-thread rebuild",
            MicDeviceTypes.BLUETOOTH_SCO, rec.routedDeviceType)
        assertEquals(21, rec.routedDeviceId)
        assertEquals("L2b: config change still writes back source",
            CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION, rec.nextSource)
        assertEquals(48_000, rec.nextRate)
        assertEquals("N2: wire summary reflects the refreshed route",
            "route-sco-ready src=7/16000->src=6/48000 dev=sys->7 routed=7", RebuildReasonSummary.of(rec))
    }

    @Test
    fun currentUnitInThreadRebuildDuringRetryRefreshesRoutedSnapshotAndFirstFrameKeepsItWhenHalIsSilent() {
        val h = CaptureHarness()
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            unit.routedDeviceOverride = null
            unit.routedDeviceIdOverride = null
        }
        val builtin = CaptureTarget(aecRequired = true)
        val u0 = h.startInitial(builtin, "initial-route")
        h.clock.advance(20)
        h.emit(u0, 0x11)

        u0.fail("read-error -6 x9")
        h.drain()
        h.tick()
        val u1 = h.factory.last()
        assertEquals("AWAITING_FIRST_FRAME", h.engine.phaseName())

        // The retry unit's in-thread rebuild moves the CURRENT record onto Bluetooth SCO and
        // reports it; the HAL then goes silent about routing before the first frame arrives.
        u1.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BLUETOOTH_SCO, 21)
        u1.simulateInThreadConfigChange(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, 16_000)
        h.drain()
        u1.routedDeviceOverride = null
        h.clock.advance(20)
        h.emit(u1, 0x22)

        val rec = h.snapshot().rebuilds.single()
        assertEquals("N2: onUnitConfigChanged refreshes the current unit's routed snapshot",
            MicDeviceTypes.BLUETOOTH_SCO, rec.routedDeviceType)
        assertEquals(21, rec.routedDeviceId)
    }

    /**
     * C + H1 + M3 + A end-to-end through the real capture engine: a READY SCO link that drops
     * right after its first rebuild falls back to the BUILT-IN capture only (no loudspeaker
     * call at all), the shortened 1.0 s retry stays pending on the same effective built-in
     * target (no extra rebuild), and capture rebuilds for the SCO input again only when the
     * retried link is really ready on fresh evidence. The failure history survives ready.
     */
    @Test
    fun droppedReadyScoFallsBackQuietlyAndOnlyRebuildsCaptureOnRealReadyTransitions() {
        val f = Fixture()
        f.attachAndGoLive()
        val engine = f.harness.engine
        val unit0 = f.harness.factory.unit(0)
        assertEquals(1, f.harness.factory.units.size)
        assertTrue(f.updates.last().bluetoothPending)
        assertFalse(f.audio.speakerphoneActive)

        // SCO connects at t=20ms: ready #1 (built-in -> SCO capture target).
        f.addScoInput()
        f.controller.onScoConnected()
        val ready1 = f.updates.last()
        assertTrue(ready1.scoReady)
        assertFalse(f.audio.speakerphoneActive)

        // 300 ms debounce -> candidate for the SCO target at t=320.
        f.advanceTo(320L)
        assertEquals(2, f.harness.factory.units.size)
        val scoUnit = f.harness.factory.last()
        assertEquals(captureTargetOfRoute(ready1), scoUnit.target)
        assertTrue(scoUnit.target.scoReady)
        assertFalse("make-before-break: old unit still alive until the candidate is validated",
            unit0.stopped)
        f.clock.advance(10)
        f.harness.emit(unit0, 0x11)
        f.clock.advance(10)
        f.harness.emit(scoUnit, 0x22)
        assertTrue(unit0.stopped)
        assertSame(scoUnit, engine.currentUnit)
        assertEquals(1, f.harness.snapshot().rebuildCount)

        // t=340: the READY link drops right after its first codec setup. Quiet fallback to the
        // built-in capture; the earpiece stays in effect and no speakerphone call is made.
        val callsBeforeDrop = f.audio.calls.size
        f.controller.onScoDisconnected()
        val quietFallback = f.updates.last()
        assertFalse(quietFallback.bluetoothRoute)
        assertFalse(quietFallback.bluetoothPending)
        assertEquals("sco-dropped-1-of-3", quietFallback.routeFailReason)
        assertEquals("sco-dropped-1-of-3", quietFallback.lastRouteFailure)
        assertEquals(340L, quietFallback.lastRouteFailureAt)
        assertEquals(MicDeviceTypes.BUILTIN_MIC, quietFallback.deviceType)
        assertFalse("C: no loudspeaker on a dropped-but-retryable SCO link", f.audio.speakerphoneActive)
        assertTrue("C: quiet fallback makes no speakerphone call: ${f.audio.calls.drop(callsBeforeDrop)}",
            f.audio.calls.drop(callsBeforeDrop).none { it.startsWith("setSpeakerphoneOn") })
        assertFalse("the capture target is back on the built-in/default input",
            engine.desired?.scoReady ?: true)

        // 300 ms debounce -> candidate for the built-in target at t=640; make-before-break.
        f.advanceTo(640L)
        assertEquals(3, f.harness.factory.units.size)
        val builtinUnit = f.harness.factory.last()
        assertEquals(captureTargetOfRoute(quietFallback), builtinUnit.target)
        f.clock.advance(10)
        f.harness.emit(scoUnit, 0x33)
        f.clock.advance(10)
        f.harness.emit(builtinUnit, 0x44)
        assertTrue("the dead SCO unit is retired only after the built-in candidate is validated",
            scoUnit.stopped)
        assertSame(builtinUnit, engine.currentUnit)
        assertEquals(2, f.harness.snapshot().rebuildCount)

        // t=1340 (1.0 s short first cooldown): retry #2 starts PENDING. M3: the pending target
        // is the same effective built-in target as the quiet fallback -> no extra rebuild.
        f.advanceTo(1_340L)
        val retryPending = f.updates.last()
        assertTrue(retryPending.bluetoothPending)
        assertEquals("sco-dropped-1-of-3", retryPending.routeFailReason)
        assertFalse("C/H1: retry pending stays quiet on the earpiece", f.audio.speakerphoneActive)
        assertTrue("C/H1: no speakerphone call during the whole drop recovery: ${f.audio.calls.drop(callsBeforeDrop)}",
            f.audio.calls.drop(callsBeforeDrop).none { it.startsWith("setSpeakerphoneOn") })
        assertEquals(2, f.audio.count("startBluetoothSco"))
        assertEquals("M3: retry pending reuses the built-in target, no rebuild",
            3, f.harness.factory.units.size)
        assertEquals(2, f.harness.snapshot().rebuildCount)

        // The dead link's SCO input is still in the fake inventory: not readiness, no rebuild.
        f.controller.onAudioDevicesChanged("devices-added")
        assertTrue(f.updates.last().bluetoothPending)
        assertEquals(3, f.harness.factory.units.size)

        // Fresh CONNECTED broadcast: ready again -> NOW capture rebuilds to the SCO target.
        f.controller.onScoConnected()
        val readyAgain = f.updates.last()
        assertTrue(readyAgain.scoReady)
        assertFalse(f.audio.speakerphoneActive)
        assertTrue("the loudspeaker was NEVER turned on during the drop recovery",
            f.audio.calls.none { it == "setSpeakerphoneOn(true)" })
        assertEquals(captureTargetOfRoute(readyAgain), engine.desired)
        // The engine's 3-rebuilds-per-10s gate already counted the initial start (t=0), ready #1
        // (t=320) and the quiet fallback (t=640): the ready rebuild is DEFERRED, never dropped,
        // and the built-in capture keeps producing in the meantime (no silent gap).
        f.advanceTo(1_640L)
        assertEquals("3/10 s gate defers the ready rebuild, never drops it",
            3, f.harness.factory.units.size)
        assertSame("the built-in capture keeps producing during the deferral",
            builtinUnit, engine.currentUnit)
        // (The only speakerphone call after the drop is the normal legacy ready action
        // setSpeakerphoneOn(false) once the retried SCO is really ready; the loudspeaker is
        // never requested.)
        assertTrue("still no loudspeaker request during the deferral: ${f.audio.calls.drop(callsBeforeDrop)}",
            f.audio.calls.drop(callsBeforeDrop).none { it == "setSpeakerphoneOn(true)" })
        f.advanceTo(10_000L)
        assertEquals("the ready rebuild is applied when the oldest commit leaves the window",
            4, f.harness.factory.units.size)
        val scoUnit2 = f.harness.factory.last()
        assertEquals(captureTargetOfRoute(readyAgain), scoUnit2.target)
        assertTrue(scoUnit2.target.scoReady)
        f.clock.advance(10)
        f.harness.emit(builtinUnit, 0x55)
        f.clock.advance(10)
        f.harness.emit(scoUnit2, 0x66)
        assertTrue(builtinUnit.stopped)
        assertSame(scoUnit2, engine.currentUnit)
        assertEquals(3, f.harness.snapshot().rebuildCount)
        // L1 clears the current token on ready; A keeps the per-call failure history.
        assertEquals("", f.updates.last().routeFailReason)
        assertEquals("sco-dropped-1-of-3", f.updates.last().lastRouteFailure)
        assertEquals(340L, f.updates.last().lastRouteFailureAt)
        assertTrue(f.updates.last().lastRouteFailure.length <= 96)
        assertTrue("the loudspeaker was NEVER turned on during the drop recovery (final)",
            f.audio.calls.none { it == "setSpeakerphoneOn(true)" })
    }
}
