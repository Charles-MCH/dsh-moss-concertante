package com.mossconcertante.net

import com.mossconcertante.protocol.Backoff
import com.mossconcertante.protocol.Wire
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.random.Random

/**
 * H2 acceptance tests: the reconnect hold capacity is derived from the real backoff
 * distribution and exercised end-to-end with the REAL wall clock, REAL sender thread and
 * REAL [Backoff.delayMs] (the injected-clock tests in UplinkPipelineTest pin the clock and
 * therefore cannot reveal a mismatch between the backoff window and the preroll ring).
 *
 * Window model (first reconnect after a lost connection):
 *   link lost -> Backoff.delayMs(attempt=1) = 1000..1200 ms (+0..20% jitter)
 *             -> TCP/TLS/WS handshake: typical 100..400 ms on a reachable network,
 *                budgeted at 1800 ms (worst-case estimate 1200 + 1800 = 3000 ms)
 *             -> onTransportReady(generation)
 * UplinkConfig.prerollMs = 3000 ms (150 frames) >= 3000 ms worst-case estimate, and the
 * unsent live queue (<= 700 ms) is retained on loss as additional coverage. The old 600 ms
 * ring could not even cover the minimum 1000 ms first backoff.
 */
class UplinkReconnectRealClockTest {

    private class RealClockTransport : UplinkTransport {
        val sent = ConcurrentLinkedQueue<Pair<Long, String>>()

        @Volatile
        var readyGeneration: Long = 0L

        override fun encodeAudio(seq: Long, pcm: ByteArray): String = Wire.encodeAudio(seq, pcm)

        override fun sendAudioText(generation: Long, text: String): SendResult {
            // Mirrors MossWebSocket: invalidating the transport first makes an in-flight frame
            // report NO_SOCKET, which is the only legitimate loss at the disconnect boundary.
            if (generation != readyGeneration) return SendResult.NO_SOCKET
            sent.add(generation to text)
            return SendResult.SENT
        }
    }

    @Test
    fun firstReconnectWindowDistributionFitsPrerollCapacity() {
        val config = UplinkConfig()
        val samples = 2_000
        val random = Random(20261222)
        val delays = (1..samples).map { Backoff.delayMs(1, random) }
        val sorted = delays.sorted()
        val min = sorted.first()
        val max = sorted.last()
        val p50 = sorted[samples / 2]
        val p95 = sorted[(samples * 95) / 100]
        println("[H2 distribution] Backoff.delayMs(1) samples=$samples min=$min p50=$p50 p95=$p95 max=$max ms")
        assertEquals("first backoff base is 1000 ms", 1_000L, min)
        assertTrue("first backoff jitter max must stay <= 1200 ms (was $max)", max <= 1_200L)
        assertTrue("p95 ($p95 ms) must stay inside the jittered first-backoff range", p95 in 1_150L..1_200L)

        // Handshake budget estimate (TCP + TLS + WS upgrade on a reachable network): typical
        // measured on-device values are 100..400 ms; we reserve 1800 ms.
        val handshakeBudgetMs = 1_800L
        val worstWindowEstimateMs = max + handshakeBudgetMs
        println(
            "[H2 distribution] worst estimated window = backoffMax($max) + handshakeBudget($handshakeBudgetMs) = " +
                "$worstWindowEstimateMs ms; preroll=${config.prerollMs} ms; liveBudget=${config.liveBudgetMs} ms; " +
                "reconnectCoverage=${config.reconnectCoverageMs} ms",
        )
        assertTrue(
            "preroll (${config.prerollMs} ms) must cover the first backoff ($max ms) + handshake budget ($handshakeBudgetMs ms)",
            config.prerollMs.toLong() >= worstWindowEstimateMs,
        )
        assertTrue(
            "retained live queue + preroll (${config.reconnectCoverageMs} ms) adds further headroom",
            config.reconnectCoverageMs >= worstWindowEstimateMs + config.liveBudgetMs,
        )
        // Why the old 600 ms ring was insufficient: even the minimum first backoff exceeds it.
        assertTrue("old 600 ms ring could not cover even the minimum backoff delay", 600L < min)
        assertFalse("the 600 ms capacity must not come back", config.prerollMs <= 600)
    }

