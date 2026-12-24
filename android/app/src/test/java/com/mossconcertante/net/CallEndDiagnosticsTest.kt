package com.mossconcertante.net

import com.mossconcertante.audio.CaptureDiagnosticsRecorder
import com.mossconcertante.audio.CaptureRebuildRecord
import com.mossconcertante.protocol.Wire
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * N2: the final `client-diagnostics` frame must carry the counters that only become final at
 * call end:
 *  - uplink counters settled by `UplinkPipeline.close()`: purged live queue (dropBackpressure /
 *    droppedBackpressureMs), purged preroll (dropNotReady / prerollDroppedFrames) and the closed
 *    not-ready window (notReadyTotalMs / maxNotReadyMs);
 *  - capture counters settled by the engine's finishShutdown FIFO barrier: chunker tail bytes,
 *    the unresolved pendingRebuild gap and the STOPPED phase.
 * The production order is `finalClientDiagnosticsFrame(settleCapture, settleUplink, encodeFinal)`.
 */
class CallEndDiagnosticsTest {

    private class FakeClock(var now: Long = 10_000L)

    private class SendAllTransport : UplinkTransport {
        val sentSeqs = ArrayList<Long>()
        override fun encodeAudio(seq: Long, pcm: ByteArray): String = Wire.encodeAudio(seq, pcm)
        override fun sendAudioText(generation: Long, text: String): SendResult {
            sentSeqs += JSONObject(text).getLong("seq")
            return SendResult.SENT
        }
    }

    private fun pcm(payload: Int): ByteArray = ByteArray(640) { payload.toByte() }

    private fun rebuild(gapMs: Long, reason: String = "switch-failed-during-drain (unresolved)") =
        CaptureRebuildRecord(
            t = 10_250L,
            reason = reason,
            prevDevice = "system-default|commSource=false",
            nextDevice = "dev:7/7|commSource=true",
            prevRoute = "a",
            nextRoute = "b",
            stopOldDurationMs = 10L,
            startNewDurationMs = 5L,
            timeToFirstFrameMs = -1L,
            gapMs = gapMs,
            attemptStartAtMs = 9_999L,
            recoveredAtMs = -1L,
        )

    @Test
    fun finalFrameIncludesCloseTimeUplinkDropsAndCaptureTailAndFinalGap() {
        val clock = FakeClock(10_000L)
        val transport = SendAllTransport()
        val pipeline = UplinkPipeline(
            transport = transport,
            config = UplinkConfig(),
            clock = { clock.now },
            startThread = false,
        )
        pipeline.onTransportReady(1L, clock.now)
        // Three live frames are accepted while connected; the manual-pump sender has not sent
        // them yet, so they are still sitting in the live queue at teardown.
        repeat(3) { i -> pipeline.enqueue(pcm(0x11 + i), clock.now) }
        assertEquals(3, pipeline.stats(clock.now).queueFrames)
        val recorder = CaptureDiagnosticsRecorder()
        recorder.setPhase("LIVE", true)
        recorder.onFrameForwarded(320, -1)

        val reporter = ClientDiagnosticsReporter(
            uplink = { pipeline.stats(clock.now) },
            capture = { recorder.snapshot() },
            clock = { clock.now },
            sessionStartedAtMs = 10_000L,
        )

        // Before teardown: a periodic snapshot has neither close-time drops nor the tail/gap
        // recorded by finishShutdown.
        val before = JSONObject(reporter.poll(nowMs = clock.now)!!)
        assertFalse(before.getBoolean("final"))
        assertEquals(0L, before.getJSONObject("uplink").getLong("dropBackpressure"))
        assertEquals(0L, before.getJSONObject("capture").getLong("chunkerTailFlushedBytes"))
        assertEquals(-1L, before.getJSONObject("capture").getLong("lastRebuildGapMs"))
        assertTrue("nothing was sent by the manual-pump pipeline", transport.sentSeqs.isEmpty())

        clock.now = 10_250L
        val frame = finalClientDiagnosticsFrame(
            settleCapture = {
                // What CaptureEngine.finishShutdown publishes after the FIFO barrier:
                // AudioCapture's drain/chunker.flush tail bytes and the unresolved rebuild gap.
                recorder.onTailFlushed(320)
                recorder.addRebuild(rebuild(gapMs = 180L))
                recorder.setPhase("STOPPED", false)
            },
            settleUplink = { pipeline.close(clock.now) },
            encodeFinal = { reporter.poll(final = true, nowMs = clock.now) },
        )
        assertNotNull("final frame must be produced", frame)
        val json = JSONObject(frame!!)
        assertTrue("final=true", json.getBoolean("final"))
        assertEquals(10_250L, json.getLong("at"))
        assertEquals(250L, json.getLong("uptimeMs"))
        val up = json.getJSONObject("uplink")
        assertEquals("queued live frames counted as dropBackpressure at close", 3L, up.getLong("dropBackpressure"))
        assertEquals("3 x 640 B / 32 B per ms = 60 ms", 60L, up.getLong("droppedBackpressureMs"))
        assertEquals(3L, up.getLong("capturedFrames"))
        assertEquals(0L, up.getLong("sentOk"))
        assertEquals("live queue is empty after close", 0L, up.getLong("queueFrames"))
        val cap = json.getJSONObject("capture")
        assertEquals("chunker tail flushed during finishShutdown", 320L, cap.getLong("chunkerTailFlushedBytes"))
        assertEquals("STOPPED", cap.getString("phase"))
        assertFalse(cap.getBoolean("active"))
        assertEquals("unresolved pendingRebuild gap recorded during finishShutdown", 180L, cap.getLong("lastRebuildGapMs"))
        assertEquals(0L, cap.getLong("lastRebuildOverlapMs"))
        assertEquals(1L, cap.getLong("rebuildCount"))
    }

