package com.mossconcertante.net

import com.mossconcertante.protocol.Wire
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/**
 * L1 (fix-uplink-review): the dedicated sender thread must wake for REPLAY frames alone
 * (`onTransportReady` flushes the preroll into `replay`, the live queue stays empty) and a
 * mute→reconnect→unmute sequence must never leak pre-mute speech as new audio.
 */
class UplinkReplayWakeTest {

    private class FakeTransport : UplinkTransport {
        val sent = ArrayList<Pair<Long, String>>()

        override fun encodeAudio(seq: Long, pcm: ByteArray): String = Wire.encodeAudio(seq, pcm)

        @Synchronized
        override fun sendAudioText(generation: Long, text: String): SendResult {
            sent.add(generation to text)
            return SendResult.SENT
        }

        @Synchronized
        fun count(): Int = sent.size

        @Synchronized
        fun snapshot(): List<Pair<Long, String>> = sent.toList()

        fun sentSeqs(): List<Long> = snapshot().map { JSONObject(it.second).getLong("seq") }
        fun sentPcms(): List<ByteArray> =
            snapshot().map { Base64.getDecoder().decode(JSONObject(it.second).getString("data")) }
    }

    private fun pcm(seed: Int, size: Int = 640): ByteArray =
        ByteArray(size) { i -> ((seed * 31 + i) and 0xFF).toByte() }

    private fun awaitSent(uplink: UplinkPipeline, transport: FakeTransport, expected: Int, timeoutMs: Long = 2_000L) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (transport.count() >= expected) return
            Thread.sleep(5)
        }
        val s = uplink.stats()
        throw AssertionError(
            "sender did not drain within ${timeoutMs}ms: transport=${transport.count()} sentOk=${s.sentOk} " +
                "queue=${s.queueFrames} replay=${s.replayFrames} preroll=${s.prerollFrames}",
        )
    }

    @Test
    fun senderThreadDrainsReplayAfterTransportReadyWithoutAnyLaterLiveFrame() {
        val transport = FakeTransport()
        val uplink = UplinkPipeline(
            transport = transport,
            config = UplinkConfig(),
            clock = { System.currentTimeMillis() },
            isMuted = { false },
            startThread = true,
        )
        try {
            // Only preroll exists: transport not ready yet, no live queue is ever filled.
            for (i in 0..2) assertTrue(uplink.enqueue(pcm(i)))
            assertEquals(0, transport.count())
            uplink.onTransportReady(1L)
            // No further enqueue() after this point: replay alone must wake the sender.
            awaitSent(uplink, transport, 3)
            assertEquals(listOf(0L, 1L, 2L), transport.sentSeqs())
            transport.sentPcms().forEachIndexed { i, bytes -> assertArrayEquals(pcm(i), bytes) }
            val s = uplink.stats()
            assertEquals(3L, s.sentOk)
            assertEquals(0, s.queueFrames)
            assertEquals(0, s.replayFrames)
            assertEquals(3L, s.prerollFlushedFrames)
        } finally {
            uplink.close()
        }
    }

    @Test
    fun muteThenReconnectThenUnmuteNeverSendsPreMutePrerollAsNewAudio() {
        val transport = FakeTransport()
        val muted = java.util.concurrent.atomic.AtomicBoolean(false)
        val uplink = UplinkPipeline(
            transport = transport,
            config = UplinkConfig(),
            clock = { System.currentTimeMillis() },
            isMuted = { muted.get() },
            startThread = true,
        )
        try {
            assertTrue(uplink.enqueue(pcm(1))) // pre-mute speech, captured while not ready
            assertTrue(uplink.enqueue(pcm(2)))
            muted.set(true)
            uplink.onMuteChanged()
            var s = uplink.stats()
            assertEquals("entering mute purges the preroll immediately", 0, s.prerollFrames)
            assertEquals(2L, s.dropMuted)
            assertEquals("no seq was allocated before the preroll was flushed", -1L, s.allocatedSeq)

            uplink.onTransportReady(1L)
            s = uplink.stats()
            assertEquals("muted reconnect must not flush pre-mute preroll into replay", 0, s.replayFrames)
            assertEquals(0, s.queueFrames)

            muted.set(false)
            uplink.onMuteChanged()
            Thread.sleep(150)
            assertEquals("unmute must not send any pre-mute audio", 0, transport.count())

            assertTrue(uplink.enqueue(pcm(3))) // fresh post-unmute frame
            awaitSent(uplink, transport, 1)
            assertEquals("fresh audio starts at seq 0 (no seq consumed by muted drops)", listOf(0L), transport.sentSeqs())
            assertArrayEquals(pcm(3), transport.sentPcms().single())
            s = uplink.stats()
            assertEquals(1L, s.sentOk)
            assertEquals(2L, s.dropMuted)
            assertEquals(3L, s.capturedFrames)
            assertEquals(s.capturedFrames, s.accountedFrames)
        } finally {
            uplink.close()
        }
    }

    @Test
    fun mutingAfterReplayWasFlushedPurgesReplayAndOnlyPostUnmuteAudioIsSent() {
        val transport = FakeTransport()
        val muted = java.util.concurrent.atomic.AtomicBoolean(false)
        val uplink = UplinkPipeline(
            transport = transport,
            config = UplinkConfig(),
            clock = { System.currentTimeMillis() },
            isMuted = { muted.get() },
            startThread = false,
        )
        assertTrue(uplink.enqueue(pcm(1)))
        assertTrue(uplink.enqueue(pcm(2)))
        uplink.onTransportReady(1L)
        assertEquals(2, uplink.stats().replayFrames)
        // Mute pressed while the replay frames are still waiting to be sent.
        muted.set(true)
        uplink.onMuteChanged()
        var s = uplink.stats()
        assertEquals("replay is purged as soon as mute is engaged", 0, s.replayFrames)
        assertEquals(2L, s.dropMuted)
        assertEquals(0, s.queueFrames)
        // Unmute: nothing old is left to send; a fresh frame is the only thing on the wire.
        muted.set(false)
        uplink.onMuteChanged()
        assertEquals(0, uplink.pumpUntilIdle())
        assertTrue(uplink.enqueue(pcm(3)))
        assertEquals(1, uplink.pumpUntilIdle())
        // The two replay frames were flushed (and got seq 0/1) BEFORE mute was engaged; their
        // seqs stay consumed so the wire gap truthfully reflects the dropped pre-mute frames.
        assertEquals(listOf(2L), transport.sentSeqs())
        assertArrayEquals(pcm(3), transport.sentPcms().single())
        s = uplink.stats()
        assertEquals(1L, s.sentOk)
        assertEquals(2L, s.dropMuted)
        assertEquals(3L, s.capturedFrames)
        assertEquals(s.capturedFrames, s.accountedFrames)
        uplink.close()
    }
}
