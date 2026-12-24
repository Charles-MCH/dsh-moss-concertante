package com.mossconcertante.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies the playback receipt contract of docs/client-protocol.md §8 without any device:
 * `played` only after real completion, `playedRun` only after audioEnd + all chunks, and
 * interrupt abandonment / playedMs accounting.
 */
class RunLedgerTest {

    @Test
    fun playedIsProducedOnlyByFullyPlayedChunk() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r1", "t1", "c1"))
        // Accepting/queueing produces no receipt at all; the first receipt comes from completion.
        assertEquals(listOf<Receipt>(Receipt.Played("r1", "t1", "c1")), l.onChunkFullyPlayed("r1", "t1", "c1", 1000.0))
        // A duplicate completion for an unknown run is ignored, not re-sent.
        assertEquals(emptyList<Receipt>(), l.onChunkFullyPlayed("r1", "t1", "c1", 1000.0))
    }

    @Test
    fun playedRunWaitsForAudioEndAndAllChunksInOrder() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r1", "t1", "c1"))
        assertTrue(l.onChunkAccepted("r1", "t1", "c2"))
        assertEquals(listOf<Receipt>(Receipt.Played("r1", "t1", "c1")), l.onChunkFullyPlayed("r1", "t1", "c1", 500.0))
        // Last chunk rendered, but audioEnd not yet received → only played, still no playedRun.
        assertEquals(listOf<Receipt>(Receipt.Played("r1", "t1", "c2")), l.onChunkFullyPlayed("r1", "t1", "c2", 500.0))
        assertEquals(listOf<Receipt>(Receipt.PlayedRun("r1", "t1")), l.onAudioEnd("r1"))
        // Duplicate/late audioEnd and late audio are ignored after completion.
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r1"))
        assertFalse(l.onChunkAccepted("r1", "t1", "c3"))
        assertTrue(l.isOpen("r1").not())
    }

    @Test
    fun audioEndBeforeChunksCompleteWaitsThenEmitsPlayedThenPlayedRun() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r1", "t1", "c1"))
        assertTrue(l.onChunkAccepted("r1", "t1", "c2"))
        assertTrue(l.onChunkAccepted("r1", "t1", "c3"))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r1"))
        assertEquals(listOf<Receipt>(Receipt.Played("r1", "t1", "c1")), l.onChunkFullyPlayed("r1", "t1", "c1", 100.0))
        assertEquals(listOf<Receipt>(Receipt.Played("r1", "t1", "c2")), l.onChunkFullyPlayed("r1", "t1", "c2", 100.0))
        assertEquals(
            listOf<Receipt>(Receipt.Played("r1", "t1", "c3"), Receipt.PlayedRun("r1", "t1")),
            l.onChunkFullyPlayed("r1", "t1", "c3", 100.0),
        )
    }

    @Test
    fun audioEndWithZeroChunksCompletesImmediatelyWithoutTurnId() {
        val l = RunLedger()
        assertEquals(listOf<Receipt>(Receipt.PlayedRun("r-empty", null)), l.onAudioEnd("r-empty"))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-empty"))
        assertFalse(l.onChunkAccepted("r-empty", "t-late", "c1"))
    }

    @Test
    fun emptyTurnIdIsOmittedFromPlayedRunButPlayedStillCarriesIt() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r1", "", "c1"))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r1"))
        assertEquals(
            listOf<Receipt>(Receipt.Played("r1", "", "c1"), Receipt.PlayedRun("r1", null)),
            l.onChunkFullyPlayed("r1", "", "c1", 20.0),
        )
    }

    @Test
    fun malformedOrUnplayableChunkTaintsItsRunButNotOtherRuns() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r-bad", "t1", "c1"))
        l.onInvalidChunk("r-bad")
        assertTrue(l.shouldSkip("r-bad"))
        // c1 really finished rendering, so its single-chunk receipt still goes out even
        // though the run is tainted; only the whole-run playedRun is suppressed.
        assertEquals(listOf<Receipt>(Receipt.Played("r-bad", "t1", "c1")), l.onChunkFullyPlayed("r-bad", "t1", "c1", 20.0))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-bad"))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-bad"))
        assertFalse(l.onChunkAccepted("r-bad", "t1", "c2"))

        // Another run is unaffected.
        assertTrue(l.onChunkAccepted("r-good", "t2", "c1"))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-good"))
        assertEquals(
            listOf<Receipt>(Receipt.Played("r-good", "t2", "c1"), Receipt.PlayedRun("r-good", "t2")),
            l.onChunkFullyPlayed("r-good", "t2", "c1", 20.0),
        )
    }

    @Test
    fun invalidChunkForUnknownRunIsNeverAcceptedOrCompleted() {
        val l = RunLedger()
        l.onInvalidChunk("r-bad")
        assertTrue(l.shouldSkip("r-bad"))
        assertFalse(l.onChunkAccepted("r-bad", "t1", "c1"))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-bad"))
        // Empty/absent run ids cannot taint anything.
        l.onInvalidChunk("")
        l.onInvalidChunk(null)
        assertFalse(l.shouldSkip(""))
    }

    @Test
    fun interruptReportsPlayedMsFromCompletedChunksPlusPartialInFlightChunk() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r1", "t1", "c1"))
        assertTrue(l.onChunkAccepted("r1", "t1", "c2"))
        assertEquals(listOf<Receipt>(Receipt.Played("r1", "t1", "c1")), l.onChunkFullyPlayed("r1", "t1", "c1", 500.0))
        // c2 is 40% rendered (240 ms of 600 ms). r2 sits queued and has played nothing.
        assertTrue(l.onChunkAccepted("r2", "t2", "c3"))
        val receipt = l.onInterrupt("r1", "t1", 240.0) as Receipt.Interrupt
        assertEquals("r1", receipt.runId)
        assertEquals("t1", receipt.turnId)
        assertEquals(740.0, receipt.playedMs, 1e-9)

        // Every open run is abandoned; late frames and late audioEnd are ignored.
        assertTrue(l.shouldSkip("r1"))
        assertTrue(l.shouldSkip("r2"))
        assertFalse(l.onChunkAccepted("r1", "t1", "c-late"))
        assertFalse(l.onChunkAccepted("r2", "t2", "c-late"))
        assertEquals(emptyList<Receipt>(), l.onChunkFullyPlayed("r1", "t1", "c2", 600.0))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r1"))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r2"))

        // A brand-new run plays normally after the interrupt.
        assertTrue(l.onChunkAccepted("r3", "t3", "c-new"))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r3"))
        assertEquals(
            listOf<Receipt>(Receipt.Played("r3", "t3", "c-new"), Receipt.PlayedRun("r3", "t3")),
            l.onChunkFullyPlayed("r3", "t3", "c-new", 20.0),
        )
    }

    @Test
    fun interruptWithNothingRenderingReportsLastOpenRunAndItsPlayedMs() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r1", "t1", "c1"))
        assertEquals(listOf<Receipt>(Receipt.Played("r1", "t1", "c1")), l.onChunkFullyPlayed("r1", "t1", "c1", 320.0))
        // audioEnd not received yet: the run is still open although nothing is rendering.
        val receipt = l.onInterrupt(null, null, 0.0) as Receipt.Interrupt
        assertEquals("r1", receipt.runId)
        assertEquals("t1", receipt.turnId)
        assertEquals(320.0, receipt.playedMs, 1e-9)
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r1"))
    }

    @Test
    fun interruptWithNoOpenRunIsAnonymousZero() {
        val l = RunLedger()
        assertEquals(Receipt.Interrupt(0.0, null, null), l.onInterrupt(null, null, 0.0))
    }

    @Test
    fun interruptFallsBackToRunTurnIdAndDropsZeroPartialWhenIdle() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r1", "t-from-chunk", "c1"))
        val receipt = l.onInterrupt("r1", null, 0.0) as Receipt.Interrupt
        assertEquals("r1", receipt.runId)
        assertEquals("t-from-chunk", receipt.turnId)
        assertEquals(0.0, receipt.playedMs, 1e-9)
    }

    @Test
    fun resetClearsAllConnectionScopedState() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r1", "t1", "c1"))
        l.onInterrupt("r1", "t1", 10.0)
        assertTrue(l.shouldSkip("r1"))
        l.reset()
        assertFalse(l.shouldSkip("r1"))
        // After reconnect a fresh runId starts clean.
        assertTrue(l.onChunkAccepted("r2", "t2", "c1"))
    }

    @Test
    fun taintedRunKeepsTruthfulChunkReceiptsAndPlayedMsButNeverPlayedRun() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r", "t", "c1"))
        assertTrue(l.onChunkAccepted("r", "t", "c2"))
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c1")), l.onChunkFullyPlayed("r", "t", "c1", 100.0))
        // A malformed frame for the same run arrives while c2 is still rendering.
        l.onInvalidChunk("r")
        assertTrue(l.shouldSkip("r"))
        // c2 was accepted before the taint and now truly finishes: Played still emitted.
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c2")), l.onChunkFullyPlayed("r", "t", "c2", 120.0))
        // audioEnd must not turn the tainted run into a playedRun.
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r"))
        // Late chunks/duplicates for the settled tainted run are ignored.
        assertFalse(l.onChunkAccepted("r", "t", "c3"))
        assertEquals(emptyList<Receipt>(), l.onChunkFullyPlayed("r", "t", "c2", 120.0))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r"))

        // playedMs accumulated from the truly played chunks (100 + 120) is reported on interrupt.
        val l2 = RunLedger()
        assertTrue(l2.onChunkAccepted("r", "t", "c1"))
        assertTrue(l2.onChunkAccepted("r", "t", "c2"))
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c1")), l2.onChunkFullyPlayed("r", "t", "c1", 250.0))
        l2.onInvalidChunk("r")
        val stop = l2.onInterrupt("r", "t", 40.0) as Receipt.Interrupt
        assertEquals(290.0, stop.playedMs, 1e-9)
    }

    @Test
    fun skippedQueuedChunksDoNotEraseInFlightChunkReceiptOrPlayedRunSeparation() {
        val l = RunLedger()
        assertTrue(l.onChunkAccepted("r", "t", "c1")) // in flight
        assertTrue(l.onChunkAccepted("r", "t", "c2")) // queued behind c1
        l.onInvalidChunk("r")
        // The playback engine drops the queued chunk of the tainted run and reports it.
        assertTrue(l.shouldSkip("r"))
        l.onChunkSkipped("r")
        // audioEnd arrives before the in-flight chunk has finished rendering.
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r"))
        // c1 really finishes afterwards: Played is emitted, PlayedRun is not.
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c1")), l.onChunkFullyPlayed("r", "t", "c1", 20.0))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r"))
        assertEquals(emptyList<Receipt>(), l.onChunkFullyPlayed("r", "t", "c1", 20.0))
    }

    @Test
    fun malformedZeroChunkRunIsTaintedWhileBackpressureZeroChunkRunStillCompletes() {
        val l = RunLedger()
        // A malformed audio frame for r-malformed carried its runId: ledger marks it tainted.
        l.onInvalidChunk("r-malformed")
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-malformed"))
        // A run whose chunks were all dropped by server backpressure never had any malformed
        // frame: audioEnd alone is a legitimate zero-chunk completion.
        assertEquals(listOf<Receipt>(Receipt.PlayedRun("r-backpressure", null)), l.onAudioEnd("r-backpressure"))
        // And a normal run after both still completes truthfully.
        assertTrue(l.onChunkAccepted("r-good", "t2", "c1"))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-good"))
        assertEquals(
            listOf<Receipt>(Receipt.Played("r-good", "t2", "c1"), Receipt.PlayedRun("r-good", "t2")),
            l.onChunkFullyPlayed("r-good", "t2", "c1", 20.0),
        )
    }

    // ---- H-1 multi-segment runs / audioEnd ordering ------------------------------------

    @Test
    fun multiSegmentRunAccumulatesChunksAndEmitsSinglePlayedRunOnlyAtTerminalAudioEnd() {
        val l = RunLedger()
        // Segment 1 (c1,c2) and segment 2 (c3,c4) of the SAME run; no audioEnd between them.
        for (c in listOf("c1", "c2", "c3", "c4")) assertTrue(l.acceptChunk("r-multi", "t-multi", c).accepted)
        assertEquals(RunStatus.OPEN, l.status("r-multi"))
        assertEquals(listOf<Receipt>(Receipt.Played("r-multi", "t-multi", "c1")), l.onChunkFullyPlayed("r-multi", "t-multi", "c1", 50.0))
        assertEquals(listOf<Receipt>(Receipt.Played("r-multi", "t-multi", "c2")), l.onChunkFullyPlayed("r-multi", "t-multi", "c2", 50.0))
        // A segment ended (last=false, no audioEnd): still no playedRun.
        assertEquals(RunStatus.OPEN, l.status("r-multi"))
        assertEquals(listOf<Receipt>(Receipt.Played("r-multi", "t-multi", "c3")), l.onChunkFullyPlayed("r-multi", "t-multi", "c3", 50.0))
        assertEquals(listOf<Receipt>(Receipt.Played("r-multi", "t-multi", "c4")), l.onChunkFullyPlayed("r-multi", "t-multi", "c4", 50.0))
        // Every chunk of both segments was acknowledged, yet the run is still open: no playedRun.
        assertEquals(RunStatus.OPEN, l.status("r-multi"))
        assertEquals(0L, l.stats().cleanFinishedRuns)
        // The one terminal audioEnd finishes the run exactly once.
        assertEquals(listOf<Receipt>(Receipt.PlayedRun("r-multi", "t-multi")), l.onAudioEnd("r-multi"))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-multi"))
        assertEquals(RunStatus.FINISHED_CLEAN, l.status("r-multi"))
        val stats = l.stats()
        assertEquals(4L, stats.acceptedChunks)
        assertEquals(4L, stats.playedChunks)
        assertEquals(1L, stats.cleanFinishedRuns)
        assertEquals(0L, stats.taintedSettledRuns)
        assertEquals(1L, stats.lateAudioEndsIgnored)
    }

    @Test
    fun terminalAudioEndAfterAllSegmentsPlayedEmitsPlayedRunOnce() {
        val l = RunLedger()
        assertTrue(l.acceptChunk("r-multi", "t-multi", "c1").accepted)
        assertTrue(l.acceptChunk("r-multi", "t-multi", "c2").accepted)
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-multi"))
        assertEquals(listOf<Receipt>(Receipt.Played("r-multi", "t-multi", "c1")), l.onChunkFullyPlayed("r-multi", "t-multi", "c1", 50.0))
        assertEquals(
            listOf<Receipt>(Receipt.Played("r-multi", "t-multi", "c2"), Receipt.PlayedRun("r-multi", "t-multi")),
            l.onChunkFullyPlayed("r-multi", "t-multi", "c2", 50.0),
        )
        // Further audioEnd for the same run is late/duplicate: ignored and counted, never re-emits.
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-multi"))
        assertEquals(1L, l.stats().cleanFinishedRuns)
        assertEquals(1L, l.stats().lateAudioEndsIgnored)
    }

    // ---- H-1 follow-up: scopeEnd (audio.done) completes a scope without the terminal audioEnd ----

    @Test
    fun scopeEndOnLastPendingChunkEmitsPlayedRunBeforeTerminalAudioEnd_andTerminalEndClosesSilently() {
        val l = RunLedger()
        assertTrue(l.acceptChunk("r-h1", "t-h1", "c1").accepted)
        assertTrue(l.acceptChunk("r-h1", "t-h1", "c2").accepted)
        assertTrue(l.acceptChunk("r-h1", "t-h1", "c3").accepted) // chunk carrying scopeEnd (last=false)
        // scopeEnd arrives while the chunks are still pending: no premature PlayedRun.
        assertEquals(emptyList<Receipt>(), l.onAllAudioSent("r-h1"))
        assertEquals(RunStatus.OPEN, l.status("r-h1"))
        assertEquals(listOf<Receipt>(Receipt.Played("r-h1", "t-h1", "c1")), l.onChunkFullyPlayed("r-h1", "t-h1", "c1", 50.0))
        assertEquals(listOf<Receipt>(Receipt.Played("r-h1", "t-h1", "c2")), l.onChunkFullyPlayed("r-h1", "t-h1", "c2", 50.0))
        // Last pending chunk played: Played then PlayedRun in the same result, with NO audioEnd.
        assertEquals(
            listOf<Receipt>(Receipt.Played("r-h1", "t-h1", "c3"), Receipt.PlayedRun("r-h1", "t-h1")),
            l.onChunkFullyPlayed("r-h1", "t-h1", "c3", 50.0),
        )
        assertEquals(1L, l.stats().cleanFinishedRuns)
        // Cleanly drained early: still open, awaiting the terminal audioEnd or a continuation segment.
        assertEquals(RunStatus.OPEN, l.status("r-h1"))
        assertTrue(l.isOpen("r-h1"))
        // Duplicate scopeEnd / duplicate chunk completion are idempotent: no second PlayedRun.
        assertEquals(emptyList<Receipt>(), l.onAllAudioSent("r-h1"))
        assertEquals(emptyList<Receipt>(), l.onChunkFullyPlayed("r-h1", "t-h1", "c3", 50.0))
        // The real terminal audioEnd arrives afterwards: silent close, no duplicate receipt and
        // no late/reuse accounting.
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-h1"))
        assertEquals(RunStatus.FINISHED_CLEAN, l.status("r-h1"))
        val stats = l.stats()
        assertEquals(3L, stats.acceptedChunks)
        assertEquals(3L, stats.playedChunks)
        assertEquals(1L, stats.cleanFinishedRuns)
        assertEquals(0L, stats.lateAudioEndsIgnored)
        assertEquals(0L, stats.taintedSettledRuns)
        // Only a TRUE duplicate audioEnd after the terminal close is late/reuse.
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-h1"))
        assertEquals(1L, l.stats().lateAudioEndsIgnored)
        assertEquals("must not double-count the run", 1L, l.stats().cleanFinishedRuns)
        assertEquals(emptyList<Receipt>(), l.onAllAudioSent("r-h1"))
    }

    @Test
    fun scopeEndAfterEveryChunkAlreadyPlayedDrainsImmediatelyOnce() {
        val l = RunLedger()
        assertTrue(l.acceptChunk("r", "t", "c1").accepted)
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c1")), l.onChunkFullyPlayed("r", "t", "c1", 100.0))
        // Without scopeEnd or audioEnd the run is still open: no PlayedRun yet.
        assertEquals(RunStatus.OPEN, l.status("r"))
        assertEquals(0L, l.stats().cleanFinishedRuns)
        // scopeEnd arriving after the chunk already played drains immediately.
        assertEquals(listOf<Receipt>(Receipt.PlayedRun("r", "t")), l.onAllAudioSent("r"))
        assertEquals(emptyList<Receipt>(), l.onAllAudioSent("r"))
        assertEquals(1L, l.stats().cleanFinishedRuns)
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r"))
        assertEquals(RunStatus.FINISHED_CLEAN, l.status("r"))
        // No extra Played/PlayedRun/skipped accounting happened.
        val stats = l.stats()
        assertEquals(1L, stats.acceptedChunks)
        assertEquals(1L, stats.playedChunks)
        assertEquals(0L, stats.skippedChunks)
        assertEquals(1L, stats.cleanFinishedRuns)
        assertEquals(0L, stats.lateAudioEndsIgnored)
    }

    @Test
    fun taintedRunNeverEmitsPlayedRunOnScopeEnd_andTaintSettlementStillWaitsForAudioEnd() {
        val l = RunLedger()
        assertTrue(l.acceptChunk("r", "t", "c1").accepted)
        assertTrue(l.acceptChunk("r", "t", "c2").accepted)
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c1")), l.onChunkFullyPlayed("r", "t", "c1", 50.0))
        l.onInvalidChunk("r")
        assertEquals("tainted run must not emit PlayedRun on scopeEnd", emptyList<Receipt>(), l.onAllAudioSent("r"))
        // c2 was accepted before the taint and truly finishes: truthful Played only, never PlayedRun.
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c2")), l.onChunkFullyPlayed("r", "t", "c2", 50.0))
        assertEquals("taint semantics unchanged: settle still waits for audioEnd", RunStatus.OPEN, l.status("r"))
        assertEquals(0L, l.stats().cleanFinishedRuns)
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r"))
        assertEquals(RunStatus.FINISHED_TAINTED, l.status("r"))
        assertEquals(0L, l.stats().cleanFinishedRuns)
        assertEquals(1L, l.stats().taintedSettledRuns)
        // Duplicate audioEnd after the tainted settlement is late and still emits nothing.
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r"))
        assertEquals(2L, l.stats().playedChunks)
        assertEquals(1L, l.stats().taintedSettledRuns)

        // Taint after scopeEnd was already recorded: completing chunks still never yields PlayedRun.
        val afterScope = RunLedger()
        assertTrue(afterScope.acceptChunk("r", "t", "c1").accepted)
        assertEquals(emptyList<Receipt>(), afterScope.onAllAudioSent("r")) // pending > 0
        afterScope.onInvalidChunk("r")
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c1")), afterScope.onChunkFullyPlayed("r", "t", "c1", 50.0))
        assertEquals(0L, afterScope.stats().cleanFinishedRuns)
        assertEquals(emptyList<Receipt>(), afterScope.onAudioEnd("r"))
        assertEquals(RunStatus.FINISHED_TAINTED, afterScope.status("r"))
        assertEquals(1L, afterScope.stats().taintedSettledRuns)
        assertEquals(0L, afterScope.stats().cleanFinishedRuns)

        // Tainted + skipped queued chunk + scopeEnd: never PlayedRun; settles as tainted at audioEnd.
        val skipped = RunLedger()
        assertTrue(skipped.acceptChunk("r-s", "t", "c1").accepted)
        skipped.onInvalidChunk("r-s")
        assertTrue(skipped.shouldSkip("r-s"))
        assertEquals(emptyList<Receipt>(), skipped.onAllAudioSent("r-s"))
        skipped.onChunkSkipped("r-s")
        assertEquals(emptyList<Receipt>(), skipped.onAudioEnd("r-s"))
        assertEquals(RunStatus.FINISHED_TAINTED, skipped.status("r-s"))
        assertEquals(0L, skipped.stats().cleanFinishedRuns)
        assertEquals(1L, skipped.stats().taintedSettledRuns)
    }

    @Test
    fun continuationAfterScopeDrainResetsAllAudioSentAndDrained_emitsSecondPlayedRun() {
        val l = RunLedger()
        assertTrue(l.acceptChunk("r", "t", "c1").accepted)
        assertTrue(l.acceptChunk("r", "t", "c2").accepted)
        assertEquals(emptyList<Receipt>(), l.onAllAudioSent("r"))
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c1")), l.onChunkFullyPlayed("r", "t", "c1", 50.0))
        assertEquals(
            listOf<Receipt>(Receipt.Played("r", "t", "c2"), Receipt.PlayedRun("r", "t")),
            l.onChunkFullyPlayed("r", "t", "c2", 50.0),
        )
        assertEquals(RunStatus.OPEN, l.status("r"))

        // Continuation segment for the SAME runId before the terminal audioEnd: accepted, and
        // the previous scope's allAudioSent/drained must not leak into it.
        val c3 = l.acceptChunk("r", "t", "c3")
        assertTrue("continuation after a clean scope drain must be accepted: $c3", c3.accepted)
        assertEquals(null, c3.reason)
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c3")), l.onChunkFullyPlayed("r", "t", "c3", 50.0))
        assertEquals("no PlayedRun for the new scope until its own scopeEnd/audioEnd", RunStatus.OPEN, l.status("r"))
        assertEquals(1L, l.stats().cleanFinishedRuns)

        // Second scope: its own scopeEnd completes it exactly once more.
        assertTrue(l.acceptChunk("r", "t", "c4").accepted)
        assertEquals(emptyList<Receipt>(), l.onAllAudioSent("r")) // c4 still pending
        assertEquals(
            listOf<Receipt>(Receipt.Played("r", "t", "c4"), Receipt.PlayedRun("r", "t")),
            l.onChunkFullyPlayed("r", "t", "c4", 50.0),
        )
        assertEquals(2L, l.stats().cleanFinishedRuns)

        // Terminal audioEnd after both scopes: silent close, then a true duplicate is late.
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r"))
        assertEquals(RunStatus.FINISHED_CLEAN, l.status("r"))
        val stats = l.stats()
        assertEquals(4L, stats.acceptedChunks)
        assertEquals(4L, stats.playedChunks)
        assertEquals(0L, stats.rejectedChunks)
        assertEquals(2L, stats.cleanFinishedRuns)
        assertEquals(0L, stats.lateAudioEndsIgnored)
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r"))
        assertEquals(1L, l.stats().lateAudioEndsIgnored)
        assertEquals(2L, l.stats().cleanFinishedRuns)
    }

    @Test
    fun continuationChunkBeforeScopePlayedOutResetsAllAudioSent() {
        val l = RunLedger()
        assertTrue(l.acceptChunk("r", "t", "c1").accepted)
        assertEquals(emptyList<Receipt>(), l.onAllAudioSent("r")) // pending > 0, not drained yet
        // A new-segment chunk arrives before c1 played: it resets allAudioSent.
        assertTrue(l.acceptChunk("r", "t", "c2").accepted)
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c1")), l.onChunkFullyPlayed("r", "t", "c1", 50.0))
        // allAudioSent was reset by the continuation, so the last pending chunk alone does NOT
        // complete the scope: only Played is emitted.
        assertEquals(listOf<Receipt>(Receipt.Played("r", "t", "c2")), l.onChunkFullyPlayed("r", "t", "c2", 50.0))
        assertEquals(RunStatus.OPEN, l.status("r"))
        assertEquals(0L, l.stats().cleanFinishedRuns)
        // The new scope's scopeEnd drains cleanly now that every chunk has played.
        assertEquals(listOf<Receipt>(Receipt.PlayedRun("r", "t")), l.onAllAudioSent("r"))
        assertEquals(1L, l.stats().cleanFinishedRuns)
    }

    @Test
    fun scopeEndForAbandonedOrSettledRunIsIgnoredAndNeverReopens() {
        val l = RunLedger()
        assertTrue(l.acceptChunk("r1", "t1", "c1").accepted)
        l.onInterrupt("r1", "t1", 0.0)
        assertEquals(emptyList<Receipt>(), l.onAllAudioSent("r1"))
        assertEquals(RunStatus.ABANDONED, l.status("r1"))
        assertEquals(0L, l.stats().cleanFinishedRuns)
        assertFalse(l.acceptChunk("r1", "t1", "c-late").accepted)

        // A fresh run completes cleanly via scopeEnd; later scopeEnd frames are ignored.
        assertTrue(l.acceptChunk("r2", "t2", "c1").accepted)
        assertEquals(emptyList<Receipt>(), l.onAllAudioSent("r2"))
        assertEquals(
            listOf<Receipt>(Receipt.Played("r2", "t2", "c1"), Receipt.PlayedRun("r2", "t2")),
            l.onChunkFullyPlayed("r2", "t2", "c1", 20.0),
        )
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r2"))
        assertEquals(RunStatus.FINISHED_CLEAN, l.status("r2"))
        assertEquals(emptyList<Receipt>(), l.onAllAudioSent("r2"))
        assertEquals(1L, l.stats().cleanFinishedRuns)
    }

    @Test
    fun zeroChunkAudioEndCompletesImmediately_andLaterFramesForSameRunIdAreRejectedAsReuse() {
        val l = RunLedger()
        assertEquals(listOf<Receipt>(Receipt.PlayedRun("r0", null)), l.onAudioEnd("r0"))
        assertEquals(RunStatus.FINISHED_CLEAN, l.status("r0"))

        // Same connection, same runId, new frame after the zero-chunk completion: rejected.
        val outcome = l.acceptChunk("r0", "t-late", "c1")
        assertFalse(outcome.accepted)
        assertEquals(ChunkRejectReason.ALREADY_FINISHED, outcome.reason)
        assertFalse(l.onChunkAccepted("r0", "t-late", "c1"))
        assertEquals(emptyList<Receipt>(), l.onChunkFullyPlayed("r0", "t-late", "c1", 20.0))
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r0"))
        val stats = l.stats()
        assertEquals(1L, stats.cleanFinishedRuns)
        assertEquals(2L, stats.rejectedChunks)
        assertEquals(2L, stats.rejectedByReason[ChunkRejectReason.ALREADY_FINISHED])
        assertEquals(1L, stats.lateAudioEndsIgnored)
    }

    @Test
    fun audioEndBeforeAnyFrameStillWaitsForAcceptedChunks_andRejectsFramesAfterAudioEnd() {
        val l = RunLedger()
        assertTrue(l.acceptChunk("r1", "t1", "c1").accepted)
        // audioEnd arrives while c1 is still pending: run stays open, no receipt.
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r1"))
        assertEquals(RunStatus.OPEN, l.status("r1"))
        // Audio for the same run arriving after its audioEnd is rejected + classified.
        val late = l.acceptChunk("r1", "t1", "c2")
        assertFalse(late.accepted)
        assertEquals(ChunkRejectReason.AFTER_AUDIO_END, late.reason)
        // c1 then truly finishes: Played + PlayedRun.
        assertEquals(
            listOf<Receipt>(Receipt.Played("r1", "t1", "c1"), Receipt.PlayedRun("r1", "t1")),
            l.onChunkFullyPlayed("r1", "t1", "c1", 100.0),
        )
        val stats = l.stats()
        assertEquals(1L, stats.acceptedChunks)
        assertEquals(1L, stats.rejectedChunks)
        assertEquals(1L, stats.rejectedByReason[ChunkRejectReason.AFTER_AUDIO_END])
        assertEquals(1L, stats.cleanFinishedRuns)
    }

    @Test
    fun abandonedRunIdReuseIsRejectedAndStatusDistinguishesAbandoned() {
        val l = RunLedger()
        assertTrue(l.acceptChunk("r1", "t1", "c1").accepted)
        l.onInterrupt("r1", "t1", 10.0)
        assertEquals(RunStatus.ABANDONED, l.status("r1"))
        assertFalse(l.isOpen("r1"))
        val reused = l.acceptChunk("r1", "t1", "c2")
        assertFalse(reused.accepted)
        assertEquals(ChunkRejectReason.ABANDONED, reused.reason)
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r1"))
        assertEquals(emptyList<Receipt>(), l.onChunkFullyPlayed("r1", "t1", "c1", 20.0))
        // A brand-new runId on the same connection is unaffected.
        assertTrue(l.acceptChunk("r2", "t2", "c1").accepted)
        assertEquals(RunStatus.OPEN, l.status("r2"))
        val stats = l.stats()
        assertEquals(1L, stats.interrupts)
        assertEquals(1L, stats.rejectedChunks)
        assertEquals(1L, stats.rejectedByReason[ChunkRejectReason.ABANDONED])
        assertEquals(1L, stats.lateAudioEndsIgnored)
        assertEquals(RunStatus.UNKNOWN, l.status("never-seen"))
    }

    @Test
    fun taintedSkippedRunIsCountedAsTaintedSettled_notAsCleanFinished() {
        val l = RunLedger()
        assertTrue(l.acceptChunk("r-t", "t1", "c1").accepted) // already truly playing
        assertTrue(l.acceptChunk("r-t", "t1", "c2").accepted) // queued
        assertEquals(listOf<Receipt>(Receipt.Played("r-t", "t1", "c1")), l.onChunkFullyPlayed("r-t", "t1", "c1", 100.0))
        // A malformed frame taints the run while c2 is still queued.
        l.onInvalidChunk("r-t")
        assertTrue(l.shouldSkip("r-t"))
        val rejected = l.acceptChunk("r-t", "t1", "c3")
        assertFalse(rejected.accepted)
        assertEquals(ChunkRejectReason.TAINTED, rejected.reason)
        // Engine drops the queued c2 unplayed and reports it.
        l.onChunkSkipped("r-t")
        assertEquals(RunStatus.OPEN, l.status("r-t")) // still waiting for audioEnd
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-t"))
        assertEquals(RunStatus.FINISHED_TAINTED, l.status("r-t"))
        // Settled as tainted: further reuse is refused as already finished, not double counted.
        val late = l.acceptChunk("r-t", "t1", "c4")
        assertEquals(ChunkRejectReason.ALREADY_FINISHED, late.reason)
        val stats = l.stats()
        assertEquals(0L, stats.cleanFinishedRuns)
        assertEquals(1L, stats.taintedSettledRuns)
        assertEquals(1L, stats.playedChunks)
        assertEquals(1L, stats.skippedChunks)
        assertEquals(2L, stats.acceptedChunks)
        assertEquals(1L, stats.rejectedByReason[ChunkRejectReason.TAINTED])
        assertEquals(1L, stats.rejectedByReason[ChunkRejectReason.ALREADY_FINISHED])
        // A tainted run with zero accepted chunks also settles as tainted (no playedRun).
        l.onInvalidChunk("r-zero")
        assertEquals(emptyList<Receipt>(), l.onAudioEnd("r-zero"))
        assertEquals(RunStatus.FINISHED_TAINTED, l.status("r-zero"))
        assertEquals(2L, l.stats().taintedSettledRuns)
        assertEquals(0L, l.stats().cleanFinishedRuns)
    }

    @Test
    fun acceptOutcomeClassifiesEveryRejectReasonAndInvalidIdsAreRejected() {
        val l = RunLedger()
        val invalid = l.acceptChunk("", "t", "c")
        assertFalse(invalid.accepted)
        assertEquals(ChunkRejectReason.INVALID_IDS, invalid.reason)
        assertEquals(ChunkRejectReason.INVALID_IDS, l.acceptChunk("r", "t", "").reason)
        assertTrue(l.acceptChunk("r1", "t1", "c1").accepted)
        assertEquals(null, l.acceptChunk("r2", "t2", "c1").reason)
        val stats = l.stats()
        assertEquals(2L, stats.acceptedChunks)
        assertEquals(2L, stats.rejectedChunks)
        assertEquals(2L, stats.rejectedByReason[ChunkRejectReason.INVALID_IDS])
        l.onInterrupt(null, null, 0.0)
        assertEquals(ChunkRejectReason.ABANDONED, l.acceptChunk("r1", "t1", "c2").reason)
        l.reset()
        assertEquals(RunLedger.Stats(), l.stats())
        assertEquals(RunStatus.UNKNOWN, l.status("r1"))
    }
}
