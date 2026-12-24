package com.mossconcertante.net

import com.mossconcertante.protocol.Wire
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Deterministic JVM tests for the uplink time-budget queue, preroll ring, seq semantics and
 * drop classification (acceptance: no >=500 ms artificial audio hole must be introduced by
 * dropping the newest frame, and no synthetic silence is ever inserted).
 */
class UplinkPipelineTest {

    private class FakeClock(var now: Long = 10_000L) {
        fun advance(ms: Long) {
            now += ms
        }
    }

    private class FakeTransport : UplinkTransport {
        val sent = ArrayList<Pair<Long, String>>()
        val results = ArrayDeque<SendResult>()
        val encodeFailures = HashSet<Long>()

        override fun encodeAudio(seq: Long, pcm: ByteArray): String {
            if (seq in encodeFailures) throw IllegalArgumentException("encode boom")
            return Wire.encodeAudio(seq, pcm)
        }

        override fun sendAudioText(generation: Long, text: String): SendResult {
            val r = if (results.isEmpty()) SendResult.SENT else results.removeFirst()
            if (r == SendResult.SENT) sent.add(generation to text)
            return r
        }

        fun sentSeqs(): List<Long> = sent.map { JSONObject(it.second).getLong("seq") }
        fun sentPcms(): List<ByteArray> = sent.map { Base64.getDecoder().decode(JSONObject(it.second).getString("data")) }
        fun sentGenerations(): List<Long> = sent.map { it.first }
    }

    private class FakeTap(override var enabled: Boolean = false) : PcmTap {
        val frames = ArrayList<Triple<Long, Long, Long>>() // ts, captureIndex, seq
        val events = ArrayList<String>()
        override fun offerFrame(captureTsMs: Long, captureIndex: Long, seq: Long, pcm: ByteArray): Boolean {
            if (!enabled) return false
            frames.add(Triple(captureTsMs, captureIndex, seq))
            return true
        }
        override fun offerEvent(tsMs: Long, captureIndex: Long, seq: Long, event: String) {
            if (enabled) events.add(event)
        }
    }

    private fun pcm(seed: Int, size: Int = 640): ByteArray =
        ByteArray(size) { i -> ((seed * 31 + i) and 0xFF).toByte() }

    private fun pipeline(
        transport: FakeTransport,
        clock: FakeClock,
        muted: () -> Boolean = { false },
        tap: PcmTap? = null,
        onStats: (UplinkStats) -> Unit = {},
    ): UplinkPipeline = UplinkPipeline(
        transport = transport,
        config = UplinkConfig(),
        clock = { clock.now },
        isMuted = muted,
        tap = tap,
        onStats = onStats,
        startThread = false,
    )

    // ------------------------------------------------------------------------------------
    // A. time-budget live queue, drop oldest
    // ------------------------------------------------------------------------------------

    @Test
    fun liveQueueIsTimeBudgetedAndEvictsOldestWhileKeepingNewestSpeech() {
        val clock = FakeClock(10_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)

        // 40 frames x 20 ms = 800 ms offered while the sender is "busy" (manual pump).
        for (i in 0 until 40) {
            assertTrue("live frame $i is admitted (possibly evicting an older one)", uplink.enqueue(pcm(i), clock.now))
        }
        var s = uplink.stats(clock.now)
        assertEquals(40L, s.capturedFrames)
        assertEquals(700L * 32L, UplinkConfig().liveBudgetBytes)
        assertEquals(0L, s.sentOk)
        assertEquals("oldest 5 frames evicted, newest 35 kept", 5L, s.dropQueueOverflow)
        assertEquals(35, s.queueFrames)
        assertEquals(35 * 640L, s.queueBytes)
        assertEquals("peak includes the newly arrived frame before eviction", 36 * 640L, s.maxQueueBytes)
        assertEquals(36 * 640L, s.queueAtDrop)
        assertEquals(5L * 20L, s.droppedOverflowMs)
        assertEquals(700L, s.queueMs)

        val processed = uplink.pumpUntilIdle(clock.now)
        assertEquals(35, processed)
        s = uplink.stats(clock.now)
        assertEquals(35L, s.sentOk)
        assertEquals(0, s.queueFrames)
        assertEquals(35, transport.sent.size)
        assertEquals("sent seq start at the first surviving frame (5) and stay contiguous", (5L..39L).toList(), transport.sentSeqs())
        // The newest speech is kept: the payloads sent are exactly captured frames 5..39.
        transport.sentPcms().forEachIndexed { index, bytes ->
            assertArrayEqualsCompat("sent frame $index is captured frame ${index + 5}", pcm(index + 5), bytes)
        }
        // Every captured frame is accounted for (sent or dropped) — no synthetic/silence frame.
        assertEquals(s.capturedFrames, s.accountedFrames)
        assertEquals(s.capturedFrames, s.sentOk + s.dropTotal)
        assertEquals(1L, s.seqGapCount)
        assertEquals(5L, s.seqSkippedTotal)
        assertEquals(39L, s.lastSeq)
        assertEquals(39L, s.allocatedSeq)
        uplink.close(clock.now)
    }

