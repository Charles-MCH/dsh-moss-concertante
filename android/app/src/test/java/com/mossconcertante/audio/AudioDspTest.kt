package com.mossconcertante.audio

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * JVM tests for the software fallback path used when a device does not support direct
 * 16 kHz capture: resampling to 16 kHz and fixed 640-byte little-endian PCM16 framing.
 */
class AudioDspTest {

    @Test
    fun integerDownsampleAveragesGroupsOfThreeAcrossBufferBoundaries() {
        val r = StreamingResampler(48000, 16000)
        val output = ArrayList<Short>()
        // 768 samples = 256 outputs at 48k→16k. Feed in odd-sized chunks to exercise carry.
        var produced = 0
        val input = ShortArray(768) { i ->
            when {
                i < 9 -> 30
                i < 18 -> 60
                else -> (i % 100).toShort()
            }
        }
        var offset = 0
        for (chunk in intArrayOf(5, 100, 17, 200, 1, 445)) {
            val part = input.copyOfRange(offset, offset + chunk)
            val out = r.process(part, chunk)
            produced += out.size
            for (v in out) output.add(v)
            offset += chunk
        }
        assertEquals(768, offset)
        assertEquals(256, produced)
        assertEquals(30, output[0].toInt())
        assertEquals(30, output[2].toInt())
        assertEquals(60, output[3].toInt())
        assertEquals(60, output[5].toInt())
        // Group i is average of input[3i..3i+2].
        for (i in 0 until 256) {
            val expected = ((input[3 * i] + input[3 * i + 1] + input[3 * i + 2]) / 3)
            assertTrue("i=$i expected=$expected got=${output[i]}", abs(output[i].toInt() - expected) <= 0)
        }
    }

    @Test
    fun integerDownsampleByTwo() {
        val r = StreamingResampler(32000, 16000)
        val input = ShortArray(640) { i -> (i / 2 * 10).coerceAtMost(30000).toShort() }
        val out = r.process(input, input.size)
        assertEquals(320, out.size)
        for (i in 0 until 160) {
            val expected = ((i * 2) / 2 * 10 + ((i * 2 + 1) / 2 * 10)).toInt() / 2
            assertEquals(expected, out[i].toInt())
        }
    }

    @Test
    fun linearResample24kTo16kKeepsConstantLevelAndCount() {
        val r = StreamingResampler(24000, 16000)
        val input = ShortArray(480) { 1000 }
        val out = r.process(input, input.size)
        assertEquals(320, out.size)
        assertTrue(out.all { it.toInt() == 1000 })
        // Second buffer continues at global position 480.0: no duplicate/drop at the boundary.
        val out2 = r.process(ShortArray(480) { 1000 }, 480)
        assertEquals(320, out2.size)
        assertTrue(out2.all { it.toInt() == 1000 })
    }

    @Test
    fun linearInterpolationUsesGlobalFractionalPositionsAcrossBuffers() {
        val r = StreamingResampler(24000, 16000)
        val ramp = ShortArray(960) { it.toShort() }
        val first = r.process(ramp.copyOfRange(0, 480), 480)
        val second = r.process(ramp.copyOfRange(480, 960), 480)
        assertEquals(320, first.size)
        assertEquals(320, second.size)
        for (k in 0 until 320) {
            val expected = (k * 1.5).roundToInt()
            assertEquals("first[$k]", expected, first[k].toInt())
        }
        for (k in 0 until 320) {
            val expected = ((k + 320) * 1.5).roundToInt()
            assertEquals("second[$k]", expected, second[k].toInt())
        }
    }

    @Test
    fun upsample8kTo16kKeepsConstantLevelAndApproximateRate() {
        val r = StreamingResampler(8000, 16000)
        val first = r.process(ShortArray(320) { 500 }, 320)
        val second = r.process(ShortArray(320) { 500 }, 320)
        // ~2x output; first buffer yields 639 outputs (the last needs the next buffer's first sample).
        assertTrue("first=${first.size}", abs(first.size - 640) <= 1)
        assertTrue("total=${first.size + second.size}", abs((first.size + second.size) - 1280) <= 1)
        assertTrue(first.all { it.toInt() == 500 })
        assertTrue(second.all { it.toInt() == 500 })
    }

    @Test
    fun resample44100To16kConstantLevelAndTotalCountOverOneSecond() {
        val r = StreamingResampler(44100, 16000)
        var count = 0
        var nonConstant = 0
        var remaining = 44100
        while (remaining > 0) {
            val n = minOf(882, remaining)
            val out = r.process(ShortArray(n) { 1234 }, n)
            count += out.size
            nonConstant += out.count { it.toInt() != 1234 }
            remaining -= n
        }
        assertTrue("nonConstant=$nonConstant", nonConstant == 0)
        assertTrue("count=$count", abs(count - 16000) <= 2)
    }

    @Test
    fun frameChunkerEmitsFixed640ByteLittleEndianFrames() {
        val frames = ArrayList<ByteArray>()
        val chunker = Pcm16FrameChunker(640) { frames.add(it) }
        // 20 ms at 16 kHz = 320 samples. First sample 0x0102 little-endian = 02 01.
        val samples = ShortArray(320) { i -> (i + 1).toShort() }
        samples[0] = 0x0102
        samples[319] = (-2).toShort()
        chunker.append(samples)
        assertEquals(1, frames.size)
        val f = frames[0]
        assertEquals(640, f.size)
        assertEquals(0x02.toByte(), f[0])
        assertEquals(0x01.toByte(), f[1])
        // Second sample value 2 -> 02 00.
        assertEquals(2.toByte(), f[2])
        assertEquals(0.toByte(), f[3])
        // Last sample -2 -> FE FF.
        assertEquals(0xFE.toByte(), f[638])
        assertEquals(0xFF.toByte(), f[639])

        // No frame is emitted for less than 320 samples; a partial append completes one.
        val second = ShortArray(100) { 7 }
        chunker.append(second)
        assertEquals(1, frames.size)
        chunker.append(ShortArray(220) { 9 })
        assertEquals(2, frames.size)
        assertEquals(640, frames[1].size)
        assertEquals(7.toByte(), frames[1][0])
        // Sample 100 is the first 9 -> little-endian 09 00 at byte offset 200.
        assertEquals(9.toByte(), frames[1][200])
        assertEquals(0.toByte(), frames[1][201])

        // A large append can emit multiple frames with the remainder carried over.
        val before = frames.size
        chunker.append(ShortArray(800) { 1 })
        assertEquals(before + 2, frames.size)
        assertEquals(640, frames[before].size)
        assertEquals(640, frames[before + 1].size)
        // 160 samples remain (320 bytes), so another 160 samples produce one more frame.
        chunker.append(ShortArray(160) { 1 })
        assertEquals(before + 3, frames.size)
    }
}
