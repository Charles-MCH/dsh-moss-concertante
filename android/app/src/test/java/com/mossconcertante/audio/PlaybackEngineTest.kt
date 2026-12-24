package com.mossconcertante.audio

import com.mossconcertante.protocol.Receipt
import com.mossconcertante.protocol.ServerFrame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList

/**
 * JVM regression tests for the AudioTrack playback-head stall (R1), chunk-boundary underrun
 * (R2) and receipt/ledger hardening (R3) using a fake PCM sink that reproduces Android S
 * streaming start-threshold semantics. No device or Android framework class is touched.
 */
class PlaybackEngineTest {

    private class RecordingListener : PlaybackListener {
        val receipts = CopyOnWriteArrayList<Receipt>()
        val receiptGen = CopyOnWriteArrayList<Long>()
        val problems = CopyOnWriteArrayList<String>()
        val activeChanges = CopyOnWriteArrayList<Boolean>()
        val createdRates = CopyOnWriteArrayList<Int>()
        val failedRates = CopyOnWriteArrayList<Int>()
        val diagnostics = CopyOnWriteArrayList<PlaybackDiagnostics>()

        @Volatile
        var onReceiptHook: ((Long, Receipt) -> Unit)? = null

        override fun onReceipt(gen: Long, receipt: Receipt) {
            receipts.add(receipt)
            receiptGen.add(gen)
            onReceiptHook?.invoke(gen, receipt)
        }

        override fun onPlaybackActive(active: Boolean) {
            activeChanges.add(active)
        }

        override fun onPlaybackProblem(message: String) {
            problems.add(message)
        }

        override fun onAudioTrackCreated(sampleRate: Int) {
            createdRates.add(sampleRate)
        }

        override fun onAudioTrackCreateFailed(sampleRate: Int) {
            failedRates.add(sampleRate)
        }

        override fun onPlaybackDiagnostics(diag: PlaybackDiagnostics) {
            diagnostics.add(diag)
        }

        fun playedChunkIds(): List<String> = receipts.filterIsInstance<Receipt.Played>().map { it.chunkId }
        fun playedRunIds(): List<String> = receipts.filterIsInstance<Receipt.PlayedRun>().map { it.runId }
    }

    private class Harness(
        sdkInt: Int = 31,
        thresholdSupported: Boolean = true,
        maxWriteBytesPerCall: Int? = null,
        zeroWriteAfterFrames: Long? = null,
        failWriteWith: Int? = null,
        failWriteAfterFrames: Long? = null,
        throwOnPlay: Boolean = false,
        failCreate: Boolean = false,
        capacityFrames: Int? = null,
    ) {
        val clock = VirtualClock(1_000L)
        val listener = RecordingListener()
        val logs = CopyOnWriteArrayList<String>()
        /** Optional hook invoked on the playback thread after each log line (deterministic tests). */
        var onLog: ((String) -> Unit)? = null
        val factory = FakeAudioTrackFactory(
            clock = clock,
            sdkInt = sdkInt,
            thresholdSupported = thresholdSupported,
            capacityOverrideFrames = capacityFrames,
            maxWriteBytesPerCall = maxWriteBytesPerCall,
            zeroWriteAfterFrames = zeroWriteAfterFrames,
            failWriteWith = failWriteWith,
            failWriteAfterFrames = failWriteAfterFrames,
            throwOnPlay = throwOnPlay,
            failCreate = failCreate,
        )
        val engine = PlaybackEngine(
            listener = listener,
            trackFactory = factory,
            clock = { clock.nowMs() },
            sleeper = { ms -> clock.advance(ms) },
            logger = { line ->
                logs.add(line)
                onLog?.invoke(line)
            },
        )

        fun start(gen: Long = 1L) {
            engine.onConnected(gen)
            engine.start()
        }

        fun close() {
            engine.release()
        }
    }

    /**
     * Real-playback-track registry source whose `info` read fails after the factory created it.
     * Used by L-1: createTrack must still release (and therefore detach) this sink.
     */
    private class InfoThrowingSink : PcmSink, PlaybackOutputSource {
        @Volatile
        var releaseCount: Int = 0

        init {
            PlaybackOutputRoute.attach(this)
        }

        override val rate: Int = 24_000
        override val info: PcmSinkInfo
            get() = throw IllegalStateException("info read failed")
        override val playState: Int = PcmSink.PLAYSTATE_STOPPED
        override val playbackHeadPosition: Int = 0
        override val underrunCount: Int = 0
        override fun setStartThresholdInFrames(frames: Int): Boolean = false
        override fun getStartThresholdInFrames(): Int = 0
        override fun play() {}
        override fun pause() {}
        override fun flush() {}
        override fun write(pcm: ByteArray, offset: Int, size: Int): Int = 0
        override fun release() {
            releaseCount++
            PlaybackOutputRoute.detach(this)
        }
        override fun routedOutput(): RouteDeviceRef =
            RouteDeviceRef(id = 37, type = MicDeviceTypes.BUILTIN_EARPIECE)
    }

    private fun frame(
        runId: String = "r1",
        turnId: String = "t1",
        chunkId: String = "c1",
        rate: Int = 24_000,
        frames: Int = 2_400,
        last: Boolean = false,
        scopeEnd: Boolean = false,
        dropped: Int = 0,
        data: String? = null,
    ): ServerFrame.Audio {
        val bytes = ByteArray(frames * 2)
        val encoded = data ?: Base64.getEncoder().encodeToString(bytes)
        return ServerFrame.Audio(
            data = encoded,
            sampleRate = rate,
            chunkId = chunkId,
            runId = runId,
            turnId = turnId,
            last = last,
            scopeEnd = scopeEnd,
            dropped = dropped,
        )
    }

