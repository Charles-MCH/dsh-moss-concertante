package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * M1 (fix-uplink-review): explicit re-selection / permission re-evaluation must re-notify the
 * listener once even when the computed route content is identical, so after a capture-engine
 * rollback the controller→listener→engine gate path re-issues the target and recovers in the
 * same call. Automatic device broadcasts keep the same-content suppression.
 */
class MicRouteForceNotifyTest {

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
            return true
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

    private class Fixture {
        val harness = CaptureHarness()
        val clock = harness.clock
        val scheduler = VirtualScheduler(clock)
        val audio = FakeAudioPort()
        val updates = ArrayList<MicRouteUpdate>()
        private val storage = MemoryStorage()
        /** When true a preferred-device candidate reports the wrong routed id (never validates). */
        var rejectPreferredCandidates = true

        val listener = MicRouteListener { update ->
            updates += update
            val reason = when {
                update.scoReady -> "route-sco-ready:${update.deviceName}"
                update.bluetoothPending -> "route-sco-pending:${update.deviceName}"
                update.routeFailReason.isNotEmpty() -> "route-fail-${update.routeFailReason}:${update.deviceName}"
                else -> "route:${update.deviceName}"
            }
            harness.engine.onTarget(captureTargetOfRoute(update), reason)
        }

        val controller = MicRouteController(
            api31 = true,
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

        init {
            audio.inputs += RouteDeviceRef(1, MicDeviceTypes.BUILTIN_MIC, "", "Built-in Mic")
            audio.outputs += RouteDeviceRef(20, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB:CC:DD:EE:01", "Buds")
            harness.factory.configure = { unit ->
                unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
                if (unit.target.hasPreferredDevice) {
                    if (rejectPreferredCandidates) {
                        unit.routedDeviceIdOverride = 999
                        unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 999)
                    } else {
                        unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BLUETOOTH_SCO, unit.target.preferredDeviceId)
                    }
                } else {
                    unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
                }
            }
            controller.init()
        }

        fun pump(untilMs: Long, old: FakeCaptureUnit) {
            var guard = 0
            while (clock.now < untilMs && guard++ < 20_000) {
                clock.now += 20
                scheduler.runDue()
                if (!old.stopped) harness.emit(old, 0x11)
                val candidate = harness.factory.units.lastOrNull {
                    it !== old && it.started && !it.stopped
                }
                if (candidate != null) harness.emit(candidate, 0x22)
                harness.engine.onTick()
                harness.drain()
            }
            harness.drain()
        }
    }

    @Test
    fun explicitReselectAfterEngineRollbackForcesNotificationAndReappliesSameTarget() {
        val f = Fixture()
        val initial = f.controller.attach(f.listener)
        assertTrue("auto route starts on the pending Bluetooth target", initial.bluetoothPending)
        // Drive the initial capture: target was handed to the engine through the listener
        // (non-immediate -> 300 ms debounce -> candidate built).
        var guard0 = 0
        while (f.harness.factory.units.isEmpty() && guard0++ < 100) {
            f.clock.now += 20
            f.scheduler.runDue()
            f.harness.engine.onTick()
            f.harness.drain()
        }
        val old = f.harness.factory.units.first()
        f.clock.advance(20)
        f.harness.emit(old, 0x11)
        assertEquals("LIVE", f.harness.engine.phaseName())

        // SCO input + CONNECTED broadcast -> ready Bluetooth target with preferred device 21.
        f.audio.inputs += RouteDeviceRef(21, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB:CC:DD:EE:01", "Buds")
        f.controller.onAudioDevicesChanged("devices-added")
        f.controller.onScoConnected()
        val ready = f.updates.last()
        assertTrue(ready.scoReady)
        assertEquals(21, ready.preferredDevice?.id)
        val readyTarget = captureTargetOfRoute(ready)
        assertEquals(readyTarget, f.harness.engine.desired)

        // The candidate for the ready target never validates (HAL keeps routing it elsewhere):
        // it times out 3 times and the engine rolls back to the old built-in capture.
        val beforeReadyUnits = f.harness.factory.units.size
        val deadline = f.clock.now + 6_000
        while (f.harness.reverts.isEmpty() && f.clock.now < deadline) {
            f.pump(f.clock.now + 20, old)
        }
        assertEquals("one rollback to the old target", 1, f.harness.reverts.size)
        assertEquals(Triple(readyTarget, captureTargetOfRoute(initial), "candidate-rollback"), f.harness.reverts.single())
        assertTrue(f.harness.factory.units.size > beforeReadyUnits)
        assertFalse(old.stopped)
        assertSame(old, f.harness.engine.currentUnit)
        assertEquals("engine now captures the old built-in target", captureTargetOfRoute(initial), f.harness.engine.desired)
        // UI still shows the READY Bluetooth route (the controller believes it is applied).
        assertTrue(f.updates.last().scoReady)

        // Automatic device broadcast with identical content: swallowed (no rebuild churn).
        val updatesBeforeBroadcast = f.updates.size
        val unitsBeforeBroadcast = f.harness.factory.units.size
        f.controller.onAudioDevicesChanged("duplicate-broadcast")
        assertEquals("same-content automatic refresh must not renotify", updatesBeforeBroadcast, f.updates.size)
        f.pump(f.clock.now + 400, old)
        assertEquals("no automatic rebuild from a swallowed broadcast", unitsBeforeBroadcast, f.harness.factory.units.size)

        // Explicit re-selection of the SAME headset must force one notification.
        f.rejectPreferredCandidates = false
        val lastBefore = f.updates.last()
        f.controller.onSelect(true)
        assertEquals("explicit select re-notifies with identical route content", updatesBeforeBroadcast + 1, f.updates.size)
        val resent = f.updates.last()
        assertEquals(readyTarget, captureTargetOfRoute(resent))
        assertTrue(resent.scoReady)
        assertNotEquals("revision is bumped for the forced notification", lastBefore.revision, resent.revision)
        assertTrue("the engine received the re-issued target through the listener",
            f.harness.engine.desired == readyTarget || f.harness.engine.nextDeadlineMs() != null)

        // Gate applies the same target again after the normal 300 ms debounce (it was rebased to
        // the old target by the rollback) and a fresh candidate is built.
        f.pump(f.clock.now + 400, old)
        assertTrue("a fresh candidate was started for the re-selected target",
            f.harness.factory.units.size > unitsBeforeBroadcast)
        val fresh = f.harness.factory.units.last()
        assertEquals(readyTarget, fresh.target)
        // This time the candidate produces a valid non-zero frame -> switch succeeds.
        if (!old.stopped) {
            f.clock.advance(20)
            f.harness.emit(old, 0x11)
            f.harness.emit(fresh, 0x22)
            f.harness.drain()
        }
        assertTrue(old.stopped)
        assertSame(fresh, f.harness.engine.currentUnit)
        assertEquals(readyTarget, f.harness.engine.currentUnit?.target)
        assertEquals(1, f.harness.switched)
        assertTrue("no >=400 ms uplink hole during rollback + reselect recovery",
            maxIntervalMs(f, f.clock.now - 5_000) < 400L)
    }

    private fun maxIntervalMs(f: Fixture, fromMs: Long): Long {
        val times = f.harness.sinkLog.mapNotNull { entry ->
            val at = entry.substringAfterLast("@").toLongOrNull() ?: return@mapNotNull null
            if (at >= fromMs) at else null
        }
        return times.zipWithNext { a, b -> b - a }.maxOrNull() ?: 0L
    }
}
