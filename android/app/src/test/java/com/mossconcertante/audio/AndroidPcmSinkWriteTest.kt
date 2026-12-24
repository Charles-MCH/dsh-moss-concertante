package com.mossconcertante.audio

import android.media.AudioDeviceInfo
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream

/**
 * Fix-playback-review (H-1 / M-1): exercises the REAL [AndroidPcmSink] write/gain path on the
 * JVM through the [AudioTrackBackend] abstraction (the production backend is a direct
 * pass-through to AudioTrack). Covers non-zero source offsets, partial (short) writes and
 * repeated writes with changing gain, so the wiring is no longer guarded only by static
 * string assertions.
 */
class AndroidPcmSinkWriteTest {

    private class FakeBackend(private val maxBytesPerWrite: Int = Int.MAX_VALUE) : AudioTrackBackend {
        val out = ByteArrayOutputStream()
        val writes = ArrayList<Int>()

        @Volatile
        var limit: Int = Int.MAX_VALUE

        override val playState: Int = PcmSink.PLAYSTATE_PLAYING
        override val playbackHeadPosition: Int = 0
        override val underrunCount: Int = 0
        override val state: Int = PcmSink.STATE_INITIALIZED
        override val bufferSizeInFrames: Int = 4096
        override val bufferCapacityInFrames: Int = 4096
        override val startThresholdInFrames: Int = 1
        override val routedDevice: AudioDeviceInfo? = null
        var released = false
            private set

        override fun setStartThresholdInFrames(frames: Int): Int = 0
        override fun play() {}
        override fun pause() {}
        override fun flush() {}
        override fun write(pcm: ByteArray, offset: Int, size: Int, writeMode: Int): Int {
            if (released || size <= 0 || out.size() >= limit) return 0
            val n = minOf(size, maxBytesPerWrite, limit - out.size())
            if (n <= 0) return 0
            out.write(pcm, offset, n)
            writes.add(n)
            return n
        }

        override fun release() {
            released = true
        }
    }

    private fun sink(backend: FakeBackend, gain: Float, permille: Int = Math.round(gain * 1000f)): AndroidPcmSink =
        AndroidPcmSink(
            backend = backend,
            rate = 24_000,
            chunkFrames = 960,
            minBufferBytes = 4096,
            requestedBytes = 4096,
            sdkInt = 31,
            usage = CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            contentType = CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE,
            trackGainPermille = 1000,
            pcmGain = gain,
            pcmGainPermille = permille,
        )

    private fun pcm16(vararg samples: Int): ByteArray {
        val out = ByteArray(samples.size * 2)
        for ((i, s) in samples.withIndex()) {
            out[i * 2] = (s and 0xFF).toByte()
            out[i * 2 + 1] = ((s shr 8) and 0xFF).toByte()
        }
        return out
    }

    private fun samplesOf(pcm: ByteArray, offset: Int = 0, length: Int = pcm.size - offset): List<Int> =
        (0 until length / 2).map { i ->
            val p = offset + i * 2
            ((pcm[p].toInt() and 0xFF) or (pcm[p + 1].toInt() shl 8)).toShort().toInt()
        }

    @After
    fun tearDown() {
        PlaybackOutputRoute.resetForTest()
    }

    @Test
    fun gainIsAppliedOnceRespectingSourceOffsetAndPartialWrites() {
        val backend = FakeBackend(maxBytesPerWrite = 4) // 2 samples per backend write
        val s = sink(backend, gain = 0.25f)
        try {
            // Prefix junk (2 samples) + 6 target samples. Only the target range must be written.
            val source = pcm16(11111, -11111, 1000, -1000, 2000, -2000, 3000, -3000)
            val offset = 4
            val length = source.size - offset
            var written = 0
            var calls = 0
            while (written < length) {
                val n = s.write(source, offset + written, length - written)
                assertTrue("backend should accept a positive short write, got $n", n > 0)
                assertTrue("short write cannot exceed requested", n <= length - written)
                written += n
                calls++
            }
            assertEquals("3 backend writes of 4 bytes for 12 target bytes", 3, calls)
            assertEquals(listOf(4, 4, 4), backend.writes)
            // Exactly one multiply by 0.25; the prefix never leaks; no double scaling (250, not 62).
            assertEquals(listOf(250, -250, 500, -500, 750, -750), samplesOf(backend.out.toByteArray()))
            assertEquals(PcmSink.PLAYSTATE_PLAYING, s.playState)
        } finally {
            s.release()
        }
        assertTrue("release must release the backend", backend.released)
    }

    @Test
    fun secondWriteUsesTheUpdatedGainAndNeverDoubleApplies() {
        val backend = FakeBackend()
        val s = sink(backend, gain = 0f, permille = 0)
        try {
            val chunkA = pcm16(1000, -1000, 800, -800)
            val chunkB = pcm16(1000, -1000, 800, -800)
            val chunkC = pcm16(1000, -1000, 800, -800)

            // index=0 (user muted the voice-call stream): app gain 0 -> silent PCM.
            assertEquals(chunkA.size, s.write(chunkA, 0, chunkA.size))
            assertEquals(listOf(0, 0, 0, 0), samplesOf(backend.out.toByteArray()))

            // User raises the volume: the next write is audible; each sample multiplied once.
            s.setPcmGain(0.25f)
            assertEquals(250, s.info.pcmGainPermille)
            assertEquals(chunkB.size, s.write(chunkB, 0, chunkB.size))
            assertEquals(
                listOf(250, -250, 200, -200),
                samplesOf(backend.out.toByteArray(), offset = chunkA.size, length = chunkB.size),
            )

            // Gain back to unity: bytes pass through untouched (no cumulative second multiply).
            s.setPcmGain(1.0f)
            assertEquals(1000, s.info.pcmGainPermille)
            assertEquals(chunkC.size, s.write(chunkC, 0, chunkC.size))
            assertArrayEquals(chunkC, backend.out.toByteArray().copyOfRange(chunkA.size + chunkB.size, chunkA.size + chunkB.size + chunkC.size))
        } finally {
            s.release()
        }
    }

    @Test
    fun zeroGainSilenceFollowedByPositiveGainIsAudibleOnRepeatedPartialWrites() {
        val backend = FakeBackend(maxBytesPerWrite = 2)
        val s = sink(backend, gain = 0f, permille = 0)
        try {
            val pcm = pcm16(4000, -4000, 4000, -4000)
            var off = 0
            while (off < pcm.size) {
                val n = s.write(pcm, off, pcm.size - off)
                assertTrue(n > 0)
                off += n
            }
            assertEquals(listOf(0, 0, 0, 0), samplesOf(backend.out.toByteArray()))

            s.setPcmGain(0.5f)
            assertEquals(500, s.info.pcmGainPermille)
            off = 0
            while (off < pcm.size) {
                val n = s.write(pcm, off, pcm.size - off)
                assertTrue(n > 0)
                off += n
            }
            assertEquals(
                listOf(2000, -2000, 2000, -2000),
                samplesOf(backend.out.toByteArray(), offset = pcm.size, length = pcm.size),
            )
        } finally {
            s.release()
        }
    }
}