    /**
     * Acceptance: drops are whole-frame discards; NO synthetic silence / zero PCM is ever
     * inserted for a gap or a preroll flush (real captured frames only — a 0-filled frame would
     * trip MOSS's VAD endpoint at ~0.5 s and truncate the sentence).
     */
    @Test
    fun dropsNeverInsertSyntheticSilenceAndEverySentFrameIsARealCapturedFrame() {
        val clock = FakeClock(40_000L)
        val transport = FakeTransport()
        var muted = false
        val uplink = pipeline(transport, clock, muted = { muted })
        val captured = ArrayList<ByteArray>()
        fun offer(seed: Int) {
            val bytes = pcm(seed)
            captured.add(bytes)
            uplink.enqueue(bytes, clock.now)
        }
        // Not-ready startup: only real audio in the preroll ring (no padding).
        // Capacity is 3000 ms = 150 frames; 180 frames = 30 evicted, 150 kept.
        for (i in 0 until 180) offer(100 + i)
        clock.advance(100L)
        uplink.onTransportReady(1L, clock.now) // flushes 150 real frames, seq 0..149
        offer(200) // seq 150
        uplink.pumpUntilIdle(clock.now)
        // Muted frames drop whole and consume NO seq (M6); unmute and the wire stays contiguous.
        muted = true
        offer(201)
        offer(202)
        muted = false
        offer(203)
        uplink.pumpUntilIdle(clock.now)
        val s = uplink.stats(clock.now)
        assertEquals(s.capturedFrames, s.accountedFrames)
        assertEquals(152L, s.sentOk) // 150 flushed preroll frames + seq-150 frame + seq-151 frame
        // Mute must not pollute seq-gap evidence: the wire is contiguous 0..151.
        assertEquals((0L..151L).toList(), transport.sentSeqs())
        assertEquals(0L, s.seqGapCount)
        assertEquals(0L, s.seqSkippedTotal)
        // Every sent payload is byte-identical to one of the real captured frames.
        val realSet = captured.map { it.toList() }.toSet()
        for (sent in transport.sentPcms()) {
            assertTrue("sent frame must be a captured real frame, never synthetic silence", sent.toList() in realSet)
            assertFalse("no zero-filled/silence frame may be sent", sent.all { it == 0.toByte() })
        }
        // Captured count identity: sent + classified drops == captured (no extra inserted frames).
        assertEquals(s.capturedFrames, s.sentOk + s.dropTotal)
        assertEquals(184L, s.capturedFrames)
        assertEquals(150L, s.prerollFlushedFrames)
        assertEquals(30L, s.dropNotReady)
        assertEquals(2L, s.dropMuted)
        // The replayed frames on the new connection are byte-for-byte captured frames 30..179.
        transport.sentPcms().take(150).forEachIndexed { index, bytes ->
            assertArrayEqualsCompat("replayed frame $index is captured frame ${index + 30}", pcm(130 + index), bytes)
        }
        uplink.close(clock.now)
    }

    @Test
    fun aSingleOverflowShedsOnlyOneOldestFrameSoNewSpeechKeepsFlowing() {
        val clock = FakeClock(20_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        // Fill the 35-frame budget exactly, drain, then offer one more.
        for (i in 0 until 35) uplink.enqueue(pcm(i), clock.now)
        uplink.pumpUntilIdle(clock.now)
        assertEquals((0L..34L).toList(), transport.sentSeqs())
        // Next frame: seq 35, uncontended queue -> sent immediately, no drop.
        uplink.enqueue(pcm(35), clock.now)
        uplink.pumpUntilIdle(clock.now)
        assertEquals(36, transport.sent.size)
        assertEquals(35L, transport.sentSeqs().last())
        val s = uplink.stats(clock.now)
        assertEquals(0L, s.dropQueueOverflow)
        assertEquals(36L, s.sentOk)
        uplink.close(clock.now)
    }

    @Test
    fun enqueueNeverBlocksWhenTransportSendIsStuckAndDropsOldestNotNewest() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val lock = Object()
        val sent = ArrayList<String>()
        val transport = object : UplinkTransport {
            override fun encodeAudio(seq: Long, pcm: ByteArray): String = Wire.encodeAudio(seq, pcm)
            override fun sendAudioText(generation: Long, text: String): SendResult {
                if (entered.count > 0L) {
                    entered.countDown()
                    release.await(5, TimeUnit.SECONDS)
                }
                synchronized(lock) { sent.add(text) }
                return SendResult.SENT
            }
        }
        val uplink = UplinkPipeline(
            transport = transport,
            config = UplinkConfig(),
            clock = { System.currentTimeMillis() },
            startThread = true,
        )
        try {
            uplink.onTransportReady(1L)
            // First frame occupies the sender thread inside a blocking ws.send.
            assertTrue(uplink.enqueue(pcm(0)))
            assertTrue("sender reached the transport", entered.await(2, TimeUnit.SECONDS))

            val startedNs = System.nanoTime()
            for (i in 1..200) {
                uplink.enqueue(pcm(i))
            }
            val elapsedMs = (System.nanoTime() - startedNs) / 1_000_000L
            assertTrue("enqueue must not block on a stuck sender (took ${elapsedMs}ms)", elapsedMs < 1_500L)

            var s = uplink.stats()
            assertTrue("queue is bounded in time while the sender is stuck", s.queueFrames <= 35)
            assertEquals("overflow evicted the OLDEST, not the newest", 165L, s.dropQueueOverflow)
            assertTrue(s.maxQueueBytes <= 36 * 640L)
            release.countDown()
            val deadline = System.currentTimeMillis() + 3_000L
            while (System.currentTimeMillis() < deadline) {
                s = uplink.stats()
                if (s.accountedFrames >= s.capturedFrames && s.queueFrames == 0) break
                Thread.sleep(5)
            }
            // Frame 0 (blocked) + newest 35 frames (seq 166..200) are sent; 165 oldest queued frames dropped.
            assertEquals(201L, s.capturedFrames)
            assertEquals(36L, s.sentOk)
            assertEquals(165L, s.dropQueueOverflow)
            assertEquals(s.capturedFrames, s.accountedFrames)
            val seqs = synchronized(lock) { sent.map { JSONObject(it).getLong("seq") } }
            assertEquals(0L, seqs.first())
            assertEquals((166L..200L).toList(), seqs.drop(1))
            val last = Base64.getDecoder().decode(JSONObject(synchronized(lock) { sent.last() }).getString("data"))
            assertArrayEqualsCompat("last sent frame is the newest captured frame", pcm(200), last)
        } finally {
            release.countDown()
            uplink.close()
        }
    }

