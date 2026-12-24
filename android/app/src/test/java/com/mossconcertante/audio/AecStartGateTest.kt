package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * M1 behavioural tests: AEC is verified again AFTER startRecording(); an unverified
 * non-VOICE_COMMUNICATION candidate on an AEC-required route is stopped/released and the
 * next VOICE_COMMUNICATION candidate is tried (when one remains). Fake AudioRecord/Effect
 * handles record the cleanup order; the framework classes themselves are not constructible
 * in a local JVM test.
 */
class AecStartGateTest {

    private class FakeRecord(private val log: MutableList<String>) {
        var stopCalls = 0
        var releaseCalls = 0
        fun stop() {
            stopCalls++
            log += "record.stop"
        }
        fun release() {
            releaseCalls++
            log += "record.release"
        }
    }

    private class FakeEffect(private val log: MutableList<String>) {
        var releaseCalls = 0
        fun release() {
            releaseCalls++
            log += "effect.release"
        }
    }

    private class FakeCleanup(
        private val record: FakeRecord,
        private val effect: FakeEffect,
        private val log: MutableList<String>,
    ) : AecCandidateCleanup {
        override fun stopRecord() = record.stop()
        override fun releaseEffect() = effect.release()
        override fun releaseRecord() = record.release()
    }

    private fun evaluate(
        echoCancellationRequired: Boolean,
        source: Int,
        available: Boolean = true,
        requested: Boolean = true,
        enabledAfterStart: Boolean,
        communicationFallbackRemains: Boolean,
    ): Triple<Boolean, FakeRecord, FakeEffect> {
        val log = ArrayList<String>()
        val record = FakeRecord(log)
        val effect = FakeEffect(log)
        val rejected = AecStartGate.shouldRejectAfterStart(
            echoCancellationRequired = echoCancellationRequired,
            source = source,
            available = available,
            requested = requested,
            enabledAfterStart = enabledAfterStart,
            communicationFallbackRemains = communicationFallbackRemains,
            cleanup = FakeCleanup(record, effect, log),
        )
        // The gate's cleanup order must be stop -> release effect -> release record.
        if (rejected) assertEquals(listOf("record.stop", "effect.release", "record.release"), log)
        return Triple(rejected, record, effect)
    }

    @Test
    fun nonCommunicationCandidateWhoseAecDropsAfterStartIsStoppedReleasedAndRetried() {
        val (rejected, record, effect) = evaluate(
            echoCancellationRequired = true,
            source = CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
            enabledAfterStart = false,
            communicationFallbackRemains = true,
        )
        assertTrue(rejected)
        assertEquals(1, record.stopCalls)
        assertEquals(1, record.releaseCalls)
        assertEquals(1, effect.releaseCalls)
    }

    @Test
    fun micCandidateWhoseAecDropsAfterStartIsAlsoRetriedWhenCommunicationFallbackRemains() {
        val (rejected, record, effect) = evaluate(
            echoCancellationRequired = true,
            source = CallAudioPathPolicy.SOURCE_MIC,
            enabledAfterStart = false,
            communicationFallbackRemains = true,
        )
        assertTrue(rejected)
        assertEquals(1, record.stopCalls)
        assertEquals(1, record.releaseCalls)
        assertEquals(1, effect.releaseCalls)
    }

    @Test
    fun verifiedAfterStartCandidateStaysActiveAndIsNotReleased() {
        val (rejected, record, effect) = evaluate(
            echoCancellationRequired = true,
            source = CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
            enabledAfterStart = true,
            communicationFallbackRemains = true,
        )
        assertFalse(rejected)
        assertEquals(0, record.stopCalls)
        assertEquals(0, record.releaseCalls)
        assertEquals(0, effect.releaseCalls)
    }

    @Test
    fun voiceCommunicationCandidateIsKeptEvenWhenExplicitEffectIsUnverified() {
        // VOICE_COMMUNICATION uses the platform AEC path, so a dropped explicit effect does
        // not reject it (and there is no later communication candidate anyway).
        val (rejected, record, effect) = evaluate(
            echoCancellationRequired = true,
            source = CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION,
            enabledAfterStart = false,
            communicationFallbackRemains = false,
        )
        assertFalse(rejected)
        assertEquals(0, record.stopCalls)
        assertEquals(0, record.releaseCalls)
        assertEquals(0, effect.releaseCalls)
    }

