package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Engine-level tests for the first-call Bluetooth route:
 *  - a SCO-ready target with no preferred device still triggers a make-before-break rebuild
 *    (pending→ready must not leave capture on the built-in mic);
 *  - the recorded rebuild carries the REAL source/rate transitions, the requested device TYPE
 *    transition, the ACTUAL post-rebuild routed device type and the route failure reason;
 *  - RebuildReasonSummary keeps all of that printable ASCII and bounded.
 *
 * The fake capture units update the diagnostics recorder in `configure` exactly like
 * AudioCapture.tryStartConfig does on Android (onRecordStarted with the actual source/rate and
 * routed device), so the engine reads real values instead of synthetic defaults.
 */
class BluetoothFirstRouteEngineTest {

    private fun harnessWithAudioDiagnostics(): CaptureHarness {
        val h = CaptureHarness()
        h.factory.configure = { unit ->
            val t = unit.target
            // "SCO ready but preferred still null": system-default target that is on the
            // Bluetooth communication path (commSource + scoReady).
            val bluetoothReadyRoute = t.scoReady && !t.hasPreferredDevice
            val source = CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION
            val routedType = when {
                bluetoothReadyRoute -> MicDeviceTypes.BLUETOOTH_SCO
                t.preferredDeviceType != 0 -> t.preferredDeviceType
                else -> MicDeviceTypes.BUILTIN_MIC
            }
            val routedId = if (routedType == MicDeviceTypes.BLUETOOTH_SCO) 21 else 1
            // L2a/L2b: the unit itself reports its actual config + routed snapshot; the engine
            // must read these per-unit values (not the global diagnostics snapshot).
            unit.actualConfigOverride = CaptureRecordConfig(16_000, source)
            unit.routedDeviceOverride = RoutedDevice(routedType, routedId)
            h.diagnostics.onRecordStarted(
                actualRate = 16_000,
                source = source,
                bufferBytes = 9_600,
                preferredAccepted = t.hasPreferredDevice,
                routedType = routedType,
                routedId = routedId,
                aecAvailable = true,
                aecRequested = true,
                aecEnabled = true,
                aecSessionId = 7,
                outputSampleRate = 48_000,
            )
        }
        return h
    }

    private fun switchAt500To(h: CaptureHarness, old: FakeCaptureUnit, target: CaptureTarget, reason: String): FakeCaptureUnit {
        h.clock.now = 200
        h.engine.onTarget(target, reason)
        h.drain()
        assertEquals("debounced: still only the old unit", 1, h.factory.units.size)
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        assertEquals("new candidate started after debounce", 2, h.factory.units.size)
        val candidate = h.factory.unit(1)
        assertEquals(target, candidate.target)
        assertFalse("make-before-break: old source still alive until the new one produces a usable frame", old.stopped)
        h.clock.advance(10)
        h.emit(old, 0x11)
        h.clock.advance(10)
        h.emit(candidate, 0x22)
        return candidate
    }

    @Test
    fun scoReadyTargetWithNoPreferredDeviceRebuildsAndRecordsActualSourceAndRoutedDevice() {
        val h = harnessWithAudioDiagnostics()
        val pending = CaptureTarget(preferCommunicationSource = true, aecRequired = true, scoReady = false)
        val ready = CaptureTarget(preferCommunicationSource = true, aecRequired = true, scoReady = true)
        val old = h.startInitial(pending, "route-sco-pending:内置")
        h.clock.advance(20)
        h.emit(old, 0x11)
        assertEquals("LIVE", h.engine.phaseName())

        val candidate = switchAt500To(h, old, ready, "route-sco-ready:蓝牙耳机")
        assertTrue("old stopped only after the new unit was validated", old.stopped)
        assertSame(candidate, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())

        val snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        val rec = snap.rebuilds.single()
        assertEquals(ready, candidate.target)
        assertTrue(rec.reason.startsWith("route-sco-ready"))
        assertEquals(pending.identity, rec.prevDevice)
        assertEquals(ready.identity, rec.nextDevice)
        // Real transitions captured from AudioCapture.onRecordStarted via diagnostics.
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, rec.prevSource)
        assertEquals(16_000, rec.prevRate)
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, rec.nextSource)
        assertEquals(16_000, rec.nextRate)
        // Actual post-rebuild routed device (Bluetooth SCO, id 21) is recorded per rebuild.
        assertEquals(MicDeviceTypes.BLUETOOTH_SCO, rec.routedDeviceType)
        assertEquals(21, rec.routedDeviceId)
        // The wire summary shows the real source and device TYPE transition, no '?' and no names.
        assertEquals(
            "route-sco-ready src=7/16000->src=7/16000 dev=sys->sys routed=7",
            RebuildReasonSummary.of(rec),
        )
        val summary = RebuildReasonSummary.of(rec)
        assertTrue(summary.all { it.code in 0x20..0x7E })
        assertTrue(summary.length <= RebuildReasonSummary.MAX_CHARS)
        assertFalse(summary.contains("蓝"))
        assertFalse(summary.contains("内置"))
    }

    @Test
    fun scoTimeoutFallbackRebuildCarriesFailureReasonAndActualBuiltinDevice() {
        val h = harnessWithAudioDiagnostics()
        val pending = CaptureTarget(preferCommunicationSource = true, aecRequired = true, scoReady = false)
        val fallback = CaptureTarget(preferCommunicationSource = false, aecRequired = true, scoReady = false)
        val old = h.startInitial(pending, "route-sco-pending:蓝牙耳机")
        h.clock.advance(20)
        h.emit(old, 0x11)

        switchAt500To(h, old, fallback, "route-fail-sco-timeout-1-of-3:机身麦克风")

        val rec = h.snapshot().rebuilds.single()
        assertTrue("failure reason must be in the rebuild reason", rec.reason.startsWith("route-fail-sco-timeout-1-of-3"))
        assertEquals(pending.identity, rec.prevDevice)
        assertEquals(fallback.identity, rec.nextDevice)
        // Fallback still needs AEC and therefore uses VOICE_COMMUNICATION, but the ACTUAL routed
        // device is the built-in mic (type 15), not Bluetooth.
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, rec.nextSource)
        assertEquals(16_000, rec.nextRate)
        assertEquals(MicDeviceTypes.BUILTIN_MIC, rec.routedDeviceType)
        assertEquals(1, rec.routedDeviceId)
        assertEquals(
            "route-fail-sco-timeout-1-of-3 src=7/16000->src=7/16000 dev=sys->sys routed=15",
            RebuildReasonSummary.of(rec),
        )
        assertTrue(RebuildReasonSummary.of(rec).length <= RebuildReasonSummary.MAX_CHARS)
    }
}
