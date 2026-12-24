package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Behaviour tests for the new-call Bluetooth first-route regression, driving the real
 * [MicRouteController] decision loop with a FAKE AudioManager ([FakeAudioManager]) and a
 * virtual-time scheduler. No Android framework is touched.
 *
 * Covered user-visible regressions:
 *  1. API < 31: while legacy SCO is pending the loudspeaker is NEVER turned on
 *     (setSpeakerphoneOn(true) is only called by the built-in fallback), and SCO ready keeps it off.
 *  2. SCO timeout falls back to built-in mic + loudspeaker, but the Bluetooth key is only
 *     excluded for a cooldown and is then retried automatically (bounded per call; manual
 *     re-select clears it immediately). H1: that automatic retry must NOT change the audio
 *     path that is already in effect - the loudspeaker stays on until SCO is really ready.
 *     M1: the per-call attempt budget is NOT reset by a ready route; repeated ready→drop
 *     cycles stop after maxAttempts.
 *  3. A pending→ready transition with preferredDevice still null (SCO CONNECTED broadcast
 *     before the SCO input is enumerated) still requests a capture rebuild (restartRevision).
 *     M3: a pending↔fallback flip with the same effective candidate plan (both AEC-required →
 *     VOICE_COMMUNICATION first) must NOT request a rebuild.
 */
class MicRouteControllerTest {

    /** Records every AudioManager call so the tests can assert the exact speaker/SCO sequence. */
    private class FakeAudioManager : RouteAudioPort {
        val calls = ArrayList<String>()
        override var audioMode: Int = 0
        override var speakerphoneActive: Boolean = false
        val inputs = ArrayList<RouteDeviceRef>()
        val outputs = ArrayList<RouteDeviceRef>()
        var communicationDeviceResult: Boolean = true
        /**
         * When true the fake models the platform contract that a communication-device
         * selection is only accepted while this app owns MODE_IN_COMMUNICATION.
         */
        var requireCommunicationModeForDevice: Boolean = false
        /** Result of every setCommunicationDevice() call, in order. */
        val deviceSelectionResults = ArrayList<Boolean>()

        override fun inventory(): List<MicRouteEntry> =
            MicRouteInventory.build(inputs.toList(), outputs.toList())

        override fun setMode(mode: Int) {
            calls += "setMode($mode)"
            this.audioMode = mode
        }

        override fun setSpeakerphoneOn(on: Boolean) {
            calls += "setSpeakerphoneOn($on)"
            speakerphoneActive = on
        }

        override fun setCommunicationDevice(device: RouteDeviceRef): Boolean {
            calls += "setCommunicationDevice(${device.id})"
            val accepted = communicationDeviceResult &&
                (!requireCommunicationModeForDevice ||
                    audioMode == CallAudioPathPolicy.MODE_IN_COMMUNICATION)
            deviceSelectionResults += accepted
            return accepted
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

        /** Fires every scheduled task whose deadline is <= [targetMs], in time order. */
        fun advanceTo(targetMs: Long) {
            var guard = 0
            while (guard++ < 10_000) {
                val next = entries.filter { it.dueAtMs <= targetMs }.minByOrNull { it.dueAtMs } ?: break
                entries.remove(next)
                clock.now = maxOf(clock.now, next.dueAtMs)
                next.task()
            }
            if (clock.now < targetMs) clock.now = targetMs
        }
    }

    private class MemoryStorage(var raw: String? = MicSelectionCodec.AUTO) : MicSelectionStorage {
        override fun readMicSelection(): String? = raw
        override fun writeMicSelection(value: String): Boolean {
            raw = value
            return true
        }
    }

    private class Harness(api31: Boolean = false) {
        val clock = TestCaptureClock()
        val scheduler = VirtualScheduler(clock)
        val audio = FakeAudioManager()
        val storage = MemoryStorage()
        val updates = ArrayList<MicRouteUpdate>()
        val snapshots = ArrayList<MicUiSnapshot>()
        var allowed = true

        val controller = MicRouteController(
            api31 = api31,
            audioPort = audio,
            store = MicSelectionStore(storage),
            scheduler = scheduler,
            clock = { clock.now },
            bluetoothAllowed = { allowed },
            onSnapshot = { snapshots += it },
            // Production defaults: timeout 6 s, later cooldown 8 s, maxAttempts 3,
            // firstCooldownMs 1.0 s (shortened from 2.5 s).
            retryPolicy = BluetoothRouteFailurePolicy(
                timeoutMs = 6_000L,
                cooldownMs = 8_000L,
                maxAttempts = 3,
            ),
        )

