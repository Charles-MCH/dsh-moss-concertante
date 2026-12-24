package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Pure-JVM tests for the SCO bandwidth heuristic: a genuine 16 kHz signal with energy above
 * 4 kHz looks wideband, a band-limited (<3.4 kHz) signal like an 8 kHz narrowband SCO link
 * resampled to 16 kHz looks narrowband, silence / too little speech stays UNKNOWN.
 */
class ScoBandwidthProbeTest {
    private val sampleRate = 16000
    private val window = 4096

    private fun tone(freqHz: Double, amplitude: Double, samples: Int, offset: Int = 0): ShortArray =
        ShortArray(samples) { i ->
            (amplitude * sin(2.0 * PI * freqHz * (i + offset) / sampleRate)).toInt().coerceIn(-32768, 32767).toShort()
        }

    private fun mix(vararg signals: ShortArray): ShortArray {
        val out = ShortArray(signals[0].size)
        for (i in out.indices) {
            var v = 0
            for (s in signals) v += s[i].toInt()
            out[i] = v.coerceIn(-32768, 32767).toShort()
        }
        return out
    }

    private fun feedWindows(probe: ScoBandwidthProbe, signal: ShortArray, windows: Int): ScoBandwidthProbe.Verdict {
        var verdict = probe.verdict()
        repeat(windows) { verdict = probe.feed(signal, signal.size) }
        return verdict
    }

    private fun narrowbandSpeechLike(windowN: Int = window): ShortArray =
        mix(
            tone(500.0, 3000.0, windowN),
            tone(900.0, 2600.0, windowN),
            tone(1800.0, 2200.0, windowN),
            tone(3100.0, 1200.0, windowN),
        )

    @Test
    fun narrowbandBandLimitedSpeechLooksNarrowbandAfterEnoughWindows() {
        val probe = ScoBandwidthProbe()
        val signal = narrowbandSpeechLike()
        // Fewer than MIN_SPEECH_WINDOWS windows: no verdict yet.
        assertEquals(ScoBandwidthProbe.Verdict.UNKNOWN, feedWindows(probe, signal, ScoBandwidthProbe.MIN_SPEECH_WINDOWS - 1))
        assertEquals(ScoBandwidthProbe.Verdict.UNKNOWN, probe.verdict())
        val verdict = feedWindows(probe, signal, 2)
        assertEquals(ScoBandwidthProbe.Verdict.NARROWBAND, verdict)
        assertEquals(ScoBandwidthProbe.Verdict.NARROWBAND.wire, probe.verdict().wire)
        assertEquals(0, probe.verdict().wire)
        assertTrue("high band should be far below low band: ${probe.peakHighLowDb}", probe.peakHighLowDb <= ScoBandwidthProbe.NARROWBAND_MAX_DB)
    }

    @Test
    fun widebandSpeechWithHighBandEnergyLooksWideband() {
        val probe = ScoBandwidthProbe()
        val signal = mix(
            narrowbandSpeechLike(),
            tone(5200.0, 1500.0, window),
            tone(6800.0, 900.0, window),
        )
        val verdict = feedWindows(probe, signal, ScoBandwidthProbe.MIN_SPEECH_WINDOWS + 1)
        assertEquals(ScoBandwidthProbe.Verdict.WIDEBAND, verdict)
        assertEquals(1, probe.verdict().wire)
        assertTrue("high band must be visible: ${probe.peakHighLowDb}", probe.peakHighLowDb >= ScoBandwidthProbe.WIDEBAND_MIN_DB)
    }

