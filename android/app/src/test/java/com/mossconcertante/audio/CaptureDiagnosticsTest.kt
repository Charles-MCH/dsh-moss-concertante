package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure-JVM tests for CaptureDiagnosticsRecorder / CaptureDiagnostics snapshot semantics. */
class CaptureDiagnosticsTest {

    private fun rebuild(reason: String, gapMs: Long, t: Long = 1_000) = CaptureRebuildRecord(
        t = t,
        reason = reason,
        prevDevice = "dev:A",
        nextDevice = "dev:B",
        prevRoute = "dev:A",
        nextRoute = "dev:B",
        stopOldDurationMs = 10,
        startNewDurationMs = 20,
        timeToFirstFrameMs = 30,
        gapMs = gapMs,
    )

    @Test
    fun freshSnapshotIsEmptyAndResetClearsEverything() {
        val recorder = CaptureDiagnosticsRecorder()
        val fresh = recorder.snapshot()
        assertEquals("IDLE", fresh.phase)
        assertFalse(fresh.active)
        assertEquals(0L, fresh.readCalls)
        assertEquals(0L, fresh.overrunCount)
        assertEquals(-1L, fresh.startToFirstFrameMs)
        assertEquals(-1, fresh.routedDeviceType)
        assertEquals(-1, fresh.routedDeviceId)
        assertTrue(fresh.rebuilds.isEmpty())

        recorder.onRead(20, 320)
        recorder.setPhase("LIVE", true)
        recorder.onRecordStarted(16000, 6, 9600, true, 15, 3)
        recorder.onFrameForwarded(320, 20)
        recorder.addRebuild(rebuild("route", 50))
        assertTrue(recorder.snapshot().framesProduced == 1L)
        recorder.reset()
        val reset = recorder.snapshot()
        assertEquals(0L, reset.readCalls)
        assertEquals(0L, reset.framesProduced)
        assertEquals(0, reset.rebuildCount)
        assertEquals("IDLE", reset.phase)
    }