        init {
            audio.inputs += RouteDeviceRef(1, MicDeviceTypes.BUILTIN_MIC, "", "Built-in Mic")
            // A connected Bluetooth headset shows up as an output even before SCO is active.
            audio.outputs += RouteDeviceRef(20, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB:CC:DD:EE:01", "Buds")
            controller.init()
        }

        fun attach() {
            controller.attach(MicRouteListener { updates += it })
        }

        fun addScoInput() {
            audio.inputs += RouteDeviceRef(21, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB:CC:DD:EE:01", "Buds")
            controller.onAudioDevicesChanged("devices-added")
        }

        fun removeScoInput() {
            audio.inputs.removeAll { it.type == MicDeviceTypes.BLUETOOTH_SCO }
            controller.onAudioDevicesChanged("devices-removed")
        }

        val last: MicRouteUpdate get() = updates.last()
    }

    @Test
    fun api30PendingNeverTurnsSpeakerphoneOnAndReadyKeepsItOff() {
        val h = Harness(api31 = false)
        h.attach()
        val pending = h.last
        assertTrue(pending.bluetoothPending)
        assertFalse(pending.bluetoothRoute)
        assertFalse(pending.scoReady)
        assertNull(pending.preferredDevice)
        assertTrue(h.audio.calls.contains("startBluetoothSco"))
        // The pending tick must not turn the loudspeaker on after startBluetoothSco().
        assertFalse("pending/attach must never call setSpeakerphoneOn(true): ${h.audio.calls}",
            h.audio.calls.contains("setSpeakerphoneOn(true)"))
        assertFalse("speakerphone must stay off while SCO is connecting", h.audio.speakerphoneActive)
        // enterLegacySco put the call in the communication path with the speaker off.
        assertEquals(3, h.audio.audioMode)
        assertTrue(h.audio.calls.contains("setSpeakerphoneOn(false)"))

        // SCO becomes ready (input enumerated + broadcast): ready keeps speakerphone off.
        h.addScoInput()
        h.controller.onScoConnected()
        val ready = h.last
        assertTrue(ready.bluetoothRoute)
        assertTrue(ready.scoReady)
        assertFalse(ready.bluetoothPending)
        assertEquals(MicDeviceTypes.BLUETOOTH_SCO, ready.preferredDevice?.type)
        assertTrue("pending->ready must request a rebuild", ready.restartRevision > pending.restartRevision)
        assertFalse("SCO ready must not turn the loudspeaker on either", h.audio.calls.contains("setSpeakerphoneOn(true)"))
        assertFalse(h.audio.speakerphoneActive)

        // Call end restores the pre-call mode/speakerphone and stops SCO.
        h.controller.detach()
        assertTrue(h.audio.calls.contains("stopBluetoothSco"))
        assertEquals(0, h.audio.audioMode)
        assertFalse(h.audio.speakerphoneActive)
    }

    @Test
    fun scoTimeoutFallsBackToLoudspeakerThenCooldownAutoRetriesWithoutUserAction() {
        val h = Harness(api31 = false)
        h.attach()
        assertTrue(h.last.bluetoothPending)
        val pending = h.last
        assertEquals(1, h.audio.count("startBluetoothSco"))

        h.scheduler.advanceTo(5_999L)
        assertTrue("still pending before the relaxed timeout", h.last.bluetoothPending)
        h.scheduler.advanceTo(6_000L)

        val fallback = h.last
        assertFalse(fallback.bluetoothPending)
        assertFalse(fallback.bluetoothRoute)
        assertFalse(fallback.scoReady)
        assertNull(fallback.preferredDevice)
        assertEquals(MicDeviceTypes.BUILTIN_MIC, fallback.deviceType)
        assertTrue("built-in fallback turns the loudspeaker on", h.audio.calls.contains("setSpeakerphoneOn(true)"))
        assertTrue(h.audio.speakerphoneActive)
        assertTrue(h.audio.calls.contains("stopBluetoothSco"))
        assertTrue("failure reason must be visible: '${fallback.routeFailReason}'",
            fallback.routeFailReason.contains("sco-timeout"))
        assertEquals("bt-sco-route-failed", fallback.noticeCode)
        // M3: the built-in fallback plans the same effective AudioRecord configuration as the
        // pending target (both require AEC -> VOICE_COMMUNICATION first), so it must NOT bump
        // restartRevision / rebuild capture.
        assertEquals(
            "pending->fallback is not an effective capture change",
            pending.restartRevision,
            fallback.restartRevision,
        )

        // During the FIRST cooldown (1.0 s) there is no SCO retry.
        h.scheduler.advanceTo(6_000L + 999L)
        assertEquals(1, h.audio.count("startBluetoothSco"))

        // Cooldown elapsed: the controller retries automatically, no manual "auto" tap.
        h.scheduler.advanceTo(6_000L + 1_000L)
        val retry = h.last
        assertTrue("cooldown expiry must restart SCO automatically", retry.bluetoothPending)
        assertEquals(2, h.audio.count("startBluetoothSco"))
        // H1: the automatic retry must not move the audio the user is already hearing from the
        // loudspeaker to the earpiece while SCO is connecting.
        assertTrue("H1: automatic retry keeps the active loudspeaker fallback", h.audio.speakerphoneActive)
        val secondStart = h.audio.calls.indexOfLast { it == "startBluetoothSco" }
        assertFalse(
            "H1: automatic retry must not call setSpeakerphoneOn(false): ${h.audio.calls.drop(secondStart)}",
            h.audio.calls.drop(secondStart).contains("setSpeakerphoneOn(false)"),
        )
        assertTrue("retry only re-enters the communication mode + restarts SCO",
            h.audio.calls.drop(secondStart).contains("setMode(3)"))
        assertEquals(
            "M3: retry pending reuses the fallback target, no extra rebuild",
            fallback.restartRevision,
            retry.restartRevision,
        )

        // SCO becomes ready on the retry: real Bluetooth mic is selected, the speakerphone is
        // switched off for the headset and the stale failure token is cleared (L1).
        val offBeforeReady = h.audio.count("setSpeakerphoneOn(false)")
        h.addScoInput()
        h.controller.onScoConnected()
        val ready = h.last
        assertTrue(ready.scoReady)
        assertEquals(MicDeviceTypes.BLUETOOTH_SCO, ready.preferredDevice?.type)
        assertFalse("H1: ready switches the loudspeaker off for the SCO route", h.audio.speakerphoneActive)
        assertTrue("ready turns the speakerphone off", h.audio.count("setSpeakerphoneOn(false)") > offBeforeReady)
        assertFalse("L1: failure token must be cleared once ready: '${ready.routeFailReason}'",
            ready.routeFailReason.isNotEmpty())
        assertTrue(ready.restartRevision > retry.restartRevision)
        // A: the failure HISTORY survives the ready transition and the L1 reset.
        assertEquals("sco-timeout-1-of-3", ready.lastRouteFailure)
        assertEquals(6_000L, ready.lastRouteFailureAt)
    }

    @Test
    fun api30AutomaticRetryAfterFallbackNeverMovesAudioToEarpieceUntilReady() {
        val h = Harness(api31 = false)
        h.attach()
        assertTrue(h.last.bluetoothPending)
        assertFalse("first attempt pending: speakerphone off is the accepted initial state",
            h.audio.speakerphoneActive)

        // t=6s timeout -> built-in fallback + loudspeaker.
        h.scheduler.advanceTo(6_000L)
        assertFalse(h.last.bluetoothPending)
        assertTrue(h.audio.speakerphoneActive)
        val speakerOffAfterFallbackIndex = h.audio.calls.size

        // Whole pending window of the first automatic retry (t=7.0s .. just before t=13.0s):
        // the already effective loudspeaker path must stay untouched.
        h.scheduler.advanceTo(7_000L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(2, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(12_999L)
        assertTrue("H1: speakerphone must still be active during the retry pending window",
            h.audio.speakerphoneActive)
        assertFalse("H1: retry must not call setSpeakerphoneOn(false): ${h.audio.calls.drop(speakerOffAfterFallbackIndex)}",
            h.audio.calls.drop(speakerOffAfterFallbackIndex).contains("setSpeakerphoneOn(false)"))
        assertTrue("H1: retry must not call setSpeakerphoneOn(true) either",
            !h.audio.calls.drop(speakerOffAfterFallbackIndex).contains("setSpeakerphoneOn(true)"))

        // t=13.0s timeout again -> fallback still on the loudspeaker; second automatic retry at
        // t=21.0s (8 s long cooldown) behaves the same (no earpiece window).
        h.scheduler.advanceTo(13_000L)
        assertFalse(h.last.bluetoothPending)
        assertTrue(h.audio.speakerphoneActive)
        h.scheduler.advanceTo(21_000L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(3, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(26_999L)
        assertTrue("H1: second automatic retry keeps the loudspeaker too", h.audio.speakerphoneActive)
        assertFalse(h.audio.calls.drop(speakerOffAfterFallbackIndex).contains("setSpeakerphoneOn(false)"))

        // Only a really ready SCO route turns the loudspeaker off (Bluetooth headset output).
        h.addScoInput()
        h.controller.onScoConnected()
        assertTrue(h.last.scoReady)
        assertFalse("ready switches the output to the Bluetooth headset", h.audio.speakerphoneActive)
        assertTrue(h.audio.calls.drop(speakerOffAfterFallbackIndex).count { it == "setSpeakerphoneOn(false)" } >= 1)
        assertTrue(h.last.routeFailReason.isEmpty())
    }

    @Test
    fun readyThenDropCyclesCountAgainstThePerCallBudgetAndStopAutomatically() {
        val h = Harness(api31 = false)
        h.attach()
        h.scheduler.advanceTo(1_500L)
        h.addScoInput()
        h.controller.onScoConnected()
        assertTrue(h.last.scoReady)
        assertEquals(1, h.audio.count("startBluetoothSco"))
        assertFalse(h.audio.speakerphoneActive)
        val callsBeforeDrop = h.audio.calls.size

        // Drop #1 after a ready route: ready must NOT have reset the per-call attempt budget.
        h.controller.onScoDisconnected()
        assertFalse(h.last.bluetoothRoute)
        assertFalse(h.last.bluetoothPending)
        assertEquals("sco-dropped-1-of-3", h.last.routeFailReason)
        assertEquals("sco-dropped-1-of-3", h.last.lastRouteFailure)
        assertEquals(1_500L, h.last.lastRouteFailureAt)
        assertEquals(MicDeviceTypes.BUILTIN_MIC, h.last.deviceType)
        assertNull(h.last.preferredDevice)
        // C: the automatic retry cycle stays QUIET: the built-in capture fallback must NOT
        // switch the loudspeaker on while a retry is still available.
        assertFalse("C: no loudspeaker after a transient SCO drop", h.audio.speakerphoneActive)
        assertTrue(
            "C: the quiet fallback makes no speakerphone call at all: ${h.audio.calls.drop(callsBeforeDrop)}",
            h.audio.calls.drop(callsBeforeDrop).none { it.startsWith("setSpeakerphoneOn") },
        )
        assertTrue("the dead SCO link is torn down", h.audio.count("stopBluetoothSco") >= 1)

        // First (short) cooldown is 1.0 s -> retry #2 starts PENDING, still quiet.
        h.scheduler.advanceTo(2_499L)
        assertEquals(1, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(2_500L)
        assertTrue(h.last.bluetoothPending)
        assertFalse(h.last.scoReady)
        assertEquals(2, h.audio.count("startBluetoothSco"))
        assertFalse("C/H1: retry pending keeps the earpiece, never turns the loudspeaker on",
            h.audio.speakerphoneActive)
        assertTrue("no setSpeakerphoneOn at all during drop recovery: ${h.audio.calls.drop(callsBeforeDrop)}",
            h.audio.calls.drop(callsBeforeDrop).none { it.startsWith("setSpeakerphoneOn") })

        // C: the SCO input entry of the DEAD link is still listed in this fake inventory and
        // must NOT be accepted as readiness for the retried attempt.
        h.controller.onAudioDevicesChanged("devices-added")
        assertTrue("stale SCO input from the dead link is not readiness", h.last.bluetoothPending)
        assertFalse(h.last.scoReady)

        // A fresh CONNECTED broadcast of the retried link makes it really ready again.
        h.controller.onScoConnected()
        assertTrue("retry #2 becomes ready on the fresh CONNECTED broadcast", h.last.scoReady)
        assertEquals(MicDeviceTypes.BLUETOOTH_SCO, h.last.preferredDevice?.type)
        assertEquals(1_500L, h.last.lastRouteFailureAt)
        assertEquals("", h.last.routeFailReason)
        assertEquals("sco-dropped-1-of-3", h.last.lastRouteFailure)
        assertFalse(h.audio.speakerphoneActive)
        assertTrue("still zero loudspeaker calls in the whole drop recovery: ${h.audio.calls}",
            h.audio.calls.none { it == "setSpeakerphoneOn(true)" })

        // Drop #2 after ready.
        h.controller.onScoDisconnected()
        assertEquals("sco-dropped-2-of-3", h.last.routeFailReason)
        assertEquals(2_500L, h.last.lastRouteFailureAt)
        assertFalse("C: drop #2 falls back quietly too", h.audio.speakerphoneActive)
        // Later retries keep the 8 s cooldown: 2.5 s + 8 s = 10.5 s.
        h.scheduler.advanceTo(10_499L)
        assertEquals(2, h.audio.count("startBluetoothSco"))
        assertFalse(h.last.bluetoothPending)
        h.scheduler.advanceTo(10_500L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(3, h.audio.count("startBluetoothSco"))
        assertFalse("C: retry #3 pending is still on the earpiece", h.audio.speakerphoneActive)
        h.controller.onScoConnected()
        assertTrue(h.last.scoReady)
        assertEquals(3, h.audio.count("startBluetoothSco"))
        assertFalse(h.audio.speakerphoneActive)
        assertTrue("no loudspeaker during any drop retry",
            h.audio.calls.none { it == "setSpeakerphoneOn(true)" })

        // Drop #3: the third attempt was the last one allowed for this key in this call. With
        // no automatic retry left the fallback is FINAL and must turn the loudspeaker on so
        // the user can still hear the call.
        h.controller.onScoDisconnected()
        assertFalse(h.last.bluetoothRoute)
        assertFalse(h.last.bluetoothPending)
        assertEquals("sco-dropped-3-exhausted", h.last.routeFailReason)
        assertEquals("sco-dropped-3-exhausted", h.last.lastRouteFailure)
        assertEquals(10_500L, h.last.lastRouteFailureAt)
        assertTrue(h.audio.speakerphoneActive)
        assertTrue("the exhausted final fallback turns the loudspeaker on",
            h.audio.calls.contains("setSpeakerphoneOn(true)"))

        // No more automatic retry, however long the call runs.
        h.scheduler.advanceTo(600_000L)
        assertEquals(3, h.audio.count("startBluetoothSco"))
        assertFalse(h.last.bluetoothRoute)
        assertFalse(h.last.bluetoothPending)

        // Manual re-select re-arms a fresh per-call budget.
        h.controller.onSelect(true)
        // Inventory alone is only a candidate signal: the re-armed attempt starts pending and
        // needs real CONNECTED evidence before it is ready again.
        assertTrue(h.last.bluetoothPending)
        assertFalse(h.last.scoReady)
        assertEquals(4, h.audio.count("startBluetoothSco"))
        h.controller.onScoConnected()
        assertTrue(h.last.scoReady)
        assertEquals(4, h.audio.count("startBluetoothSco"))
    }

    @Test
    fun detachCancelsTheCooldownRetryTimerAndRestoresCallAudioState() {
        val h = Harness(api31 = false)
        h.attach()
        h.scheduler.advanceTo(6_000L)
        assertFalse(h.last.bluetoothPending)
        assertTrue(h.audio.speakerphoneActive)
        val updatesAtDetach = h.updates.size
        val scoStartsAtDetach = h.audio.count("startBluetoothSco")

        h.controller.detach()
        assertEquals("detach stops SCO", 1, h.audio.count("stopBluetoothSco"))
        assertEquals("detach restores MODE_NORMAL", 0, h.audio.audioMode)
        assertFalse("detach restores the pre-call speakerphone state", h.audio.speakerphoneActive)

        // Long after the cooldown would have expired: nothing fires.
        h.scheduler.advanceTo(600_000L)
        assertEquals(scoStartsAtDetach, h.audio.count("startBluetoothSco"))
        assertEquals(updatesAtDetach, h.updates.size)
        assertFalse(h.audio.speakerphoneActive)
        assertEquals(0, h.audio.audioMode)
    }

    @Test
    fun scoRetriesAreBoundedPerCallAndManualSelectClearsTheCooldown() {
        val h = Harness(api31 = false)
        h.attach()
        // attempt #1 at t=0 -> timeout 6000 -> first cooldown 1.0s -> retry at 7000 (#2)
        // -> timeout 13000 -> long cooldown 8s -> retry at 21000 (#3) -> timeout 27000
        // -> exhausted for this call.
        h.scheduler.advanceTo(6_000L)
        assertTrue(h.last.routeFailReason.contains("sco-timeout"))
        h.scheduler.advanceTo(7_000L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(2, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(13_000L)
        assertFalse(h.last.bluetoothPending)
        h.scheduler.advanceTo(21_000L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(3, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(27_000L)
        val exhausted = h.last
        assertFalse(exhausted.bluetoothPending)
        assertTrue("exhausted token expected, got '${exhausted.routeFailReason}'",
            exhausted.routeFailReason.contains("exhausted"))
        // A: the last failure (exhausted token + time) is also the per-call history.
        assertEquals("sco-timeout-3-exhausted", exhausted.lastRouteFailure)
        assertEquals(27_000L, exhausted.lastRouteFailureAt)

        // No infinite retry storm: nothing more is scheduled for the rest of the call.
        h.scheduler.advanceTo(600_000L)
        assertEquals(3, h.audio.count("startBluetoothSco"))

        // The user re-selecting "auto" clears the per-call exclusion immediately.
        h.controller.onSelect(true)
        assertTrue(h.last.bluetoothPending)
        assertEquals(4, h.audio.count("startBluetoothSco"))
    }

    @Test
    fun scoReadyWithPreferredStillNullRequestsARebuildAndApi31NeverTouchesSpeakerphone() {
        val h = Harness(api31 = true)
        h.attach()
        val pending = h.last
        assertTrue(pending.bluetoothPending)
        assertNull(pending.preferredDevice)
        assertFalse(pending.scoReady)
        assertTrue(h.audio.calls.contains("setCommunicationDevice(20)"))

        // SCO CONNECTED broadcast arrives BEFORE the SCO input is enumerated: ready via
        // broadcast, but the target entry still has input == null -> preferred stays null.
        h.controller.onScoConnected()
        val ready = h.last
        assertTrue(ready.bluetoothRoute)
        assertTrue(ready.scoReady)
        assertFalse(ready.bluetoothPending)
        assertNull("preferred must still be null in this scenario", ready.preferredDevice)
        assertTrue("SCO ready itself must request a rebuild even with preferred=null",
            ready.restartRevision > pending.restartRevision)
        // The pure target identity changes too (CallSession maps scoReady into CaptureTarget).
        val pendingTarget = CaptureTarget(
            preferCommunicationSource = pending.preferCommunicationSource,
            aecRequired = pending.aecRequired,
            scoReady = pending.scoReady,
        )
        val readyTarget = CaptureTarget(
            preferCommunicationSource = ready.preferCommunicationSource,
            aecRequired = ready.aecRequired,
            scoReady = ready.scoReady,
        )
        assertTrue(pendingTarget != readyTarget)
        assertTrue(readyTarget.identity.contains("sco=ready"))
        // API 31+: neither pending nor ready calls setSpeakerphoneOn; the selected
        // communication device is not cleared by a ready tick.
        assertFalse("API 31+ must never call setSpeakerphoneOn: ${h.audio.calls}",
            h.audio.calls.any { it.startsWith("setSpeakerphoneOn") })
        assertFalse(h.audio.calls.contains("clearCommunicationDevice"))
    }

    @Test
    fun bluetoothPermissionLossUsesAsciiNoticeCodeAndReturnsToBuiltinPath() {
        val h = Harness(api31 = false)
        h.allowed = false
        h.attach()
        val update = h.last
        assertFalse(update.bluetoothRoute)
        assertFalse(update.bluetoothPending)
        assertEquals(MicDeviceTypes.BUILTIN_MIC, update.deviceType)
        assertEquals("bt-permission-missing", update.noticeCode)
        assertTrue("notice code must be printable ASCII", update.noticeCode.all { it.code in 0x20..0x7E })
        assertEquals("built-in path turns the loudspeaker on", true, h.audio.speakerphoneActive)
    }

    @Test
    fun repeatedPermissionRefreshWhileAlreadyAllowedDoesNotResetTheFailureBudget() {
        val h = Harness(api31 = false)
        h.attach()
        // Attempt #1 fails at t=6s: the failure budget is consumed and the retry is on cooldown.
        h.scheduler.advanceTo(6_000L)
        assertTrue(h.last.routeFailReason.contains("sco-timeout"))
        assertEquals(1, h.audio.count("startBluetoothSco"))

        // N3: plain permission re-evaluations while already allowed (refreshFromStore / onResume)
        // must not clear failureAttempts or cancel the cooldown: no immediate retry, budget kept.
        repeat(4) { h.controller.onPermissionsChanged(true) }
        assertEquals("already-allowed refresh must not restart SCO immediately",
            1, h.audio.count("startBluetoothSco"))
        assertFalse(h.last.bluetoothPending)
        assertFalse(h.last.bluetoothRoute)

        // The automatic cooldown retries still count against the per-call budget: #2 at 7.0s,
        // #3 at 21.0s, exhausted at 27.0s (M1).
        h.scheduler.advanceTo(7_000L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(2, h.audio.count("startBluetoothSco"))
        repeat(4) { h.controller.onPermissionsChanged(true) }
        assertEquals("already-allowed refresh must not re-arm the cooldown",
            2, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(13_000L)
        h.scheduler.advanceTo(21_000L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(3, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(27_000L)
        assertEquals("sco-timeout-3-exhausted", h.last.routeFailReason)
        assertFalse(h.last.bluetoothPending)

        // Refreshing the gate any number of times while still allowed must not revive the
        // exhausted route (the old unconditional clearFailures() turned the cap into unlimited
        // retries on API < 31 where computeBluetoothAllowed() is always true).
        repeat(10) { h.controller.onPermissionsChanged(true) }
        h.scheduler.advanceTo(600_000L)
        assertEquals("N3: 3 attempts per call stay capped", 3, h.audio.count("startBluetoothSco"))
        assertFalse(h.last.bluetoothRoute)
        assertFalse(h.last.bluetoothPending)
        assertTrue(h.audio.speakerphoneActive)

        // A REAL denied -> allowed transition still re-arms a fresh budget.
        h.allowed = false
        h.controller.onPermissionsChanged(false)
        assertFalse(h.last.bluetoothRoute)
        assertEquals("bt-permission-missing", h.last.noticeCode)
        h.allowed = true
        h.controller.onPermissionsChanged(true)
        assertTrue("denied -> allowed must clear failures and try SCO again", h.last.bluetoothPending)
        assertEquals(4, h.audio.count("startBluetoothSco"))
    }

    @Test
    fun failureHistoryIsKeptAfterReadyAndResetOnlyAtTheNextAttach() {
        val h = Harness(api31 = false)
        h.attach()
        assertTrue("fresh call starts without failure history", h.last.lastRouteFailure.isEmpty())
        assertEquals(0L, h.last.lastRouteFailureAt)
        assertEquals("", h.last.routeFailReason)

        // First attempt times out at 6 s: the current token and the history both carry it.
        h.scheduler.advanceTo(6_000L)
        val failed = h.last
        assertEquals("sco-timeout-1-of-3", failed.routeFailReason)
        assertEquals("sco-timeout-1-of-3", failed.lastRouteFailure)
        assertEquals(6_000L, failed.lastRouteFailureAt)
        assertTrue("failure history is printable ASCII",
            failed.lastRouteFailure.all { it.code in 0x20..0x7E })
        assertTrue(failed.lastRouteFailure.length <= 96)

        // Automatic retry pending (started 1.0 s later at t=7.0s; still pending at t=8.5s):
        // history is unchanged.
        h.scheduler.advanceTo(8_500L)
        assertTrue(h.last.bluetoothPending)
        assertEquals("sco-timeout-1-of-3", h.last.lastRouteFailure)
        assertEquals(6_000L, h.last.lastRouteFailureAt)

        // Manual re-select / permission refresh are not a new call and must not wipe history.
        h.controller.onPermissionsChanged(true)
        assertEquals("sco-timeout-1-of-3", h.last.lastRouteFailure)
        assertEquals(6_000L, h.last.lastRouteFailureAt)

        // Ready: L1 clears the CURRENT token (routeFailReason) but not the history fields.
        h.addScoInput()
        h.controller.onScoConnected()
        val ready = h.last
        assertTrue(ready.scoReady)
        assertEquals("", ready.routeFailReason)
        assertEquals("sco-timeout-1-of-3", ready.lastRouteFailure)
        assertEquals(6_000L, ready.lastRouteFailureAt)

        // A later sync SCO drop is a new (latest) failure: both history fields move together.
        h.controller.onScoDisconnected()
        assertEquals("sco-dropped-2-of-3", h.last.lastRouteFailure)
        assertEquals(8_500L, h.last.lastRouteFailureAt)

        // A NEW call starts with an empty history.
        h.controller.detach()
        h.attach()
        assertTrue("new call must not inherit the previous call's failure history",
            h.last.lastRouteFailure.isEmpty())
        assertEquals(0L, h.last.lastRouteFailureAt)
    }

    @Test
    fun firstRetryUsesTheShortCooldownWhileLaterRetriesKeepTheLongOne() {
        val h = Harness(api31 = false)
        h.attach()

        // Attempt #1 fails at 6 s.
        h.scheduler.advanceTo(6_000L)
        assertEquals(1, h.audio.count("startBluetoothSco"))

        // First cooldown is 1.0 s: no retry at 6.999 s, retry pending at 7.0 s.
        h.scheduler.advanceTo(6_999L)
        assertEquals(1, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(7_000L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(2, h.audio.count("startBluetoothSco"))
        assertTrue("H1: first automatic retry keeps the loudspeaker", h.audio.speakerphoneActive)

        // Attempt #2 fails at 13.0 s; the later retry keeps the full 8 s cooldown.
        h.scheduler.advanceTo(13_000L)
        assertFalse(h.last.bluetoothPending)
        h.scheduler.advanceTo(20_999L)
        assertEquals("later retries must not use the short cooldown", 2, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(21_000L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(3, h.audio.count("startBluetoothSco"))
        assertTrue("H1: second automatic retry keeps the loudspeaker too", h.audio.speakerphoneActive)

        // Attempt #3 fails at 27.0 s: the per-call budget (3) is exhausted.
        h.scheduler.advanceTo(27_000L)
        assertEquals("sco-timeout-3-exhausted", h.last.routeFailReason)
        assertEquals("sco-timeout-3-exhausted", h.last.lastRouteFailure)
        assertEquals(27_000L, h.last.lastRouteFailureAt)
        h.scheduler.advanceTo(600_000L)
        assertEquals("no retry beyond the per-call budget", 3, h.audio.count("startBluetoothSco"))
    }

    @Test
    fun api31FirstAttachEntersCommunicationModeBeforeSelectingTheDevice() {
        val h = Harness(api31 = true)
        // Platform contract: the selection is only accepted while this app owns the audio mode.
        h.audio.requireCommunicationModeForDevice = true
        h.attach()

        val modeIdx = h.audio.calls.indexOf("setMode(3)")
        val selectIdx = h.audio.calls.indexOf("setCommunicationDevice(20)")
        assertTrue("fresh attach must enter MODE_IN_COMMUNICATION: ${h.audio.calls}", modeIdx >= 0)
        assertTrue("fresh attach must select the Bluetooth communication device: ${h.audio.calls}",
            selectIdx >= 0)
        assertTrue("mode must be entered BEFORE setCommunicationDevice: ${h.audio.calls}",
            modeIdx < selectIdx)
        assertEquals("first selection is accepted without a 400 ms retry",
            listOf(true), h.audio.deviceSelectionResults)
        assertTrue("the selection itself is not SCO readiness", h.last.bluetoothPending)
        assertFalse("API 31+ must never touch the speakerphone: ${h.audio.calls}",
            h.audio.calls.any { it.startsWith("setSpeakerphoneOn") })

        h.scheduler.advanceTo(399L)
        assertEquals("no communication-device retry was needed",
            1, h.audio.calls.count { it.startsWith("setCommunicationDevice") })
        assertEquals(CallAudioPathPolicy.MODE_IN_COMMUNICATION, h.audio.audioMode)
        h.controller.detach()
        assertEquals("detach restores the pre-call mode saved before the first setMode",
            0, h.audio.audioMode)
    }

    @Test
    fun defaultPolicyUsesTheShortenedOneSecondFirstCooldown() {
        val p = BluetoothRouteFailurePolicy()
        assertEquals(6_000L, p.timeoutMs)
        assertEquals(8_000L, p.cooldownMs)
        assertEquals(3, p.maxAttempts)
        assertEquals("first automatic retry cooldown", 1_000L, p.firstCooldownMs)
        assertTrue(p.firstCooldownMs in 800L..1_200L)
        assertTrue(p.firstCooldownMs < p.cooldownMs)
    }

    /**
     * A: Android 11 legacy SCO emits DISCONNECTED (stale state) / CONNECTING before CONNECTED.
     * MicRouteManager only maps CONNECTED / DISCONNECTED / ERROR; a DISCONNECTED broadcast that
     * arrives while the FIRST attempt is still PENDING must not be counted as a failed attempt,
     * must not consume the M1 budget and must not trigger the loudspeaker fallback.
     */
    @Test
    fun pendingScoDisconnectedJitterNeverFailsTheFirstAttempt() {
        val h = Harness(api31 = false)
        h.attach()
        assertTrue(h.last.bluetoothPending)
        val pending = h.last

        repeat(3) { h.controller.onScoDisconnected() }
        assertTrue("pending DISCONNECTED jitter must keep waiting for SCO", h.last.bluetoothPending)
        assertFalse(h.last.bluetoothRoute)
        assertEquals("", h.last.routeFailReason)
        assertEquals("", h.last.lastRouteFailure)
        assertEquals(0L, h.last.lastRouteFailureAt)
        assertEquals("still the first attempt only", 1, h.audio.count("startBluetoothSco"))
        assertFalse(h.audio.speakerphoneActive)
        assertFalse("pending jitter must never turn the loudspeaker on",
            h.audio.calls.any { it == "setSpeakerphoneOn(true)" })
        assertFalse("pending jitter must not tear the pending SCO start down",
            h.audio.calls.contains("stopBluetoothSco"))
        assertEquals("no update is emitted for ignored jitter", pending.revision, h.last.revision)

        // The real CONNECTED broadcast + SCO input make the first attempt ready, no failure.
        h.addScoInput()
        h.controller.onScoConnected()
        assertTrue(h.last.scoReady)
        assertFalse(h.audio.speakerphoneActive)
        assertEquals("", h.last.routeFailReason)
        assertEquals("", h.last.lastRouteFailure)
        assertEquals(0L, h.last.lastRouteFailureAt)
        assertEquals(1, h.audio.count("startBluetoothSco"))
    }

    /**
     * C + B + H1 + L1/A: a READY SCO link that drops (the observed "sco-dropped-1-of-3" on
     * Android 11: CONNECTED then DISCONNECTED right after the first codec setup) falls back to
     * built-in CAPTURE only. The output path stays what it was (the legacy first attempt put the
     * earpiece in effect), the retry runs on the shortened 1.0 s first cooldown and keeps that
     * output path: the loudspeaker is NEVER turned on during the whole recovery.
     */
    @Test
    fun firstReadyScoDropFallsBackQuietlyAndRetriesOnTheShortCooldown() {
        val h = Harness(api31 = false)
        h.attach()
        h.scheduler.advanceTo(1_500L)
        h.addScoInput()
        h.controller.onScoConnected()
        val ready = h.last
        assertTrue(ready.scoReady)
        assertFalse(h.audio.speakerphoneActive)
        val callsBeforeDrop = h.audio.calls.size

        h.controller.onScoDisconnected()
        val fallback = h.last
        assertFalse(fallback.bluetoothRoute)
        assertFalse(fallback.bluetoothPending)
        assertFalse(fallback.scoReady)
        assertNull(fallback.preferredDevice)
        assertEquals(MicDeviceTypes.BUILTIN_MIC, fallback.deviceType)
        assertEquals("bt-sco-route-failed", fallback.noticeCode)
        assertEquals("sco-dropped-1-of-3", fallback.routeFailReason)
        assertEquals("sco-dropped-1-of-3", fallback.lastRouteFailure)
        assertEquals(1_500L, fallback.lastRouteFailureAt)
        assertTrue(fallback.lastRouteFailure.all { it.code in 0x20..0x7E })
        assertTrue(fallback.lastRouteFailure.length <= 96)
        // C: capture falls back to the built-in/default input at once (a real capture change
        // away from the dead SCO input), but the output path stays untouched: no loudspeaker.
        assertTrue("falling back from the dead SCO input must rebuild capture",
            fallback.restartRevision > ready.restartRevision)
        assertFalse("C: quiet fallback must not turn the loudspeaker on", h.audio.speakerphoneActive)
        assertTrue(
            "C: quiet fallback makes no setSpeakerphoneOn call: ${h.audio.calls.drop(callsBeforeDrop)}",
            h.audio.calls.drop(callsBeforeDrop).none { it.startsWith("setSpeakerphoneOn") },
        )
        assertTrue("the dead SCO link is torn down",
            h.audio.calls.drop(callsBeforeDrop).contains("stopBluetoothSco"))
        val fallbackTarget = captureTargetOfRoute(fallback)
        assertFalse(fallbackTarget.scoReady)
        assertTrue(fallbackTarget.aecRequired)

        // Short first cooldown (1.0 s): no retry before t=2.5s, retry starts at t=2.5s.
        h.scheduler.advanceTo(2_499L)
        assertEquals(1, h.audio.count("startBluetoothSco"))
        assertFalse(h.last.bluetoothPending)
        h.scheduler.advanceTo(2_500L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(2, h.audio.count("startBluetoothSco"))
        assertFalse("C: retry pending stays quiet (earpiece), never the loudspeaker",
            h.audio.speakerphoneActive)
        assertTrue(
            "H1: retry pending must not call setSpeakerphoneOn(false): ${h.audio.calls.drop(callsBeforeDrop)}",
            h.audio.calls.drop(callsBeforeDrop).none { it == "setSpeakerphoneOn(false)" },
        )
        assertTrue("H1: retry pending must not call setSpeakerphoneOn(true) either",
            h.audio.calls.drop(callsBeforeDrop).none { it == "setSpeakerphoneOn(true)" })

        // The SCO input of the dropped link is still listed in the fake inventory. It is stale
        // and must NOT mark the retried attempt ready.
        h.controller.onAudioDevicesChanged("devices-added")
        assertTrue("stale SCO input from the dead link is not readiness", h.last.bluetoothPending)
        assertFalse(h.last.scoReady)

        // Fresh CONNECTED broadcast of the retried link -> ready, back on the Bluetooth mic.
        val offBeforeReady = h.audio.count("setSpeakerphoneOn(false)")
        h.controller.onScoConnected()
        val readyAgain = h.last
        assertTrue(readyAgain.scoReady)
        assertFalse(readyAgain.bluetoothPending)
        assertEquals(MicDeviceTypes.BLUETOOTH_SCO, readyAgain.preferredDevice?.type)
        assertEquals("L1: ready clears the current failure token", "", readyAgain.routeFailReason)
        assertEquals("A: failure history survives ready", "sco-dropped-1-of-3", readyAgain.lastRouteFailure)
        assertEquals(1_500L, readyAgain.lastRouteFailureAt)
        assertTrue("ready->readyAgain requests a capture rebuild",
            readyAgain.restartRevision > fallback.restartRevision)
        assertTrue("ready still turns the legacy speakerphone off exactly as before",
            h.audio.count("setSpeakerphoneOn(false)") > offBeforeReady)
        assertTrue("C: the loudspeaker was NEVER turned on during the drop recovery: ${h.audio.calls}",
            h.audio.calls.none { it == "setSpeakerphoneOn(true)" })
    }

    /**
     * C: after a dropped READY link the dead link's SCO input entry can linger in the inventory.
     * Inventory presence is never readiness: neither the stale entry nor a freshly re-enumerated
     * SCO input may mark the retried attempt ready. Only a fresh CONNECTED broadcast (or a
     * routed-device match) proves the retried link is live.
     */
    @Test
    fun staleScoInputAfterDropIsIgnoredUntilTheLinkIsReallyConnected() {
        val h = Harness(api31 = false)
        h.attach()
        h.addScoInput()
        h.controller.onScoConnected()
        h.scheduler.advanceTo(1_500L)
        h.controller.onScoDisconnected()
        h.scheduler.advanceTo(2_500L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(2, h.audio.count("startBluetoothSco"))

        // Still listed from the dead link: an inventory refresh does not make it ready.
        h.controller.onAudioDevicesChanged("devices-added")
        assertTrue(h.last.bluetoothPending)
        assertFalse(h.last.scoReady)

        // The dead device disappears (AudioDeviceCallback removed) -> still pending ...
        h.removeScoInput()
        assertTrue(h.last.bluetoothPending)
        // ... a fresh SCO input appears for the retried link: still only a candidate signal.
        h.addScoInput()
        assertTrue("fresh SCO input inventory alone must not mark the retry ready", h.last.bluetoothPending)
        assertFalse(h.last.scoReady)
        assertFalse(h.last.bluetoothRoute)
        // Real ground truth for the retried link: CONNECTED for this key.
        h.controller.onScoConnected()
        assertTrue(h.last.scoReady)
        assertTrue(h.last.bluetoothRoute)
        assertFalse(h.audio.speakerphoneActive)
        assertTrue("no loudspeaker in the whole drop recovery: ${h.audio.calls}",
            h.audio.calls.none { it == "setSpeakerphoneOn(true)" })
    }

    /**
     * C + H1: when the quiet retry of a dropped link does NOT connect (timeout) the fallback of
     * that attempt turns the loudspeaker on (the user must hear the call) and schedules the next
     * automatic retry with the long cooldown. That retry keeps the audible loudspeaker (H1).
     */
    @Test
    fun quietDropRetryThatTimesOutFallsBackToTheLoudspeakerAndKeepsItOnTheNextRetry() {
        val h = Harness(api31 = false)
        h.attach()
        h.addScoInput()
        h.controller.onScoConnected()
        h.scheduler.advanceTo(1_500L)
        h.controller.onScoDisconnected()
        h.scheduler.advanceTo(2_500L)
        assertTrue(h.last.bluetoothPending)
        assertFalse(h.audio.speakerphoneActive)
        // The dead SCO input went away while the retry was pending.
        h.removeScoInput()
        assertTrue(h.last.bluetoothPending)

        // Retry #2 (attempt #2) times out at 2.5s + 6s = 8.5s: the fallback of this attempt is
        // final for now, turns the loudspeaker on and arms the 8 s cooldown.
        h.scheduler.advanceTo(8_500L)
        assertFalse(h.last.bluetoothPending)
        assertFalse(h.last.bluetoothRoute)
        assertEquals("sco-timeout-2-of-3", h.last.routeFailReason)
        assertEquals("sco-timeout-2-of-3", h.last.lastRouteFailure)
        assertEquals(8_500L, h.last.lastRouteFailureAt)
        assertTrue("a timed-out retry falls back to the loudspeaker", h.audio.speakerphoneActive)
        val speakerOnIndex = h.audio.calls.size

        // Next automatic retry: 8 s later (16.5 s). H1 keeps the already audible loudspeaker and
        // never calls setSpeakerphoneOn(false) while pending.
        h.scheduler.advanceTo(16_499L)
        assertFalse(h.last.bluetoothPending)
        h.scheduler.advanceTo(16_500L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(3, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(22_499L)
        assertTrue("H1: retry pending keeps the loudspeaker", h.audio.speakerphoneActive)
        assertTrue("H1: retry pending makes no speakerphone call: ${h.audio.calls.drop(speakerOnIndex)}",
            h.audio.calls.drop(speakerOnIndex).none { it.startsWith("setSpeakerphoneOn") })

        // Only a really ready SCO turns the loudspeaker off again.
        h.addScoInput()
        h.controller.onScoConnected()
        assertTrue(h.last.scoReady)
        assertFalse(h.audio.speakerphoneActive)
        assertEquals("", h.last.routeFailReason)
        assertEquals("sco-timeout-2-of-3", h.last.lastRouteFailure)
    }

    /** C on API 31+: a dropped READY communication-device route also falls back quietly. */
    @Test
    fun api31DropAfterReadyFallsBackQuietlyWithoutTouchingSpeakerphone() {
        val h = Harness(api31 = true)
        h.attach()
        h.controller.onScoConnected()
        assertTrue(h.last.scoReady)
        h.controller.onScoDisconnected()
        assertEquals("sco-dropped-1-of-3", h.last.routeFailReason)
        assertFalse(h.last.bluetoothRoute)
        assertFalse(h.last.bluetoothPending)
        assertEquals(MicDeviceTypes.BUILTIN_MIC, h.last.deviceType)
        assertTrue(h.audio.calls.contains("clearCommunicationDevice"))
        assertFalse("API 31+ must never call setSpeakerphoneOn: ${h.audio.calls}",
            h.audio.calls.any { it.startsWith("setSpeakerphoneOn") })
        h.scheduler.advanceTo(1_000L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(2, h.audio.calls.count { it == "setCommunicationDevice(20)" })
        assertFalse(h.audio.calls.any { it.startsWith("setSpeakerphoneOn") })
    }

    /**
     * fix-sco-first-drop A: legacy SCO startup is DISCONNECTED -> CONNECTING -> CONNECTED.
     * The initial DISCONNECTED is a transitional broadcast of a link that does not exist yet:
     * it must not be treated as a dropped READY link (no failBluetoothRoute, no budget consumed,
     * no stopBluetoothSco/deactivate, no cooldown), and the first attempt becomes ready when
     * CONNECTED actually arrives. A later drop after that real CONNECTED still uses the normal
     * `sco-dropped-1-of-3` semantics (proving the budget was still untouched).
     */
    @Test
    fun initialDisconnectedThenConnectingThenConnectedIsNeverTreatedAsADrop() {
        val h = Harness(api31 = false)
        h.attach()
        val pending = h.last
        assertTrue(pending.bluetoothPending)
        assertFalse(pending.bluetoothRoute)

        // The initial DISCONNECTED broadcast right after startBluetoothSco(): ignored.
        h.controller.onScoDisconnected()
        assertTrue("initial DISCONNECTED must not tear down pending SCO", h.last.bluetoothPending)
        assertEquals("", h.last.routeFailReason)
        assertEquals("", h.last.lastRouteFailure)
        assertEquals(0L, h.last.lastRouteFailureAt)
        assertEquals(pending.revision, h.last.revision)
        assertEquals("no deactivate/stop on the initial DISCONNECTED", 0, h.audio.count("stopBluetoothSco"))
        assertEquals(1, h.audio.count("startBluetoothSco"))

        h.scheduler.advanceTo(500L)
        h.controller.onScoConnecting()
        assertTrue(h.last.bluetoothPending)
        assertEquals("", h.last.lastRouteFailure)

        // Well past a hypothetical 1.0 s first cooldown (and before the 6 s SCO timeout):
        // no retry was scheduled, no SCO restart, still the first pending attempt.
        h.scheduler.advanceTo(1_999L)
        assertTrue(h.last.bluetoothPending)
        assertEquals(1, h.audio.count("startBluetoothSco"))
        assertEquals(0, h.audio.count("stopBluetoothSco"))
        assertEquals("", h.last.routeFailReason)
        assertEquals("", h.last.lastRouteFailure)
        assertEquals(0L, h.last.lastRouteFailureAt)

        // The SCO input appears in the inventory (candidate / pre-warm only): still pending.
        h.addScoInput()
        assertTrue("inventory presence alone is not readiness", h.last.bluetoothPending)
        assertFalse(h.last.scoReady)
        assertEquals("", h.last.lastRouteFailure)

        // The real CONNECTED broadcast makes the first attempt ready.
        h.controller.onScoConnected()
        val ready = h.last
        assertTrue(ready.bluetoothRoute)
        assertTrue(ready.scoReady)
        assertFalse(ready.bluetoothPending)
        assertEquals(MicDeviceTypes.BLUETOOTH_SCO, ready.preferredDevice?.type)
        assertEquals("", ready.routeFailReason)
        assertEquals("", ready.lastRouteFailure)
        assertEquals(0L, ready.lastRouteFailureAt)
        assertEquals(1, h.audio.count("startBluetoothSco"))
        assertEquals(0, h.audio.count("stopBluetoothSco"))
        assertFalse(h.audio.speakerphoneActive)
        // attachBranch describes the attach-time state: the Bluetooth branch was pending only.
        assertEquals("pending", h.controller.routeDiagnostics().attachBranch)

        // The failure budget was NOT consumed by the initial broadcast: the first real drop
        // after CONNECTED is attempt 1-of-3 and schedules the normal short cooldown.
        h.controller.onScoDisconnected()
        assertEquals("sco-dropped-1-of-3", h.last.routeFailReason)
        assertEquals("sco-dropped-1-of-3", h.last.lastRouteFailure)
        assertEquals(1_999L, h.last.lastRouteFailureAt)
        assertEquals(1, h.audio.count("stopBluetoothSco"))
        h.scheduler.advanceTo(2_998L)
        assertEquals("no retry before the 1.0 s first cooldown", 1, h.audio.count("startBluetoothSco"))
        h.scheduler.advanceTo(2_999L)
        assertTrue("a real drop retries on the short cooldown", h.last.bluetoothPending)
        assertEquals(2, h.audio.count("startBluetoothSco"))
    }

    /**
     * fix-sco-first-drop A/B: a SCO input that is already listed in the inventory is only a
     * candidate / pre-warm signal. Without a CONNECTED broadcast or a routed-device match the
     * route is NOT ready: ScoReadiness is false, no stop/deactivate/cooldown happens, and the
     * attach branch is `pending` (not connected/ready).
     */
    @Test
    fun scoInputInventoryAloneIsNotReadyAndAttachBranchIsPending() {
        val h = Harness(api31 = false)
        // Inventory already contains the Bluetooth SCO input before the call attaches.
        h.addScoInput()
        h.attach()
        val pending = h.last
        assertTrue(pending.bluetoothPending)
        assertFalse(pending.bluetoothRoute)
        assertFalse(pending.scoReady)
        val snap = h.controller.routeDiagnostics()
        assertEquals(1, snap.btCandidateAtAttach)
        assertEquals("pending", snap.attachBranch)
        assertEquals("", h.last.routeFailReason)
        assertEquals("", h.last.lastRouteFailure)
        assertEquals(0L, h.last.lastRouteFailureAt)

        // Further inventory refreshes with the SCO input present still do not make it ready.
        h.controller.onAudioDevicesChanged("devices-added")
        assertTrue(h.last.bluetoothPending)
        assertFalse(h.last.scoReady)
        assertEquals(1, h.audio.count("startBluetoothSco"))
        assertEquals(0, h.audio.count("stopBluetoothSco"))
        h.scheduler.advanceTo(5_999L)
        assertTrue(h.last.bluetoothPending)
        assertEquals("still the first attempt, no cooldown retry", 1, h.audio.count("startBluetoothSco"))
        assertEquals(0, h.audio.count("stopBluetoothSco"))
        assertEquals("", h.last.lastRouteFailure)
        assertFalse("pending never turns the loudspeaker on", h.audio.speakerphoneActive)

        // Only the CONNECTED broadcast for this attempt makes it ready.
        h.controller.onScoConnected()
        assertTrue(h.last.bluetoothRoute)
        assertTrue(h.last.scoReady)
        assertFalse(h.last.bluetoothPending)
        assertEquals(MicDeviceTypes.BLUETOOTH_SCO, h.last.preferredDevice?.type)
        assertEquals("", h.last.lastRouteFailure)
    }

    /** Same inventory-only rule on API 31+ (setCommunicationDevice accepted != ready). */
    @Test
    fun api31ScoInputInventoryAloneIsNotReadyAndStaysPending() {
        val h = Harness(api31 = true)
        h.addScoInput()
        h.attach()
        assertTrue(h.last.bluetoothPending)
        assertFalse(h.last.scoReady)
        assertFalse(h.last.bluetoothRoute)
        assertEquals("pending", h.controller.routeDiagnostics().attachBranch)
        assertEquals("", h.last.lastRouteFailure)

        h.controller.onAudioDevicesChanged("devices-added")
        assertTrue(h.last.bluetoothPending)
        assertFalse(h.last.scoReady)
        h.scheduler.advanceTo(1_000L)
        assertTrue(h.last.bluetoothPending)
        assertFalse(h.last.scoReady)

        h.controller.onScoConnected()
        assertTrue(h.last.scoReady)
        assertTrue(h.last.bluetoothRoute)
        assertEquals("", h.last.lastRouteFailure)
        assertFalse(h.audio.calls.any { it.startsWith("setSpeakerphoneOn") })
    }

    /**
     * M-3: the route update exposes whether a failed Bluetooth attempt still has budgeted
     * cooldown retries scheduled, so the first-playback gate can keep holding through the
     * temporary non-Bluetooth fallback. Budget exhaustion clears it without resetting budgets.
     */
    @Test
    fun bluetoothRetryPendingReflectsCooldownBudgetAndClearsWhenExhausted() {
        val h = Harness(api31 = false)
        h.attach()
        assertTrue(h.last.bluetoothPending)
        assertFalse("a pending first attempt is not a scheduled retry", h.last.bluetoothRetryPending)

        // Attempt 1 fails before READY: fallback update, retry cooldown scheduled (budget left).
        h.controller.onScoError()
        assertFalse(h.last.bluetoothPending)
        assertFalse(h.last.bluetoothRoute)
        assertEquals("sco-error-1-of-3", h.last.routeFailReason)
        assertTrue("retry budget left and cooldown scheduled", h.last.bluetoothRetryPending)

        // Cooldown elapses -> automatic attempt 2 is pending; no retry is scheduled meanwhile.
        h.scheduler.advanceTo(1_000L)
        assertTrue(h.last.bluetoothPending)
        assertFalse(h.last.bluetoothRetryPending)

        // Attempt 2 fails -> still retryable (longer cooldown).
        h.controller.onScoError()
        assertEquals("sco-error-2-of-3", h.last.routeFailReason)
        assertTrue(h.last.bluetoothRetryPending)

        h.scheduler.advanceTo(9_000L)
        assertTrue(h.last.bluetoothPending)
        assertFalse(h.last.bluetoothRetryPending)

        // Attempt 3 exhausts the per-call budget: final fallback, no retry pending.
        h.controller.onScoError()
        assertEquals("sco-error-3-exhausted", h.last.routeFailReason)
        assertFalse(h.last.bluetoothRetryPending)
        assertTrue(h.audio.calls.contains("setSpeakerphoneOn(true)"))
    }
}
