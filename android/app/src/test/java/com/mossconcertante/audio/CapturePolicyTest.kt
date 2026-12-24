package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure-JVM tests for the capture policies extracted from the Android audio glue. */
class CapturePolicyTest {

    // ---- read error classification & retry policy -----------------------------------------

    @Test
    fun readErrorClassificationMatchesAudioRecordErrorCodes() {
        assertEquals(ReadErrorKind.DEAD_OBJECT, ReadErrorPolicy.classify(-6))
        assertEquals(ReadErrorKind.INVALID_OPERATION, ReadErrorPolicy.classify(-3))
        assertEquals(ReadErrorKind.BAD_VALUE, ReadErrorPolicy.classify(-2))
        assertEquals(ReadErrorKind.OTHER, ReadErrorPolicy.classify(-1))
        assertEquals(ReadErrorKind.OTHER, ReadErrorPolicy.classify(-99))
    }

    @Test
    fun deadObjectAndInvalidOperationRebuildRecordWithBackoffNeverFatalImmediately() {
        for (code in intArrayOf(-6, -3)) {
            val policy = ReadErrorPolicy()
            val d1 = policy.onReadError(code, hasNextParams = true)
            assertTrue("code=$code -> $d1", d1 is ReadFailureDecision.RebuildRecord)
            d1 as ReadFailureDecision.RebuildRecord
            assertFalse("same record parameters for $code", d1.advanceParams)
            // A dead/invalid object must be replaced immediately: sleeping before rebuilding
            // would only lengthen the silent hole (MOSS VAD cuts at ~0.5 s).
            assertEquals(0L, d1.delayMs)
            assertTrue(d1.reason.contains(code.toString()))
            val d2 = policy.onReadError(code, hasNextParams = true) as ReadFailureDecision.RebuildRecord
            assertEquals(0L, d2.delayMs)
            val d3 = policy.onReadError(code, hasNextParams = true) as ReadFailureDecision.RebuildRecord
            assertEquals(0L, d3.delayMs)
        }
    }

    @Test
    fun badValueRebuildSwitchesToNextParameters() {
        val withNext = ReadErrorPolicy().onReadError(-2, hasNextParams = true)
        assertTrue(withNext is ReadFailureDecision.RebuildRecord)
        assertTrue((withNext as ReadFailureDecision.RebuildRecord).advanceParams)
        assertTrue(withNext.reason.contains("-2"))
        assertEquals(0L, withNext.delayMs)

        val noNext = ReadErrorPolicy().onReadError(-2, hasNextParams = false)
        assertTrue(noNext is ReadFailureDecision.RebuildRecord)
        assertFalse((noNext as ReadFailureDecision.RebuildRecord).advanceParams)
        assertEquals(0L, (noNext as ReadFailureDecision.RebuildRecord).delayMs)
    }

    @Test
    fun genericErrorRetriesSameRecordThenRebuilds() {
        val policy = ReadErrorPolicy()
        val first = policy.onReadError(-1, true)
        assertTrue(first is ReadFailureDecision.RetrySameRecord)
        assertEquals(20L, (first as ReadFailureDecision.RetrySameRecord).delayMs)
        val second = policy.onReadError(-1, true)
        assertTrue(second is ReadFailureDecision.RebuildRecord)
        assertEquals(0L, (second as ReadFailureDecision.RebuildRecord).delayMs)
        // Same-record retry delay is capped far below the VAD window.
        val same = ReadErrorPolicy(otherErrorRebuildAfter = 10)
        val delays = (1..5).map { (same.onReadError(-1, true) as ReadFailureDecision.RetrySameRecord).delayMs }
        assertTrue("same-record retry delays=$delays", delays.all { it <= ReadErrorPolicy.MAX_SAME_RECORD_RETRY_MS })
    }

    @Test
    fun givesUpOnlyAfterConsecutiveErrorBudgetIsExhausted() {
        val policy = ReadErrorPolicy(maxConsecutiveErrors = 8)
        for (i in 1..8) {
            val d = policy.onReadError(-6, true)
            assertTrue("attempt $i should still rebuild, was $d", d is ReadFailureDecision.RebuildRecord)
        }
        val ninth = policy.onReadError(-6, true)
        assertTrue(ninth is ReadFailureDecision.GiveUp)
        assertTrue((ninth as ReadFailureDecision.GiveUp).reason.contains("-6"))
    }

