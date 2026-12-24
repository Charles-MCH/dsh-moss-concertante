package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * D: pure behaviour tests for the bounded Bluetooth first-playback start gate.
 * Time is virtual (injectable clock); no Android framework is touched.
 */
class PlaybackStartGateTest {

    private fun routeUpdate(
        bluetoothRoute: Boolean = false,
        bluetoothPending: Boolean = false,
        deviceType: Int = MicDeviceTypes.BUILTIN_MIC,
        scoReady: Boolean = false,
    ): MicRouteUpdate = MicRouteUpdate(
        revision = 1L,
        restartRevision = 1L,
        selectionKey = MicSelectionCodec.AUTO,
        deviceKey = if (bluetoothPending || bluetoothRoute) "bt-key" else "builtin-key",
        deviceName = if (bluetoothPending || bluetoothRoute) "蓝牙耳机麦克风" else "机身麦克风",
        deviceType = deviceType,
        devices = emptyList(),
        forced = bluetoothPending || bluetoothRoute,
        preferredDevice = null,
        routeLabel = "",
        notice = null,
        bluetoothRoute = bluetoothRoute,
        bluetoothPending = bluetoothPending,
        scoReady = scoReady,
    )

    @Test
    fun nonBluetoothTargetNeverWaitsAndReportsNoGateEvent() {
        var now = 1_000L
        val gate = BluetoothPlaybackGate(clock = { now })
        assertFalse(gate.arm(targetIsBluetooth = false, routeReady = false, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))
        assertFalse(gate.isWaiting)
        assertFalse(gate.onRouteUpdate(routeReady = false, targetStillBluetooth = false, outputRoutedType = -1))
        assertFalse("a late timeout must not fire for a non-Bluetooth call", gate.onTimeout())
        val snap = gate.snapshot()
        assertEquals(0L, snap.waitedMs)
        assertEquals("", snap.reason)
        assertFalse(snap.timedOut)
        assertFalse(snap.waiting)
    }

    @Test
    fun builtinWiredUsbTargetsAreNotBluetoothTargets() {
        for (type in listOf(
            MicDeviceTypes.BUILTIN_MIC,
            MicDeviceTypes.WIRED_HEADSET,
            MicDeviceTypes.USB_HEADSET,
            MicDeviceTypes.UNKNOWN,
        )) {
            val update = routeUpdate(deviceType = type)
            assertFalse("type=$type", BluetoothPlaybackGate.isBluetoothTarget(update))
            assertFalse("a distinct Bluetooth output must not gate a non-Bluetooth mic", BluetoothPlaybackGate.isRouteReady(update))
        }
        assertTrue(BluetoothPlaybackGate.isBluetoothTarget(routeUpdate(deviceType = MicDeviceTypes.BLUETOOTH_SCO)))
        assertTrue(BluetoothPlaybackGate.isBluetoothTarget(routeUpdate(bluetoothPending = true, deviceType = MicDeviceTypes.BLUETOOTH_SCO)))
        assertTrue(BluetoothPlaybackGate.isBluetoothTarget(routeUpdate(bluetoothRoute = true, scoReady = true, deviceType = MicDeviceTypes.BLUETOOTH_SCO)))
    }

    @Test
    fun bluetoothPendingHoldsPlaybackUntilRealRouteGroundTruthArrives() {
        var now = 10_000L
        val gate = BluetoothPlaybackGate(clock = { now })
        assertTrue(gate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))
        assertTrue(gate.isWaiting)
        var snap = gate.snapshot()
        assertEquals(0L, snap.waitedMs)
        assertEquals("bt-route-pending", snap.reason)
        assertFalse(snap.timedOut)
        assertTrue(snap.waiting)

        // A still-pending update (e.g. CONNECTING / inventory refresh) keeps the wait.
        now = 10_400L
        assertFalse(
            gate.onRouteUpdate(
                routeReady = false,
                targetStillBluetooth = true,
                outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE,
            ),
        )
        assertTrue(gate.isWaiting)
        assertEquals("waiting snapshots quantify the elapsed wait", 400L, gate.snapshot().waitedMs)

