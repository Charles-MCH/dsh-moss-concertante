package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * H5 behavioural tests for Bluetooth call-audio routing with a fake AudioManager ops sink.
 *
 * API 31+: `setCommunicationDevice(bt)` is the only output selector. Android 12+ implements
 * the deprecated `setSpeakerphoneOn` through communication-device selection (`false` clears
 * the device), so the ready path must NEVER call it (nor while SCO is still pending).
 * API < 31 keeps the legacy sequence: MODE_IN_COMMUNICATION -> speakerphone off ->
 * startBluetoothSco -> stop/restore on teardown.
 */
class BluetoothRouteAudioTest {

    private class FakeAudioOps : BluetoothAudioOps<String> {
        val calls = MutableList<String>(0) { "" }.toMutableList()
        var setCommunicationResult: Boolean = true
        var throwOnStartSco: Boolean = false
        var throwOnSetMode: Boolean = false

        override fun setMode(mode: Int) {
            calls += "setMode($mode)"
            if (throwOnSetMode) throw IllegalStateException("oem rejected mode")
        }

        override fun setSpeakerphoneOn(on: Boolean) {
            calls += "setSpeakerphoneOn($on)"
        }

        override fun setCommunicationDevice(device: String): Boolean {
            calls += "setCommunicationDevice($device)"
            return setCommunicationResult
        }

        override fun clearCommunicationDevice() {
            calls += "clearCommunicationDevice"
        }

        override fun startBluetoothSco() {
            calls += "startBluetoothSco"
            if (throwOnStartSco) throw IllegalStateException("oem rejected sco")
        }

        override fun stopBluetoothSco() {
            calls += "stopBluetoothSco"
        }

        override fun setBluetoothScoOn(on: Boolean) {
            calls += "setBluetoothScoOn($on)"
        }
    }

    @Test
    fun api31SelectedCommunicationDeviceSurvivesPendingAndReadyWithoutSetSpeakerphoneOn() {
        val ops = FakeAudioOps()
        val route = BluetoothAudioRoute(api31 = true, ops = ops)
        assertTrue(route.selectCommunicationDevice("bt-sco"))
        route.onBluetoothPending()
        route.onBluetoothRouteReady()
        // Repeated refresh ticks while ready must not change the selected output either.
        route.onBluetoothRouteReady()

        assertEquals("setCommunicationDevice(bt-sco)", ops.calls.first())
        assertTrue(ops.calls.contains("setMode(3)"))
        assertFalse("API 31+ must never call setSpeakerphoneOn", ops.calls.any { it.startsWith("setSpeakerphoneOn") })
        assertFalse("the selected communication device must not be cleared", ops.calls.contains("clearCommunicationDevice"))
        assertFalse(ops.calls.contains("startBluetoothSco"))
        assertFalse(ops.calls.contains("stopBluetoothSco"))
    }

    @Test
    fun api31DeactivateOnlyClearsCommunicationDeviceAndNeverTouchesSpeakerphone() {
        val ops = FakeAudioOps()
        val route = BluetoothAudioRoute(api31 = true, ops = ops)
        route.selectCommunicationDevice("bt-sco")
        route.onBluetoothRouteReady()
        ops.calls.clear()

        route.deactivate(hadCommunicationRoute = true, legacyScoStarted = false)
        assertEquals(listOf("clearCommunicationDevice"), ops.calls)
        assertFalse(ops.calls.any { it.startsWith("setSpeakerphoneOn") })

        ops.calls.clear()
        route.deactivate(hadCommunicationRoute = false, legacyScoStarted = true)
        assertTrue("nothing to clear when no communication route was selected", ops.calls.isEmpty())
    }

    @Test
    fun api31SelectCommunicationDeviceReturnsFalseSoTheManagerCanRetry() {
        val ops = FakeAudioOps()
        ops.setCommunicationResult = false
        val route = BluetoothAudioRoute(api31 = true, ops = ops)
        assertFalse(route.selectCommunicationDevice("bt-sco"))
        assertEquals(listOf("setCommunicationDevice(bt-sco)"), ops.calls)
        // Legacy entry is never taken on API 31+.
        assertFalse(route.enterLegacySco())
        assertEquals(listOf("setCommunicationDevice(bt-sco)"), ops.calls)
    }

    @Test
    fun legacyScoStartUsesModeThenSpeakerOffThenStartBluetoothScoInOrder() {
        val ops = FakeAudioOps()
        val route = BluetoothAudioRoute(api31 = false, ops = ops)
        assertTrue(route.enterLegacySco())
        assertEquals(
            listOf(
                "setMode(3)",
                "setSpeakerphoneOn(false)",
                "startBluetoothSco",
                "setBluetoothScoOn(true)",
            ),
            ops.calls,
        )
        assertFalse(route.selectCommunicationDevice("bt-sco"))
        assertFalse(ops.calls.contains("setCommunicationDevice(bt-sco)"))
    }