    @Test
    fun weakHighBandStaysUnknownInsteadOfGuessingNarrowband() {
        // High-band energy around -50 dB relative to the low band is above the narrowband
        // ceiling (-58) but below the wideband floor (-42): the honest answer is UNKNOWN.
        val probe = ScoBandwidthProbe()
        val low = narrowbandSpeechLike()
        var lowPower = 0.0
        for (s in low) lowPower += s.toDouble() * s.toDouble()
        // Power ratio target: 10^(-50/10) = 1e-5. For a sine of amplitude A over N samples the
        // sum of squares is N*A^2/2, so A = sqrt(2 * 1e-5 * lowPower / N).
        val highAmplitude = sqrt(2.0 * 1e-5 * lowPower / low.size)
        val signal = mix(low, tone(5400.0, highAmplitude, window))
        val verdict = feedWindows(probe, signal, ScoBandwidthProbe.MIN_SPEECH_WINDOWS + 4)
        assertEquals(ScoBandwidthProbe.Verdict.UNKNOWN, verdict)
        assertTrue(probe.peakHighLowDb in ScoBandwidthProbe.NARROWBAND_MAX_DB..ScoBandwidthProbe.WIDEBAND_MIN_DB)
        assertTrue(lowPower > 0)
    }

    @Test
    fun silenceNeverProducesAVerdict() {
        val probe = ScoBandwidthProbe()
        val silence = ShortArray(window)
        repeat(ScoBandwidthProbe.MIN_SPEECH_WINDOWS + 5) {
            assertEquals(ScoBandwidthProbe.Verdict.UNKNOWN, probe.feed(silence, silence.size))
        }
        assertEquals(0, probe.speechWindowCount)
    }

    @Test
    fun silenceWindowsBetweenSpeechDoNotCountTowardsTheMinimum() {
        val probe = ScoBandwidthProbe()
        val speech = narrowbandSpeechLike()
        val silence = ShortArray(window)
        repeat(3) {
            probe.feed(speech, speech.size)
            probe.feed(silence, silence.size)
        }
        assertEquals(3, probe.speechWindowCount)
        assertEquals(ScoBandwidthProbe.Verdict.UNKNOWN, probe.verdict())
        repeat(3) { probe.feed(speech, speech.size) }
        assertEquals(6, probe.speechWindowCount)
        assertEquals(ScoBandwidthProbe.Verdict.NARROWBAND, probe.verdict())
    }

    @Test
    fun feedingChunksOfAnySizeProducesTheSameVerdict() {
        val whole = narrowbandSpeechLike()
        val probe = ScoBandwidthProbe()
        var verdict = ScoBandwidthProbe.Verdict.UNKNOWN
        repeat(ScoBandwidthProbe.MIN_SPEECH_WINDOWS + 1) {
            var offset = 0
            while (offset < whole.size) {
                val n = minOf(320, whole.size - offset)
                val chunk = whole.copyOfRange(offset, offset + n)
                verdict = probe.feed(chunk, chunk.size)
                offset += n
            }
        }
        assertEquals(ScoBandwidthProbe.Verdict.NARROWBAND, verdict)
    }

    @Test
    fun resetClearsTheAccumulatedEvidence() {
        val probe = ScoBandwidthProbe()
        val narrow = narrowbandSpeechLike()
        repeat(ScoBandwidthProbe.MIN_SPEECH_WINDOWS + 1) { probe.feed(narrow, narrow.size) }
        assertEquals(ScoBandwidthProbe.Verdict.NARROWBAND, probe.verdict())
        probe.reset()
        assertEquals(ScoBandwidthProbe.Verdict.UNKNOWN, probe.verdict())
        assertEquals(0, probe.speechWindowCount)
        val wide = mix(narrow, tone(6000.0, 2000.0, window))
        repeat(ScoBandwidthProbe.MIN_SPEECH_WINDOWS + 1) { probe.feed(wide, wide.size) }
        assertEquals(ScoBandwidthProbe.Verdict.WIDEBAND, probe.verdict())
    }

    @Test
    fun quietInputBelowTheSpeechThresholdIsIgnored() {
        val probe = ScoBandwidthProbe()
        val quiet = ShortArray(window) { i -> (40.0 * sin(2.0 * PI * 1000.0 * i / sampleRate)).toInt().toShort() }
        repeat(ScoBandwidthProbe.MIN_SPEECH_WINDOWS + 2) { probe.feed(quiet, quiet.size) }
        assertEquals(0, probe.speechWindowCount)
        assertEquals(ScoBandwidthProbe.Verdict.UNKNOWN, probe.verdict())
    }
}
