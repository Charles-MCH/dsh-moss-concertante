package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * M1 + L6 (fix-uplink-review): the capture engine explicitly reports when it rolls back /
 * self-degrades away from a target and the session can re-issue it in the SAME call; wire
 * diagnostics identity is owned by the current producer only.
 */
class CaptureProducerRevertTest {

    private val builtin = CaptureTarget(aecRequired = true)
    private val bt = CaptureTarget(
        preferredDeviceId = 21,
        preferredDeviceType = MicDeviceTypes.BLUETOOTH_SCO,
        preferredDeviceAddress = "AA:BB",
        preferredDeviceProductName = "Buds",
        aecRequired = true,
        scoReady = true,
    )

    private fun configureOld(h: CaptureHarness) {
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            if (!unit.target.hasPreferredDevice) {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
            }
        }
    }

    /** Emits one old-source frame every 20 ms while ticking the engine (models a live read thread). */
    private fun pump(
        h: CaptureHarness,
        old: FakeCaptureUnit,
        untilMs: Long,
        onCandidateFrame: (FakeCaptureUnit) -> Unit = {},
    ) {
        var guard = 0
        while (h.clock.now < untilMs && guard++ < 20_000) {
            val deadline = h.engine.nextDeadlineMs()
            val next = h.clock.now + 20L
            if (deadline != null && deadline <= next) {
                h.clock.now = maxOf(h.clock.now, deadline)
                h.engine.onTick()
                h.drain()
            } else {
                h.clock.now = next
            }
            if (!old.stopped) h.emit(old, 0x11)
            val cand = h.factory.units.drop(1).lastOrNull { it.started && !it.stopped && it.target.hasPreferredDevice }
            if (cand != null) {
                onCandidateFrame(cand)
                h.emit(cand, 0x22)
            }
            h.engine.onTick()
            h.drain()
        }
        h.drain()
    }

    private fun maxSinkIntervalMs(h: CaptureHarness, fromMs: Long): Long {
        val times = h.sinkLog.mapNotNull { entry ->
            val at = entry.substringAfterLast("@").toLongOrNull() ?: return@mapNotNull null
            if (at >= fromMs) at else null
        }
        return times.zipWithNext { a, b -> b - a }.maxOrNull() ?: 0L
    }

    @Test
    fun routingMismatchRollbackReportsRevertAndSameCallReissueRecovers() {
        val h = CaptureHarness()
        configureOld(h)
        var candidateCounter = 0
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            if (unit.target.hasPreferredDevice) {
                // The first 3 candidates are routed by the HAL to the WRONG input: they never
                // validate (routedDeviceId mismatch) and the engine rolls back to the old unit.
                if (candidateCounter++ < 3) {
                    unit.routedDeviceIdOverride = 999
                    unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 999)
                } else {
                    unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BLUETOOTH_SCO, 21)
                }
            } else {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
            }
        }
        // CallSession's M1 policy emulated: re-issue the target immediate on a revert, bounded.
        h.onRevert = { requested, _, _ ->
            if (requested == bt && h.reverts.size <= 2) {
                h.tasks.post { h.engine.onTarget(requested, "revert-reissue", immediate = true) }
            }
        }

        val old = h.startInitial(builtin, "initial-route")
        h.clock.advance(20)
        h.emit(old, 0x11)
        assertEquals("LIVE", h.engine.phaseName())

        h.clock.now = 200
        h.engine.onTarget(bt, "route-sco-ready", immediate = false)
        h.drain()
        pump(h, old, 6_000)

        assertEquals("exactly one rollback before the re-issued candidate succeeds", 1, h.reverts.size)
        val (requested, actual, reason) = h.reverts.single()
        assertEquals(bt, requested)
        assertEquals("revert reports the input that is ACTUALLY captured", builtin, actual)
        assertEquals("candidate-rollback", reason)
        assertTrue("the old unit kept running until the new candidate was validated", old.stopped)
        assertEquals("recovered onto the requested target in the same call", bt, h.engine.currentUnit?.target)
        assertEquals(bt, h.engine.desired)
        assertEquals(1, h.switched)
        assertTrue("no >=400 ms uplink hole while candidates were retried/rolled back",
            maxSinkIntervalMs(h, 200) < 400L)
        val snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        assertTrue(snap.rebuilds.single().reason.startsWith("revert-reissue"))
    }

    @Test
    fun repeatedMismatchReissuesAreBoundedAndKeepTheOldMicLive() {
        val h = CaptureHarness()
        var candidateCounter = 0
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            if (unit.target.hasPreferredDevice) {
                candidateCounter++
                unit.routedDeviceIdOverride = 999
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 999)
            } else {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
            }
        }
        // Emulates CallSession: MAX_REVERT_REISSUES = 2 automatic re-issues per failed target.
        h.onRevert = { requested, _, _ ->
            if (requested == bt && h.reverts.size <= 2) {
                h.tasks.post { h.engine.onTarget(requested, "revert-reissue", immediate = true) }
            }
        }
        val old = h.startInitial(builtin, "initial-route")
        h.clock.advance(20)
        h.emit(old, 0x11)

        h.clock.now = 200
        h.engine.onTarget(bt, "route-sco-ready", immediate = false)
        h.drain()
        pump(h, old, 40_000)

        assertEquals("initial attempt + 2 bounded re-issues => 3 reverts, then stop", 3, h.reverts.size)
        assertTrue(h.reverts.all { it.first == bt && it.second == builtin && it.third == "candidate-rollback" })
        assertFalse("the surviving old microphone is never stopped by a failed candidate", old.stopped)
        assertSame(old, h.engine.currentUnit)
        assertEquals("engine stays truthful about the actually applied target", builtin, h.engine.desired)
        assertEquals(0, h.switched)
        val snap = h.snapshot()
        assertTrue("candidate timeouts stay counted: ${snap.newCandidateTimeouts}", snap.newCandidateTimeouts >= 3L)
        assertTrue("rejected wrong-route candidate frames stay counted: ${snap.unusableCandidateFrames}",
            snap.unusableCandidateFrames > 0L)
        assertTrue("rollback reason is visible: ${snap.lastError}", snap.lastError?.contains("candidate-rollback") == true)
        assertTrue("no >=400 ms uplink hole during the whole failed-switch cycle",
            maxSinkIntervalMs(h, 200) < 400L)
    }

    @Test
    fun zeroFrameCandidateReportsZeroStallRollbackAndRecovers() {
        val h = CaptureHarness()
        var candidateCounter = 0
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            if (unit.target.hasPreferredDevice) {
                candidateCounter++
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BLUETOOTH_SCO, 21)
            } else {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
            }
        }
        h.onRevert = { requested, _, _ ->
            if (requested == bt && h.reverts.size <= 2) {
                h.tasks.post { h.engine.onTarget(requested, "revert-reissue", immediate = true) }
            }
        }
        val old = h.startInitial(builtin, "initial-route")
        h.clock.advance(20)
        h.emit(old, 0x11)

        h.clock.now = 200
        h.engine.onTarget(bt, "route-sco-ready", immediate = false)
        h.drain()
        // Advance to the candidate start (debounce 300 ms) with old frames flowing.
        var guard = 0
        while (h.clock.now < 520 && guard++ < 100) {
            h.clock.now += 20
            h.emit(old, 0x11)
            h.engine.onTick()
            h.drain()
        }
        assertEquals("candidate built after debounce", 2, h.factory.units.size)
        val zeroCandidate = h.factory.unit(1)
        assertFalse(old.stopped)
        // 10 all-zero 20 ms frames = 200 ms -> zero-stall rollback of candidate #1 only.
        repeat(10) {
            h.clock.advance(20)
            h.emit(old, 0x11)
            h.emit(zeroCandidate, 0x00)
            h.engine.onTick()
            h.drain()
        }
        assertEquals("zero-stall reported as a revert to the old target", 1, h.reverts.size)
        assertEquals(Triple(bt, builtin, "candidate-zero-stall"), h.reverts.single())
        // Candidate failures stay diagnosable even though the candidate no longer owns the
        // producer identity fields: rejected frames + rollback reason are recorded.
        val rollbackSnap = h.snapshot()
        assertTrue("zero-fill candidate frames are counted", rollbackSnap.unusableCandidateFrames >= 10L)
        assertTrue(
            "rollback reason is visible: ${rollbackSnap.lastError}",
            rollbackSnap.lastError?.contains("candidate-zero-stall") == true,
        )
        assertTrue("only the zero-fill candidate is stopped", zeroCandidate.stopped)
        assertFalse("old microphone keeps producing", old.stopped)
        assertSame(old, h.engine.currentUnit)

        // Re-issue happened (posted by onRevert): drive the new candidate to a validated switch.
        h.clock.advance(20)
        h.emit(old, 0x11)
        h.engine.onTick()
        h.drain()
        val good = h.factory.last()
        assertTrue("a fresh candidate was started by the re-issue", good !== zeroCandidate)
        h.clock.advance(20)
        h.emit(old, 0x11)
        h.emit(good, 0x22)
        h.drain()
        assertTrue(old.stopped)
        assertSame(good, h.engine.currentUnit)
        assertEquals(bt, h.engine.currentUnit?.target)
        assertEquals(1, h.switched)
        assertTrue("no >=400 ms uplink hole while the zero-fill candidate was rejected",
            maxSinkIntervalMs(h, 200) < 400L)
    }

    @Test
    fun preferredInitFallbackSelfDegradeReportsSystemDefaultAndReselectReapplies() {
        val h = CaptureHarness(fallbackAfterAttempts = 3)
        var allowPreferred = false
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            if (unit.target.hasPreferredDevice) {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BLUETOOTH_SCO, 21)
                if (!allowPreferred) unit.failStartWith = "init-failed"
            } else {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
            }
        }
        val initial = CaptureTarget(21, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB", "Buds", aecRequired = true, scoReady = true)
        h.engine.onTarget(initial, "initial-route", immediate = true)
        h.drain()
        // Drive retries until the engine gives up on the preferred target and degrades.
        var guard = 0
        while (h.engine.phaseName() != "LIVE" && guard++ < 100) {
            val sysDefault = h.factory.units.lastOrNull {
                it.started && !it.stopped && !it.target.hasPreferredDevice
            }
            if (sysDefault != null) {
                h.clock.advance(20)
                h.emit(sysDefault, 0x11)
            } else {
                val d = h.engine.nextDeadlineMs() ?: break
                h.clock.now = maxOf(h.clock.now, d)
                h.engine.onTick()
                h.drain()
            }
        }
        val unit = h.factory.last()
        assertTrue(h.reverts.contains(Triple(initial, CaptureTarget.SYSTEM_DEFAULT, "start-fallback")))
        assertFalse("preferred target could not initialize", unit.target.hasPreferredDevice)
        h.clock.advance(20)
        h.emit(unit, 0x11)
        assertEquals("LIVE", h.engine.phaseName())
        assertEquals("revert report: engine captures the system default now",
            CaptureTarget.SYSTEM_DEFAULT, h.engine.currentUnit?.target)

        // The gate was rebased to the system default: an explicit re-selection of the SAME
        // preferred target is applied again and can succeed once the device initializes.
        allowPreferred = true
        h.clock.now += 500
        h.engine.onTarget(initial, "route-sco-ready-reselect", immediate = true)
        h.drain()
        val candidate = h.factory.last()
        assertEquals(initial, candidate.target)
        h.clock.advance(20)
        h.emit(unit, 0x11)
        h.emit(candidate, 0x22)
        h.drain()
        assertSame(candidate, h.engine.currentUnit)
        assertEquals(initial, h.engine.desired)
        assertEquals(1, h.switched)
    }

    @Test
    fun reissuedPreferredTargetThatStillFailsDegradesAgainAndStaysOnSystemDefault() {
        val h = CaptureHarness(fallbackAfterAttempts = 3)
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            if (unit.target.hasPreferredDevice) {
                unit.failStartWith = "still-broken"
            } else {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
            }
        }
        // CallSession's M1 policy: bounded re-issue of the failed preferred target.
        h.onRevert = { requested, _, _ ->
            if (requested.hasPreferredDevice && h.reverts.size <= 2) {
                h.tasks.post { h.engine.onTarget(requested, "revert-reissue", immediate = true) }
            }
        }
        val initial = CaptureTarget(21, MicDeviceTypes.BLUETOOTH_SCO, "AA:BB", "Buds", aecRequired = true, scoReady = true)
        h.engine.onTarget(initial, "initial-route", immediate = true)
        h.drain()
        var guard = 0
        while (h.clock.now < 30_000 && guard++ < 10_000) {
            val sysDefault = h.factory.units.lastOrNull {
                it.started && !it.stopped && !it.target.hasPreferredDevice
            }
            if (sysDefault != null && h.engine.phaseName() != "LIVE") {
                h.clock.advance(20)
                h.emit(sysDefault, 0x11)
                continue
            }
            val d = h.engine.nextDeadlineMs() ?: break
            h.clock.now = maxOf(h.clock.now, d)
            h.engine.onTick()
            h.drain()
        }
        assertEquals("initial fallback + 2 bounded re-issues each fall back again", 3, h.reverts.size)
        assertTrue(h.reverts.all { it.second == CaptureTarget.SYSTEM_DEFAULT && it.third == "start-fallback" })
        assertEquals("LIVE", h.engine.phaseName())
        assertEquals("ends on the usable system default, not an endless preferred retry loop",
            CaptureTarget.SYSTEM_DEFAULT, h.engine.currentUnit?.target)
        assertEquals(CaptureTarget.SYSTEM_DEFAULT, h.engine.desired)
        assertEquals(0, h.initialFailures.size)
    }

    private fun identityFor(unit: FakeCaptureUnit): CaptureProducerIdentity {
        return if (!unit.target.hasPreferredDevice) {
            CaptureProducerIdentity(
                actualRate = 48_000,
                source = CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION,
                bufferBytes = 28_800,
                preferredAccepted = false,
                routedType = MicDeviceTypes.BUILTIN_MIC,
                routedId = 1,
                aecAvailable = true,
                aecRequested = true,
                aecEnabled = true,
                aecSessionId = 78,
            )
        } else {
            CaptureProducerIdentity(
                actualRate = 16_000,
                source = CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION,
                bufferBytes = 9_600,
                preferredAccepted = true,
                routedType = MicDeviceTypes.USB_HEADSET,
                routedId = 11,
                aecAvailable = false,
                aecRequested = false,
                aecEnabled = false,
                aecSessionId = 91,
            )
        }
    }

    private fun configureProducerIdentities(h: CaptureHarness) {
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            val identity = identityFor(unit)
            unit.producerIdentityOverride = identity
            // Stands in for AudioCapture publishing its record identity when it starts as the
            // active producer (a candidate is inactive and must NOT publish).
            unit.onProducerStart = { u ->
                h.diagnostics.onRecordStarted(
                    actualRate = identity.actualRate,
                    source = identity.source,
                    bufferBytes = identity.bufferBytes,
                    preferredAccepted = identity.preferredAccepted,
                    routedType = identity.routedType,
                    routedId = identity.routedId,
                    aecAvailable = identity.aecAvailable,
                    aecRequested = identity.aecRequested,
                    aecEnabled = identity.aecEnabled,
                    aecSessionId = identity.aecSessionId,
                )
            }
            if (unit.target.hasPreferredDevice) {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.USB_HEADSET, 11)
            } else {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
            }
        }
    }

    @Test
    fun candidateStartDoesNotOverwriteWireIdentityAndActivationPublishesTheNewProducer() {
        val h = CaptureHarness()
        configureProducerIdentities(h)
        val wired = CaptureTarget(
            preferredDeviceId = 11,
            preferredDeviceType = MicDeviceTypes.USB_HEADSET,
            preferredDeviceAddress = "USB1",
            preferredDeviceProductName = "USB Headset",
        )
        val old = h.startInitial(builtin, "initial-route")
        h.clock.advance(20)
        h.emit(old, 0x11)
        var snap = h.snapshot()
        assertEquals(48_000, snap.actualRate)
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, snap.source)
        assertEquals(MicDeviceTypes.BUILTIN_MIC, snap.routedDeviceType)
        assertEquals(1, snap.routedDeviceId)
        assertTrue(snap.aecEnabled)
        assertEquals(78, snap.aecSessionId)

        // Make-before-break candidate for the USB headset starts while old is still producer.
        h.clock.now = 200
        h.engine.onTarget(wired, "route-wired:", immediate = false)
        h.drain()
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        assertEquals("candidate created", 2, h.factory.units.size)
        val candidate = h.factory.unit(1)
        assertFalse("candidate starts inactive (L6)", candidate.producerDiagnosticsActive)
        assertFalse(old.stopped)
        snap = h.snapshot()
        assertEquals("L6: candidate start must not overwrite the live producer's rate", 48_000, snap.actualRate)
        assertEquals("L6: candidate start must not overwrite source", CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, snap.source)
        assertEquals("L6: candidate start must not overwrite routed type", MicDeviceTypes.BUILTIN_MIC, snap.routedDeviceType)
        assertEquals("L6: candidate start must not overwrite routed id", 1, snap.routedDeviceId)
        assertTrue("L6: candidate start must not overwrite AEC enabled", snap.aecEnabled)
        assertEquals("L6: candidate start must not overwrite AEC session", 78, snap.aecSessionId)

        // Candidate validates (right route + non-zero PCM) -> producer switch happens now.
        candidate.producerIdentityOverride = candidate.producerIdentityOverride?.copy(startToFirstFrameMs = 20L)
        h.clock.advance(10)
        h.emit(old, 0x11)
        h.clock.advance(10)
        h.emit(candidate, 0x22)
        assertTrue(old.stopped)
        assertSame(candidate, h.engine.currentUnit)
        assertTrue("activated candidate is now the active producer", candidate.producerDiagnosticsActive)
        snap = h.snapshot()
        assertEquals("L6: activation publishes the candidate's actual rate", 16_000, snap.actualRate)
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, snap.source)
        assertEquals(9_600, snap.bufferBytes)
        assertTrue(snap.preferredDeviceAccepted)
        assertEquals("L6: activation publishes the candidate's own routed type", MicDeviceTypes.USB_HEADSET, snap.routedDeviceType)
        assertEquals(11, snap.routedDeviceId)
        assertFalse(snap.aecEnabled)
        assertEquals(91, snap.aecSessionId)
        assertEquals("L6: activation publishes the candidate's start-to-first-frame", 20L, snap.startToFirstFrameMs)
    }

    @Test
    fun rolledBackCandidateNeverLeaksItsIdentityIntoWireDiagnostics() {
        val h = CaptureHarness()
        configureProducerIdentities(h)
        val wired = CaptureTarget(
            preferredDeviceId = 11,
            preferredDeviceType = MicDeviceTypes.USB_HEADSET,
            preferredDeviceAddress = "USB1",
            preferredDeviceProductName = "USB Headset",
        )
        // Candidate reports the right snapshot type/id but its LIVE routed id never matches the
        // requested device -> it can never validate and is rolled back after 3 attempts.
        val old = h.startInitial(builtin, "initial-route")
        h.clock.advance(20)
        h.emit(old, 0x11)
        h.factory.configure = { unit ->
            unit.actualConfigOverride = CaptureRecordConfig(16_000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION)
            val identity = identityFor(unit)
            unit.producerIdentityOverride = identity
            unit.onProducerStart = { u ->
                h.diagnostics.onRecordStarted(
                    actualRate = identity.actualRate,
                    source = identity.source,
                    bufferBytes = identity.bufferBytes,
                    preferredAccepted = identity.preferredAccepted,
                    routedType = identity.routedType,
                    routedId = identity.routedId,
                    aecAvailable = identity.aecAvailable,
                    aecRequested = identity.aecRequested,
                    aecEnabled = identity.aecEnabled,
                    aecSessionId = identity.aecSessionId,
                )
            }
            if (unit.target.hasPreferredDevice) {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.USB_HEADSET, 11)
                unit.routedDeviceIdOverride = 999
            } else {
                unit.routedDeviceOverride = RoutedDevice(MicDeviceTypes.BUILTIN_MIC, 1)
            }
        }
        h.clock.now = 200
        h.engine.onTarget(wired, "route-wired:", immediate = false)
        h.drain()
        pump(h, old, 5_000)
        assertTrue("candidate was rolled back to the old target", h.reverts.any { it.first == wired && it.second == builtin })
        assertSame("old microphone stays the producer", old, h.engine.currentUnit)
        assertFalse(old.stopped)
        val snap = h.snapshot()
        assertEquals("rollback must keep the OLD actualRate on the wire", 48_000, snap.actualRate)
        assertEquals("rollback must keep the OLD source on the wire",
            CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, snap.source)
        assertEquals("rollback must keep the OLD routed type on the wire", MicDeviceTypes.BUILTIN_MIC, snap.routedDeviceType)
        assertEquals("rollback must keep the OLD routed id on the wire", 1, snap.routedDeviceId)
        assertEquals("rollback must keep the OLD buffer size on the wire", 28_800, snap.bufferBytes)
        assertTrue("rollback must keep the OLD AEC-enabled evidence on the wire", snap.aecEnabled)
        assertEquals("rollback must keep the OLD AEC session id on the wire", 78, snap.aecSessionId)
        assertFalse(snap.preferredDeviceAccepted)
        assertEquals("no candidate may be recorded as a producer rebuild", 0, snap.rebuildCount)
        assertEquals("candidate unusable frames are still counted", true, snap.unusableCandidateFrames > 0L)
    }
}