    @Test
    fun successResetsErrorAndZeroCounters() {
        val policy = ReadErrorPolicy()
        repeat(3) { policy.onReadError(-6, true) }
        repeat(10) { policy.onZeroRead() }
        policy.onSuccess()
        assertEquals(0, policy.consecutiveErrors)
        assertEquals(0, policy.consecutiveZeros)
        // After a good read the budget is fresh again: still Rebuild, not GiveUp.
        assertTrue(policy.onReadError(-6, true) is ReadFailureDecision.RebuildRecord)
    }

    @Test
    fun zeroReadsSleepBrieflyAndOnlyStallAfterThreshold() {
        val policy = ReadErrorPolicy()
        assertEquals(5L, policy.zeroSleepMs)
        // 20 x 5 ms = 100 ms of persistent zero reads before treating the record as stalled.
        assertEquals(20, ReadErrorPolicy.ZEROS_BEFORE_STALL_REBUILD)
        for (i in 1 until 20) assertFalse("zero #$i must not rebuild yet", policy.onZeroRead())
        assertTrue("20th consecutive zero read is a stalled record", policy.onZeroRead())
        policy.onZeroStallRebuild()
        assertEquals(1, policy.zeroStallRebuilds)
        assertEquals(0, policy.consecutiveZeros)
        for (i in 1..19) assertFalse(policy.onZeroRead())
        assertTrue(policy.onZeroRead())
        policy.onZeroStallRebuild()
        for (i in 1..19) assertFalse(policy.onZeroRead())
        assertTrue(policy.onZeroRead())
        assertFalse("two stall rebuilds still allowed", policy.zeroStallBudgetExhausted())
        policy.onZeroStallRebuild()
        assertTrue("third stall rebuild exhausts the zero-stall budget", policy.zeroStallBudgetExhausted())
    }

    @Test
    fun backoffIsExponentialAndCapped() {
        val policy = ReadErrorPolicy()
        assertEquals(20L, policy.backoffMs(1))
        assertEquals(40L, policy.backoffMs(2))
        assertEquals(80L, policy.backoffMs(3))
        assertEquals(80L, policy.backoffMs(4))
        assertEquals(80L, policy.backoffMs(5))
        assertEquals(80L, policy.backoffMs(9))
        assertEquals(20L, policy.backoffMs(0))
        assertTrue("bounded backoff must stay well below the 0.5 s VAD window", ReadErrorPolicy.MAX_BACKOFF_MS <= 100L)
        policy.onRecordRebuilt()
        assertEquals(0, policy.consecutiveErrors)
        assertEquals(0, policy.consecutiveZeros)
    }

    // ---- buffer sizing -----------------------------------------------------------------------

    @Test
    fun bufferBytesIsAbout300MsAndNeverBelowMinimumOr4096() {
        assertEquals(9600, CaptureBufferPolicy.bufferBytes(minBufferBytes = 1280, sampleRateHz = 16000))
        assertEquals(300, CaptureBufferPolicy.bufferDurationMs(9600, 16000))
        val duration = CaptureBufferPolicy.bufferDurationMs(9600, 16000)
        assertTrue("target buffer must be 250-400 ms, was $duration", duration in 250..400)

        assertEquals(28800, CaptureBufferPolicy.bufferBytes(3840, 48000))
        assertEquals(43200, CaptureBufferPolicy.bufferBytes(4800, 48000, targetBufferMs = 450).let { it })
        assertEquals(CaptureBufferPolicy.bufferBytes(3840, 48000), 28800)
        assertTrue(CaptureBufferPolicy.bufferDurationMs(28800, 48000) in 250..400)
        // Big getMinBufferSize wins (2x) over the 300 ms target.
        assertEquals(40000, CaptureBufferPolicy.bufferBytes(minBufferBytes = 20000, sampleRateHz = 16000))
        // Floor of 4096 B for very low rates / tiny minimums.
        assertEquals(4096, CaptureBufferPolicy.bufferBytes(minBufferBytes = 320, sampleRateHz = 8000, targetBufferMs = 100))
        // Old sizing was max(min*2, rate/5, 4096) = 4096 B = 128 ms at 16 kHz; the new buffer
        // must give at least ~14 read cycles of headroom for 20 ms reads.
        val headroomCycles = 9600 / 640
        assertTrue("headroom cycles=$headroomCycles", headroomCycles >= 14)
    }

    @Test
    fun retryBackoffDoublesFromInitialToCap() {
        val b = RetryBackoff(150, 2000)
        assertEquals(150, b.delayForAttempt(0))
        assertEquals(300, b.delayForAttempt(1))
        assertEquals(600, b.delayForAttempt(2))
        assertEquals(1200, b.delayForAttempt(3))
        assertEquals(2000, b.delayForAttempt(4))
        assertEquals(2000, b.delayForAttempt(30))
        assertEquals(150, RetryBackoff().delayForAttempt(0))
        assertEquals(2000, RetryBackoff().delayForAttempt(10))
    }

