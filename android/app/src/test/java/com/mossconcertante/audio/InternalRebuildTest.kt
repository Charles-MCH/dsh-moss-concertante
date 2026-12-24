package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * H4: deterministic JVM tests for the in-thread rebuild timeline extracted from AudioCapture.
 * The clock, sleep, running flag, candidate build/start and old-release hooks are all injected,
 * so the platform-refusal fallback path is exercised behaviourally (not just by source strings).
 */
class InternalRebuildTest {

    private class FakeCtx(startMs: Long = 1_000L) {
        val clock = TestCaptureClock(startMs)
        val log = ArrayList<String>()
        val sleeps = ArrayList<Long>()
        var running = true
        var interruptSleep = false
        var startCostMs = 5L
        var releaseCostMs = 15L

        fun newRebuilder(
            maxConcurrentAttempts: Int = 3,
            maxFallbackAttempts: Int = 3,
        ): InternalCaptureRebuilder<Int> = InternalCaptureRebuilder(
            clock = { clock.now },
            sleep = { ms ->
                sleeps += ms
                log += "sleep:$ms@${clock.now}"
                if (interruptSleep) {
                    false
                } else {
                    clock.advance(ms)
                    true
                }
            },
            running = { running },
            maxConcurrentAttempts = maxConcurrentAttempts,
            maxFallbackAttempts = maxFallbackAttempts,
        )
    }

    @Test
    fun concurrentCandidateIsTriedFirstWithoutSleepAndOldIsReleasedOnlyAfterItRuns() {
        val ctx = FakeCtx()
        val rebuilder = ctx.newRebuilder()
        val runningCandidates = ArrayList<Int>()
        val result = rebuilder.rebuild(
            firstIndex = 2,
            configCount = 6,
            tryStart = { idx ->
                ctx.log += "try:$idx@${ctx.clock.now}"
                ctx.clock.advance(ctx.startCostMs)
                if (idx == 2) 102 else null
            },
            onCandidateRunning = { c ->
                runningCandidates += c
                ctx.log += "candidateRunning:$c@${ctx.clock.now}"
            },
            releaseOld = {
                ctx.log += "releaseOld@${ctx.clock.now}"
                ctx.clock.advance(ctx.releaseCostMs)
            },
        )!!
        assertEquals(102, result.newState)
        assertEquals(listOf(102), runningCandidates)
        assertFalse("old released after the concurrent candidate started", result.oldReleasedBeforeCandidate)
        assertEquals(1, result.attempts)
        assertEquals(0L, result.fallbackDelayTotalMs)
        assertTrue("no sleeps in the make-before-break path: ${ctx.sleeps}", ctx.sleeps.isEmpty())
        assertEquals(5L, result.startDurationMs)
        assertEquals(15L, result.stopDurationMs)
        assertEquals(1_000L, result.candidateStartAtMs)
        assertEquals(
            listOf("try:2@1000", "candidateRunning:102@1005", "releaseOld@1005"),
            ctx.log,
        )
    }

    @Test
    fun platformRefusedConcurrencyFallsBackWithCompressedBackoffAndAccountsTheWholeHole() {
        val ctx = FakeCtx(startMs = 1_000L)
        val lastDeliveredFrameAtMs = 1_000L
        val rebuilder = ctx.newRebuilder()
        var calls = 0
        val tried = ArrayList<Int>()
        // Platform refuses every concurrent candidate (phase 1: calls 1..3 fail). After the old
        // record is released the fallback succeeds on its 3rd attempt (overall call 6).
        val result = rebuilder.rebuild(
            firstIndex = 4,
            configCount = 6,
            tryStart = { idx ->
                calls++
                tried += idx
                ctx.log += "try:$idx@${ctx.clock.now}"
                ctx.clock.advance(ctx.startCostMs) // build + startRecording time
                if (calls == 6) idx else null
            },
            onCandidateRunning = { c -> ctx.log += "candidateRunning:$c@${ctx.clock.now}" },
            releaseOld = {
                ctx.log += "releaseOld@${ctx.clock.now}"
                ctx.clock.advance(ctx.releaseCostMs)
            },
        )!!
        // Phase 1 tried 3 configs back-to-back with zero sleep, then old was released, then the
        // fallback tried 3 configs with sleep 10 ms, 20 ms only (compressed from 20/40/80 ms x 4).
        assertEquals(listOf(10L, 20L), ctx.sleeps)
        assertEquals(30L, result.fallbackDelayTotalMs)
        assertEquals(InternalCaptureRebuilder.FALLBACK_WORST_SLEEP_MS, ctx.sleeps.sum())
        assertTrue("compressed fallback sleep must stay far below the VAD window", ctx.sleeps.sum() <= 50L)
        assertEquals("indices 4,5,0 then fallback 1,2,3", listOf(4, 5, 0, 1, 2, 3), tried)
        assertEquals(6, result.attempts)
        assertTrue(result.oldReleasedBeforeCandidate)
        assertEquals(15L, result.stopDurationMs)
        assertEquals(5L, result.startDurationMs)
        // Successful fallback attempt started at 1070; the replacement's first 20 ms frame
        // arrives after its 5 ms build/start cost, i.e. at 1095.
        assertEquals(1_070L, result.candidateStartAtMs)
        assertEquals(1_075L, ctx.clock.now)
        val firstReplacementFrameAtMs = ctx.clock.now + 20L
        val recordedGapMs = firstReplacementFrameAtMs - lastDeliveredFrameAtMs
        assertEquals(95L, recordedGapMs)
        assertTrue("fallback hole $recordedGapMs ms must stay well below 400 ms", recordedGapMs < 400L)

        // Exact ordering of the compressed timeline (a phase-2 candidate is published by the
        // caller after rebuild() returns, so no candidateRunning callback here).
        assertEquals(
            listOf(
                "try:4@1000", "try:5@1005", "try:0@1010",
                "releaseOld@1015",
                "try:1@1030",
                "sleep:10@1035", "try:2@1045",
                "sleep:20@1050", "try:3@1070",
            ),
            ctx.log,
        )
    }