    // ------------------------------------------------------------------------------------
    // B. preroll ring for not-ready/reconnect windows
    // ------------------------------------------------------------------------------------

    @Test
    fun prerollKeepsLatestWindowAndFlushesOldestFirstOnRecoveryUsingRealAudioOnly() {
        val clock = FakeClock(1_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        assertTrue(uplink.stats(clock.now).notReady)

        // Not ready: 180 frames x 20 ms = 3600 ms offered, ring capacity is 3000 ms (150 frames).
        for (i in 0 until 180) {
            assertTrue("frame $i is buffered in the preroll ring", uplink.enqueue(pcm(i), clock.now))
        }
        var s = uplink.stats(clock.now)
        assertEquals(180L, s.capturedFrames)
        assertEquals("oldest 30 preroll frames evicted from the 3000 ms ring", 30L, s.dropNotReady)
        assertEquals(30L, s.prerollDroppedFrames)
        assertEquals(600L, s.droppedNotReadyMs)
        assertEquals(150, s.prerollFrames)
        assertEquals(150 * 640L, s.prerollBytes)
        assertEquals(0L, s.sentOk)

        clock.advance(50L)
        uplink.onTransportReady(1L, clock.now)
        s = uplink.stats(clock.now)
        assertEquals(150L, s.prerollFlushedFrames)
        assertEquals(0, s.prerollFrames)
        assertEquals(150, s.replayFrames)
        assertEquals(150 * 640L, s.replayBytes)
        assertEquals("replayed frames live outside the 700 ms live-queue budget", 0, s.queueFrames)
        assertEquals(50L, s.notReadyTotalMs)
        assertEquals(50L, s.maxNotReadyMs)
        assertFalse(s.notReady)

        uplink.pumpUntilIdle(clock.now)
        s = uplink.stats(clock.now)
        assertEquals(150L, s.sentOk)
        assertEquals("fresh connection seq restarts at 0", (0L..149L).toList(), transport.sentSeqs())
        // Flushed oldest-first and only real captured audio (frames 30..179), never synthetic silence.
        transport.sentPcms().forEachIndexed { index, bytes ->
            assertArrayEqualsCompat("flushed frame $index is captured frame ${index + 30}", pcm(index + 30), bytes)
        }
        assertEquals(s.capturedFrames, s.accountedFrames)
        assertEquals(150L, s.sentOk)
        assertEquals(30L, s.dropNotReady)
        uplink.close(clock.now)
    }

    @Test
    fun prerollIsFlushedBeforeLiveFramesAndLiveFramesContinueSeq() {
        val clock = FakeClock(5_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        uplink.enqueue(pcm(1), clock.now) // seq 0
        uplink.pumpUntilIdle(clock.now)

        uplink.onTransportLost(1L, clock.now)
        clock.advance(100L)
        uplink.enqueue(pcm(2), clock.now) // preroll
        uplink.enqueue(pcm(3), clock.now) // preroll
        clock.advance(100L)
        uplink.onTransportReady(2L, clock.now)
        assertEquals("preroll frames are replayed ahead of live ones", 2, uplink.stats(clock.now).replayFrames)
        uplink.enqueue(pcm(4), clock.now) // live on the new connection, after the preroll frames
        uplink.pumpUntilIdle(clock.now)

        assertEquals(listOf(1L, 2L, 2L, 2L), transport.sentGenerations())
        assertEquals(listOf(0L, 1L, 2L), transport.sentSeqs().drop(1))
        assertArrayEqualsCompat("first frame after reconnect is the preroll tail", pcm(2), transport.sentPcms()[1])
        assertArrayEqualsCompat("second flushed frame", pcm(3), transport.sentPcms()[2])
        assertArrayEqualsCompat("live frame continues after flushed preroll", pcm(4), transport.sentPcms()[3])
        val s = uplink.stats(clock.now)
        assertEquals(2L, s.prerollFlushedFrames)
        assertEquals(1L, s.reconnectCount) // one reconnect completed after the first connection
        assertEquals(2L, s.connectionCount)
        assertEquals(listOf(clock.now), s.reconnectTimesMs)
        uplink.close(clock.now)
    }

    // ------------------------------------------------------------------------------------
    // seq semantics: drops consume seq; reconnect resets to 0
    // ------------------------------------------------------------------------------------

    @Test
    fun droppedFramesConsumeSeqAndReconnectRestartsFromZero() {
        val clock = FakeClock(100_000L)
        val transport = FakeTransport()
        var muted = false
        val uplink = pipeline(transport, clock, muted = { muted })
        uplink.onTransportReady(1L, clock.now)

        uplink.enqueue(pcm(0), clock.now) // seq 0
        uplink.pumpUntilIdle(clock.now)

        muted = true
        assertFalse(uplink.enqueue(pcm(1), clock.now)) // dropMuted, NO seq consumed (M6)
        assertFalse(uplink.enqueue(pcm(2), clock.now)) // dropMuted, NO seq consumed (M6)
        muted = false

        transport.encodeFailures.add(1L)
        uplink.enqueue(pcm(3), clock.now) // seq 1 consumed, encode error
        uplink.pumpUntilIdle(clock.now)

        clock.advance(20L)
        transport.results.addLast(SendResult.REJECTED)
        uplink.enqueue(pcm(4), clock.now) // seq 2 consumed, send false
        uplink.pumpUntilIdle(clock.now)

        clock.advance(20L)
        uplink.enqueue(pcm(5), clock.now) // seq 3 sent
        uplink.pumpUntilIdle(clock.now)

        var s = uplink.stats(clock.now)
        assertEquals("wire seqs jump only over real drops (encode/send): 0, 3", listOf(0L, 3L), transport.sentSeqs())
        assertEquals(1L, s.seqGapCount)
        assertEquals(2L, s.seqSkippedTotal)
        assertEquals(2L, s.sentOk)
        assertEquals(2L, s.dropMuted)
        assertEquals(1L, s.dropEncodeError)
        assertEquals(1L, s.dropSendFalse)
        assertEquals(6L, s.capturedFrames)
        assertEquals(s.capturedFrames, s.accountedFrames)
        assertEquals(3L, s.lastSeq)
        assertEquals(3L, s.allocatedSeq)

        // Reconnect: seq resets to -1 and starts at 0 on the new connection, preroll first.
        val lostAt = clock.now
        uplink.onTransportLost(1L, clock.now)
        clock.advance(100L)
        uplink.enqueue(pcm(6), clock.now) // preroll, no seq yet
        uplink.enqueue(pcm(7), clock.now) // preroll, no seq yet
        clock.advance(100L)
        // Encode failures are keyed by seq; the new connection restarts seq at 0, so clear them.
        transport.encodeFailures.clear()
        uplink.onTransportReady(2L, clock.now)
        s = uplink.stats(clock.now)
        assertEquals("no frame of the new connection was sent yet", -1L, s.lastSeq)
        assertEquals("the two flushed preroll frames already hold seq 0 and 1", 1L, s.allocatedSeq)
        uplink.pumpUntilIdle(clock.now)
        assertEquals(listOf(1L, 1L, 2L, 2L), transport.sentGenerations())
        assertEquals("new connection starts at seq 0", listOf(0L, 3L, 0L, 1L), transport.sentSeqs())
        s = uplink.stats(clock.now)
        assertEquals(1L, s.lastSeq)
        assertEquals(1L, s.allocatedSeq)
        assertEquals(1L, s.reconnectCount)
        assertEquals(clock.now, s.lastReconnectAtMs)
        // Per-connection records keep first/last send timestamps + frames/bytes.
        assertEquals(2, s.connections.size)
        val first = s.connections[0]
        assertEquals(1L, first.generation)
        assertEquals(100_000L, first.firstSendTsMs)
        assertEquals(100_040L, first.lastSendTsMs)
        assertEquals(2L, first.framesSent)
        assertEquals(2 * 640L, first.bytesSent)
        assertEquals(3L, first.lastSeqSent)
        assertEquals(lostAt, first.closedAtMs)
        val second = s.connections[1]
        assertEquals(2L, second.generation)
        assertEquals(clock.now, second.openedAtMs)
        assertEquals(2L, second.framesSent)
        assertEquals(2 * 640L, second.bytesSent)
        assertEquals(1L, second.lastSeqSent)
        assertEquals(clock.now, s.firstSendTsMs)
        assertEquals(clock.now, s.lastSendTsMs)
        assertEquals(2L, s.framesSent)
        assertEquals(1280L, s.bytesSent)
        uplink.close(clock.now)
    }

    // ------------------------------------------------------------------------------------
    // D. classification completeness + durations + reconnects
    // ------------------------------------------------------------------------------------

    @Test
    fun everyDropCategoryIsCountedSeparatelyAndAccountedFramesMatchCapturedFrames() {
        val clock = FakeClock(50_000L)
        val transport = FakeTransport()
        var muted = false
        val uplink = pipeline(transport, clock, muted = { muted })

        // Created at 50_000; becomes ready at 50_300 -> one 300 ms not-ready window.
        clock.advance(300L)
        uplink.onTransportReady(1L, clock.now)
        var s = uplink.stats(clock.now)
        assertEquals(300L, s.notReadyTotalMs)
        assertEquals(300L, s.maxNotReadyMs)

        // sentOk 1
        uplink.enqueue(pcm(0), clock.now)
        uplink.pumpUntilIdle(clock.now)

        // dropMuted 1 (NO seq consumed: M6)
        muted = true
        uplink.enqueue(pcm(1), clock.now)
        muted = false

        // dropEncodeError 1 (consumes seq 1)
        transport.encodeFailures.add(1L)
        uplink.enqueue(pcm(2), clock.now)
        uplink.pumpUntilIdle(clock.now)

        // dropSendFalse 1 (consumes seq 2)
        transport.results.addLast(SendResult.REJECTED)
        uplink.enqueue(pcm(3), clock.now)
        uplink.pumpUntilIdle(clock.now)

        // dropNoSocket 1 (consumes seq 3): transport reports NO_SOCKET
        transport.results.addLast(SendResult.NO_SOCKET)
        uplink.enqueue(pcm(4), clock.now)
        uplink.pumpUntilIdle(clock.now)

        // dropQueueOverflow: 39 more frames while not pumping -> 35 kept, 4 oldest evicted.
        // Seq 4..42 allocated; frames 4..7 evicted.
        for (i in 0 until 39) uplink.enqueue(pcm(100 + i), clock.now)
        s = uplink.stats(clock.now)
        assertEquals(4L, s.dropQueueOverflow)

        // Connection lost before the queue is drained: the 35 unsent frames are RETAINED into
        // the replay ring (NOT dropBackpressure) and become the oldest thing to replay.
        clock.advance(10L)
        uplink.onTransportLost(1L, clock.now)
        s = uplink.stats(clock.now)
        assertEquals(0L, s.dropBackpressure)
        assertEquals(35, s.prerollFrames)
        assertEquals(0L, s.dropNotReady)
        assertTrue(s.notReady)

        // dropNotReady: 130 more frames while not ready -> ring holds 150 (35 retained + 115 new)
        // and evicts the 15 OLDEST (retained frames) beyond its 3000 ms capacity.
        for (i in 0 until 130) uplink.enqueue(pcm(200 + i), clock.now)
        s = uplink.stats(clock.now)
        assertEquals(15L, s.dropNotReady)
        assertEquals(15L, s.prerollDroppedFrames)
        assertEquals(300L, s.droppedNotReadyMs)
        assertEquals(150, s.prerollFrames)

        // Recover: preroll flush of 150 real frames (seq 0..149), all sent on generation 2.
        // (Encode failures are keyed by seq; the new connection restarts seq at 0, so clear them.)
        transport.encodeFailures.clear()
        clock.advance(250L)
        uplink.onTransportReady(2L, clock.now)
        uplink.pumpUntilIdle(clock.now)
        s = uplink.stats(clock.now)

        assertTrue(s.sentOk > 0)
        assertEquals(1L, s.dropMuted)
        assertEquals(1L, s.dropEncodeError)
        assertEquals(1L, s.dropSendFalse)
        assertEquals(1L, s.dropNoSocket)
        assertEquals(4L, s.dropQueueOverflow)
        assertEquals(0L, s.dropBackpressure)
        assertEquals(15L, s.dropNotReady)
        assertEquals(150L, s.prerollFlushedFrames)
        // captured = 1 + 1 + 1 + 1 + 1 + 39 + 130 = 174; 1 sent seq0 + 150 flushed sent = 151 sent.
        assertEquals(174L, s.capturedFrames)
        assertEquals(151L, s.sentOk)
        assertEquals(s.capturedFrames, s.sentOk + s.dropTotal)
        assertEquals(s.capturedFrames, s.accountedFrames)
        assertEquals(2L, s.connectionCount)
        assertEquals(1L, s.reconnectCount)
        // notReady windows: 300 ms (startup) + 250 ms (loss -> reopen) = 550 ms
        assertEquals(550L, s.notReadyTotalMs)
        assertEquals(300L, s.maxNotReadyMs)
        assertEquals(clock.now, s.reconnectTimesMs.single())
        // Old connection: seq 0. New connection: contiguous 0..149 (restarted at 0).
        assertEquals(listOf(0L) + (0L..149L).toList(), transport.sentSeqs())
        uplink.close(clock.now)
    }

    @Test
    fun staleQueuedFramesAreDroppedAtDequeueInsteadOfBeingSentLate() {
        val clock = FakeClock(70_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        uplink.enqueue(pcm(0), clock.now)
        uplink.enqueue(pcm(1), clock.now)
        uplink.enqueue(pcm(2), clock.now)
        clock.advance(901L) // older than staleFrameMs (900)
        uplink.pumpUntilIdle(clock.now)
        var s = uplink.stats(clock.now)
        assertEquals(0L, s.sentOk)
        assertEquals(3L, s.dropBackpressure)
        assertEquals(60L, s.droppedBackpressureMs)
        assertEquals(3 * 640L, s.queueAtDrop)
        // A fresh frame still flows and its seq shows the skipped ones (3).
        uplink.enqueue(pcm(3), clock.now)
        uplink.pumpUntilIdle(clock.now)
        assertEquals(listOf(3L), transport.sentSeqs())
        s = uplink.stats(clock.now)
        assertEquals(1L, s.sentOk)
        assertEquals(1L, s.seqGapCount)
        assertEquals(3L, s.seqSkippedTotal)
        assertEquals(s.capturedFrames, s.accountedFrames)
        uplink.close(clock.now)
    }

    @Test
    fun closePurgesQueuedAndPrerollFramesAndFinalizesNotReadyWindows() {
        val clock = FakeClock(0L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        clock.advance(900L)
        uplink.onTransportReady(1L, clock.now) // startup not-ready window: 900 ms
        for (i in 0 until 5) uplink.enqueue(pcm(i), clock.now) // queued, not pumped
        clock.advance(100L)
        uplink.onTransportLost(1L, clock.now) // purges 5 queued -> dropBackpressure
        for (i in 0 until 3) uplink.enqueue(pcm(50 + i), clock.now) // preroll
        clock.advance(400L)
        uplink.close(clock.now) // preroll -> dropNotReady; window 100->500 closed at 500 = 400 ms
        val s = uplink.stats(clock.now)
        assertEquals(8L, s.capturedFrames)
        assertEquals(0L, s.sentOk)
        // The 5 unsent live frames were retained on loss (into the preroll ring) and, together
        // with the 3 not-ready frames, are dropped as not-ready only when the call closes.
        assertEquals(0L, s.dropBackpressure)
        assertEquals(8L, s.dropNotReady)
        assertEquals(8L, s.prerollDroppedFrames)
        assertEquals(s.capturedFrames, s.accountedFrames)
        assertEquals(900L + 400L, s.notReadyTotalMs)
        assertEquals(900L, s.maxNotReadyMs)
        assertEquals(0, s.queueFrames)
        assertEquals(0, s.prerollFrames)
        assertEquals(0L, s.queueBytes)
        assertTrue(s.notReady)
        // After close every offered frame is dropped as no-socket and counted.
        assertFalse(uplink.enqueue(pcm(99), clock.now))
        val after = uplink.stats(clock.now)
        assertEquals(9L, after.capturedFrames)
        assertEquals(1L, after.dropNoSocket)
        assertEquals(after.capturedFrames, after.accountedFrames)
        assertEquals(0, transport.sent.size)
    }

    @Test
    fun closePurgesLiveQueueAndReplayQueueAsBackpressure() {
        val clock = FakeClock(1_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        for (i in 0 until 5) uplink.enqueue(pcm(i), clock.now) // live queue, not pumped
        uplink.close(clock.now)
        var s = uplink.stats(clock.now)
        assertEquals(5L, s.dropBackpressure)
        assertEquals(5L * 20L, s.droppedBackpressureMs)
        assertEquals(s.capturedFrames, s.accountedFrames)
        // Second pipeline: flushed replay frames are purged at close too.
        val clock2 = FakeClock(2_000L)
        val uplink2 = pipeline(FakeTransport(), clock2)
        for (i in 0 until 4) uplink2.enqueue(pcm(i), clock2.now) // preroll
        uplink2.onTransportReady(1L, clock2.now)
        assertEquals(4, uplink2.stats(clock2.now).replayFrames)
        uplink2.close(clock2.now)
        s = uplink2.stats(clock2.now)
        assertEquals(4L, s.dropBackpressure)
        assertEquals(0, s.replayFrames)
        assertEquals(s.capturedFrames, s.accountedFrames)
    }

    @Test
    fun invalidPcmIsCountedAsEncodeErrorAndConsumesSeq() {
        val clock = FakeClock(30_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        assertFalse(uplink.enqueue(ByteArray(0), clock.now)) // invalid, no seq allocated? still allocated
        assertFalse(uplink.enqueue(ByteArray(3), clock.now))
        uplink.enqueue(pcm(0), clock.now)
        uplink.pumpUntilIdle(clock.now)
        val s = uplink.stats(clock.now)
        assertEquals(2L, s.dropEncodeError)
        assertEquals(1L, s.sentOk)
        assertEquals(listOf(2L), transport.sentSeqs())
        assertEquals(1L, s.seqGapCount)
        assertEquals(2L, s.seqSkippedTotal)
        assertEquals(3L, s.capturedFrames)
        assertEquals(s.capturedFrames, s.accountedFrames)
        uplink.close(clock.now)
    }

    // ------------------------------------------------------------------------------------
    // A.2 / C. link health signals
    // ------------------------------------------------------------------------------------

    @Test
    fun healthTickFlagsSustainedCongestionDropsQueueHighWaterSocketBacklogAndSendFailureBurst() {
        // (1) sustained drop rate -> unhealthy
        run {
            val clock = FakeClock(80_000L)
            val transport = FakeTransport()
            val uplink = pipeline(transport, clock)
            uplink.onTransportReady(1L, clock.now)
            assertNull(uplink.healthTick(clock.now, 0L))
            for (i in 0 until 40) uplink.enqueue(pcm(i), clock.now)
            val issue = uplink.healthTick(clock.now, 0L)
            assertNotNull("5 overflow drops while STILL at high water must be reported as congestion", issue)
            assertEquals(UplinkHealthKind.CONGESTION, issue!!.kind)
            assertTrue(issue.note.contains("拥塞"))
            uplink.close(clock.now)
        }
        // (2) queue stays above 80% high-water for >= 2.5 s (no overflow yet) -> unhealthy
        run {
            val clock = FakeClock(90_000L)
            val transport = FakeTransport()
            val uplink = pipeline(transport, clock)
            uplink.onTransportReady(1L, clock.now)
            for (i in 0 until 30) uplink.enqueue(pcm(i), clock.now) // 19200 B >= 80% of 22400 B
            assertNull(uplink.healthTick(clock.now, 0L))
            clock.advance(2_000L)
            assertNull("high-water timer not yet at 2.5 s", uplink.healthTick(clock.now, 0L))
            clock.advance(500L)
            val issue = uplink.healthTick(clock.now, 0L)
            assertNotNull(issue)
            assertEquals(UplinkHealthKind.QUEUE_BACKLOG, issue!!.kind)
            assertTrue(issue.note.contains("高水位"))
            uplink.close(clock.now)
        }
        // (3) persistently large OkHttp outbound backlog -> unhealthy after 4 s
        run {
            val clock = FakeClock(95_000L)
            val transport = FakeTransport()
            val uplink = pipeline(transport, clock)
            uplink.onTransportReady(1L, clock.now)
            assertNull(uplink.healthTick(clock.now, 70_000L))
            clock.advance(3_999L)
            assertNull(uplink.healthTick(clock.now, 70_000L))
            clock.advance(1L)
            val issue = uplink.healthTick(clock.now, 70_000L)
            assertNotNull(issue)
            assertEquals(UplinkHealthKind.SOCKET_BACKLOG, issue!!.kind)
            assertTrue(issue.note.contains("积压"))
            clock.advance(1_000L)
            assertNull("cleared backlog clears the timer", uplink.healthTick(clock.now, 0L))
            uplink.close(clock.now)
        }
        // (4) three consecutive ws.send failures -> unhealthy immediately
        run {
            val clock = FakeClock(97_000L)
            val transport = FakeTransport()
            val uplink = pipeline(transport, clock)
            uplink.onTransportReady(1L, clock.now)
            transport.results.addAll(listOf(SendResult.REJECTED, SendResult.FAILED, SendResult.REJECTED))
            for (i in 0 until 3) uplink.enqueue(pcm(i), clock.now)
            uplink.pumpUntilIdle(clock.now)
            val issue = uplink.healthTick(clock.now, 0L)
            assertNotNull(issue)
            assertEquals(UplinkHealthKind.SEND_FAILURE, issue!!.kind)
            assertTrue(issue.note.contains("连续失败"))
            uplink.close(clock.now)
        }
    }

    @Test
    fun healthyLinkNeverReportsUnhealthy() {
        val clock = FakeClock(110_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        for (i in 0 until 200) {
            uplink.enqueue(pcm(i), clock.now)
            uplink.pumpUntilIdle(clock.now)
            clock.advance(20L)
            assertNull(uplink.healthTick(clock.now, 0L))
        }
        val s = uplink.stats(clock.now)
        assertEquals(200L, s.sentOk)
        assertEquals(0L, s.dropTotal)
        assertEquals((0L..199L).toList(), transport.sentSeqs())
        assertEquals(1L, s.connectionCount)
        uplink.close(clock.now)
    }

    // ------------------------------------------------------------------------------------
    // stats throttling + tap wiring
    // ------------------------------------------------------------------------------------

    @Test
    fun statsCallbacksAreThrottledAndForcedOnTransportTransitions() {
        val clock = FakeClock(120_000L)
        val transport = FakeTransport()
        val snapshots = ArrayList<UplinkStats>()
        val uplink = pipeline(transport, clock, onStats = { snapshots.add(it) })
        uplink.onTransportReady(1L, clock.now)
        assertTrue("ready forces a snapshot", snapshots.isNotEmpty())
        val afterReady = snapshots.size
        uplink.enqueue(pcm(0), clock.now)
        uplink.enqueue(pcm(1), clock.now)
        assertEquals("within the 200 ms throttle window no extra snapshot is pushed", afterReady, snapshots.size)
        clock.advance(250L)
        uplink.enqueue(pcm(2), clock.now)
        assertEquals(afterReady + 1, snapshots.size)
        assertEquals(3L, snapshots.last().capturedFrames)
        uplink.pumpUntilIdle(clock.now)
        uplink.onTransportLost(1L, clock.now)
        assertEquals("loss forces a snapshot", afterReady + 2, snapshots.size)
        assertTrue(snapshots.last().notReady)
        uplink.close(clock.now)
    }

    @Test
    fun tapOnlyRecordsWhenEnabledAndSeesEveryDropWithCaptureIndexAndSeq() {
        val clock = FakeClock(130_000L)
        val transport = FakeTransport()
        val tap = FakeTap(enabled = false)
        val uplink = pipeline(transport, clock, tap = tap)
        uplink.onTransportReady(1L, clock.now)
        assertFalse("disabled tap records nothing", tap.enabled)
        uplink.enqueue(pcm(0), clock.now)
        uplink.pumpUntilIdle(clock.now)
        assertTrue(tap.frames.isEmpty())
        assertTrue(tap.events.isEmpty())

        tap.enabled = true
        uplink.enqueue(pcm(1), clock.now) // seq 1 (live)
        uplink.pumpUntilIdle(clock.now)
        for (i in 0 until 40) uplink.enqueue(pcm(100 + i), clock.now) // overflow 5 oldest (seq 2..6)
        val overflowEvents = tap.events.filter { it.startsWith("drop:queue-overflow") }
        assertEquals(5, overflowEvents.size)
        assertTrue(tap.events.any { it.startsWith("queued:live") })
        val frames = tap.frames
        assertEquals(41, frames.size)
        assertEquals(1L, frames.first().second) // captureIndex 1 for the first tapped frame
        assertEquals(1L, frames.first().third) // seq 1
        assertEquals(41L, frames.last().second)
        assertEquals(41L, frames.last().third)
        uplink.onTransportLost(1L, clock.now)
        assertTrue(tap.events.any { it.startsWith("conn:lost gen=1 retainedQueue=35") })
        uplink.close(clock.now)
    }

    // ------------------------------------------------------------------------------------
    // H2: reconnect robustness (retention, replay budget, health false positives)
    // M6: mute does not consume seq
    // ------------------------------------------------------------------------------------

    @Test
    fun mutedCaptureDoesNotConsumeSeqAndMutePeriodsLeaveNoWireGap() {
        val clock = FakeClock(200_000L)
        val transport = FakeTransport()
        var muted = false
        val tap = FakeTap(enabled = true)
        val uplink = pipeline(transport, clock, muted = { muted }, tap = tap)
        uplink.onTransportReady(1L, clock.now)
        uplink.enqueue(pcm(0), clock.now) // seq 0
        uplink.pumpUntilIdle(clock.now)

        muted = true
        for (i in 1..10) {
            assertFalse(uplink.enqueue(pcm(i), clock.now))
        }
        var s = uplink.stats(clock.now)
        assertEquals(10L, s.dropMuted)
        assertEquals("muted frames must not allocate seq", 0L, s.allocatedSeq)
        assertEquals("muted frames carry seq -1 in the tap", -1L, tap.frames.last().third)
        muted = false
        uplink.enqueue(pcm(20), clock.now) // seq 1 — no jump over the mute period
        uplink.pumpUntilIdle(clock.now)
        s = uplink.stats(clock.now)
        assertEquals(listOf(0L, 1L), transport.sentSeqs())
        assertEquals(0L, s.seqGapCount)
        assertEquals(0L, s.seqSkippedTotal)
        assertEquals(1L, s.lastSeq)
        assertEquals(1L, s.allocatedSeq)
        assertEquals(12L, s.capturedFrames)
        assertEquals(s.capturedFrames, s.accountedFrames)
        // Still muted at dequeue after capture: that frame WAS allocated a seq while unmuted,
        // so dropping it is a real lost frame and is truthfully visible as a gap.
        uplink.enqueue(pcm(21), clock.now) // seq 2
        muted = true
        uplink.pumpUntilIdle(clock.now)
        muted = false
        uplink.enqueue(pcm(22), clock.now) // seq 3
        uplink.pumpUntilIdle(clock.now)
        s = uplink.stats(clock.now)
        assertEquals(listOf(0L, 1L, 3L), transport.sentSeqs())
        assertEquals(1L, s.seqGapCount)
        assertEquals(1L, s.seqSkippedTotal)
        uplink.close(clock.now)
    }

    @Test
    fun lossRetainsUnsentLiveFramesAndReplaysThemChronologicallyBeforeOutageAudio() {
        val clock = FakeClock(210_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        // Captured on the live connection, not yet handed to the socket when it is lost.
        for (i in 0 until 3) uplink.enqueue(pcm(i), clock.now)
        uplink.onTransportLost(1L, clock.now)
        var s = uplink.stats(clock.now)
        assertEquals(0L, s.dropBackpressure)
        assertEquals(0L, s.dropNotReady)
        assertEquals("3 unsent live frames are retained", 3, s.prerollFrames)
        // Captured while not ready: appended after the retained frames.
        clock.advance(300L)
        uplink.enqueue(pcm(3), clock.now)
        uplink.enqueue(pcm(4), clock.now)
        clock.advance(400L)
        uplink.onTransportReady(2L, clock.now)
        s = uplink.stats(clock.now)
        assertEquals(5, s.replayFrames)
        assertEquals(0, s.prerollFrames)
        assertEquals(5L, s.prerollFlushedFrames)
        assertEquals(0L, s.dropTotal)
        uplink.pumpUntilIdle(clock.now)
        s = uplink.stats(clock.now)
        assertEquals(5L, s.sentOk)
        assertEquals(s.capturedFrames, s.sentOk + s.dropTotal)
        assertEquals(listOf(2L, 2L, 2L, 2L, 2L), transport.sentGenerations())
        assertEquals((0L..4L).toList(), transport.sentSeqs())
        assertEquals(0L, s.seqGapCount)
        transport.sentPcms().forEachIndexed { index, bytes ->
            assertArrayEqualsCompat("replay frame $index is the original captured frame $index", pcm(index), bytes)
        }
        uplink.close(clock.now)
    }

    @Test
    fun replacedConnectionRetainsFramesFromThePreviousGeneration() {
        val clock = FakeClock(220_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        uplink.enqueue(pcm(0), clock.now)
        uplink.enqueue(pcm(1), clock.now)
        // New connection becomes ready while the old generation is still marked ready
        // (make-before-break style): the old unsent frames are retained for the new one.
        uplink.onTransportReady(2L, clock.now)
        uplink.enqueue(pcm(2), clock.now)
        val s0 = uplink.stats(clock.now)
        assertEquals(2, s0.replayFrames)
        assertEquals(1, s0.queueFrames)
        assertEquals(0L, s0.dropBackpressure)
        uplink.pumpUntilIdle(clock.now)
        val s = uplink.stats(clock.now)
        assertEquals(3L, s.sentOk)
        assertEquals(0L, s.dropTotal)
        assertEquals(listOf(2L, 2L, 2L), transport.sentGenerations())
        assertEquals(listOf(0L, 1L, 2L), transport.sentSeqs())
        assertEquals(s.capturedFrames, s.accountedFrames)
        uplink.close(clock.now)
    }

    @Test
    fun recoveredReplayBacklogIsNotEvictedByNewLiveFramesOverTheLiveBudget() {
        val clock = FakeClock(230_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        // 2 s outage: 100 frames buffered in preroll (well within the 150-frame capacity).
        uplink.onTransportLost(1L, clock.now)
        for (i in 0 until 100) uplink.enqueue(pcm(i), clock.now)
        uplink.onTransportReady(2L, clock.now)
        // Immediately capture 40 new live frames (800 ms > 700 ms live budget) before pumping.
        for (i in 0 until 40) uplink.enqueue(pcm(100 + i), clock.now)
        var s = uplink.stats(clock.now)
        assertEquals("all 100 replayed frames survive even though live overflow happened", 100, s.replayFrames)
        assertEquals(35, s.queueFrames)
        assertEquals(5L, s.dropQueueOverflow)
        assertEquals(0L, s.dropBackpressure)
        uplink.pumpUntilIdle(clock.now)
        s = uplink.stats(clock.now)
        assertEquals(135L, s.sentOk) // 100 replay + newest 35 live
        assertEquals((0L..99L).toList() + (105L..139L).toList(), transport.sentSeqs())
        val sentPcms = transport.sentPcms()
        for (i in 0 until 100) {
            assertArrayEqualsCompat("replayed frame $i is outage capture $i", pcm(i), sentPcms[i])
        }
        for (i in 0 until 35) {
            assertArrayEqualsCompat("live frame $i is newest capture ${105 + i}", pcm(105 + i), sentPcms[100 + i])
        }
        // The 5 evicted live frames (seq 100..104) are consumed seq → one truthful wire gap;
        // the 100 replayed frames were NOT evicted and are contiguous.
        assertEquals(1L, s.seqGapCount)
        assertEquals(5L, s.seqSkippedTotal)
        assertEquals(s.capturedFrames, s.accountedFrames)
        uplink.close(clock.now)
    }

    @Test
    fun transientOverflowBurstThatDrainsDoesNotReportUnhealthyLink() {
        val clock = FakeClock(240_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        // A short sender hiccup: 5 overflow drops (100 ms) within the 2 s window...
        for (i in 0 until 40) uplink.enqueue(pcm(i), clock.now)
        // ...then the sender catches up completely.
        uplink.pumpUntilIdle(clock.now)
        val s = uplink.stats(clock.now)
        assertEquals(5L, s.dropQueueOverflow)
        assertTrue(s.queueFrames < 35)
        assertNull("a drained 5-frame overflow burst must NOT recycle a healthy connection", uplink.healthTick(clock.now, 0L))
        clock.advance(500L)
        assertNull(uplink.healthTick(clock.now, 0L))
        uplink.close(clock.now)
    }

    @Test
    fun outageBeyondPrerollCapacityEvictsOldestAndNeverFabricatesSilence() {
        val clock = FakeClock(250_000L)
        val transport = FakeTransport()
        val uplink = pipeline(transport, clock)
        uplink.onTransportReady(1L, clock.now)
        uplink.onTransportLost(1L, clock.now)
        // 3.2 s outage -> 160 frames offered, capacity 150 frames -> oldest 10 evicted.
        for (i in 0 until 160) uplink.enqueue(pcm(i), clock.now)
        var s = uplink.stats(clock.now)
        assertEquals(10L, s.dropNotReady)
        assertEquals(10L, s.prerollDroppedFrames)
        assertEquals(200L, s.droppedNotReadyMs)
        assertEquals(150, s.prerollFrames)
        uplink.onTransportReady(2L, clock.now)
        uplink.pumpUntilIdle(clock.now)
        s = uplink.stats(clock.now)
        assertEquals(150L, s.sentOk)
        assertEquals((0L..149L).toList(), transport.sentSeqs())
        transport.sentPcms().forEachIndexed { index, bytes ->
            assertArrayEqualsCompat("frame $index is real capture ${index + 10}", pcm(index + 10), bytes)
            assertFalse("never synthetic silence", bytes.all { it == 0.toByte() })
        }
        assertEquals(s.capturedFrames, s.accountedFrames)
        uplink.close(clock.now)
    }
}

private fun assertArrayEqualsCompat(message: String, expected: ByteArray, actual: ByteArray) {
    org.junit.Assert.assertArrayEquals(message, expected, actual)
}