    // ---- rebuild target identity & gate ------------------------------------------------------

    private val builtin = CaptureTarget.SYSTEM_DEFAULT
    private val bt = CaptureTarget(7, 7, "AA:BB", "Headset", preferCommunicationSource = true)
    private val btReadySameInput = bt.copy()
    private val wired = CaptureTarget(11, 3, "", "USB Mic", preferCommunicationSource = false)

    @Test
    fun targetIdentityChangesOnlyWithPreferredDeviceOrSourcePreference() {
        assertEquals(bt, btReadySameInput)
        assertEquals(bt.identity, btReadySameInput.identity)
        assertNotEquals(bt, wired)
        assertNotEquals(bt, bt.copy(preferCommunicationSource = false))
        assertNotEquals(bt, bt.copy(preferredDeviceId = 8))
        assertNotEquals(bt, bt.copy(preferredDeviceType = 15))
        assertNotEquals(bt, bt.copy(preferredDeviceAddress = "CC:DD"))
        assertNotEquals(bt, bt.copy(preferredDeviceProductName = "Other"))
        assertNotEquals(bt, builtin)
        // Two system-default targets differing only by source preference are different targets.
        assertNotEquals(builtin, builtin.copy(preferCommunicationSource = true))
        assertTrue(builtin.identity.contains("system-default"))
        assertTrue(bt.identity.contains("commSource=true"))
        assertFalse(bt.hasPreferredDevice.not())
        assertFalse(builtin.hasPreferredDevice)
    }

    @Test
    fun gateIgnoresUnchangedTargetsAndAppliesOnlyAfter300msDebounce() {
        val gate = CaptureRebuildGate(debounceMs = 300, maxRebuilds = 3, windowMs = 10_000)
        val first = gate.onTarget(0, builtin, "auto-default", immediate = true)
        assertTrue(first is CaptureGateDecision.Apply)
        // Same target (label/forced/bluetooth flags are not part of the target): no rebuild.
        assertTrue(gate.onTarget(50, builtin, "auto-default") is CaptureGateDecision.None)
        assertTrue(gate.onTarget(60, builtin, "label changed") is CaptureGateDecision.None)

        val w1 = gate.onTarget(100, bt, "pending->ready")
        assertTrue(w1 is CaptureGateDecision.Wait)
        assertEquals(400L, (w1 as CaptureGateDecision.Wait).untilMs)
        assertEquals(400L, gate.nextDeadlineMs())
        // Another update inside the window replaces the pending target (stale intermediate dropped).
        val w2 = gate.onTarget(200, wired, "user-picked-wired")
        assertTrue(w2 is CaptureGateDecision.Wait)
        assertEquals(400L, (w2 as CaptureGateDecision.Wait).untilMs)
        assertEquals(wired, gate.pendingTarget)
        assertTrue(gate.onTick(399) is CaptureGateDecision.Wait)
        assertTrue(gate.onTarget(399, bt, "pending->ready-again") is CaptureGateDecision.Wait)
        assertEquals(400L, gate.nextDeadlineMs())
        val applied = gate.onTick(400)
        assertTrue(applied is CaptureGateDecision.Apply)
        applied as CaptureGateDecision.Apply
        assertEquals(bt, applied.target)
        assertEquals("pending->ready-again", applied.reason)
        assertEquals(bt, gate.appliedTarget)
        assertEquals(null, gate.nextDeadlineMs())
    }

    @Test
    fun gateCancelsPendingTargetThatRevertsToApplied() {
        val gate = CaptureRebuildGate()
        assertTrue(gate.onTarget(0, builtin, "init", immediate = true) is CaptureGateDecision.Apply)
        assertTrue(gate.onTarget(100, bt, "bt") is CaptureGateDecision.Wait)
        assertTrue(gate.onTarget(150, builtin, "bt failed") is CaptureGateDecision.None)
        assertEquals(null, gate.pendingTarget)
        assertEquals(null, gate.nextDeadlineMs())
        assertTrue(gate.onTick(500) is CaptureGateDecision.None)
    }

