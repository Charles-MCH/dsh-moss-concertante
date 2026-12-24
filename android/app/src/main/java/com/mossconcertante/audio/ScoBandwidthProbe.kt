package com.mossconcertante.audio

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.log10
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Estimates whether the Bluetooth SCO microphone link is narrowband or wideband from the
 * captured 16 kHz PCM.
 *
 * Why: `AudioRecord.sampleRate` only returns the rate the CLIENT requested (16 kHz here).
 * `AudioManager.getProperty(PROPERTY_OUTPUT_SAMPLE_RATE)` is the device's primary output rate
 * (typically 48 kHz), not the SCO link rate. On Android 11 the legacy SCO path
 * (`startBluetoothSco`) can negotiate either CVSD (8 kHz narrowband) or mSBC (16 kHz
 * wideband, HFP 1.6); the framework resamples an 8 kHz HAL stream to the requested 16 kHz, so
 * a created record still reports 16000. The only app-visible evidence of the real bandwidth
 * is the spectrum of the captured signal:
 *  - genuine 16 kHz wideband speech carries energy in 4–7.8 kHz (sibilants, fricatives);
 *  - an 8 kHz narrowband signal upsampled to 16 kHz has essentially no energy above 4 kHz.
 *
 * This is a heuristic diagnostic only (never used for protocol decisions). It needs at least
 * [MIN_SPEECH_WINDOWS] non-silent 256 ms windows (~1.5 s of speech) before reporting a
 * verdict. A high-band-to-low-band ratio between the thresholds stays UNKNOWN rather than
 * guessing.
 *
 * Pure Kotlin, no android.* imports; unit-tested with synthetic tones. Real SCO codecs are
 * verified on a device (see the acceptance checklist).
 */
class ScoBandwidthProbe(
    private val sampleRate: Int = 16000,
    private val windowSamples: Int = 4096,
    private val minSpeechRms: Double = 120.0,
) {
    enum class Verdict(val wire: Int) {
        UNKNOWN(-1),
        NARROWBAND(0),
        WIDEBAND(1),
    }

    private val samples = ShortArray(windowSamples)
    private val re = DoubleArray(windowSamples)
    private val im = DoubleArray(windowSamples)
    private val hann = DoubleArray(windowSamples) { i ->
        // Periodic Hann window keeps spectral leakage from the low band out of the high band.
        0.5 - 0.5 * cos(2.0 * PI * i / windowSamples)
    }
    private var filled = 0
    private var speechWindows = 0
    private var maxHighLowDb = Double.NEGATIVE_INFINITY
    private var verdict = Verdict.UNKNOWN

    /** Number of non-silent analysis windows accumulated so far. */
    val speechWindowCount: Int get() = speechWindows

    /** Highest high-band/low-band energy ratio seen in a speech window, in dB. */
    val peakHighLowDb: Double get() = maxHighLowDb

    fun verdict(): Verdict = verdict

    fun reset() {
        filled = 0
        speechWindows = 0
        maxHighLowDb = Double.NEGATIVE_INFINITY
        verdict = Verdict.UNKNOWN
    }

    /**
     * Feeds captured mono PCM16 samples at [sampleRate] (the caller passes 16 kHz frames).
     * Returns the current verdict; analysis runs once every [windowSamples] samples.
     */
    fun feed(input: ShortArray, count: Int): Verdict {
        var index = 0
        val n = minOf(count, input.size)
        while (index < n) {
            val take = minOf(n - index, windowSamples - filled)
            System.arraycopy(input, index, samples, filled, take)
            filled += take
            index += take
            if (filled == windowSamples) {
                analyzeWindow()
                filled = 0
            }
        }
        return verdict
    }

    private fun analyzeWindow() {
        var sum = 0.0
        for (i in 0 until windowSamples) {
            val v = samples[i].toDouble()
            sum += v * v
        }
        val rms = sqrt(sum / windowSamples)
        if (rms < minSpeechRms) return // silence / noise floor: no evidence either way

        for (i in 0 until windowSamples) {
            re[i] = samples[i].toDouble() * hann[i]
            im[i] = 0.0
        }
        fft(re, im)

        val nyquist = sampleRate / 2.0
        val lowLo = binOf(300.0)
        val lowHi = binOf(3400.0)
        val highLo = binOf(4000.0)
        val highHi = binOf(minOf(7800.0, nyquist - 100.0))
        if (lowHi <= lowLo || highHi <= highLo) return

        var lowEnergy = 0.0
        for (b in lowLo..lowHi) lowEnergy += re[b] * re[b] + im[b] * im[b]
        var highEnergy = 0.0
        for (b in highLo..highHi) highEnergy += re[b] * re[b] + im[b] * im[b]
        if (lowEnergy <= 0.0) return

        val ratioDb = 10.0 * log10((highEnergy / lowEnergy).coerceAtLeast(1e-18))
        speechWindows++
        if (ratioDb > maxHighLowDb) maxHighLowDb = ratioDb
        if (speechWindows < MIN_SPEECH_WINDOWS) {
            verdict = Verdict.UNKNOWN
            return
        }
        verdict = when {
            maxHighLowDb >= WIDEBAND_MIN_DB -> Verdict.WIDEBAND
            maxHighLowDb <= NARROWBAND_MAX_DB -> Verdict.NARROWBAND
            else -> Verdict.UNKNOWN
        }
    }

    private fun binOf(freqHz: Double): Int =
        (freqHz * windowSamples / sampleRate).toInt().coerceIn(0, windowSamples / 2 - 1)

    private fun fft(real: DoubleArray, imag: DoubleArray) {
        val n = real.size
        var j = 0
        for (i in 1 until n) {
            var bit = n shr 1
            while (j and bit != 0) {
                j = j xor bit
                bit = bit shr 1
            }
            j = j xor bit
            if (i < j) {
                val tr = real[i]
                real[i] = real[j]
                real[j] = tr
                val ti = imag[i]
                imag[i] = imag[j]
                imag[j] = ti
            }
        }
        var len = 2
        while (len <= n) {
            val angle = -2.0 * PI / len
            val wRe = cos(angle)
            val wIm = sin(angle)
            var start = 0
            val half = len shr 1
            while (start < n) {
                var curRe = 1.0
                var curIm = 0.0
                for (k in 0 until half) {
                    val a = start + k
                    val b = a + half
                    val vRe = real[b] * curRe - imag[b] * curIm
                    val vIm = real[b] * curIm + imag[b] * curRe
                    val uRe = real[a]
                    val uIm = imag[a]
                    real[a] = uRe + vRe
                    imag[a] = uIm + vIm
                    real[b] = uRe - vRe
                    imag[b] = uIm - vIm
                    val nextRe = curRe * wRe - curIm * wIm
                    curIm = curRe * wIm + curIm * wRe
                    curRe = nextRe
                }
                start += len
            }
            len = len shl 1
        }
    }

    companion object {
        /** 6 × 256 ms ≈ 1.5 s of non-silent speech before a verdict is published. */
        const val MIN_SPEECH_WINDOWS = 6

        /** Peak high-band/low-band ratio at or above this is wideband evidence. */
        const val WIDEBAND_MIN_DB = -42.0

        /** Peak high-band/low-band ratio at or below this is narrowband evidence. */
        const val NARROWBAND_MAX_DB = -58.0
    }
}