    @Test
    fun realClockRealBackoffReconnectLosesNoMoreThanPrerollCapacityAndCreatesNoHole() {
        val config = UplinkConfig()
        val transport = RealClockTransport()
        val uplink = UplinkPipeline(
            transport = transport,
            config = config,
            clock = { System.currentTimeMillis() },
            startThread = true,
        )
        try {
            transport.readyGeneration = 1L
            uplink.onTransportReady(1L, System.currentTimeMillis())
            val produced = AtomicLong(0L)
            val stopped = AtomicBoolean(false)
            val producer = Thread({
                var nextDueNs = System.nanoTime()
                while (!stopped.get()) {
                    val idx = produced.get().toInt()
                    uplink.enqueue(framePcm(idx))
                    produced.incrementAndGet()
                    if (idx >= 400) break
                    nextDueNs += 20_000_000L
                    val sleepNs = nextDueNs - System.nanoTime()
                    if (sleepNs > 0) {
                        try {
                            Thread.sleep(sleepNs / 1_000_000L, (sleepNs % 1_000_000L).toInt())
                        } catch (_: InterruptedException) {
                            break
                        }
                    }
                }
            }, "h2-real-clock-producer")
            producer.start()
            Thread.sleep(300) // real ~20 ms cadence: about 15 frames on generation 1

            val lostAt = System.currentTimeMillis()
            transport.readyGeneration = 0L
            uplink.onTransportLost(1L, lostAt)

            // REAL first reconnect backoff: Backoff.delayMs(1) with 0..20% jitter = 1000..1200 ms.
            val backoffMs = Backoff.delayMs(1)
            // Simulated TCP/TLS/WS handshake on the replacement socket.
            val handshakeMs = 150L
            val readyDueNs = System.nanoTime() + (backoffMs + handshakeMs) * 1_000_000L
            while (System.nanoTime() < readyDueNs) Thread.sleep(5)
            transport.readyGeneration = 2L
            val readyAt = System.currentTimeMillis()
            uplink.onTransportReady(2L, readyAt)
            val windowMs = readyAt - lostAt
            println(
                "[H2 probe] real backoff=${backoffMs}ms handshake=${handshakeMs}ms measuredWindow=${windowMs}ms " +
                    "framesDuringWindow≈${windowMs / 20} prerollCapacityFrames=${config.prerollMs / 20}",
            )

            // Let the sender drain the replay backlog while capture continues in real time.
            Thread.sleep(800)
            stopped.set(true)
            producer.join(2_000)
            val drainDeadline = System.nanoTime() + 3_000_000_000L
            while (System.nanoTime() < drainDeadline) {
                val s = uplink.stats()
                if (s.sentOk + s.dropTotal >= s.capturedFrames && s.queueFrames == 0 && s.replayFrames == 0) break
                Thread.sleep(10)
            }
            val s = uplink.stats()
            val total = s.capturedFrames
            val sentFrames = transport.sent.toList()
            println(
                "[H2 probe] captured=$total sent=${s.sentOk} sentFrames=${sentFrames.size} dropTotal=${s.dropTotal} " +
                    "(noSocket=${s.dropNoSocket} notReady=${s.dropNotReady} overflow=${s.dropQueueOverflow} " +
                    "backpressure=${s.dropBackpressure} sendFalse=${s.dropSendFalse}) " +
                    "replayedFrames=${s.prerollFlushedFrames} prerollDropped=${s.prerollDroppedFrames} " +
                    "droppedNotReadyMs=${s.droppedNotReadyMs} maxNotReadyMs=${s.maxNotReadyMs} " +
                    "seqGapCount=${s.seqGapCount} seqSkipped=${s.seqSkippedTotal}",
            )

            // (1) Real reconnect window observed: at least the 1000 ms base backoff, within
            //     max jitter (1200) + handshake (150) + generous scheduling slack.
            assertTrue("measured reconnect window ($windowMs ms) must include the real >=1000 ms backoff", windowMs >= 1_000L)
            assertTrue(
                "measured reconnect window ($windowMs ms) must stay within backoffMax(1200)+handshake(150)+500 slack",
                windowMs <= 1_200L + handshakeMs + 500L,
            )
            // The window itself proves the capacity requirement: frames captured during it fit.
            val framesDuringWindow = windowMs / 20L
            println(
                "[H2 probe] window=${windowMs}ms framesDuringWindow=$framesDuringWindow capacityFrames=${config.prerollMs / 20} " +
                    "liveBudgetFrames=${config.liveBudgetMs / 20}",
            )
            assertTrue("reconnect window frames ($framesDuringWindow) fit the preroll ring capacity", framesDuringWindow <= config.prerollMs / 20)

            // (2) Lost audio during disconnect→ready must not exceed the preroll capacity (ms).
            val lostMs = s.droppedNotReadyMs
            assertTrue("lost not-ready audio ($lostMs ms) <= preroll capacity (${config.prerollMs} ms)", lostMs <= config.prerollMs.toLong())
            assertEquals("the real 1.0–1.2 s backoff + handshake fits entirely inside the 3000 ms ring: no preroll eviction", 0L, s.dropNotReady)
            assertEquals("no live-queue overflow expected in this probe", 0L, s.dropQueueOverflow)
            assertEquals("no stale/backpressure drop expected in this probe", 0L, s.dropBackpressure)
            assertEquals("no mute drops in this probe", 0L, s.dropMuted)
            assertTrue(
                "at most the single in-flight frame at the loss boundary may be rejected (was ${s.dropNoSocket + s.dropSendFalse})",
                s.dropNoSocket + s.dropSendFalse <= 1L,
            )
            assertEquals(s.capturedFrames, s.sentOk + s.dropTotal)
            assertEquals("every SENT frame is exactly one entry in transport.sent", s.sentOk, sentFrames.size.toLong())

            // (3) No >=400 ms hole: every sent payload carries its capture index in the first
            //     4 PCM bytes (and a verified non-zero body). In wire order consecutive capture
            //     indices must differ by 1 except for the at-most-one rejected in-flight frame.
            var worstGapFrames = 0
            var holesAtLeast400Ms = 0
            var prevIndex = -1
            var gen2FirstIdx = -1
            var gen1Count = 0
            for ((gen, text) in sentFrames) {
                val obj = JSONObject(text)
                val pcm = Base64.getDecoder().decode(obj.getString("data"))
                val idx = pcmMarker(pcm)
                if (idx < 0) fail("sent frame is not a real captured frame (zero/synthetic or corrupt payload)")
                if (prevIndex >= 0 && idx != prevIndex + 1) {
                    val missing = idx - prevIndex - 1
                    if (missing > worstGapFrames) worstGapFrames = missing
                    if (missing >= 20) holesAtLeast400Ms++
                }
                if (gen == 1L) gen1Count++
                if (gen == 2L && gen2FirstIdx < 0) gen2FirstIdx = idx
                prevIndex = idx
            }
            println(
                "[H2 probe] gen1Frames=$gen1Count gen2Frames=${sentFrames.size - gen1Count} " +
                    "firstGen2CaptureIndex=$gen2FirstIdx worstGapFrames=$worstGapFrames holesAtLeast400ms=$holesAtLeast400Ms",
            )
            assertEquals("no >=400 ms (20-frame) hole may be created by the reconnect", 0, holesAtLeast400Ms)
            assertTrue("worst gap ($worstGapFrames frames = ${worstGapFrames * 20} ms) must stay far below 400 ms", worstGapFrames < 20)
            assertTrue("some frames were sent on generation 1 before the loss", gen1Count > 0)
            assertTrue("all remaining frames were replayed on generation 2", sentFrames.size - gen1Count > 0)
            assertTrue("replay on the new connection starts at the oldest unsent/outage frame", gen2FirstIdx > 0)
            // New connection seq restarts at 0 and stays contiguous (no synthetic gaps).
            val gen2Seqs = sentFrames.filter { it.first == 2L }.map { JSONObject(it.second).getLong("seq") }
            assertEquals((0L until gen2Seqs.size.toLong()).toList(), gen2Seqs)
            assertEquals(0L, s.seqGapCount)
            assertTrue("all captured frames were produced in real time", total >= 30L)
        } finally {
            uplink.close(System.currentTimeMillis())
        }
    }

    /** Distinct per-frame PCM: first 4 bytes carry the capture index, rest is non-zero varied data. */
    private fun framePcm(index: Int): ByteArray = ByteArray(640) { i ->
        when (i) {
            0 -> (index and 0xFF).toByte()
            1 -> ((index ushr 8) and 0xFF).toByte()
            2 -> ((index ushr 16) and 0xFF).toByte()
            3 -> ((index ushr 24) and 0xFF).toByte()
            else -> ((index * 31 + i) and 0xFF).toByte()
        }
    }

    /** Returns the capture index encoded in a frame, or -1 when it is not a real captured frame. */
    private fun pcmMarker(pcm: ByteArray): Int {
        if (pcm.size != 640) return -1
        if (pcm.all { it == 0.toByte() }) return -1
        val idx = (pcm[0].toInt() and 0xFF) or ((pcm[1].toInt() and 0xFF) shl 8) or
            ((pcm[2].toInt() and 0xFF) shl 16) or ((pcm[3].toInt() and 0xFF) shl 24)
        if (idx < 0) return -1
        return if (pcm.contentEquals(framePcm(idx))) idx else -1
    }
}