    @Test
    fun lastCandidateStaysActiveWhenNoCommunicationFallbackRemains() {
        // A working microphone without verified AEC is better than no capture at all; the
        // diagnostics record aecEnabled=false for this active source.
        val (rejected, record, effect) = evaluate(
            echoCancellationRequired = true,
            source = CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
            enabledAfterStart = false,
            communicationFallbackRemains = false,
        )
        assertFalse(rejected)
        assertEquals(0, record.stopCalls)
        assertEquals(0, record.releaseCalls)
        assertEquals(0, effect.releaseCalls)
    }

    @Test
    fun routeWithoutAecRequirementKeepsAsrFriendlySourceEvenIfEffectDropped() {
        val (rejected, record, effect) = evaluate(
            echoCancellationRequired = false,
            source = CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
            enabledAfterStart = false,
            communicationFallbackRemains = true,
        )
        assertFalse(rejected)
        assertEquals(0, record.stopCalls)
        assertEquals(0, record.releaseCalls)
        assertEquals(0, effect.releaseCalls)
    }

    @Test
    fun unavailableEffectCountsAsUnverifiedAfterStart() {
        val (rejected, record, effect) = evaluate(
            echoCancellationRequired = true,
            source = CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
            available = false,
            requested = false,
            enabledAfterStart = false,
            communicationFallbackRemains = true,
        )
        assertTrue(rejected)
        assertEquals(1, record.stopCalls)
        assertEquals(1, record.releaseCalls)
        assertEquals(1, effect.releaseCalls)
    }

    @Test
    fun cleanupContinuesReleasingTheRecordWhenStopThrows() {
        val log = ArrayList<String>()
        val rejected = AecStartGate.shouldRejectAfterStart(
            echoCancellationRequired = true,
            source = CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
            available = true,
            requested = true,
            enabledAfterStart = false,
            communicationFallbackRemains = true,
            cleanup = object : AecCandidateCleanup {
                override fun stopRecord() {
                    log += "stop"
                    throw IllegalStateException("already stopped")
                }
                override fun releaseEffect() {
                    log += "effect"
                }
                override fun releaseRecord() {
                    log += "record"
                }
            },
        )
        assertTrue(rejected)
        assertEquals(listOf("stop", "effect", "record"), log)
    }

    @Test
    fun captureRechecksAecAfterStartRecordingBeforeAcceptingTheCandidate() {
        var dir: File? = File("").absoluteFile
        var source: String? = null
        while (dir != null) {
            val candidate = File(dir, "src/main/java/com/mossconcertante/audio/AudioCapture.kt")
            if (candidate.isFile) {
                source = candidate.readText()
                break
            }
            dir = dir.parentFile
        }
        val capture = source ?: throw AssertionError("cannot locate AudioCapture.kt")
        val tryCreate = capture.substring(
            capture.indexOf("private fun tryStartConfig("),
            capture.indexOf("private fun releaseQuietly("),
        )
        val startIdx = tryCreate.indexOf("rec.startRecording()")
        val afterIdx = tryCreate.indexOf("val enabledAfterStart = readAecEnabled(effect)")
        val gateIdx = tryCreate.indexOf("AecStartGate.shouldRejectAfterStart(")
        val listenerIdx = tryCreate.indexOf("val listener = installRoutingListener(rec)")
        assertTrue("AEC must be re-read after startRecording()", afterIdx in startIdx until listenerIdx)
        assertTrue("post-start rejection gate must run before accepting the candidate", gateIdx in afterIdx until listenerIdx)
        assertTrue(tryCreate.contains("communicationFallbackRemains = CaptureConfigPlanner.hasCommunicationSourceAfter(configs, configIndex)"))
        assertTrue(tryCreate.contains("cleanup = object : AecCandidateCleanup"))
        assertTrue(tryCreate.contains("rec.stop()"))
        assertTrue(tryCreate.contains("return null"))
    }
}