    @Test
    fun firstFallbackAttemptIsImmediateWhenPlatformAcceptsAfterOldIsReleased() {
        val ctx = FakeCtx(startMs = 2_000L)
        ctx.releaseCostMs = 6L
        var calls = 0
        val tried = ArrayList<Int>()
        val rebuilder = ctx.newRebuilder()
        val result = rebuilder.rebuild(
            firstIndex = 0,
            configCount = 4,
            tryStart = { idx ->
                calls++
                tried += idx
                ctx.clock.advance(ctx.startCostMs)
                if (calls == 4) idx else null
            },
            onCandidateRunning = {},
            releaseOld = { ctx.clock.advance(ctx.releaseCostMs) },
        )!!
        assertEquals(3, result.newState)
        assertEquals(listOf(0, 1, 2, 3), tried)
        assertTrue(result.oldReleasedBeforeCandidate)
        assertTrue("no sleep before the first fallback attempt", ctx.sleeps.isEmpty())
        assertEquals(0L, result.fallbackDelayTotalMs)
        assertEquals(4, result.attempts)
        // 3 failed concurrent attempts (5 ms each) + 6 ms release = first fallback starts at 2021.
        assertEquals(2_021L, result.candidateStartAtMs)
        assertEquals(5L, result.startDurationMs)
        assertEquals(6L, result.stopDurationMs)
    }

    @Test
    fun exhaustedFallbackReturnsNullAfterOneReleaseAndThreeCompressedFallbackAttempts() {
        val ctx = FakeCtx(startMs = 3_000L)
        var calls = 0
        val rebuilder = ctx.newRebuilder()
        var released = 0
        val result = rebuilder.rebuild(
            firstIndex = 0,
            configCount = 5,
            tryStart = {
                calls++
                ctx.clock.advance(ctx.startCostMs)
                null
            },
            onCandidateRunning = {},
            releaseOld = {
                released++
                ctx.clock.advance(ctx.releaseCostMs)
            },
        )
        assertNull(result)
        assertEquals("old record released exactly once", 1, released)
        assertEquals("3 concurrent + 3 fallback attempts", 6, calls)
        assertEquals(listOf(10L, 20L), ctx.sleeps)
    }

    @Test
    fun interruptedFallbackSleepOrStopRequestAbortsWithoutTouchingTheOldRecordTwice() {
        // (a) running=false before start: nothing is called at all.
        val stopped = FakeCtx()
        stopped.running = false
        var touched = 0
        val r0 = stopped.newRebuilder().rebuild(
            firstIndex = 0,
            configCount = 4,
            tryStart = { touched++; null },
            onCandidateRunning = {},
            releaseOld = { touched++ },
        )
        assertNull(r0)
        assertEquals(0, touched)

        // (b) sleep interrupted during fallback: aborts, no further attempts.
        val ctx = FakeCtx(startMs = 4_000L)
        ctx.interruptSleep = true
        var calls = 0
        var released = 0
        val r1 = ctx.newRebuilder().rebuild(
            firstIndex = 0,
            configCount = 4,
            tryStart = {
                calls++
                ctx.clock.advance(ctx.startCostMs)
                null
            },
            onCandidateRunning = {},
            releaseOld = {
                released++
                ctx.clock.advance(ctx.releaseCostMs)
            },
        )
        assertNull(r1)
        assertEquals(1, released)
        // 3 concurrent attempts + 1 immediate fallback attempt, then the 10 ms sleep is interrupted.
        assertEquals(4, calls)
        assertEquals(listOf(10L), ctx.sleeps)
    }

    @Test
    fun fallbackBackoffIsCompressedAndCapped() {
        val rebuilder = FakeCtx().newRebuilder()
        assertEquals(10L, rebuilder.fallbackBackoffFor(1))
        assertEquals(20L, rebuilder.fallbackBackoffFor(2))
        assertEquals(20L, rebuilder.fallbackBackoffFor(3))
        assertEquals(20L, rebuilder.fallbackBackoffFor(10))
        assertTrue(InternalCaptureRebuilder.FALLBACK_WORST_SLEEP_MS <= 50L)
    }
}