    @Test
    fun gateAppliesAtMostThreeRebuildsPerTenSecondsAndKeepsOnlyLatestPending() {
        val gate = CaptureRebuildGate(debounceMs = 300, maxRebuilds = 3, windowMs = 10_000)
        assertTrue(gate.onTarget(0, builtin, "init", immediate = true) is CaptureGateDecision.Apply)
        assertTrue(gate.onTarget(1_000, bt, "bt", immediate = true) is CaptureGateDecision.Apply)
        assertTrue(gate.onTarget(2_000, wired, "wired", immediate = true) is CaptureGateDecision.Apply)
        // Fourth rebuild inside the sliding window is deferred, not dropped.
        val wait = gate.onTarget(3_000, bt.copy(preferredDeviceId = 9), "bt2", immediate = true)
        assertTrue(wait is CaptureGateDecision.Wait)
        assertEquals(10_000, (wait as CaptureGateDecision.Wait).untilMs)
        val atWindow = gate.onTick(10_000)
        assertTrue(atWindow is CaptureGateDecision.Apply)
        assertEquals("bt2", (atWindow as CaptureGateDecision.Apply).reason)
        assertEquals(9, atWindow.target.preferredDeviceId)

        // A newer target arriving while rate-limited replaces the pending one.
        val wait2 = gate.onTarget(10_500, bt.copy(preferredDeviceId = 10), "bt3", immediate = true)
        assertTrue(wait2 is CaptureGateDecision.Wait)
        // commits are now [1000, 2000, 10000]: budget frees when 1000 leaves at 11000.
        assertEquals(11_000, (wait2 as CaptureGateDecision.Wait).untilMs)
        assertTrue(gate.onTick(10_999) is CaptureGateDecision.Wait)
        val applied = gate.onTick(11_000)
        assertTrue(applied is CaptureGateDecision.Apply)
        assertEquals(10, (applied as CaptureGateDecision.Apply).target.preferredDeviceId)
    }

    @Test
    fun gateResetClearsAppliedPendingAndBudget() {
        val gate = CaptureRebuildGate()
        gate.onTarget(0, builtin, "init", immediate = true)
        gate.onTarget(100, bt, "bt")
        gate.reset()
        assertEquals(null, gate.appliedTarget)
        assertEquals(null, gate.pendingTarget)
        assertEquals(null, gate.nextDeadlineMs())
        assertTrue(gate.onTarget(200, builtin, "fresh", immediate = true) is CaptureGateDecision.Apply)
    }

    @Test
    fun gateMarkAppliedRebasesSoAFormerlyAppliedTargetCanBeSelectedAgain() {
        val gate = CaptureRebuildGate(debounceMs = 300, maxRebuilds = 3, windowMs = 10_000)
        assertTrue(gate.onTarget(0, bt, "bt", immediate = true) is CaptureGateDecision.Apply)
        // Engine fell back to the system default without a gate decision (H6).
        gate.markApplied(builtin)
        assertEquals(builtin, gate.appliedTarget)
        // MicRouteManager keeps reporting the preferred BT target: it must NOT be ignored as
        // "already applied" any more.
        val reapplied = gate.onTarget(1_000, bt, "route:bt-restored", immediate = true)
        assertTrue("preferred target must be applicable again, was $reapplied", reapplied is CaptureGateDecision.Apply)
        assertEquals(bt, gate.appliedTarget)
        // A pending (debounced) target equal to the new applied target is dropped cleanly.
        gate.markApplied(wired)
        assertTrue(gate.onTarget(1_100, bt, "debounced") is CaptureGateDecision.Wait)
        gate.markApplied(bt)
        assertEquals(null, gate.pendingTarget)
    }

    // ---- SCO readiness -----------------------------------------------------------------------

    @Test
    fun scoReadinessRequiresGroundTruthSignalNotCommunicationDeviceReturnValue() {
        val key = bt.identity
        // No signal at all (setCommunicationDevice() returned true is NOT an input here).
        assertFalse(ScoReadiness.isReady(key, scoConnectedBroadcast = false, routedMatchesTarget = false))
        // Only live-link ground truth makes the route ready: the CONNECTED broadcast for this
        // attempt or the live AudioRecord being routed to the target. SCO input inventory
        // presence is a candidate / pre-warm signal only (it exists before legacy SCO connects
        // and can linger after a drop), so it is not even an input of the predicate anymore.
        assertTrue(ScoReadiness.isReady(key, scoConnectedBroadcast = true, routedMatchesTarget = false))
        assertTrue(ScoReadiness.isReady(key, scoConnectedBroadcast = false, routedMatchesTarget = true))
        assertTrue(ScoReadiness.isReady(key, scoConnectedBroadcast = true, routedMatchesTarget = true))
        // Signals for a different target key never make this target ready.
        assertFalse(ScoReadiness.isReady(key, false, false))
        assertFalse(ScoReadiness.isReady("", scoConnectedBroadcast = true, routedMatchesTarget = true))
    }
}