        // Real readiness (CONNECTED broadcast / AudioRecord routed match) starts the stable window.
        now = 10_650L
        assertFalse(
            gate.onRouteUpdate(
                routeReady = true,
                targetStillBluetooth = true,
                outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE,
            ),
        )
        snap = gate.snapshot()
        assertEquals(650L, snap.waitedMs)
        assertEquals("bt-route-settling", snap.reason)
        assertFalse(snap.timedOut)
        assertTrue(snap.waiting)
        assertEquals(250L, gate.readyStableRemainingMs())

        // Still inside the stable window: not opened yet.
        now = 10_899L
        assertFalse(gate.onReadyStableElapsed())
        assertEquals(1L, gate.readyStableRemainingMs())
        assertEquals("bt-route-settling", gate.snapshot().reason)
        assertTrue(gate.isWaiting)

        // READY stayed valid for the full 250 ms window: open as bt-route-ready.
        now = 10_900L
        assertTrue(gate.onReadyStableElapsed())
        snap = gate.snapshot()
        assertEquals(900L, snap.waitedMs)
        assertEquals("bt-route-ready", snap.reason)
        assertFalse(snap.timedOut)
        assertFalse(snap.waiting)

        // Opened once: a later drop/retry or a late timeout never re-gates this call.
        assertFalse(gate.onRouteUpdate(routeReady = false, targetStillBluetooth = true, outputRoutedType = -1))
        assertFalse(gate.onTimeout(nowMs = now + 5_000L))
        assertEquals("bt-route-ready", gate.snapshot().reason)
        assertEquals(900L, gate.snapshot().waitedMs)
        assertFalse(gate.snapshot().timedOut)
    }

    @Test
    fun boundedTimeoutOpensPlaybackAtTwoSecondsWithoutRouteGroundTruth() {
        var now = 50_000L
        val gate = BluetoothPlaybackGate(clock = { now })
        assertEquals("configured bound is ~2 s", 2_000L, BluetoothPlaybackGate.DEFAULT_TIMEOUT_MS)
        assertEquals(2_000L, gate.timeoutMs)
        assertTrue(gate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))
        now += 2_000L
        assertTrue(gate.onTimeout())
        val snap = gate.snapshot()
        assertEquals(2_000L, snap.waitedMs)
        assertEquals("timeout", snap.reason)
        assertTrue(snap.timedOut)
        assertFalse(snap.waiting)
        // A route that becomes ready after the timeout must not reset the timeout evidence.
        assertFalse(gate.onRouteUpdate(routeReady = true, targetStillBluetooth = true, outputRoutedType = MicDeviceTypes.BLUETOOTH_SCO))
        assertFalse(gate.onTimeout())
        assertEquals("timeout", gate.snapshot().reason)
        assertTrue(gate.snapshot().timedOut)
        assertEquals(2_000L, gate.snapshot().waitedMs)
    }

    @Test
    fun timeoutBoundIsConfigurable() {
        var now = 0L
        val gate = BluetoothPlaybackGate(timeoutMs = 750L, clock = { now })
        assertTrue(gate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = -1))
        now = 750L
        assertTrue(gate.onTimeout())
        assertEquals(750L, gate.snapshot().waitedMs)
        assertEquals("timeout", gate.snapshot().reason)
        assertTrue(gate.snapshot().timedOut)
    }

    @Test
    fun realBluetoothOutputRouteOpensTheGate() {
        var now = 100L
        val gate = BluetoothPlaybackGate(clock = { now })
        assertTrue(gate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))
        assertFalse("built-in output is not Bluetooth evidence", gate.onRouteUpdate(routeReady = false, targetStillBluetooth = true, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))
        now = 220L
        assertTrue(
            "the REAL playback track routed to Bluetooth opens the gate",
            gate.onRouteUpdate(routeReady = false, targetStillBluetooth = true, outputRoutedType = MicDeviceTypes.BLUETOOTH_SCO),
        )
        val snap = gate.snapshot()
        assertEquals(120L, snap.waitedMs)
        assertEquals("bt-output-routed", snap.reason)
        assertFalse(snap.timedOut)
    }

    @Test
    fun fallbackToBuiltinOpensTheGateImmediately() {
        var now = 200L
        val gate = BluetoothPlaybackGate(clock = { now })
        assertTrue(gate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))
        now = 280L
        assertTrue(gate.onRouteUpdate(routeReady = false, targetStillBluetooth = false, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))
        val snap = gate.snapshot()
        assertEquals(80L, snap.waitedMs)
        assertEquals("bt-route-fallback", snap.reason)
        assertFalse(snap.timedOut)
        assertFalse(snap.waiting)
    }

    @Test
    fun alreadyEffectiveBluetoothRouteDoesNotWait() {
        var now = 300L
        val readyGate = BluetoothPlaybackGate(clock = { now })
        assertFalse(readyGate.arm(targetIsBluetooth = true, routeReady = true, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))
        assertFalse(readyGate.isWaiting)
        assertFalse(readyGate.onTimeout())
        assertEquals(0L, readyGate.snapshot().waitedMs)
        assertEquals("", readyGate.snapshot().reason)
        assertFalse(readyGate.snapshot().timedOut)

        val outputGate = BluetoothPlaybackGate(clock = { now })
        assertFalse(outputGate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = MicDeviceTypes.BLUETOOTH_SCO))
        assertFalse(outputGate.isWaiting)
        assertFalse(outputGate.onTimeout())
        assertEquals(0L, outputGate.snapshot().waitedMs)
        assertEquals("", outputGate.snapshot().reason)
    }

    @Test
    fun readyRevokedByNonReadyUpdateInsideStableWindowKeepsHolding() {
        var now = 1_000L
        val gate = BluetoothPlaybackGate(clock = { now })
        assertTrue(gate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))
        now = 1_050L
        assertFalse(gate.onRouteUpdate(routeReady = true, targetStillBluetooth = true, outputRoutedType = -1))
        assertEquals("bt-route-settling", gate.snapshot().reason)

        // Android 11 legacy SCO: CONNECTED followed by DISCONNECTED / non-ready before the
        // stable window elapsed. The candidate is revoked; playback stays held.
        now = 1_180L
        assertFalse(
            gate.onRouteUpdate(routeReady = false, targetStillBluetooth = true, outputRoutedType = -1),
        )
        assertTrue(gate.isWaiting)
        assertEquals("bt-route-pending", gate.snapshot().reason)
        assertNull(gate.readyStableRemainingMs())
        assertFalse("revoked candidate must not open on its old timer", gate.onReadyStableElapsed(nowMs = 1_300L))
        assertEquals(180L, gate.snapshot().waitedMs)

        // A late re-CONNECTED starts a fresh full stable window.
        now = 1_400L
        assertFalse(gate.onRouteUpdate(routeReady = true, targetStillBluetooth = true, outputRoutedType = -1))
        now = 1_649L
        assertFalse(gate.onReadyStableElapsed())
        now = 1_650L
        assertTrue(gate.onReadyStableElapsed())
        val snap = gate.snapshot()
        assertEquals("bt-route-ready", snap.reason)
        assertEquals(650L, snap.waitedMs)
        assertFalse(snap.timedOut)
    }

    @Test
    fun temporaryFallbackWithRetryBudgetKeepsHoldingUntilRetryOrExhaustion() {
        var now = 2_000L
        val gate = BluetoothPlaybackGate(clock = { now })
        assertTrue(gate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))

        // First attempt fails (sco-error) before READY; budget remains and a cooldown retry is
        // scheduled. The non-Bluetooth fallback must NOT release playback.
        now = 2_100L
        assertFalse(
            gate.onRouteUpdate(
                routeReady = false,
                targetStillBluetooth = false,
                outputRoutedType = MicDeviceTypes.BUILTIN_SPEAKER,
                retryPending = true,
            ),
        )
        val waiting = gate.snapshot()
        assertTrue(waiting.waiting)
        assertEquals("bt-retry-wait", waiting.reason)
        assertEquals(100L, waiting.waitedMs)

        // Retry reaches READY: still needs the stable window.
        now = 3_100L
        assertFalse(
            gate.onRouteUpdate(
                routeReady = true,
                targetStillBluetooth = true,
                outputRoutedType = -1,
                retryPending = false,
            ),
        )
        assertEquals("bt-route-settling", gate.snapshot().reason)
        now = 3_350L
        assertTrue(gate.onReadyStableElapsed())
        val snap = gate.snapshot()
        assertEquals("bt-route-ready", snap.reason)
        assertEquals(1_350L, snap.waitedMs)
        assertFalse(snap.timedOut)
    }

    @Test
    fun fallbackOpensOnceRetryBudgetIsExhausted() {
        var now = 5_000L
        val gate = BluetoothPlaybackGate(clock = { now })
        assertTrue(gate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = -1))
        now = 5_100L
        assertFalse(
            gate.onRouteUpdate(
                routeReady = false,
                targetStillBluetooth = false,
                outputRoutedType = MicDeviceTypes.BUILTIN_SPEAKER,
                retryPending = true,
            ),
        )
        assertTrue(gate.isWaiting)
        now = 6_100L
        assertTrue(
            "budget exhausted: no retry left, fallback opens the gate",
            gate.onRouteUpdate(
                routeReady = false,
                targetStillBluetooth = false,
                outputRoutedType = MicDeviceTypes.BUILTIN_SPEAKER,
                retryPending = false,
            ),
        )
        val snap = gate.snapshot()
        assertEquals("bt-route-fallback", snap.reason)
        assertEquals(1_100L, snap.waitedMs)
        assertFalse(snap.timedOut)
    }

    @Test
    fun timeoutDuringStableWindowOpensUnconditionallyAsTimeout() {
        var now = 8_000L
        val gate = BluetoothPlaybackGate(clock = { now })
        assertTrue(gate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = -1))
        now = 9_900L
        assertFalse(gate.onRouteUpdate(routeReady = true, targetStillBluetooth = true, outputRoutedType = -1))
        assertTrue(gate.isWaiting)
        now = 10_000L
        assertTrue("overall 2 s bound wins over a still-settling READY", gate.onTimeout())
        val snap = gate.snapshot()
        assertEquals("timeout", snap.reason)
        assertTrue(snap.timedOut)
        assertEquals(2_000L, snap.waitedMs)
        assertFalse(snap.waiting)
        assertNull(gate.readyStableRemainingMs())
        assertFalse(gate.onReadyStableElapsed(nowMs = 11_000L))
    }

    @Test
    fun bluetoothTypeClassificationIsScopedToBluetoothDevicesOnly() {
        for (type in listOf(MicDeviceTypes.BLUETOOTH_SCO, MicDeviceTypes.BLUETOOTH_A2DP, MicDeviceTypes.BLE_HEADSET, MicDeviceTypes.BLE_SPEAKER)) {
            assertTrue("BT output type=$type", BluetoothPlaybackGate.isBluetoothOutputType(type))
        }
        for (type in listOf(MicDeviceTypes.BUILTIN_EARPIECE, MicDeviceTypes.BUILTIN_SPEAKER, MicDeviceTypes.WIRED_HEADSET, MicDeviceTypes.USB_HEADSET, MicDeviceTypes.UNKNOWN, -1)) {
            assertFalse("non-BT output type=$type", BluetoothPlaybackGate.isBluetoothOutputType(type))
        }
        assertTrue(BluetoothPlaybackGate.isRouteReady(routeUpdate(scoReady = true, bluetoothRoute = true, deviceType = MicDeviceTypes.BLUETOOTH_SCO)))
        assertFalse("pending is not ready", BluetoothPlaybackGate.isRouteReady(routeUpdate(bluetoothPending = true, deviceType = MicDeviceTypes.BLUETOOTH_SCO)))
    }
}