    @Test
    fun overrunCounterResetsAtEveryRecordStartAndSnapshotsAtStop() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.onRecordStarted(16000, 6, 9600, true, 15, 3)
        assertEquals(0L, recorder.snapshot().overrunCount)
        recorder.onOverrunSample(2)
        assertEquals(2L, recorder.snapshot().overrunCount)
        recorder.onOverrunSample(5)
        assertEquals(5L, recorder.snapshot().overrunCount)
        // Snapshot at stop keeps the last value read from the framework.
        recorder.onRecordStopped(7)
        assertEquals(7L, recorder.snapshot().overrunCount)
        // Next start resets the per-record baseline to 0.
        recorder.onRecordStarted(48000, 1, 28800, false, 7, 9)
        val restarted = recorder.snapshot()
        assertEquals(0L, restarted.overrunCount)
        assertEquals(48000, restarted.actualRate)
        assertEquals(1, restarted.source)
        assertEquals(28800, restarted.bufferBytes)
        assertFalse(restarted.preferredDeviceAccepted)
        assertEquals(7, restarted.routedDeviceType)
        assertEquals(9, restarted.routedDeviceId)
        assertEquals(-1L, restarted.startToFirstFrameMs)
    }

    @Test
    fun unavailableOverrunApiReportsMinusOneButNeverOverwritesAReportedValue() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.onRecordStarted(16000, 6, 9600, false, 15, 3)
        recorder.onOverrunUnavailable()
        assertEquals(-1L, recorder.snapshot().overrunCount)
        val reported = CaptureDiagnosticsRecorder()
        reported.onRecordStarted(16000, 6, 9600, false, 15, 3)
        reported.onOverrunSample(4)
        reported.onOverrunUnavailable()
        assertEquals(4L, reported.snapshot().overrunCount)
    }

    @Test
    fun readLoopCountersClassifyZeroAndEveryNegativeErrorCode() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.onRead(20, 320) // ok
        recorder.onRead(20, 0) // zero
        recorder.onRead(25, 0)
        recorder.onRead(20, -6)
        recorder.onRead(20, -3)
        recorder.onRead(20, -2)
        recorder.onRead(20, -1)
        recorder.onRead(20, -77)
        val s = recorder.snapshot()
        assertEquals(8L, s.readCalls)
        assertEquals(2L, s.readZero)
        assertEquals(1L, s.readErrorsDeadObject)
        assertEquals(1L, s.readErrorsInvalidOperation)
        assertEquals(1L, s.readErrorsBadValue)
        assertEquals(2L, s.readErrorsOther)
    }

    @Test
    fun readIntervalMaxAndThresholdCountersAreStrictlyGreaterThanBuckets() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.onRead(-1, 320) // first iteration: no dt stats
        val samples = longArrayOf(20, 40, 41, 59, 60, 61, 100, 101, 150, 151, 20)
        for (dt in samples) recorder.onRead(dt, 320)
        val s = recorder.snapshot()
        assertEquals(151L, s.readDtMaxMs)
        // >40: 41,59,60,61,100,101,150,151 = 8
        assertEquals(8L, s.readDtOver40)
        // >60: 61,100,101,150,151 = 5
        assertEquals(5L, s.readDtOver60)
        // >100: 101,150,151 = 3
        assertEquals(3L, s.readDtOver100)
        // >150: 151 = 1
        assertEquals(1L, s.readDtOver150)
        assertEquals(12L, s.readCalls)
    }

    @Test
    fun overrunSuspectedCountsOnlyReadGapsAtLeastAsLongAsTheWholeRingBuffer() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.onRecordStarted(16000, 6, 9600, false, 15, 3)
        recorder.onRead(20, 320)
        recorder.onRead(299, 320)
        assertEquals(0L, recorder.snapshot().overrunSuspected)
        recorder.onRead(300, 320) // 300 ms stall on a 300 ms buffer -> guaranteed wrap
        recorder.onRead(450, 320)
        assertEquals(2L, recorder.snapshot().overrunSuspected)
        // Old 4096 B buffer at 16 kHz = 128 ms: a 130 ms stall was already an overrun.
        recorder.onRecordStarted(16000, 6, 4096, false, 15, 3)
        recorder.onRead(127, 320)
        assertEquals(2L, recorder.snapshot().overrunSuspected)
        recorder.onRead(130, 320)
        assertEquals(3L, recorder.snapshot().overrunSuspected)
        // No buffer info yet: never guessed.
        val blank = CaptureDiagnosticsRecorder()
        blank.onRead(5000, 320)
        assertEquals(0L, blank.snapshot().overrunSuspected)
    }

    @Test
    fun framesSamplesIntervalAndLatencyAreAccumulated() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.onFirstFrameLatency(42)
        assertEquals(42L, recorder.snapshot().startToFirstFrameMs)
        recorder.onFirstFrameLatency(-5) // ignored
        assertEquals(42L, recorder.snapshot().startToFirstFrameMs)
        recorder.onFrameForwarded(320, -1)
        recorder.onFrameForwarded(320, 20)
        recorder.onFrameForwarded(320, 27)
        recorder.onFrameForwarded(320, 18)
        val s = recorder.snapshot()
        assertEquals(4L, s.framesProduced)
        assertEquals(1280L, s.samplesProduced)
        assertEquals(27L, s.frameIntervalMaxMs)
    }

    @Test
    fun chunkerTailFlushAndDiscardBytesAreAccumulated() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.onTailFlushed(200)
        recorder.onTailFlushed(-5)
        recorder.onTailFlushed(0)
        recorder.onChunkerDiscarded(1)
        recorder.onChunkerDiscarded(0)
        val s = recorder.snapshot()
        assertEquals(200L, s.chunkerTailFlushedBytes)
        assertEquals(1L, s.chunkerDiscardedBytes)
    }

    @Test
    fun rebuildsAccumulatePositiveGapsOnlyAndKeepSnapshotImmutableAndBounded() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.addRebuild(rebuild("route:bt", 250))
        recorder.addRebuild(rebuild("route:wired", -40)) // overlap: raw gap kept, not added
        recorder.addRebuild(rebuild("read-error -6", -1)) // unknown: not added
        val s = recorder.snapshot()
        assertEquals(3, s.rebuildCount)
        assertEquals(250L, s.cumulativeGapMs)
        assertEquals(3, s.rebuilds.size)
        assertEquals(-40L, s.rebuilds[1].gapMs)
        assertEquals(-1L, s.rebuilds[2].gapMs)
        assertEquals("read-error -6", s.rebuilds[2].reason)
        // The snapshot list is a copy: later rebuilds do not mutate an earlier snapshot.
        val oldList = s.rebuilds
        recorder.addRebuild(rebuild("route:bt", 30))
        assertEquals(3, oldList.size)
        assertEquals(280L, recorder.snapshot().cumulativeGapMs)
        // Bounded list (last 32) while the total counter keeps growing.
        repeat(60) { recorder.addRebuild(rebuild("r$it", 0)) }
        val capped = recorder.snapshot()
        assertEquals(32, capped.rebuilds.size)
        assertEquals(64, capped.rebuildCount)
        assertEquals("r59", capped.rebuilds.last().reason)
    }

    @Test
    fun duplicateOverlapDropsCandidateRejectionsOverflowAndAttemptWindowAreCounted() {
        val fresh = CaptureDiagnosticsRecorder().snapshot()
        assertEquals(0L, fresh.duplicateDroppedFrames)
        assertEquals(0L, fresh.duplicateDroppedMs)
        assertEquals(0L, fresh.bufferedNewDroppedFrames)
        assertEquals(0L, fresh.newCandidateTimeouts)
        assertEquals(0L, fresh.unusableCandidateFrames)

        val recorder = CaptureDiagnosticsRecorder()
        recorder.onDuplicateDropped(3, 60)
        recorder.onDuplicateDropped(0, 20) // ignored: no frames
        recorder.onBufferedNewDropped(2)
        recorder.onBufferedNewDropped(0) // ignored
        recorder.onNewCandidateTimeout()
        recorder.onNewCandidateTimeout()
        recorder.onUnusableCandidateFrame()
        val s = recorder.snapshot()
        assertEquals(3L, s.duplicateDroppedFrames)
        assertEquals(60L, s.duplicateDroppedMs)
        assertEquals(2L, s.bufferedNewDroppedFrames)
        assertEquals(2L, s.newCandidateTimeouts)
        assertEquals(1L, s.unusableCandidateFrames)
        // Diagnostic-only counters are reset with the rest of the recorder.
        recorder.reset()
        val reset = recorder.snapshot()
        assertEquals(0L, reset.duplicateDroppedFrames)
        assertEquals(0L, reset.unusableCandidateFrames)
    }

    @Test
    fun rebuildRecordCarriesOptionalAttemptWindowBoundsAndDefaultsToUnknown() {
        val legacy = rebuild("route", 40)
        assertEquals(-1L, legacy.attemptStartAtMs)
        assertEquals(-1L, legacy.recoveredAtMs)
        val recorder = CaptureDiagnosticsRecorder()
        recorder.addRebuild(legacy.copy(attemptStartAtMs = 1_000, recoveredAtMs = 1_250))
        val rec = recorder.snapshot().rebuilds.single()
        assertEquals(1_000L, rec.attemptStartAtMs)
        assertEquals(1_250L, rec.recoveredAtMs)
        assertEquals(40L, recorder.snapshot().cumulativeGapMs)
    }

    @Test
    fun chunkerFlushEmitsShortEvenTailAndNeverPadsWithZeros() {
        val frames = ArrayList<ByteArray>()
        val chunker = Pcm16FrameChunker(640) { frames.add(it) }
        val samples = ShortArray(420) { (it + 1).toShort() }
        chunker.append(samples, 100) // 200 bytes, no full frame yet
        assertEquals(0, frames.size)
        assertEquals(200, chunker.pendingByteCount)
        val f1 = chunker.flush()
        assertEquals(200, f1.flushedBytes)
        assertEquals(0, f1.discardedBytes)
        assertEquals(1, frames.size)
        assertEquals(200, frames[0].size)
        assertEquals(0, chunker.pendingByteCount)
        // Second flush has nothing to emit.
        val f2 = chunker.flush()
        assertEquals(0, f2.flushedBytes)
        assertEquals(1, frames.size)

        // 320 + 100 samples -> one full 640 B frame then a 200 B tail.
        chunker.append(ShortArray(320) { 5 })
        chunker.append(ShortArray(100) { 9 })
        assertEquals(2, frames.size)
        assertEquals(640, frames[1].size)
        val f3 = chunker.flush()
        assertEquals(200, f3.flushedBytes)
        assertEquals(3, frames.size)
        assertEquals(200, frames[2].size)
        assertEquals(9.toByte(), frames[2][0])
        assertEquals(0.toByte(), frames[2][199])
        // No padding beyond the real tail: 200 == 100 samples * 2 bytes.
        assertTrue(frames[2].size <= 640 && frames[2].size % 2 == 0)
        assertEquals(0, chunker.pendingByteCount)
    }

    @Test
    fun chunkerEmitsFreshFrameArraysAndFlushAfterFullFramesIsEmpty() {
        val frames = ArrayList<ByteArray>()
        val chunker = Pcm16FrameChunker(640) { frames.add(it) }
        chunker.append(ShortArray(640) { 3 }) // exactly two frames
        assertEquals(2, frames.size)
        assertNotSame("each emitted frame must be its own array", frames[0], frames[1])
        frames[0][0] = 0x7F
        assertEquals(3.toByte(), frames[1][0])
        assertEquals(0, chunker.flush().flushedBytes)
        assertEquals(2, frames.size)
    }

    @Test
    fun resamplerInPlaceOutputMatchesAllocatingOverloadAcrossBuffers() {
        for (rate in intArrayOf(48000, 44100, 32000, 24000, 8000)) {
            val input = ShortArray(882) { i -> ((i * 37) % 5000).toShort() }
            val allocating = StreamingResampler(rate, 16000)
            val reusable = StreamingResampler(rate, 16000)
            val out = ShortArray(reusable.outputCapacity(input.size) + 16)
            // Feed odd-sized buffers so carry / interpolation state crosses boundaries.
            for (chunk in intArrayOf(37, 200, 300, 345)) {
                var offset = 0
                while (offset < input.size && offset < 882) {
                    val n = minOf(chunk, input.size - offset)
                    val part = input.copyOfRange(offset, offset + n)
                    val expected = allocating.process(part, n)
                    val written = reusable.process(part, n, out)
                    assertEquals("rate=$rate chunk=$chunk offset=$offset", expected.size, written)
                    for (i in 0 until written) assertEquals("rate=$rate sample $i", expected[i], out[i])
                    offset += n
                }
            }
        }
    }

    @Test
    fun mutedCaptureIsRecordedSeparatelyFromFramesDeliveredToTheUplink() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.onRecordStarted(
            actualRate = 16_000,
            source = 7,
            bufferBytes = 9600,
            preferredAccepted = false,
            routedType = -1,
            routedId = -1,
        )
        // Unmuted reads: no muted counters.
        recorder.onRead(20L, 320, false)
        var s = recorder.snapshot()
        assertFalse(s.mutedWhileCapturing)
        assertEquals(0L, s.mutedReadBuffers)
        assertEquals(0L, s.mutedSamplesDiscarded)
        assertEquals(0L, s.mutedCapturingMs)
        // Uplink gate muted: AudioRecord keeps returning samples (320 = 20 ms at 16 kHz).
        recorder.onRead(20L, 320, true)
        recorder.onRead(20L, 320, true)
        s = recorder.snapshot()
        assertTrue("read loop still runs while muted", s.mutedWhileCapturing)
        assertEquals(2L, s.mutedReadBuffers)
        assertEquals(640L, s.mutedSamplesDiscarded)
        assertEquals(40L, s.mutedCapturingMs)
        // Read cadence counters keep advancing independently of mute (capture never pauses).
        assertEquals(3L, s.readCalls)
        assertEquals(0L, s.framesProduced)
        // Unmute: flag clears; cumulative muted evidence is retained.
        recorder.onRead(20L, 320, false)
        s = recorder.snapshot()
        assertFalse(s.mutedWhileCapturing)
        assertEquals(2L, s.mutedReadBuffers)
        assertEquals(640L, s.mutedSamplesDiscarded)
        assertEquals(40L, s.mutedCapturingMs)
        // Legacy callers (no mute sample) leave the flag as it was and never count muted samples.
        recorder.onRead(20L, 320)
        s = recorder.snapshot()
        assertFalse(s.mutedWhileCapturing)
        assertEquals(640L, s.mutedSamplesDiscarded)
        // Errors / zero reads are never counted as muted capture.
        recorder.onRead(20L, 0, null)
        recorder.onRead(20L, -3, null)
        s = recorder.snapshot()
        assertEquals(640L, s.mutedSamplesDiscarded)
    }

    @Test
    fun mutedCaptureDurationUsesTheActualCaptureRateBeforeResampling() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.onRecordStarted(48_000, 7, 28_800, false, -1, -1)
        recorder.onRead(20L, 960, true) // 960 samples @ 48 kHz = 20 ms
        recorder.onRead(20L, 960, true)
        val s = recorder.snapshot()
        assertEquals(2L, s.mutedReadBuffers)
        assertEquals(1_920L, s.mutedSamplesDiscarded)
        assertEquals(40L, s.mutedCapturingMs)
        assertTrue(s.mutedWhileCapturing)
    }

    @Test
    fun routeFailureHistoryIsSanitizedSeparateFromTheCurrentTokenAndSurvivesTheReadyReset() {
        val recorder = CaptureDiagnosticsRecorder()
        var s = recorder.snapshot()
        assertEquals("", s.lastRouteFailure)
        assertEquals(0L, s.lastRouteFailureAt)

        recorder.setRouteFailReason("sco-timeout-1-of-3")
        recorder.setRouteFailureHistory("sco-timeout-1-of-3", 1_766_300_000_000L)
        s = recorder.snapshot()
        assertEquals("sco-timeout-1-of-3", s.routeFailReason)
        assertEquals("sco-timeout-1-of-3", s.lastRouteFailure)
        assertEquals(1_766_300_000_000L, s.lastRouteFailureAt)

        // L1 clears only the CURRENT token; the per-call failure history is untouched.
        recorder.setRouteFailReason("")
        s = recorder.snapshot()
        assertEquals("", s.routeFailReason)
        assertEquals("sco-timeout-1-of-3", s.lastRouteFailure)
        assertEquals(1_766_300_000_000L, s.lastRouteFailureAt)

        // Sanitized like every wire token: printable ASCII only, bounded to 96 chars.
        recorder.setRouteFailureHistory("sco-error-2-of-3-蓝牙\u0007" + "x".repeat(200), -5L)
        s = recorder.snapshot()
        assertTrue(s.lastRouteFailure.all { it.code in 0x20..0x7E })
        assertTrue(s.lastRouteFailure.length <= 96)
        assertTrue(s.lastRouteFailure.startsWith("sco-error-2-of-3-"))
        assertFalse(s.lastRouteFailure.contains("蓝"))
        assertEquals("negative timestamps are clamped to the 0=none sentinel", 0L, s.lastRouteFailureAt)

        // A new call's reset() clears the history too.
        recorder.reset()
        s = recorder.snapshot()
        assertEquals("", s.lastRouteFailure)
        assertEquals(0L, s.lastRouteFailureAt)
    }
}