    @Test
    fun finalFrameUsesNormalizedOverlapFieldsEvenWhenTheLastRebuildOverlapped() {
        val clock = FakeClock(20_000L)
        val pipeline = UplinkPipeline(
            transport = SendAllTransport(),
            config = UplinkConfig(),
            clock = { clock.now },
            startThread = false,
        )
        pipeline.onTransportReady(1L, clock.now)
        val recorder = CaptureDiagnosticsRecorder()
        val reporter = ClientDiagnosticsReporter(
            uplink = { pipeline.stats(clock.now) },
            capture = { recorder.snapshot() },
            clock = { clock.now },
            sessionStartedAtMs = 20_000L,
        )
        clock.now = 20_200L
        val frame = finalClientDiagnosticsFrame(
            settleCapture = {
                recorder.onTailFlushed(200)
                recorder.addRebuild(rebuild(gapMs = -25L, reason = "route:bt"))
                recorder.setPhase("STOPPED", false)
            },
            settleUplink = { pipeline.close(clock.now) },
            encodeFinal = { reporter.poll(final = true, nowMs = clock.now) },
        )
        val cap = JSONObject(frame!!).getJSONObject("capture")
        assertEquals(-1L, cap.getLong("lastRebuildGapMs"))
        assertEquals(25L, cap.getLong("lastRebuildOverlapMs"))
    }

    @Test
    fun finalFrameContainsNotReadyWindowAndPrerollDropsSettledAtClose() {
        val clock = FakeClock(10_000L)
        val pipeline = UplinkPipeline(
            transport = SendAllTransport(),
            config = UplinkConfig(),
            clock = { clock.now },
            startThread = false,
        )
        // Never became ready: frames captured now go to the preroll ring and the not-ready
        // window is still open.
        repeat(2) { i -> pipeline.enqueue(pcm(0x21 + i), clock.now) }
        assertEquals(2, pipeline.stats(clock.now).prerollFrames)
        val recorder = CaptureDiagnosticsRecorder()
        val reporter = ClientDiagnosticsReporter(
            uplink = { pipeline.stats(clock.now) },
            capture = { recorder.snapshot() },
            clock = { clock.now },
            sessionStartedAtMs = 10_000L,
        )
        val before = JSONObject(reporter.poll(nowMs = clock.now)!!)
        assertEquals(0L, before.getJSONObject("uplink").getLong("notReadyTotalMs"))
        assertEquals(0L, before.getJSONObject("uplink").getLong("dropNotReady"))

        clock.now = 10_600L
        val frame = finalClientDiagnosticsFrame(
            settleUplink = { pipeline.close(clock.now) },
            encodeFinal = { reporter.poll(final = true, nowMs = clock.now) },
        )
        val up = JSONObject(frame!!).getJSONObject("uplink")
        assertEquals("preroll frames purged at close counted as dropNotReady", 2L, up.getLong("dropNotReady"))
        assertEquals(2L, up.getLong("prerollDroppedFrames"))
        assertEquals(40L, up.getLong("droppedNotReadyMs"))
        assertEquals("not-ready window finalized at close", 600L, up.getLong("notReadyTotalMs"))
        assertEquals(600L, up.getLong("maxNotReadyMs"))
        assertEquals(0L, up.getLong("dropBackpressure"))
    }

    @Test
    fun finalFrameStagesRunInOrderCaptureThenUplinkThenEncode() {
        val order = ArrayList<String>()
        val frame = finalClientDiagnosticsFrame(
            settleCapture = { order += "capture-settled" },
            settleUplink = { order += "uplink-closed" },
            encodeFinal = {
                order += "encoded"
                "{}"
            },
        )
        assertEquals("{}", frame)
        assertEquals(listOf("capture-settled", "uplink-closed", "encoded"), order)

        // A throwing capture/uplink stage must not prevent the final frame from being emitted.
        val resilient = finalClientDiagnosticsFrame(
            settleCapture = { throw IllegalStateException("capture teardown") },
            settleUplink = { throw IllegalStateException("uplink teardown") },
            encodeFinal = { "still-emitted" },
        )
        assertEquals("still-emitted", resilient)
    }
}