    @Test
    fun legacyPendingKeepsSpeakerphoneOffAndReadyTurnsItOff() {
        val ops = FakeAudioOps()
        val route = BluetoothAudioRoute(api31 = false, ops = ops)

        route.onBluetoothPending()
        // 8a46d9b behaviour restored: while legacy SCO is pending the speakerphone stays off
        // (enterLegacySco set it false); the pending tick must NEVER turn the loudspeaker on.
        assertEquals(listOf("setMode(3)"), ops.calls)
        assertFalse("pending must never call setSpeakerphoneOn(true)", ops.calls.contains("setSpeakerphoneOn(true)"))

        ops.calls.clear()
        route.onBluetoothRouteReady()
        assertEquals(listOf("setMode(3)", "setSpeakerphoneOn(false)"), ops.calls)
        assertFalse(ops.calls.contains("setSpeakerphoneOn(true)"))

        ops.calls.clear()
        route.deactivate(hadCommunicationRoute = true, legacyScoStarted = true)
        assertEquals(listOf("stopBluetoothSco", "setBluetoothScoOn(false)"), ops.calls)
        assertFalse(ops.calls.contains("clearCommunicationDevice"))
    }

    @Test
    fun legacyStartFailureReturnsFalseAndDoesNotMarkScoStarted() {
        val ops = FakeAudioOps()
        ops.throwOnStartSco = true
        val route = BluetoothAudioRoute(api31 = false, ops = ops)
        assertFalse(route.enterLegacySco())
        assertEquals(listOf("setMode(3)", "setSpeakerphoneOn(false)", "startBluetoothSco"), ops.calls)
        assertFalse(ops.calls.contains("setBluetoothScoOn(true)"))

        ops.calls.clear()
        route.deactivate(hadCommunicationRoute = false, legacyScoStarted = false)
        assertTrue("nothing to tear down when SCO never started", ops.calls.isEmpty())
    }

    @Test
    fun legacyRetryCanKeepTheActiveLoudspeakerAndOnlyRestartsScoUntilReady() {
        val ops = FakeAudioOps()
        val route = BluetoothAudioRoute(api31 = false, ops = ops)
        // First attempt: the original sequence (speakerphone off while connecting).
        assertTrue(route.enterLegacySco())
        assertEquals(
            listOf("setMode(3)", "setSpeakerphoneOn(false)", "startBluetoothSco", "setBluetoothScoOn(true)"),
            ops.calls,
        )

        // H1 automatic retry while the loudspeaker fallback is already audible: mode + SCO only.
        ops.calls.clear()
        assertTrue(route.enterLegacySco(keepSpeakerphone = true))
        assertEquals(
            listOf("setMode(3)", "startBluetoothSco", "setBluetoothScoOn(true)"),
            ops.calls,
        )
        assertFalse("retry must not change the speakerphone path",
            ops.calls.any { it.startsWith("setSpeakerphoneOn") })

        // While still pending no speakerphone call is made either.
        ops.calls.clear()
        route.onBluetoothPending()
        assertEquals(listOf("setMode(3)"), ops.calls)

        // Only a really ready SCO route turns the speakerphone off for the headset.
        ops.calls.clear()
        route.onBluetoothRouteReady()
        assertEquals(listOf("setMode(3)", "setSpeakerphoneOn(false)"), ops.calls)
    }

    @Test
    fun legacyRetryWithKeepSpeakerphoneDoesNotTouchSpeakerphoneOnStartFailureEither() {
        val ops = FakeAudioOps()
        ops.throwOnStartSco = true
        val route = BluetoothAudioRoute(api31 = false, ops = ops)
        assertFalse(route.enterLegacySco(keepSpeakerphone = true))
        assertEquals(listOf("setMode(3)", "startBluetoothSco"), ops.calls)
        assertFalse(ops.calls.any { it.startsWith("setSpeakerphoneOn") })
    }

    @Test
    fun oemModeRejectionIsIgnoredAndDoesNotPreventBluetoothRouting() {
        val ops = FakeAudioOps()
        ops.throwOnSetMode = true
        val api31 = BluetoothAudioRoute(api31 = true, ops = ops)
        api31.onBluetoothPending()
        api31.onBluetoothRouteReady()
        assertEquals(listOf("setMode(3)", "setMode(3)"), ops.calls)
        assertFalse(ops.calls.any { it.startsWith("setSpeakerphoneOn") })

        val legacyOps = FakeAudioOps()
        legacyOps.throwOnSetMode = true
        val legacy = BluetoothAudioRoute(api31 = false, ops = legacyOps)
        // enterLegacySco catches a failing mode setter and reports failure so the manager
        // can fall back to a working non-Bluetooth route.
        assertFalse(legacy.enterLegacySco())
    }
}