    private fun waitUntil(what: String, timeoutMs: Long = 10_000L, cond: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (cond()) return
            Thread.sleep(2)
        }
        assertTrue("timed out waiting for: $what", cond())
    }

    private fun diagnostic(h: Harness): PlaybackDiagnostics? = h.listener.diagnostics.lastOrNull()

    /** Frames accepted by [sink] before its first play() call (from the fake event log). */
    private fun framesWrittenBeforeFirstPlay(sink: FakePcmSink): Long {
        var frames = 0L
        for (e in sink.events) {
            if (e.startsWith("play@")) break
            if (e.startsWith("write:")) frames += e.removePrefix("write:").substringBefore('@').toLong() / 2
        }
        return frames
    }

    // ------------------------------------------------------------------------------------
    // R1: Android 12+ start threshold equals buffer capacity; a 2400-frame chunk in a
    // 4096-frame buffer never starts if the track was played empty.
    // ------------------------------------------------------------------------------------

    @Test
    fun r1_rootCause_playOnEmptyTrackWithThresholdEqualToCapacityStallsHeadAtZero() {
        val clock = VirtualClock(0L)
        val factory = FakeAudioTrackFactory(clock, sdkInt = 31)
        val sink = factory.create(24_000, 2_400) as FakePcmSink
        // requestedBytes = max(minBuffer 4096, chunkFrames 2400 * 4) = 9600 -> capacity 4800 frames.
        assertEquals(4800, sink.capacityFrames)
        assertEquals("Android S default start threshold == buffer capacity", 4800, sink.startThresholdFrames)
        assertEquals(4800, sink.getStartThresholdInFrames())

        // Old buggy order: play() before any PCM has been written.
        sink.play()
        val pcm = ByteArray(4800)
        assertEquals(4800, sink.write(pcm, 0, 4800)) // 2400 frames < 4800 threshold
        clock.advance(1_000)
        assertEquals("head must stay at 0 below the start threshold", 0L, sink.currentHead)
        assertEquals(2400L, sink.framesWritten)
        assertEquals("no underrun is reported for a track that never started", 0, sink.underrunCountValue)

        // Only filling up to the threshold finally starts rendering.
        assertEquals(4800, sink.write(pcm, 0, 4800)) // +2400 frames -> buffered 4800
        clock.advance(100)
        assertTrue("head advances once water level >= threshold", sink.currentHead > 0L)
    }

    @Test
    fun r1_fixed_singleSmallChunk_lowersThreshold_writesBeforePlay_headAdvances_playedAndPlayedRun() {
        val h = Harness()
        try {
            h.start()
            h.engine.onAudioFrame(1, frame(frames = 2400))
            h.engine.onAudioEnd(1, "r1")
            waitUntil("Played + PlayedRun for a single 2400-frame chunk") { h.listener.receipts.size >= 2 }

            assertEquals(
                listOf<Receipt>(Receipt.Played("r1", "t1", "c1"), Receipt.PlayedRun("r1", "t1")),
                h.listener.receipts.toList(),
            )
            val sink = h.factory.created.single()
            assertEquals(24_000, sink.rate)
            assertEquals(4800, sink.capacityFrames)
            assertEquals("setStartThresholdInFrames(1) applied on API 31+", 1, sink.startThresholdFrames)
            assertEquals(1, sink.getStartThresholdInFrames())
            assertEquals(1, sink.playCalls)
            assertEquals(2400L, sink.framesWritten)
            assertEquals(2400L, sink.currentHead)

            val firstWrite = sink.events.indexOfFirst { it.startsWith("write:") }
            val firstPlay = sink.events.indexOfFirst { it.startsWith("play@") }
            assertTrue("a write must happen before play(): ${sink.events}", firstWrite >= 0 && firstPlay > firstWrite)
            assertFalse("no stall banner", h.listener.problems.any { it.contains("停止推进") })
            assertFalse("no ledger rejection", h.listener.problems.any { it.contains("账本拒绝") })

            // Receipts are emitted inside harvest(); the matching diagnostics snapshot is
            // emitted at the end of the playback loop pass. Wait for that snapshot instead of
            // racing the playback thread (intermittent stale lastHead=0 on slow/clean runs).
            waitUntil("diagnostics report the rendered head") {
                val last = h.listener.diagnostics.lastOrNull()
                last != null && last.lastHead >= 2400L
            }
            val d = diagnostic(h)
            assertNotNull(d)
            assertEquals(31, d!!.sdkInt)
            assertEquals(24_000, d.trackRate)
            assertEquals(2400, d.chunkFrames)
            assertEquals(9600, d.requestedBytes)
            assertEquals(4800, d.bufferCapacityInFrames)
            assertEquals(1, d.startThresholdInFrames)
            assertTrue(d.thresholdApplied)
            assertEquals(1, d.trackState)
            assertEquals("fake-speaker", d.routedDevice)
            assertEquals(2400L, d.writtenFrames)
            assertTrue(d.lastHead >= 2400L)
            assertEquals(1L, d.acceptedChunks)
            assertEquals(1L, d.playedChunks)
            assertEquals(1L, d.ledgerCleanFinishedRuns)
            assertEquals(0L, d.ledgerTaintedSettledRuns)
            assertTrue("all receipts belong to generation 1", h.listener.receiptGen.all { it == 1L })
        } finally {
            h.close()
        }
    }

    @Test
    fun r1_whenThresholdLoweringIsRejected_continuousFeedingReachesThresholdAndPlaysBothChunks() {
        val h = Harness(thresholdSupported = false)
        try {
            // Pre-queue all frames before starting playback so the virtual clock cannot
            // outrun the test thread's feeding (deterministic continuous stream).
            h.engine.onConnected(1)
            h.engine.onAudioFrame(1, frame(chunkId = "c1", frames = 2400))
            h.engine.onAudioFrame(1, frame(chunkId = "c2", frames = 2400))
            h.engine.onAudioEnd(1, "r1")
            h.engine.start()
            waitUntil("both chunks + playedRun without lowered threshold") { h.listener.receipts.size >= 3 }

            assertEquals(
                listOf(
                    Receipt.Played("r1", "t1", "c1"),
                    Receipt.Played("r1", "t1", "c2"),
                    Receipt.PlayedRun("r1", "t1"),
                ),
                h.listener.receipts.toList(),
            )
            val sink = h.factory.created.single()
            assertEquals("threshold stays at capacity when lowering is rejected", 4800, sink.startThresholdFrames)
            assertEquals(4800, sink.getStartThresholdInFrames())
            assertEquals("raw platform-style query reports -1 when the override failed", -1, sink.info.startThresholdInFrames)
            assertEquals(1, sink.playCalls)
            assertEquals("prime-before-play filled 2400, then the second chunk supplied the rest", 4800L, sink.framesWritten)
            assertEquals(4800L, sink.currentHead)
            // Only the informational slow-device banner; no stall / rejection warnings.
            val notice = h.listener.problems.single()
            assertTrue("expected the threshold-unavailable notice: $notice", notice.contains("降低启动阈值") && notice.contains("4800") && notice.contains("2400"))
            assertFalse("no stall banner", h.listener.problems.any { it.contains("停止推进") || it.contains("账本拒绝") })
            assertEquals(false, diagnostic(h)!!.thresholdApplied)
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // Real-device geometry (user report): rate 24000, chunk 1920 frames, capacity 10374
    // frames, setStartThresholdInFrames(1) rejected (threshold stays 10374).
    // Old behaviour: play() after the first 1920-frame chunk (1920 < 10374) -> head stuck at
    // 0 forever. New behaviour: keep feeding same-rate chunks until framesWritten >= 10374
    // (6 chunks: 11520 frames total; the 6th fills the buffer to exactly 10374) before play().
    // ------------------------------------------------------------------------------------

    @Test
    fun r1_thresholdRejected_realDeviceGeometry_buffersPastThresholdBeforePlay_thenAllChunksPlay() {
        val h = Harness(thresholdSupported = false, capacityFrames = 10_374)
        try {
            h.engine.onConnected(1)
            for (i in 1..6) {
                h.engine.onAudioFrame(1, frame(runId = "greet", turnId = "t-greet", chunkId = "c$i", rate = 24_000, frames = 1920))
            }
            h.engine.onAudioEnd(1, "greet")
            h.engine.start()
            waitUntil("six 1920-frame chunks + playedRun after buffering past the rejected threshold") {
                h.listener.receipts.size >= 7
            }

            val sink = h.factory.created.single()
            assertEquals(24_000, sink.rate)
            assertEquals(10_374, sink.capacityFrames)
            assertEquals("rejected override: default start threshold stays at capacity", 10_374, sink.startThresholdFrames)
            assertEquals(10_374, sink.getStartThresholdInFrames())
            assertTrue("setStartThresholdInFrames(1) must have been attempted and rejected", sink.events.contains("setThreshold-rejected:1"))

            assertEquals(
                "play() only after framesWritten reached the actual start threshold (10374 = 5*1920 + 774)",
                10_374L,
                framesWrittenBeforeFirstPlay(sink),
            )
            assertEquals("play() exactly once", 1, sink.playCalls)
            assertEquals(listOf("c1", "c2", "c3", "c4", "c5", "c6"), h.listener.playedChunkIds())
            assertEquals(listOf("greet"), h.listener.playedRunIds())
            assertEquals("head advanced through every frame: 6 chunks * 1920", 11_520L, sink.currentHead)
            assertEquals(11_520L, sink.framesWritten)
            assertFalse("no stall banner: ${h.listener.problems}", h.listener.problems.any { it.contains("停止推进") || it.contains("账本拒绝") })

            // Slow-device informational notice (banner text): threshold unavailable, buffering multiple chunks.
            val notice = h.listener.problems.single { it.contains("降低启动阈值") }
            assertTrue("notice must name the actual threshold, chunk size and multi-chunk buffering: $notice",
                notice.contains("10374") && notice.contains("1920") && notice.contains("缓冲多块"))
            assertFalse("this is an informational notice, not a failure", notice.contains("不发送"))

            val issued = h.logs.first { it.startsWith("play-issued") }
            assertTrue("first play is a threshold-driven (not forced) start: $issued", issued.contains("forced=false") && issued.contains("framesWritten=10374") && issued.contains("startThr=10374"))
            assertTrue("creation log records the effective threshold: ${h.logs.filter { it.contains("startThr=") }}", h.logs.any { it.contains("startThr=10374 applied=false chunkFrames=1920") })

            val d = diagnostic(h)!!
            assertFalse(d.thresholdApplied)
            // The raw platform query reports -1 on this device; capacity 10374 is the effective
            // default start threshold the engine used (shown in the notice/log as startThr).
            assertEquals(-1, d.startThresholdInFrames)
            assertEquals(10_374, d.bufferCapacityInFrames)
            assertEquals(24_000, d.trackRate)
            assertEquals(1920, d.chunkFrames)
            assertEquals(7_680, d.requestedBytes) // max(minBuffer 4096, 1920 * 4)
            assertEquals(6L, d.playedChunks)
            assertEquals(1L, d.ledgerCleanFinishedRuns)
            assertEquals("no mid-stream underrun at chunk boundaries: ${sink.events.filter { it.startsWith("underrun") || it.startsWith("play@") || it.startsWith("render-start") }}", 1, sink.underrunCountValue)
        } finally {
            h.close()
        }
    }

    @Test
    fun legacyApi30_withoutThresholdApi_primesOneWholeChunkThenPlays_immediately_noSlowDeviceBanner() {
        val h = Harness(sdkInt = 30)
        try {
            h.engine.onConnected(1)
            h.engine.onAudioFrame(1, frame(runId = "greet", turnId = "t-greet", chunkId = "c1", rate = 24_000, frames = 2400))
            h.engine.onAudioEnd(1, "greet")
            h.engine.start()
            waitUntil("single chunk played on API 30") { h.listener.receipts.size >= 2 }

            val sink = h.factory.created.single()
            assertEquals(4800, sink.capacityFrames)
            assertEquals("no threshold API before 31: estimate = first chunk frames", 2400, sink.getStartThresholdInFrames())
            assertEquals(-1, sink.info.startThresholdInFrames)
            assertEquals(1, sink.playCalls)
            assertEquals("first whole chunk primed before play, no waiting for a second chunk", 2400L, framesWrittenBeforeFirstPlay(sink))
            assertFalse("pre-31 path never uses the 2s prime timeout", h.logs.any { it.contains("prime-timeout") || it.contains("forced=true") })
            val issued = h.logs.first { it.startsWith("play-issued") }
            assertTrue(issued.contains("forced=false") && issued.contains("startThr=2400") && issued.contains("thresholdApplied=false"))
            assertTrue("no slow-device notice on pre-31 devices: ${h.listener.problems}", h.listener.problems.isEmpty())
            assertEquals(2400L, sink.currentHead)
            assertEquals(listOf("greet"), h.listener.playedRunIds())
        } finally {
            h.close()
        }
    }

    @Test
    fun r1_thresholdApplied_singleSmallChunkPlaysImmediately_evenWhenCapacityIsMuchLarger() {
        val h = Harness(thresholdSupported = true, capacityFrames = 10_374)
        try {
            h.engine.onConnected(1)
            h.engine.onAudioFrame(1, frame(runId = "greet", turnId = "t-greet", chunkId = "c1", rate = 24_000, frames = 1920))
            h.engine.onAudioEnd(1, "greet")
            h.engine.start()
            waitUntil("single 1920-frame chunk played + playedRun") { h.listener.receipts.size >= 2 }

            val sink = h.factory.created.single()
            assertEquals(10_374, sink.capacityFrames)
            assertEquals("threshold lowered to 1", 1, sink.startThresholdFrames)
            assertEquals(1, sink.getStartThresholdInFrames())
            assertEquals(1, sink.playCalls)
            assertEquals(
                "threshold=1: the first (single) chunk is enough, no waiting for more chunks",
                1920L,
                framesWrittenBeforeFirstPlay(sink),
            )
            assertFalse("play must be issued at the first chunk, not forced later by the 2s timeout", h.logs.any { it.contains("prime-timeout") || it.contains("forced=true") })
            val issued = h.logs.first { it.startsWith("play-issued") }
            assertTrue(issued.contains("forced=false") && issued.contains("startThr=1") && issued.contains("thresholdApplied=true"))
            assertEquals(1920L, sink.currentHead)
            assertEquals(1920L, sink.framesWritten)
            assertTrue("no banner when the threshold override succeeded: ${h.listener.problems}", h.listener.problems.isEmpty())
            val d = diagnostic(h)!!
            assertTrue(d.thresholdApplied)
            assertEquals(1, d.startThresholdInFrames)
            assertEquals(listOf<Receipt>(Receipt.Played("greet", "t-greet", "c1"), Receipt.PlayedRun("greet", "t-greet")), h.listener.receipts.toList())
        } finally {
            h.close()
        }
    }

    @Test
    fun r1_greetingSingleChunkBelowRejectedThreshold_waitsForMore_forcedPlayAfterTimeout_recoversWhenMoreChunksArrive() {
        val h = Harness(thresholdSupported = false, capacityFrames = 10_374)
        try {
            h.engine.onConnected(1)
            // The remaining greeting chunks arrive only after the forced play (simulating a
            // slow TTS stream whose first chunk alone cannot reach the 10374-frame threshold).
            h.onLog = { line ->
                if (line.startsWith("play-issued") && line.contains("forced=true")) {
                    for (i in 2..6) {
                        h.engine.onAudioFrame(1, frame(runId = "greet", turnId = "t-greet", chunkId = "c$i", rate = 24_000, frames = 1920))
                    }
                    h.engine.onAudioEnd(1, "greet")
                }
            }
            h.engine.onAudioFrame(1, frame(runId = "greet", turnId = "t-greet", chunkId = "c1", rate = 24_000, frames = 1920))
            h.engine.start()
            waitUntil("forced play then all six chunks truly played") { h.listener.receipts.size >= 7 }

            val sink = h.factory.created.single()
            assertEquals("no premature play: only the forced timeout may start below threshold", 1, sink.playCalls)
            val issued = h.logs.first { it.startsWith("play-issued") }
            assertTrue("play was forced with only the first chunk buffered: $issued", issued.contains("forced=true") && issued.contains("framesWritten=1920") && issued.contains("startThr=10374"))
            val timeoutLine = h.logs.first { it.startsWith("prime-timeout") }
            assertTrue("prime wait must time out after ~2s: $timeoutLine", timeoutLine.contains("waitedMs=2000") && timeoutLine.contains("framesWritten=1920"))
            assertEquals("the engine kept feeding later chunks after the forced play (not a 1-chunk-only play)", 11_520L, sink.framesWritten)
            assertEquals("head advanced through all six chunks after the threshold was finally reached by later writes", 11_520L, sink.currentHead)
            assertEquals(listOf("c1", "c2", "c3", "c4", "c5", "c6"), h.listener.playedChunkIds())
            assertEquals(listOf("greet"), h.listener.playedRunIds())
            assertFalse("no stall: forced play followed by more frames must recover: ${h.listener.problems}", h.listener.problems.any { it.contains("停止推进") || it.contains("账本拒绝") || it.contains("不发送") })
            val notice = h.listener.problems.single { it.contains("降低启动阈值") }
            assertTrue(notice.contains("10374") && notice.contains("1920"))
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // R2: continuous feeding decoupled from receipts -> no underrun at chunk boundaries.
    // ------------------------------------------------------------------------------------

    @Test
    fun r2_secondChunkIsWrittenBeforeFirstChunkFinishesRendering_andBothArePlayed() {
        val h = Harness()
        var framesWrittenAtFirstPlayed = -1L
        var clockAtFirstPlayed = -1L
        h.listener.onReceiptHook = { _, receipt ->
            if (receipt is Receipt.Played && framesWrittenAtFirstPlayed < 0L) {
                framesWrittenAtFirstPlayed = h.factory.created.first().framesWritten
                clockAtFirstPlayed = h.clock.nowMs()
            }
        }
        try {
            h.engine.onConnected(1)
            h.engine.onAudioFrame(1, frame(chunkId = "c1", frames = 2400))
            h.engine.onAudioFrame(1, frame(chunkId = "c2", frames = 2400))
            h.engine.onAudioEnd(1, "r1")
            h.engine.start()
            waitUntil("c1, c2, playedRun") { h.listener.receipts.size >= 3 }

            assertEquals(
                listOf(
                    Receipt.Played("r1", "t1", "c1"),
                    Receipt.Played("r1", "t1", "c2"),
                    Receipt.PlayedRun("r1", "t1"),
                ),
                h.listener.receipts.toList(),
            )
            val sink = h.factory.created.single()
            assertEquals(
                "c2 must already be fully written when c1's receipt is emitted (no wait at boundary)",
                4800L,
                framesWrittenAtFirstPlayed,
            )
            assertTrue("first receipt comes at ~100ms of rendering, got $clockAtFirstPlayed", clockAtFirstPlayed >= 100L)
            assertEquals(1, sink.playCalls)
            assertEquals(4800L, sink.currentHead)
            assertFalse(h.listener.problems.any { it.contains("停止推进") })
            assertEquals(2L, diagnostic(h)!!.playedChunks)
        } finally {
            h.close()
        }
    }

    @Test
    fun r2_longStreamOfManyChunksIsFedContinuouslyWithoutMidStreamUnderrun() {
        val h = Harness()
        try {
            h.engine.onConnected(1)
            for (i in 1..12) {
                h.engine.onAudioFrame(1, frame(chunkId = "c$i", frames = 2400))
            }
            h.engine.onAudioEnd(1, "r1")
            h.engine.start()
            waitUntil("12 chunks + playedRun") { h.listener.receipts.size >= 13 }

            assertEquals((1..12).map { "c$it" }, h.listener.playedChunkIds())
            assertEquals(listOf("r1"), h.listener.playedRunIds())
            val sink = h.factory.created.single()
            assertEquals(1, sink.playCalls)
            assertEquals(12L * 2400L, sink.framesWritten)
            assertEquals(12L * 2400L, sink.currentHead)
            assertTrue("no stall/rejection problems: ${h.listener.problems}", h.listener.problems.isEmpty())
            // Only the final drain may count as an underrun; no mid-stream underrun at boundaries.
            assertEquals(
                "expected no mid-stream underruns, got ${sink.underrunCountValue}\n${h.logs.joinToString("\n")}\n" +
                    "events=${sink.events.filter { it.startsWith("underrun") || it.startsWith("play@") || it.startsWith("render-start") }}",
                1,
                sink.underrunCountValue,
            )
        } finally {
            h.close()
        }
    }

    @Test
    fun diagnosticsSamplesPlayStateHeadAndUnderrunAtFirstWrite100msAnd500ms() {
        val h = Harness()
        try {
            h.engine.onConnected(1)
            for (i in 1..8) {
                h.engine.onAudioFrame(1, frame(chunkId = "c$i", frames = 2400))
            }
            h.engine.onAudioEnd(1, "r1")
            h.engine.start()
            waitUntil("500ms sample emitted") { h.logs.any { it.startsWith("sample +500ms") } }

            val firstWrite = h.logs.first { it.startsWith("sample first-write") }
            val at100 = h.logs.first { it.startsWith("sample +100ms") }
            val at500 = h.logs.first { it.startsWith("sample +500ms") }
            for (line in listOf(firstWrite, at100, at500)) {
                assertTrue("missing playState in $line", line.contains("playState="))
                assertTrue("missing head in $line", line.contains("head="))
                assertTrue("missing underrun in $line", line.contains("underrun="))
                assertTrue("missing framesWritten in $line", line.contains("framesWritten="))
            }
            assertTrue("100ms sample must show advancing head", at100.contains("head=") && !at100.contains("head=0 "))
            val created = h.logs.first { it.contains("created sdk=31") }
            for (token in listOf(
                "sdk=31", "rate=24000", "chunkFrames=2400", "minBuffer=4096", "requested=9600",
                "bufferSizeFrames=4800", "capacityFrames=4800", "startThreshold=1", "thresholdApplied=true",
                "state=1", "routed=fake-speaker",
            )) {
                assertTrue("creation log missing $token: $created", created.contains(token))
            }
            val applied = h.logs.first { it.contains("setStartThresholdInFrames(1) applied") }
            assertTrue(applied.contains("startThreshold=1"))
            // No audio content is ever logged: only counts/states/ids.
            assertFalse(h.logs.any { it.contains("PCM") || it.contains("base64") })
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // True stall: 5s with no head/write progress, banner fields, taint, no receipt.
    // ------------------------------------------------------------------------------------

    @Test
    fun stall_whenThresholdCannotBeReached_bannerAfter5s_taintsRun_noReceipt() {
        val h = Harness(thresholdSupported = false)
        try {
            h.start()
            h.engine.onAudioFrame(1, frame(runId = "r1", chunkId = "c1", frames = 2400))
            h.engine.onAudioEnd(1, "r1")
            waitUntil("stall banner after ~5s virtual") { h.listener.problems.any { it.contains("播放头停止推进") } }

            val banner = h.listener.problems.first { it.contains("播放头停止推进") }
            assertTrue("banner missing head: $banner", banner.contains("head=0,"))
            assertTrue("banner missing chunkStart: $banner", banner.contains("chunkStart=0,"))
            assertTrue("banner missing chunkEnd: $banner", banner.contains("chunkEnd=2400,"))
            assertTrue("banner missing framesWritten: $banner", banner.contains("framesWritten=2400,"))
            val elapsed = Regex("elapsed=(\\d+)ms").find(banner)?.groupValues?.get(1)?.toLongOrNull()
            assertNotNull("banner missing elapsed: $banner", elapsed)
            assertTrue("stall must not be reported before 5s, got ${elapsed}ms", elapsed!! >= 5_000L)

            val sink = h.factory.created.single()
            assertEquals(2400L, sink.framesWritten)
            assertEquals(0L, sink.currentHead)
            assertEquals(1, sink.playCalls)
            waitUntil("track released after stall") { sink.isReleased }
            assertTrue("no Played/PlayedRun may be emitted for stalled audio", h.listener.receipts.isEmpty())

            waitUntil("diagnostics show tainted settlement") {
                h.listener.diagnostics.lastOrNull()?.ledgerTaintedSettledRuns == 1L
            }
            val d = diagnostic(h)!!
            assertEquals(0L, d.playedChunks)
            assertEquals(0L, d.ledgerCleanFinishedRuns)
            assertEquals(1L, d.ledgerTaintedSettledRuns)
            assertEquals(1L, d.skippedChunks)

            // The tainted run is settled: late frames for the same runId are rejected+counted.
            h.engine.onAudioFrame(1, frame(runId = "r1", chunkId = "c-late", frames = 100))
            waitUntil("late frame rejection warning") { h.listener.problems.any { it.contains("账本拒绝") } }
            val rejected = h.listener.problems.first { it.contains("账本拒绝") }
            assertTrue(rejected.contains("100 帧"))
            waitUntil("rejected frame counted") { h.listener.diagnostics.lastOrNull()?.ledgerRejectedFrames == 100L }
            assertEquals(100L, diagnostic(h)!!.ledgerRejectedFramesByReason["ALREADY_FINISHED"])
            assertTrue("still no receipts", h.listener.receipts.isEmpty())
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // write() == 0 timeout, short/partial writes, negative write error, creation failure.
    // ------------------------------------------------------------------------------------

    @Test
    fun writeZeroForever_timesOut_taintsSecondRunWithoutHanging_andFirstRunStillCompletes() {
        // r1 fills 2400 frames and plays; from then on every write() returns 0.
        val h = Harness(zeroWriteAfterFrames = 2400L)
        try {
            h.engine.onConnected(1)
            h.engine.onAudioFrame(1, frame(runId = "r1", turnId = "t1", chunkId = "c1", frames = 2400))
            h.engine.onAudioEnd(1, "r1")
            h.engine.onAudioFrame(1, frame(runId = "r2", turnId = "t2", chunkId = "c1", frames = 2400))
            h.engine.onAudioEnd(1, "r2")
            h.engine.start()
            waitUntil("write()==0 timeout banner") { h.listener.problems.any { it.contains("write()") && it.contains("返回 0") } }
            waitUntil("r1 played + playedRun") { h.listener.receipts.contains(Receipt.PlayedRun("r1", "t1")) }

            assertTrue(h.listener.receipts.contains(Receipt.Played("r1", "t1", "c1")))
            assertFalse("r2 must not produce Played", h.listener.receipts.any { it is Receipt.Played && it.runId == "r2" })
            assertFalse("r2 must not produce PlayedRun", h.listener.receipts.any { it is Receipt.PlayedRun && it.runId == "r2" })
            val banner = h.listener.problems.first { it.contains("write()") && it.contains("返回 0") }
            val elapsed = Regex("elapsed=(\\d+)ms").find(banner)?.groupValues?.get(1)?.toLongOrNull()
            assertNotNull("write-zero banner missing elapsed: $banner", elapsed)
            assertTrue("write-zero timeout must fire at ~4s, got ${elapsed}ms", elapsed!! in 4_000L..5_000L)
            assertTrue(banner.contains("chunkStart=2400,"))
            assertTrue(banner.contains("chunkEnd=4800,"))
            assertTrue(banner.contains("framesWritten=2400,"))
            val sink = h.factory.created.single()
            waitUntil("track released after write-zero timeout") { sink.isReleased }
            waitUntil("r2 settled as tainted") { h.listener.diagnostics.lastOrNull()?.ledgerTaintedSettledRuns == 1L }
            assertEquals(1L, diagnostic(h)!!.ledgerCleanFinishedRuns)
            assertEquals(1L, diagnostic(h)!!.skippedChunks)
        } finally {
            h.close()
        }
    }

    @Test
    fun shortNonBlockingWrites_areHandledAcrossManySlices_andOrderIsWriteBeforePlay() {
        val h = Harness(maxWriteBytesPerCall = 1000)
        try {
            h.start()
            h.engine.onAudioFrame(1, frame(frames = 2400))
            h.engine.onAudioEnd(1, "r1")
            waitUntil("played after short writes") { h.listener.receipts.size >= 2 }

            assertEquals(
                listOf<Receipt>(Receipt.Played("r1", "t1", "c1"), Receipt.PlayedRun("r1", "t1")),
                h.listener.receipts.toList(),
            )
            val sink = h.factory.created.single()
            assertTrue("expected many short writes, got ${sink.writeLog.size}", sink.writeLog.count { it.bytes > 0 } >= 5)
            assertTrue("each write must honour the fake's short-write cap", sink.writeLog.all { it.bytes <= 1000 })
            assertEquals(4800, sink.writtenBytes.size)
            assertEquals(2400L, sink.framesWritten)
            assertEquals(2400L, sink.currentHead)
            val firstWrite = sink.events.indexOfFirst { it.startsWith("write:") }
            val firstPlay = sink.events.indexOfFirst { it.startsWith("play@") }
            assertTrue("write precedes play: ${sink.events}", firstWrite >= 0 && firstPlay > firstWrite)
            assertEquals(1, sink.playCalls)
            assertTrue(h.listener.problems.isEmpty())
        } finally {
            h.close()
        }
    }

    @Test
    fun negativeWriteError_reportsWriteFailureBanner_taintsRun_noReceipt() {
        val h = Harness(failWriteWith = -3)
        try {
            h.start()
            h.engine.onAudioFrame(1, frame(runId = "r1", chunkId = "c1", frames = 2400))
            h.engine.onAudioEnd(1, "r1")
            waitUntil("write failure banner") { h.listener.problems.any { it.contains("音频写入 AudioTrack 失败") } }

            val banner = h.listener.problems.first { it.contains("音频写入 AudioTrack 失败") }
            assertTrue("banner must carry the error code: $banner", banner.contains("-3"))
            waitUntil("track released after write error") { h.factory.created.single().isReleased }
            assertTrue(h.listener.receipts.isEmpty())
            waitUntil("run settled tainted") { h.listener.diagnostics.lastOrNull()?.ledgerTaintedSettledRuns == 1L }
        } finally {
            h.close()
        }
    }

    @Test
    fun trackCreationFailure_taintsRunWithoutRetryLoop_andLaterRunsRecover() {
        val h = Harness(failCreate = true)
        try {
            h.start()
            h.engine.onAudioFrame(1, frame(runId = "r1", turnId = "t1", chunkId = "c1", frames = 2400))
            h.engine.onAudioEnd(1, "r1")
            waitUntil("track creation failure banner") { h.listener.problems.any { it.contains("无法以 24000 Hz 创建 AudioTrack") } }
            waitUntil("r1 settled tainted") { h.listener.diagnostics.lastOrNull()?.ledgerTaintedSettledRuns == 1L }
            assertEquals(listOf(24000), h.listener.failedRates.toList())
            assertEquals("the failed chunk is removed from the queue, not retried forever", 1, h.factory.globalEvents.count { it.startsWith("create-failed:") })
            assertTrue(h.listener.receipts.isEmpty())

            // A later run plays normally once creation succeeds again.
            h.factory.failCreate = false
            h.engine.onAudioFrame(1, frame(runId = "r2", turnId = "t2", chunkId = "c1", frames = 2400))
            h.engine.onAudioEnd(1, "r2")
            waitUntil("r2 played") { h.listener.receipts.contains(Receipt.PlayedRun("r2", "t2")) }
            assertEquals(listOf("r2"), h.listener.playedRunIds())
            assertTrue(h.listener.receipts.any { it is Receipt.Played && it.runId == "r2" })
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // Rate switch, idle grace, focus gating, interrupt.
    // ------------------------------------------------------------------------------------

    @Test
    fun rateSwitch_waitsForOldTrackAcks_closesOldTrack_thenCreatesPrimesAndPlaysNewRate() {
        val h = Harness()
        var createdCountAtR1Played = -1
        h.listener.onReceiptHook = { _, receipt ->
            if (receipt is Receipt.Played && receipt.runId == "r1") createdCountAtR1Played = h.factory.created.size
        }
        try {
            h.engine.onConnected(1)
            h.engine.onAudioFrame(1, frame(runId = "r1", turnId = "t1", chunkId = "c1", rate = 24_000, frames = 2400))
            h.engine.onAudioEnd(1, "r1")
            h.engine.onAudioFrame(1, frame(runId = "r2", turnId = "t2", chunkId = "c1", rate = 48_000, frames = 2400))
            h.engine.onAudioEnd(1, "r2")
            h.engine.onAudioFrame(1, frame(runId = "r3", turnId = "t3", chunkId = "c1", rate = 24_000, frames = 2400))
            h.engine.onAudioEnd(1, "r3")
            h.engine.start()
            waitUntil("all three runs complete across rate switches") { h.listener.receipts.size >= 6 }

            assertEquals(
                listOf(
                    Receipt.Played("r1", "t1", "c1"),
                    Receipt.PlayedRun("r1", "t1"),
                    Receipt.Played("r2", "t2", "c1"),
                    Receipt.PlayedRun("r2", "t2"),
                    Receipt.Played("r3", "t3", "c1"),
                    Receipt.PlayedRun("r3", "t3"),
                ),
                h.listener.receipts.toList(),
            )
            assertEquals(listOf(24_000, 48_000, 24_000), h.factory.created.map { it.rate })
            assertEquals("the 48k sink must not exist when the old 24k chunk's Played is emitted", 1, createdCountAtR1Played)
            val (s1, s2, s3) = h.factory.created.let { Triple(it[0], it[1], it[2]) }
            for (s in listOf(s1, s2, s3)) {
                assertEquals("threshold lowered per sink", 1, s.startThresholdFrames)
                assertEquals(1, s.playCalls)
                assertEquals(2400L, s.currentHead)
                val firstWrite = s.events.indexOfFirst { it.startsWith("write:") }
                val firstPlay = s.events.indexOfFirst { it.startsWith("play@") }
                assertTrue("write before play on sink#${s.id}: ${s.events}", firstWrite >= 0 && firstPlay > firstWrite)
            }
            assertTrue("old 24k sink released after rate switch", s1.isReleased)
            assertTrue("48k sink released after rate switch", s2.isReleased)
            assertFalse("latest 24k sink retained in its idle grace", s3.isReleased)
            val g = h.factory.globalEvents.toList()
            val release1 = g.indexOfFirst { it.startsWith("release:1:") }
            val create2 = g.indexOfFirst { it.startsWith("create:2:") }
            val release2 = g.indexOfFirst { it.startsWith("release:2:") }
            val create3 = g.indexOfFirst { it.startsWith("create:3:") }
            assertTrue("old track must be closed before the new-rate sink is created: $g", release1 in 0 until create2)
            assertTrue("48k track closed before the new 24k sink is created: $g", release2 in 0 until create3)
            val setT2 = g.indexOfFirst { it.startsWith("setThreshold:2:") }
            val write2 = g.indexOfFirst { it.startsWith("write:2:") }
            assertTrue("new-rate sink lowers threshold before writing: $g", setT2 in 0 until write2)
            assertTrue(h.listener.problems.isEmpty())
        } finally {
            h.close()
        }
    }

    @Test
    fun idleTrack_isReusedWithinGrace_thenReleasedAfterGrace() {
        val h = Harness()
        try {
            h.start()
            h.engine.onAudioFrame(1, frame(runId = "r1", turnId = "t1", chunkId = "c1", frames = 1200))
            h.engine.onAudioEnd(1, "r1")
            waitUntil("r1 complete") { h.listener.receipts.contains(Receipt.PlayedRun("r1", "t1")) }
            val sink = h.factory.created.single()
            assertFalse("idle sink is kept during the grace period", sink.isReleased)

            // Quick follow-up utterance within the 1.5s grace reuses the same sink.
            h.engine.onAudioFrame(1, frame(runId = "r2", turnId = "t2", chunkId = "c1", frames = 1200))
            h.engine.onAudioEnd(1, "r2")
            waitUntil("r2 complete on reused track") { h.listener.receipts.contains(Receipt.PlayedRun("r2", "t2")) }
            Thread.sleep(20)
            assertEquals("no second sink may be created inside the idle grace", 1, h.factory.created.size)
            assertEquals(2400L, sink.framesWritten)
            assertEquals(2400L, sink.currentHead)
            assertTrue("replay on reuse is allowed at most once", sink.playCalls in 1..2)
            assertFalse(sink.isReleased)
            assertTrue(h.listener.problems.isEmpty())

            // After the grace expires the sink is released.
            h.clock.advance(2_000L)
            waitUntil("idle track released after grace") { sink.isReleased }
            assertEquals(1, h.factory.created.size)
        } finally {
            h.close()
        }
    }

    @Test
    fun focusPausedBeforeFirstChunk_defersTrackCreationUntilFocusRegained() {
        val h = Harness()
        try {
            h.engine.onConnected(1)
            h.engine.setFocusPaused(true)
            h.engine.start()
            h.engine.onAudioFrame(1, frame(chunkId = "c1", frames = 1200))
            h.engine.onAudioFrame(1, frame(chunkId = "c2", frames = 1200))
            h.engine.onAudioEnd(1, "r1")
            Thread.sleep(80)
            assertTrue("no AudioTrack may be created while focus is paused", h.factory.created.isEmpty())
            assertTrue(h.listener.receipts.isEmpty())

            h.engine.setFocusPaused(false)
            waitUntil("played after focus regained") { h.listener.receipts.size >= 3 }
            assertEquals(listOf("c1", "c2"), h.listener.playedChunkIds())
            assertEquals(listOf("r1"), h.listener.playedRunIds())
            val sink = h.factory.created.single()
            assertEquals(1, sink.playCalls)
            assertEquals(2400L, sink.currentHead)
            assertTrue(h.listener.problems.isEmpty())
        } finally {
            h.close()
        }
    }

    @Test
    fun focusPausedDuringPlayback_pausesSinkKeepsBuffer_noReceiptsWhilePaused_thenResumes() {
        val h = Harness()
        h.listener.onReceiptHook = { _, receipt ->
            if (receipt is Receipt.Played && receipt.chunkId == "c1") {
                // Pause from inside the callback (same playback thread; engine lock is reentrant).
                h.engine.setFocusPaused(true)
            }
        }
        try {
            h.engine.onConnected(1)
            for (i in 1..6) {
                h.engine.onAudioFrame(1, frame(chunkId = "c$i", frames = 2400))
            }
            h.engine.onAudioEnd(1, "r1")
            h.engine.start()
            waitUntil("sink paused at first chunk boundary") {
                h.listener.receipts.contains(Receipt.Played("r1", "t1", "c1")) &&
                    h.factory.created.firstOrNull()?.playState == PcmSink.PLAYSTATE_PAUSED
            }
            val sink = h.factory.created.single()
            val headAtPause = sink.currentHead
            val receiptsAtPause = h.listener.receipts.toList()
            assertEquals("only c1 may be acknowledged before the pause", listOf("c1"), h.listener.playedChunkIds())
            assertEquals(1, sink.pauseCalls)

            Thread.sleep(60)
            assertEquals("head must not advance while focus-paused", headAtPause, sink.currentHead)
            assertEquals("no receipts may be emitted while paused", receiptsAtPause, h.listener.receipts.toList())
            assertFalse(h.listener.problems.any { it.contains("停止推进") })

            h.engine.setFocusPaused(false)
            waitUntil("remaining chunks resume and complete") { h.listener.receipts.size >= 7 }
            assertEquals((1..6).map { "c$it" }, h.listener.playedChunkIds())
            assertEquals(listOf("r1"), h.listener.playedRunIds())
            assertEquals("resume must call play() again on the same sink", 2, sink.playCalls)
            assertEquals("same sink reused across the focus pause", 1, h.factory.created.size)
            assertEquals(6L * 2400L, sink.currentHead)
            assertTrue(h.listener.problems.isEmpty())
        } finally {
            h.close()
        }
    }

    @Test
    fun interrupt_acknowledgesRenderedChunks_reportsPartialMs_abandonsTheRestWithoutPlayedRun() {
        val h = Harness()
        h.listener.onReceiptHook = { _, receipt ->
            if (receipt is Receipt.Played && receipt.chunkId == "c1") {
                h.engine.requestInterrupt()
            }
        }
        try {
            h.engine.onConnected(1)
            for (i in 1..3) {
                h.engine.onAudioFrame(1, frame(chunkId = "c$i", frames = 2400))
            }
            h.engine.onAudioEnd(1, "r1")
            h.engine.start()
            waitUntil("interrupt receipt") { h.listener.receipts.any { it is Receipt.Interrupt } }

            val played = h.listener.receipts.filterIsInstance<Receipt.Played>().map { it.chunkId }
            assertEquals("only the truly rendered chunk keeps its Played receipt", listOf("c1"), played)
            val interrupt = h.listener.receipts.filterIsInstance<Receipt.Interrupt>().single()
            assertEquals("r1", interrupt.runId)
            assertEquals("t1", interrupt.turnId)
            assertTrue("playedMs = 100ms of c1 + a small in-flight part of c2, got ${interrupt.playedMs}", interrupt.playedMs in 100.0..115.0)
            assertFalse(h.listener.receipts.any { it is Receipt.PlayedRun })
            assertEquals(1, h.factory.created.single().playCalls)
            assertTrue(h.factory.created.single().isReleased)

            // Late audio/audioEnd of the abandoned run are ignored and never complete it.
            h.engine.onAudioEnd(1, "r1")
            h.engine.onAudioFrame(1, frame(chunkId = "c-late", frames = 120))
            Thread.sleep(60)
            assertEquals(1, h.listener.receipts.count { it is Receipt.Interrupt })
            assertFalse(h.listener.receipts.any { it is Receipt.PlayedRun })
            assertTrue(h.listener.problems.any { it.contains("账本拒绝") && it.contains("放弃") })
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // H-1 multi-segment run: several segments (last=false, no intermediate audioEnd), one
    // final audioEnd -> each chunk played, playedRun emitted exactly once.
    // ------------------------------------------------------------------------------------

    @Test
    fun multiSegmentRun_emitsAllPlayed_thenSinglePlayedRunOnlyAfterTerminalAudioEnd() {
        val h = Harness()
        try {
            h.engine.onConnected(1)
            // Segment 1: c1,c2 (last=false); segment 2: c3,c4 (last=false). No audioEnd between.
            for (i in 1..4) {
                h.engine.onAudioFrame(
                    1,
                    frame(runId = "r-multi", turnId = "t-multi", chunkId = "c$i", frames = 1200, last = false),
                )
            }
            h.engine.start()
            waitUntil("all four segment chunks truly played") { h.listener.playedChunkIds().size == 4 }
            Thread.sleep(40)
            assertEquals(listOf("c1", "c2", "c3", "c4"), h.listener.playedChunkIds())
            assertTrue("no playedRun before the terminal audioEnd", h.listener.playedRunIds().isEmpty())

            h.engine.onAudioEnd(1, "r-multi")
            waitUntil("playedRun after terminal audioEnd") { h.listener.receipts.any { it is Receipt.PlayedRun } }
            assertEquals(listOf("r-multi"), h.listener.playedRunIds())
            assertEquals("playedRun exactly once", 1, h.listener.receipts.count { it is Receipt.PlayedRun })
            assertEquals(Receipt.PlayedRun("r-multi", "t-multi"), h.listener.receipts.last())

            // Duplicate terminal audioEnd is ignored (counted as late) and never re-emits.
            h.engine.onAudioEnd(1, "r-multi")
            waitUntil("late audioEnd counted") { h.listener.diagnostics.lastOrNull()?.lateAudioEndsIgnored == 1L }
            assertEquals(1, h.listener.receipts.count { it is Receipt.PlayedRun })
            assertTrue(h.listener.problems.any { it.contains("重复或迟到 audioEnd") })
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // M-4 audioEnd.dropped > 0: taint the run, no playedRun, per-chunk played stays truthful.
    // ------------------------------------------------------------------------------------

    @Test
    fun audioEndWithDropped_taintsRun_suppressesPlayedRunButKeepsTruthfulChunkReceipts() {
        val h = Harness()
        try {
            h.start()
            h.engine.onAudioFrame(1, frame(runId = "r1", turnId = "t1", chunkId = "c1", frames = 2400))
            // Wait until the single received chunk truly finished rendering (Played emitted,
            // run still open because audioEnd has not arrived).
            waitUntil("c1 played before audioEnd") { h.listener.receipts.contains(Receipt.Played("r1", "t1", "c1")) }
            assertEquals(1, h.listener.receipts.size)

            h.engine.onAudioEnd(1, "r1", dropped = 2)
            waitUntil("dropped audioEnd diagnostics") { h.listener.diagnostics.lastOrNull()?.droppedAudioEnds == 1L }
            Thread.sleep(60)
            assertEquals(
                "only the truthful per-chunk played receipt may exist",
                listOf<Receipt>(Receipt.Played("r1", "t1", "c1")),
                h.listener.receipts.toList(),
            )
            val warn = h.listener.problems.first { it.contains("dropped=2") }
            assertTrue(warn.contains("不发送 playedRun"))
            val d = diagnostic(h)!!
            assertEquals(1L, d.droppedAudioEnds)
            assertEquals(2L, d.droppedChunksReported)
            assertEquals(1L, d.ledgerTaintedSettledRuns)
            assertEquals(0L, d.ledgerCleanFinishedRuns)

            // A zero-chunk run whose audioEnd reports drops is tainted too: NO playedRun.
            h.engine.onAudioEnd(1, "r-zero-dropped", dropped = 1)
            waitUntil("second dropped audioEnd counted") { h.listener.diagnostics.lastOrNull()?.droppedAudioEnds == 2L }
            Thread.sleep(40)
            assertFalse(h.listener.receipts.any { it is Receipt.PlayedRun })
            assertEquals(2L, diagnostic(h)!!.ledgerTaintedSettledRuns)
            assertEquals(3L, diagnostic(h)!!.droppedChunksReported)
        } finally {
            h.close()
        }
    }

    @Test
    fun zeroChunkAudioEndWithoutDropped_stillEmitsPlayedRunOnce_andLaterFramesForItAreRejected() {
        val h = Harness()
        try {
            h.start()
            h.engine.onAudioEnd(1, "r0")
            waitUntil("zero-chunk playedRun") { h.listener.receipts.contains(Receipt.PlayedRun("r0", null)) }
            assertEquals(listOf<Receipt>(Receipt.PlayedRun("r0", null)), h.listener.receipts.toList())
            assertEquals("zero-chunk run needs no AudioTrack", 0, h.factory.created.size)

            h.engine.onAudioFrame(1, frame(runId = "r0", turnId = "t0", chunkId = "c-late", frames = 100))
            waitUntil("rejection warning") { h.listener.problems.any { it.contains("账本拒绝") } }
            val msg = h.listener.problems.first { it.contains("账本拒绝") }
            assertTrue(msg.contains("100 帧"))
            assertTrue(msg.contains("r0"))
            assertTrue(msg.contains("runId 复用") || msg.contains("已播完/已结算"))
            waitUntil("rejected frames counted") { h.listener.diagnostics.lastOrNull()?.ledgerRejectedFrames == 100L }
            val d = diagnostic(h)!!
            assertEquals(100L, d.ledgerRejectedFrames)
            assertEquals(1L, d.ledgerRejectedChunks)
            assertEquals(100L, d.ledgerRejectedFramesByReason["ALREADY_FINISHED"])
            assertEquals(0L, d.acceptedChunks)
            assertEquals(0, h.factory.created.size)
            assertTrue("no extra receipts", h.listener.receipts.toList() == listOf<Receipt>(Receipt.PlayedRun("r0", null)))

            h.engine.onAudioEnd(1, "r0")
            waitUntil("runId reuse warning on duplicate audioEnd") { h.listener.problems.any { it.contains("重复或迟到 audioEnd") } }
            waitUntil("reuse counter") { h.listener.diagnostics.lastOrNull()?.runIdReuseWarnings == 1L }
            assertEquals(listOf<Receipt>(Receipt.PlayedRun("r0", null)), h.listener.receipts.toList())
        } finally {
            h.close()
        }
    }

    @Test
    fun ledgerRejectionForTaintedRun_isCountedByReasonAndWarned() {
        val h = Harness()
        try {
            h.start()
            // Malformed audio (not valid base64) still carries runId -> taints the run.
            h.engine.onAudioFrame(
                1,
                frame(runId = "r-bad", turnId = "t-bad", chunkId = "c0", frames = 0, data = "!!!not-base64!!!"),
            )
            waitUntil("malformed audio warning") { h.listener.problems.any { it.contains("格式") || it.contains("base64") } }
            // Subsequent valid chunk for the tainted run is refused by the ledger.
            h.engine.onAudioFrame(1, frame(runId = "r-bad", turnId = "t-bad", chunkId = "c1", frames = 1500))
            waitUntil("ledger rejection warning") { h.listener.problems.any { it.contains("账本拒绝") && it.contains("tainted") } }
            waitUntil("rejected frames classified") {
                h.listener.diagnostics.lastOrNull()?.ledgerRejectedFramesByReason?.get("TAINTED") == 1500L
            }
            val d = diagnostic(h)!!
            assertEquals(1500L, d.ledgerRejectedFrames)
            assertEquals(1L, d.ledgerRejectedChunks)
            assertEquals(1500L, d.ledgerRejectedFramesByReason["TAINTED"])
            assertEquals(0L, d.acceptedChunks)
            assertEquals(0, h.factory.created.size)
            // audioEnd for the tainted run never produces playedRun.
            h.engine.onAudioEnd(1, "r-bad")
            waitUntil("tainted run settled") { h.listener.diagnostics.lastOrNull()?.ledgerTaintedSettledRuns == 1L }
            Thread.sleep(40)
            assertTrue(h.listener.receipts.isEmpty())
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // M-1: focus retries must not clear audio queued while already LOST_PERMANENT.
    // Mirrors CallSession.applyFocusTransition wiring.
    // ------------------------------------------------------------------------------------

    @Test
    fun focusRetryFailureWhileAlreadyLostPermanent_keepsQueuedAudio_andPlaysAfterGrant() {
        val h = Harness()
        val machine = AudioFocusStateMachine()
        fun apply(event: AudioFocusEvent): AudioFocusTransition {
            val t = machine.onEvent(event)
            if (t.pausePlayback) h.engine.setFocusPaused(true)
            if (t.abandonPlayback) h.engine.onFocusLostPermanently()
            if (t.resumePlayback) h.engine.onFocusRegained()
            return t
        }
        try {
            // CallSession order: focus request first, then the playback thread starts.
            val firstFailure = apply(AudioFocusEvent.REQUEST_FAILED)
            assertTrue("initial failure may abandon playback once", firstFailure.abandonPlayback)
            h.engine.onConnected(1)
            h.engine.start()

            // Audio arrives while focus is lost: accepted into the bounded queue, not played.
            h.engine.onAudioFrame(1, frame(runId = "ra", turnId = "ta", chunkId = "ca", frames = 1200))
            h.engine.onAudioFrame(1, frame(runId = "rb", turnId = "tb", chunkId = "cb", frames = 1200))
            h.engine.onAudioEnd(1, "ra")
            Thread.sleep(80)
            assertTrue("no track may be created while focus is lost", h.factory.created.isEmpty())
            assertTrue(h.listener.receipts.isEmpty())

            // Automatic retry tick fails again while already LOST_PERMANENT: must NOT clear queue.
            val retryFailed = apply(AudioFocusEvent.REQUEST_FAILED)
            assertEquals(AudioFocusState.LOST_PERMANENT, retryFailed.state)
            assertTrue(retryFailed.pausePlayback)
            assertFalse("retry failure must not abandon playback / clear the queue", retryFailed.abandonPlayback)

            h.engine.onAudioFrame(1, frame(runId = "rc", turnId = "tc", chunkId = "cc", frames = 1200))
            h.engine.onAudioEnd(1, "rb")
            h.engine.onAudioEnd(1, "rc")
            Thread.sleep(60)
            assertTrue("still nothing played while focus is lost", h.listener.receipts.isEmpty())

            // Retry succeeds: playback resumes and ALL queued runs (including ra, which arrived
            // before the failed retry tick) are played and complete.
            val granted = apply(AudioFocusEvent.REQUEST_GRANTED)
            assertTrue(granted.resumePlayback)
            waitUntil("all three runs played after focus grant") { h.listener.receipts.count { it is Receipt.PlayedRun } == 3 }
            assertEquals(listOf("ra", "rb", "rc"), h.listener.playedRunIds())
            assertEquals(listOf("ca", "cb", "cc"), h.listener.playedChunkIds())
            assertFalse(h.listener.problems.any { it.contains("停止推进") || it.contains("账本拒绝") })
            val d = diagnostic(h)!!
            assertEquals(3L, d.acceptedChunks)
            assertEquals(0L, d.ledgerRejectedFrames)
            assertEquals(3L, d.ledgerCleanFinishedRuns)
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // H-1 follow-up: scopeEnd on the last non-terminal chunk (Host audio.done). All chunks
    // played -> PlayedRun immediately, without waiting for the terminal audioEnd. The real
    // audioEnd arriving later is silent (no duplicate, no runIdReuseWarnings); only a true
    // duplicate audioEnd after that warns.
    // ------------------------------------------------------------------------------------

    @Test
    fun h1_scopeEndCompletesRunWithoutAudioEnd_terminalAudioEndLaterIsSilent_onlyTrueDuplicateWarns() {
        val h = Harness()
        try {
            h.engine.onConnected(1)
            // Multi-segment run delivered as last=false chunks; the final one carries scopeEnd.
            h.engine.onAudioFrame(1, frame(runId = "r-h1", turnId = "t-h1", chunkId = "c1", frames = 2400))
            h.engine.onAudioFrame(1, frame(runId = "r-h1", turnId = "t-h1", chunkId = "c2", frames = 2400))
            h.engine.onAudioFrame(1, frame(runId = "r-h1", turnId = "t-h1", chunkId = "c3", frames = 2400, last = false, scopeEnd = true))
            h.engine.start()
            waitUntil("3 Played + PlayedRun from scopeEnd with NO audioEnd sent") {
                h.listener.receipts.size >= 4 && h.listener.diagnostics.lastOrNull()?.ledgerCleanFinishedRuns == 1L
            }
            assertEquals(
                listOf<Receipt>(
                    Receipt.Played("r-h1", "t-h1", "c1"),
                    Receipt.Played("r-h1", "t-h1", "c2"),
                    Receipt.Played("r-h1", "t-h1", "c3"),
                    Receipt.PlayedRun("r-h1", "t-h1"),
                ),
                h.listener.receipts.toList(),
            )
            val d1 = diagnostic(h)!!
            assertEquals(3L, d1.playedChunks)
            assertEquals(1L, d1.ledgerCleanFinishedRuns)
            assertEquals(0L, d1.lateAudioEndsIgnored)
            assertEquals(0L, d1.runIdReuseWarnings)
            assertEquals(0L, d1.ledgerRejectedChunks)
            assertTrue("scopeEnd completion is clean, no warnings: ${h.listener.problems}", h.listener.problems.isEmpty())

            // The real terminal audioEnd arrives later: closes the run silently.
            h.engine.onAudioEnd(1, "r-h1")
            assertTrue("terminal audioEnd after a clean scopeEnd drain must NOT warn: ${h.listener.problems}", h.listener.problems.isEmpty())
            assertEquals("no duplicate PlayedRun on the late real audioEnd", 4, h.listener.receipts.size)
            val d2 = diagnostic(h)!!
            assertEquals(1L, d2.ledgerCleanFinishedRuns)
            assertEquals(0L, d2.runIdReuseWarnings)
            assertEquals(0L, d2.lateAudioEndsIgnored)

            // A true duplicate audioEnd after the terminal close is still detected and warned.
            h.engine.onAudioEnd(1, "r-h1")
            waitUntil("true duplicate audioEnd warns") { h.listener.problems.any { it.contains("重复或迟到 audioEnd") } }
            waitUntil("runIdReuseWarnings counted for the true duplicate") { h.listener.diagnostics.lastOrNull()?.runIdReuseWarnings == 1L }
            val d3 = diagnostic(h)!!
            assertEquals(1L, d3.lateAudioEndsIgnored)
            assertEquals(1L, d3.ledgerCleanFinishedRuns)
            assertEquals(4, h.listener.receipts.size)
        } finally {
            h.close()
        }
    }

    @Test
    fun h1_continuationSegmentAfterScopeDrain_resetsAndEmitsSecondPlayedRunOnlyAfterItsChunksPlay() {
        val h = Harness()
        try {
            h.engine.onConnected(1)
            h.engine.onAudioFrame(1, frame(runId = "r-cont", turnId = "t-cont", chunkId = "c1", frames = 2400))
            h.engine.onAudioFrame(1, frame(runId = "r-cont", turnId = "t-cont", chunkId = "c2", frames = 2400, last = false, scopeEnd = true))
            h.engine.start()
            waitUntil("first scope drained: c1, c2, PlayedRun without audioEnd") {
                h.listener.receipts.count { it is Receipt.PlayedRun } == 1 && h.listener.receipts.any { it == Receipt.Played("r-cont", "t-cont", "c2") }
            }
            assertEquals(
                listOf<Receipt>(
                    Receipt.Played("r-cont", "t-cont", "c1"),
                    Receipt.Played("r-cont", "t-cont", "c2"),
                    Receipt.PlayedRun("r-cont", "t-cont"),
                ),
                h.listener.receipts.toList(),
            )

            // Continuation segment for the SAME runId (no audioEnd between scopes). The previous
            // allAudioSent/drained state must be reset: c3 alone must not emit another PlayedRun.
            h.engine.onAudioFrame(1, frame(runId = "r-cont", turnId = "t-cont", chunkId = "c3", frames = 2400, last = false))
            h.engine.onAudioFrame(1, frame(runId = "r-cont", turnId = "t-cont", chunkId = "c4", frames = 2400, last = false, scopeEnd = true))
            waitUntil("second scope drained: c3, c4, second PlayedRun") {
                h.listener.receipts.count { it is Receipt.PlayedRun } == 2 && h.listener.receipts.any { it == Receipt.Played("r-cont", "t-cont", "c4") }
            }
            assertEquals(
                listOf<Receipt>(
                    Receipt.Played("r-cont", "t-cont", "c1"),
                    Receipt.Played("r-cont", "t-cont", "c2"),
                    Receipt.PlayedRun("r-cont", "t-cont"),
                    Receipt.Played("r-cont", "t-cont", "c3"),
                    Receipt.Played("r-cont", "t-cont", "c4"),
                    Receipt.PlayedRun("r-cont", "t-cont"),
                ),
                h.listener.receipts.toList(),
            )
            assertEquals("exactly one PlayedRun per scope", 2, h.listener.receipts.count { it is Receipt.PlayedRun })
            val d = diagnostic(h)!!
            assertEquals(2L, d.ledgerCleanFinishedRuns)
            assertEquals(4L, d.playedChunks)
            assertEquals(4L, d.acceptedChunks)
            assertEquals(0L, d.ledgerRejectedChunks)
            assertEquals(0L, d.runIdReuseWarnings)
            assertEquals(0L, d.lateAudioEndsIgnored)
            assertTrue("continuation must not be rejected or warned: ${h.listener.problems}", h.listener.problems.isEmpty())

            // Terminal audioEnd after both scopes: silent close, no third PlayedRun, no warning.
            h.engine.onAudioEnd(1, "r-cont")
            assertTrue("terminal audioEnd after scopeEnd drains must not warn: ${h.listener.problems}", h.listener.problems.isEmpty())
            assertEquals(6, h.listener.receipts.size)
            val d2 = diagnostic(h)!!
            assertEquals(2L, d2.ledgerCleanFinishedRuns)
            assertEquals(0L, d2.runIdReuseWarnings)
            assertEquals(0L, d2.lateAudioEndsIgnored)
            assertEquals(4L, d2.playedChunks)
        } finally {
            h.close()
        }
    }

    @Test
    fun h1_taintedRunWithScopeEndChunk_neverEmitsPlayedRun_evenAfterAudioEnd() {
        val h = Harness()
        try {
            h.start()
            // Malformed audio for the run taints it first.
            h.engine.onAudioFrame(
                1,
                frame(runId = "r-taint", turnId = "t-taint", chunkId = "c0", frames = 0, data = "!!!not-base64!!!"),
            )
            waitUntil("malformed warning") { h.listener.problems.any { it.contains("格式") || it.contains("base64") } }
            // The scopeEnd-carrying chunk for the tainted run is rejected and never completes it.
            h.engine.onAudioFrame(1, frame(runId = "r-taint", turnId = "t-taint", chunkId = "c1", frames = 2400, last = false, scopeEnd = true))
            waitUntil("tainted chunk rejected") { h.listener.diagnostics.lastOrNull()?.ledgerRejectedChunks == 1L }
            // Even when the malformed frame came first, an accepted-before-taint chunk scenario
            // is covered by RunLedgerTest; here no chunk was accepted, so no receipts at all.
            assertTrue("no Played/PlayedRun for the tainted run: ${h.listener.receipts}", h.listener.receipts.isEmpty())
            h.engine.onAudioEnd(1, "r-taint")
            waitUntil("tainted run settled without playedRun") { h.listener.diagnostics.lastOrNull()?.ledgerTaintedSettledRuns == 1L }
            Thread.sleep(50)
            assertTrue("still no receipts for the tainted run", h.listener.receipts.isEmpty())
            assertFalse(h.listener.receipts.any { it is Receipt.PlayedRun })
            val d = diagnostic(h)!!
            assertEquals(0L, d.ledgerCleanFinishedRuns)
            assertEquals(1L, d.ledgerTaintedSettledRuns)
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // M-4 × scopeEnd: a slow connection makes the gateway drop chunks of a run and attach
    // dropped>0 to the audio frame carrying scopeEnd:true. The run must be tainted BEFORE any
    // scope completion is considered, so it can never emit a false playedRun.
    // ------------------------------------------------------------------------------------

    @Test
    fun m4_scopeEndWithDroppedPositive_taintsBeforeCompletion_noPlayedRun_evenWhenEarlierChunksAlreadyPlayed() {
        val h = Harness()
        try {
            h.engine.onConnected(1)
            h.engine.onAudioFrame(1, frame(runId = "r-drop", turnId = "t-drop", chunkId = "c1", frames = 2400))
            h.engine.start()
            waitUntil("c1 truly played; pending exhausted, no completion signal yet") {
                h.listener.receipts.contains(Receipt.Played("r-drop", "t-drop", "c1")) &&
                    h.listener.diagnostics.lastOrNull()?.playedChunks == 1L
            }
            assertTrue("no PlayedRun before any completion signal", h.listener.receipts.none { it is Receipt.PlayedRun })

            // Critical ordering case: pendingChunks is already 0 here. If scopeEnd were
            // processed before the dropped>0 taint, ledger.onAllAudioSent would emit PlayedRun
            // immediately. The tainted run must refuse this chunk and never complete.
            h.engine.onAudioFrame(
                1,
                frame(runId = "r-drop", turnId = "t-drop", chunkId = "c2", frames = 2400, last = false, scopeEnd = true, dropped = 2),
            )
            waitUntil("dropped audio frame tainted the run and its chunk was refused as TAINTED") {
                val d = h.listener.diagnostics.lastOrNull()
                d != null && d.ledgerRejectedFrames == 2400L && d.ledgerRejectedFramesByReason["TAINTED"] == 2400L
            }
            waitUntil("backpressure drop warning names audio.dropped=2 and no playedRun") {
                h.listener.problems.any { it.contains("audio.dropped=2") && it.contains("不发送 playedRun") }
            }
            // Even though c1 was fully played and no chunks are pending, no PlayedRun may exist.
            assertEquals(listOf<Receipt>(Receipt.Played("r-drop", "t-drop", "c1")), h.listener.receipts.toList())
            assertTrue("no PlayedRun after dropped>0 scopeEnd frame", h.listener.receipts.none { it is Receipt.PlayedRun })
            val d1 = diagnostic(h)!!
            assertEquals(0L, d1.ledgerCleanFinishedRuns)
            assertEquals(1L, d1.acceptedChunks) // only c1; the dropped-scopeEnd frame was refused
            assertEquals(1L, d1.playedChunks)
            assertEquals(0, d1.queuedChunks)
            assertEquals(0L, d1.ledgerTaintedSettledRuns) // taint settlement still waits for audioEnd

            // Terminal audioEnd settles the tainted run without any PlayedRun.
            h.engine.onAudioEnd(1, "r-drop")
            waitUntil("tainted run settled after terminal audioEnd, without playedRun") {
                h.listener.diagnostics.lastOrNull()?.ledgerTaintedSettledRuns == 1L
            }
            Thread.sleep(50)
            val d2 = diagnostic(h)!!
            assertEquals(0L, d2.ledgerCleanFinishedRuns)
            assertEquals(1L, d2.ledgerTaintedSettledRuns)
            assertEquals(1L, d2.playedChunks)
            assertEquals(0L, d2.runIdReuseWarnings)
            assertEquals(listOf<Receipt>(Receipt.Played("r-drop", "t-drop", "c1")), h.listener.receipts.toList())
            assertTrue("dropped audio must never produce PlayedRun: ${h.listener.receipts}", h.listener.receipts.none { it is Receipt.PlayedRun })
        } finally {
            h.close()
        }
    }

    @Test
    fun m4_scopeEndWithDroppedPositive_taintsBeforeChunksPlayed_queuedChunksSkipped_noReceiptsAtAll() {
        val h = Harness()
        try {
            h.engine.onConnected(1)
            // c1 is accepted while the run is clean; the scopeEnd frame then reports drops,
            // tainting the run before c1 was ever written.
            h.engine.onAudioFrame(1, frame(runId = "r-drop2", turnId = "t-drop2", chunkId = "c1", frames = 2400))
            h.engine.onAudioFrame(
                1,
                frame(runId = "r-drop2", turnId = "t-drop2", chunkId = "c2", frames = 2400, last = false, scopeEnd = true, dropped = 1),
            )
            h.engine.onAudioEnd(1, "r-drop2")
            h.engine.start()
            waitUntil("tainted run settled: queued c1 skipped, no PlayedRun") {
                h.listener.diagnostics.lastOrNull()?.let { it.ledgerTaintedSettledRuns == 1L && it.skippedChunks == 1L } == true
            }
            Thread.sleep(50)
            assertTrue("no receipts at all for the dropped/tainted run: ${h.listener.receipts}", h.listener.receipts.isEmpty())
            val d = diagnostic(h)!!
            assertEquals(0L, d.ledgerCleanFinishedRuns)
            assertEquals(1L, d.ledgerTaintedSettledRuns)
            assertEquals(0L, d.playedChunks)
            assertEquals(1L, d.skippedChunks)
            assertEquals(1L, d.acceptedChunks)
            assertEquals(2400L, d.ledgerRejectedFramesByReason["TAINTED"])
            assertTrue("dropped warning expected: ${h.listener.problems}", h.listener.problems.any { it.contains("audio.dropped=1") })
        } finally {
            h.close()
        }
    }

    @Test
    fun m4_scopeEndWithDroppedZero_stillEmitsPlayedRunNormally_andNeverTaints() {
        val h = Harness()
        try {
            h.engine.onConnected(1)
            h.engine.onAudioFrame(1, frame(runId = "r-ok", turnId = "t-ok", chunkId = "c1", frames = 2400))
            h.engine.onAudioFrame(
                1,
                frame(runId = "r-ok", turnId = "t-ok", chunkId = "c2", frames = 2400, last = false, scopeEnd = true, dropped = 0),
            )
            h.engine.start()
            waitUntil("scopeEnd with dropped=0 completes cleanly: c1, c2, PlayedRun") { h.listener.receipts.size >= 3 }
            assertEquals(
                listOf<Receipt>(
                    Receipt.Played("r-ok", "t-ok", "c1"),
                    Receipt.Played("r-ok", "t-ok", "c2"),
                    Receipt.PlayedRun("r-ok", "t-ok"),
                ),
                h.listener.receipts.toList(),
            )
            assertTrue("dropped=0 is not a drop: no warning expected, got ${h.listener.problems}", h.listener.problems.isEmpty())
            val d = diagnostic(h)!!
            assertEquals(1L, d.ledgerCleanFinishedRuns)
            assertEquals(0L, d.ledgerTaintedSettledRuns)
            assertEquals(0L, d.ledgerRejectedChunks)
            assertEquals(2L, d.playedChunks)
            assertEquals(0L, d.runIdReuseWarnings)

            // Terminal audioEnd afterwards is silent as before.
            h.engine.onAudioEnd(1, "r-ok")
            assertTrue("terminal audioEnd after clean scopeEnd drain must not warn: ${h.listener.problems}", h.listener.problems.isEmpty())
            assertEquals(3, h.listener.receipts.size)
            val d2 = diagnostic(h)!!
            assertEquals(1L, d2.ledgerCleanFinishedRuns)
            assertEquals(0L, d2.runIdReuseWarnings)
            assertEquals(0L, d2.lateAudioEndsIgnored)
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // D: bounded first-playback gate for a Bluetooth-target call.
    // While the gate holds the FIRST AudioTrack, incoming PCM frames must stay in the
    // existing bounded FIFO and later play in arrival order with truthful receipts.
    // ------------------------------------------------------------------------------------

    @Test
    fun d_bluetoothStartGateHoldsFirstTrackUntilReleased_andPlaysEveryQueuedFrameInOrder() {
        val h = Harness()
        try {
            h.engine.onConnected(1L)
            h.engine.holdPlaybackStart()
            h.engine.start()
            // Frames arrive while the Bluetooth route is still being established.
            h.engine.onAudioFrame(1L, frame(runId = "r-gate", turnId = "t-gate", chunkId = "c1", rate = 16_000, frames = 800))
            h.engine.onAudioFrame(1L, frame(runId = "r-gate", turnId = "t-gate", chunkId = "c2", rate = 16_000, frames = 1_200))
            h.engine.onAudioFrame(1L, frame(runId = "r-gate", turnId = "t-gate", chunkId = "c3", rate = 16_000, frames = 400, last = true))
            h.engine.onAudioEnd(1L, "r-gate")

            waitUntil("all three chunks accepted into the bounded queue while held") {
                h.listener.diagnostics.any { it.queuedChunks == 3 && it.acceptedChunks == 3L }
            }
            Thread.sleep(80)
            assertTrue("gate must hold creation of the first AudioTrack: created=${h.factory.created.size}", h.factory.created.isEmpty())
            assertTrue("no playback activity/receipt before the gate opens: ${h.listener.receipts}", h.listener.receipts.isEmpty())
            val held = h.listener.diagnostics.last { it.queuedChunks == 3 }
            assertEquals("no frame dropped while waiting for the Bluetooth route", 3L, held.acceptedChunks)
            assertEquals(0L, held.skippedChunks)
            assertEquals(0L, held.playedChunks)
            assertFalse("bounded queue must not overflow during the small gated window: ${h.listener.problems}",
                h.listener.problems.any { it.contains("队列已达上限") })

            // Route became live: release the gate. Everything queued during the wait plays.
            h.engine.releasePlaybackStart()
            waitUntil("all gated chunks play and the run completes after release") {
                h.listener.playedRunIds().contains("r-gate")
            }
            assertEquals(
                "arrival order preserved, nothing dropped or reordered",
                listOf("c1", "c2", "c3"),
                h.listener.playedChunkIds(),
            )
            assertEquals(
                listOf<Receipt>(
                    Receipt.Played("r-gate", "t-gate", "c1"),
                    Receipt.Played("r-gate", "t-gate", "c2"),
                    Receipt.Played("r-gate", "t-gate", "c3"),
                    Receipt.PlayedRun("r-gate", "t-gate"),
                ),
                h.listener.receipts.toList(),
            )
            assertFalse("no queue overflow / ledger warning: ${h.listener.problems}",
                h.listener.problems.any { it.contains("队列已达上限") || it.contains("账本拒绝") })
            val done = h.listener.diagnostics.last { it.ledgerCleanFinishedRuns == 1L }
            assertEquals("all frames accepted during the wait were retained", 3L, done.acceptedChunks)
            assertEquals("all frames were actually rendered", 3L, done.playedChunks)
            assertEquals(0L, done.skippedChunks)
            assertEquals(0L, done.ledgerRejectedChunks)
        } finally {
            h.close()
        }
    }

    @Test
    fun d_boundedGateTimeoutOpensPlaybackWithoutRoute_andStillPlaysBufferedAudio() {
        val h = Harness()
        try {
            h.engine.onConnected(1L)
            val gate = BluetoothPlaybackGate(timeoutMs = 2_000L, clock = { h.clock.nowMs() })
            assertTrue(gate.arm(targetIsBluetooth = true, routeReady = false, outputRoutedType = MicDeviceTypes.BUILTIN_EARPIECE))
            h.engine.holdPlaybackStart()
            h.engine.start()
            h.engine.onAudioFrame(1L, frame(runId = "r-timeout", turnId = "t-timeout", chunkId = "c1", rate = 16_000, frames = 1_600))
            h.engine.onAudioFrame(1L, frame(runId = "r-timeout", turnId = "t-timeout", chunkId = "c2", rate = 16_000, frames = 1_600, last = true))
            h.engine.onAudioEnd(1L, "r-timeout")
            waitUntil("two chunks queued while the gate waits") {
                h.listener.diagnostics.any { it.queuedChunks == 2 && it.acceptedChunks == 2L }
            }

            h.clock.advance(1_999L)
            Thread.sleep(50)
            assertTrue("still held just before the 2000 ms bound", h.factory.created.isEmpty())
            assertTrue(h.listener.receipts.isEmpty())
            h.clock.advance(1L)
            // CallSession's Handler invokes onTimeout at the bound, then releases the engine.
            assertTrue("timeout must open the gate even without route ground truth", gate.onTimeout())
            assertEquals("timeout", gate.snapshot().reason)
            assertEquals(2_000L, gate.snapshot().waitedMs)
            assertTrue(gate.snapshot().timedOut)
            assertFalse("late route readiness must not re-gate or clear the timeout evidence",
                gate.onRouteUpdate(routeReady = true, targetStillBluetooth = true, outputRoutedType = MicDeviceTypes.BLUETOOTH_SCO))
            h.engine.releasePlaybackStart()

            waitUntil("gate-timeout fallback starts playback of the buffered audio normally") {
                h.listener.playedRunIds().contains("r-timeout")
            }
            assertEquals("no audio lost in the timed-out wait", listOf("c1", "c2"), h.listener.playedChunkIds())
            assertEquals(
                listOf<Receipt>(
                    Receipt.Played("r-timeout", "t-timeout", "c1"),
                    Receipt.Played("r-timeout", "t-timeout", "c2"),
                    Receipt.PlayedRun("r-timeout", "t-timeout"),
                ),
                h.listener.receipts.toList(),
            )
            val done = h.listener.diagnostics.last { it.ledgerCleanFinishedRuns == 1L }
            assertEquals(2L, done.acceptedChunks)
            assertEquals(2L, done.playedChunks)
            assertEquals(0L, done.skippedChunks)
            assertEquals(0L, done.ledgerRejectedChunks)
        } finally {
            h.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // L-1: registry cleanup on failed track creation, explicit release of the start hold,
    // and deliberate survival of the hold across a transport reconnect while the gate waits.
    // ------------------------------------------------------------------------------------

    @Test
    fun l1_failedInfoReadReleasesSinkAndDetachesItFromOutputRouteRegistry() {
        PlaybackOutputRoute.resetForTest()
        val clock = VirtualClock(1_000L)
        val listener = RecordingListener()
        val sink = InfoThrowingSink()
        val engine = PlaybackEngine(
            listener = listener,
            trackFactory = object : AudioTrackFactory {
                override fun create(rate: Int, chunkFrames: Int): PcmSink = sink
            },
            clock = { clock.nowMs() },
            sleeper = { ms -> clock.advance(ms) },
            logger = {},
        )
        try {
            assertNotNull("the factory-created sink is registered before the failure", PlaybackOutputRoute.sample())
            engine.onConnected(1L)
            engine.start()
            engine.onAudioFrame(1L, frame(runId = "r-info", turnId = "t-info", chunkId = "c1", frames = 800))
            waitUntil("the failed info read routes through createTrack cleanup") {
                sink.releaseCount >= 1 && listener.problems.any { it.contains("无法以") }
            }
            Thread.sleep(60)
            assertEquals("release exactly once on the failed creation", 1, sink.releaseCount)
            assertNull("no dead track may remain registered for output-route diagnostics", PlaybackOutputRoute.sample())
            assertTrue(listener.createdRates.isEmpty())
            assertTrue(listener.failedRates.isNotEmpty())
        } finally {
            engine.release()
            PlaybackOutputRoute.resetForTest()
        }
    }

    @Test
    fun l1_releaseClearsPlaybackStartHoldSoAReusedEngineNeverKeepsHolding() {
        val h = Harness()
        try {
            h.engine.onConnected(1L)
            h.engine.holdPlaybackStart()
            h.engine.start()
            h.engine.onAudioFrame(1L, frame(runId = "r-held", turnId = "t-held", chunkId = "c1", frames = 800))
            waitUntil("frame queued while held") {
                h.listener.diagnostics.any { it.queuedChunks == 1 && it.acceptedChunks == 1L }
            }
            Thread.sleep(80)
            assertTrue("held before release", h.factory.created.isEmpty())

            h.engine.release()
            assertTrue("release tore the held thread/sink down", h.factory.created.isEmpty())

            // Reuse the same engine with a new connection: no explicit gate release is needed.
            h.engine.onConnected(2L)
            h.engine.onAudioFrame(2L, frame(runId = "r-reuse", turnId = "t-reuse", chunkId = "c1", frames = 800, last = true))
            h.engine.onAudioEnd(2L, "r-reuse")
            h.engine.start()
            waitUntil("a released engine must not keep playbackStartHeld; reused engine plays") {
                h.listener.playedRunIds().contains("r-reuse")
            }
            assertTrue(h.factory.created.isNotEmpty())
        } finally {
            h.close()
        }
    }

    @Test
    fun l1_transportReconnectDuringFirstPlaybackWaitKeepsTheHold() {
        val h = Harness()
        try {
            h.engine.onConnected(1L)
            h.engine.holdPlaybackStart()
            h.engine.start()
            h.engine.onAudioFrame(1L, frame(runId = "r-old", turnId = "t-old", chunkId = "c1", frames = 800))
            waitUntil("gen 1 frame queued") {
                h.listener.diagnostics.any { it.queuedChunks == 1 && it.acceptedChunks == 1L }
            }
            Thread.sleep(60)
            assertTrue(h.factory.created.isEmpty())

            // A socket reconnect while the gate is still waiting must NOT release the hold:
            // otherwise the new generation's TTS could start on the built-in earpiece.
            h.engine.onConnected(2L)
            h.engine.onAudioFrame(2L, frame(runId = "r-reconnected", turnId = "t-reconnected", chunkId = "c1", frames = 800, last = true))
            h.engine.onAudioEnd(2L, "r-reconnected")
            waitUntil("gen 2 frame queued") {
                h.listener.diagnostics.any { it.queuedChunks == 1 && it.acceptedChunks == 2L }
            }
            Thread.sleep(80)
            assertTrue("reconnect must keep the first-playback hold until the gate opens", h.factory.created.isEmpty())
            assertTrue(h.listener.receipts.isEmpty())

            h.engine.releasePlaybackStart()
            waitUntil("held gen 2 audio plays after the gate opens") {
                h.listener.playedRunIds().contains("r-reconnected")
            }
            assertEquals(listOf("c1"), h.listener.playedChunkIds())
        } finally {
            h.close()
        }
    }
}
