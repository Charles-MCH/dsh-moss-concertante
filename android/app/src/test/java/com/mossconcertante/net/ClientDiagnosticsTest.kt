package com.mossconcertante.net

import com.mossconcertante.audio.CaptureDiagnostics
import com.mossconcertante.audio.CaptureRebuildRecord
import com.mossconcertante.protocol.ClientDiagnosticsReport
import com.mossconcertante.protocol.Wire
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * H7: contract tests for the Android -> Host `client-diagnostics` report: field mapping,
 * exact wire key set, 2 s periodic cadence, final frame and "counts only" guarantee.
 */
class ClientDiagnosticsTest {

    private class FakeClock(var now: Long = 10_000L)

    private fun stats(): UplinkStats = UplinkStats(
        capturedFrames = 500L,
        sentOk = 470L,
        sentBytesTotal = 470L * 640L,
        dropNotReady = 3L,
        dropMuted = 12L,
        dropNoSocket = 1L,
        dropBackpressure = 2L,
        dropEncodeError = 4L,
        dropSendFalse = 5L,
        dropQueueOverflow = 6L,
        maxQueueBytes = 23_040L,
        queueAtDrop = 22_400L,
        prerollFlushedFrames = 45L,
        prerollDroppedFrames = 3L,
        droppedOverflowMs = 120L,
        droppedBackpressureMs = 40L,
        droppedNotReadyMs = 60L,
        notReadyTotalMs = 1_300L,
        maxNotReadyMs = 1_050L,
        reconnectCount = 2L,
        connectionCount = 3L,
        lastSeq = 110L,
        allocatedSeq = 112L,
        seqGapCount = 7L,
        seqSkippedTotal = 9L,
        queueFrames = 2,
        queueBytes = 1_280L,
        queueMs = 40L,
        replayFrames = 1,
        replayBytes = 640L,
        prerollFrames = 4,
        prerollBytes = 2_560L,
    )

    private fun capture(): CaptureDiagnostics = CaptureDiagnostics(
        phase = "LIVE",
        active = true,
        overrunCount = -1L,
        overrunSuspected = 2L,
        readCalls = 900L,
        readZero = 3L,
        readErrorsDeadObject = 1L,
        readErrorsInvalidOperation = 2L,
        readErrorsBadValue = 3L,
        readErrorsOther = 4L,
        readDtMaxMs = 180L,
        readDtOver40 = 5L,
        readDtOver60 = 4L,
        readDtOver100 = 2L,
        readDtOver150 = 1L,
        frameIntervalMaxMs = 220L,
        startToFirstFrameMs = 42L,
        framesProduced = 510L,
        samplesProduced = 163_200L,
        chunkerTailFlushedBytes = 320L,
        chunkerDiscardedBytes = 0L,
        actualRate = 16_000,
        source = 7,
        aecAvailable = true,
        aecRequested = true,
        aecEnabled = true,
        aecSessionId = 1234,
        audioMode = 3,
        playbackUsage = 2,
        playbackContentType = 1,
        outputSampleRate = 48_000,
        scoBandwidth = 0,
        routedDeviceType = 7,
        routedDeviceId = 9,
        rebuildCount = 2,
        cumulativeGapMs = 150L,
        retryCount = 1,
        bufferedNewDroppedFrames = 11L,
        duplicateDroppedFrames = 12L,
        duplicateDroppedMs = 240L,
        newCandidateTimeouts = 13L,
        unusableCandidateFrames = 14L,
        mutedWhileCapturing = true,
        mutedReadBuffers = 21L,
        mutedSamplesDiscarded = 13_440L,
        mutedCapturingMs = 840L,
        micNotice = "bt-sco-route-failed",
        routeFailReason = "sco-timeout-1-of-3",
        lastRouteFailure = "sco-timeout-1-of-3",
        lastRouteFailureAt = 1_766_300_000_000L,
        rebuilds = listOf(
            CaptureRebuildRecord(
                t = 1_000L, reason = "route:bt", prevDevice = "内置", nextDevice = "蓝牙", prevRoute = "a",
                nextRoute = "b", stopOldDurationMs = 5L, startNewDurationMs = 10L, timeToFirstFrameMs = 30L,
                gapMs = 80L,
            ),
            CaptureRebuildRecord(
                t = 2_000L, reason = "retry:read-error", prevDevice = "蓝牙", nextDevice = "蓝牙", prevRoute = "b",
                nextRoute = "b", stopOldDurationMs = 5L, startNewDurationMs = 10L, timeToFirstFrameMs = 70L,
                gapMs = 120L,
            ),
        ),
    )

    @Test
    fun reportMapsEveryRequiredCounterIntoTheFrozenContractShape() {
        val report = ClientDiagnosticsMapper.report(
            uplink = stats(),
            capture = capture(),
            final = false,
            nowMs = 12_500L,
            sessionStartedAtMs = 10_000L,
            prerollCapacityMs = 3_000,
        )
        assertEquals(false, report.final)
        assertEquals(12_500L, report.atMs)
        assertEquals(2_500L, report.uptimeMs)

        // Uplink mapping
        val u = report.uplink
        assertEquals(500L, u.capturedFrames)
        assertEquals(470L, u.sentOk)
        assertEquals(470L * 640L, u.sentBytes)
        assertEquals(2L, u.queueFrames)
        assertEquals(40L, u.queueMs)
        assertEquals(23_040L, u.maxQueueBytes)
        assertEquals(22_400L, u.queueAtDrop)
        assertEquals(3L, u.dropNotReady)
        assertEquals(12L, u.dropMuted)
        assertEquals(1L, u.dropNoSocket)
        assertEquals(2L, u.dropBackpressure)
        assertEquals(4L, u.dropEncodeError)
        assertEquals(5L, u.dropSendFalse)
        assertEquals(6L, u.dropQueueOverflow)
        assertEquals(120L, u.droppedOverflowMs)
        assertEquals(40L, u.droppedBackpressureMs)
        assertEquals(60L, u.droppedNotReadyMs)
        assertEquals(4L, u.prerollFrames)
        assertEquals(2_560L, u.prerollBytes)
        assertEquals(45L, u.prerollFlushedFrames)
        assertEquals(3L, u.prerollDroppedFrames)
        assertEquals(3_000L, u.prerollCapacityMs)
        assertEquals(7L, u.seqGapCount)
        assertEquals(9L, u.seqSkippedTotal)
        assertEquals(110L, u.lastSeq)
        assertEquals(112L, u.allocatedSeq)
        assertEquals(2L, u.reconnectCount)
        assertEquals(3L, u.connectionCount)
        assertEquals(1_300L, u.notReadyTotalMs)
        assertEquals(1_050L, u.maxNotReadyMs)

        // Capture mapping: overrun evidence + readDt buckets + framesProduced + rebuild gaps
        val c = report.capture
        assertEquals("LIVE", c.phase)
        assertTrue(c.active)
        assertEquals(510L, c.framesProduced)
        assertEquals(163_200L, c.samplesProduced)
        assertEquals(16_000L, c.actualRate)
        assertEquals(-1L, c.overrunCount)
        assertEquals(2L, c.overrunSuspected)
        assertEquals(900L, c.readCalls)
        assertEquals(3L, c.readZero)
        assertEquals(1L, c.readErrorsDeadObject)
        assertEquals(2L, c.readErrorsInvalidOperation)
        assertEquals(3L, c.readErrorsBadValue)
        assertEquals(4L, c.readErrorsOther)
        assertEquals(180L, c.readDtMaxMs)
        assertEquals(5L, c.readDtOver40)
        assertEquals(4L, c.readDtOver60)
        assertEquals(2L, c.readDtOver100)
        assertEquals(1L, c.readDtOver150)
        assertEquals(220L, c.frameIntervalMaxMs)
        assertEquals(42L, c.startToFirstFrameMs)
        // Audio-path evidence added for AEC / SCO investigation.
        assertEquals(7L, c.source)
        assertEquals(7L, c.routedDeviceType)
        assertEquals(9L, c.routedDeviceId)
        assertEquals(3L, c.audioMode)
        assertEquals(1L, c.aecAvailable)
        assertEquals(1L, c.aecRequested)
        assertEquals(1L, c.aecEnabled)
        assertEquals(1234L, c.aecSessionId)
        assertEquals(2L, c.playbackUsage)
        assertEquals(1L, c.playbackContentType)
        assertEquals(48_000L, c.outputSampleRate)
        assertEquals(0L, c.scoBandwidth)
        assertTrue(c.lastRebuildReason.startsWith("retry "))
        assertTrue(c.lastRebuildReason.all { it.code in 0x20..0x7E })
        assertEquals(2L, c.rebuildCount)
        assertEquals(1L, c.retryCount)
        assertEquals("last rebuild gapMs", 120L, c.lastRebuildGapMs)
        assertEquals("no overlap on the last rebuild", 0L, c.lastRebuildOverlapMs)
        assertEquals(150L, c.cumulativeGapMs)
        assertEquals(320L, c.chunkerTailFlushedBytes)
        assertEquals(0L, c.chunkerDiscardedBytes)
        assertEquals(11L, c.bufferedNewDroppedFrames)
        assertEquals(12L, c.duplicateDroppedFrames)
        assertEquals(240L, c.duplicateDroppedMs)
        assertEquals(13L, c.newCandidateTimeouts)
        assertEquals(14L, c.unusableCandidateFrames)
        // fix-mute-ux: capture-while-muted evidence is mapped into the wire report.
        assertEquals(true, c.mutedWhileCapturing)
        assertEquals(21L, c.mutedReadBuffers)
        assertEquals(13_440L, c.mutedSamplesDiscarded)
        assertEquals(840L, c.mutedCapturingMs)
        // New-call Bluetooth first-route evidence: sanitized ASCII notice + failure reason.
        assertEquals("bt-sco-route-failed", c.micNotice)
        assertEquals("sco-timeout-1-of-3", c.routeFailReason)
        assertTrue(c.micNotice.all { it.code in 0x20..0x7E })
        assertTrue(c.routeFailReason.all { it.code in 0x20..0x7E })
        // A: per-call failure history (token + wall-clock epoch ms) is mapped independently.
        assertEquals("sco-timeout-1-of-3", c.lastRouteFailure)
        assertEquals(1_766_300_000_000L, c.lastRouteFailureAt)
        assertTrue(c.lastRouteFailure.all { it.code in 0x20..0x7E })

        // Wire JSON shape: type/schema/v/final/at/uptimeMs/uplink/capture with exact key sets.
        val json = JSONObject(report.encode())
        assertEquals("client-diagnostics", json.getString("type"))
        assertEquals(ClientDiagnosticsReport.SCHEMA, json.getString("schema"))
        assertEquals(1, json.getInt("v"))
        assertFalse(json.getBoolean("final"))
        assertEquals(12_500L, json.getLong("at"))
        assertEquals(2_500L, json.getLong("uptimeMs"))
        assertEquals(
            setOf(
                "capturedFrames", "sentOk", "sentBytes", "queueFrames", "queueMs", "maxQueueBytes", "queueAtDrop",
                "dropNotReady", "dropMuted", "dropNoSocket", "dropBackpressure", "dropEncodeError", "dropSendFalse",
                "dropQueueOverflow", "droppedOverflowMs", "droppedBackpressureMs", "droppedNotReadyMs",
                "prerollFrames", "prerollBytes", "prerollFlushedFrames", "prerollDroppedFrames", "prerollCapacityMs",
                "seqGapCount", "seqSkippedTotal", "lastSeq", "allocatedSeq", "reconnectCount", "connectionCount",
                "notReadyTotalMs", "maxNotReadyMs",
            ),
            json.getJSONObject("uplink").keySet(),
        )
        assertEquals(
            setOf(
                "phase", "active", "framesProduced", "samplesProduced", "actualRate", "overrunCount", "overrunSuspected",
                "readCalls", "readZero", "readErrorsDeadObject", "readErrorsInvalidOperation", "readErrorsBadValue",
                "readErrorsOther", "readDtMaxMs", "readDtOver40", "readDtOver60", "readDtOver100", "readDtOver150",
                "frameIntervalMaxMs", "startToFirstFrameMs", "rebuildCount", "retryCount", "lastRebuildGapMs",
                "lastRebuildOverlapMs", "cumulativeGapMs", "chunkerTailFlushedBytes", "chunkerDiscardedBytes",
                "bufferedNewDroppedFrames", "duplicateDroppedFrames", "duplicateDroppedMs",
                "newCandidateTimeouts", "unusableCandidateFrames",
                "mutedWhileCapturing", "mutedReadBuffers", "mutedSamplesDiscarded", "mutedCapturingMs",
                "source", "routedDeviceType", "routedDeviceId", "audioMode", "aecAvailable", "aecRequested",
                "aecEnabled", "aecSessionId", "playbackUsage", "playbackContentType", "outputSampleRate",
                "playbackTrackGainPermille", "playbackPcmGainPermille", "playbackGainCapPermille",
                "playbackVoiceCallVolume", "playbackVoiceCallVolumeMax", "playbackMusicVolume",
                "playbackMusicVolumeMax", "playbackScoVolume", "playbackScoVolumeMax",
                "playbackPcmPeakLast", "playbackPcmRmsLast", "playbackPcmClipPermilleLast",
                "playbackPcmPeakMax", "playbackPcmClipPermilleMax", "playbackUsageSwitches",
                "playbackExpectedUsage", "playbackHeadsetExpectedUsage", "playbackUsageBuiltMask",
                "playbackHeadsetExperiment", "playbackHeadsetExperimentStatus",
                "playbackUsageOutputMismatchCount", "playbackUsageOutputMismatchUsage",
                "playbackUsageOutputMismatchOutputType",
                "scoBandwidth", "lastRebuildReason", "micNotice", "routeFailReason",
                "lastRouteFailure", "lastRouteFailureAt",
                "sdkInt", "appVersion", "speakerphoneOn", "commDeviceType", "isBluetoothScoOn",
                "outputRoutedDeviceType", "outputRoutedDeviceId", "outputRoutedRetained",
                "audioModeRetained", "btCandidateAtAttach", "attachBranch",
                "playbackGateWaitedMs", "playbackGateReason", "playbackGateTimedOut",
                "scoLastState", "scoLastStateAt", "scoConnectingAt", "scoConnectedAt",
                "scoDisconnectedAt", "scoErrorAt", "scoConnectingCount", "scoConnectedCount",
                "scoDisconnectedCount", "scoErrorCount", "routeEvCount",
                "routeEv0", "routeEv1", "routeEv2", "routeEv3", "routeEv4", "routeEv5", "routeEv6",
                "routeEv7", "routeEv8", "routeEv9", "routeEv10", "routeEv11", "routeEv12", "routeEv13",
                "routeEv14", "routeEv15",
            ),
            json.getJSONObject("capture").keySet(),
        )
        val captureJson = json.getJSONObject("capture")
        assertEquals("sco-timeout-1-of-3", captureJson.getString("lastRouteFailure"))
        assertEquals(1_766_300_000_000L, captureJson.getLong("lastRouteFailureAt"))
        assertEquals(setOf("type", "schema", "v", "final", "at", "uptimeMs", "uplink", "capture"), json.keySet())

        // Counts only: no PCM/base64 audio, no transcript or token fields.
        val text = report.encode()
        for (forbidden in listOf("\"data\"", "\"pcm\"", "\"token\"", "\"text\"", "\"transcript\"", "内置", "蓝牙")) {
            assertFalse("wire report must never contain $forbidden", text.contains(forbidden))
        }
        // Wire.encodeClientDiagnostics delegates to the same encoder.
        assertEquals(report.encode(), Wire.encodeClientDiagnostics(report))
    }

    private fun captureWithLastGap(gapMs: Long): CaptureDiagnostics = CaptureDiagnostics(
        phase = "LIVE",
        rebuildCount = 1,
        rebuilds = listOf(
            CaptureRebuildRecord(
                t = 1_000L, reason = "route:bt", prevDevice = "内置", nextDevice = "蓝牙", prevRoute = "a",
                nextRoute = "b", stopOldDurationMs = 5L, startNewDurationMs = 10L, timeToFirstFrameMs = 20L,
                gapMs = gapMs,
            ),
        ),
    )

    @Test
    fun realNegativeOverlapGapIsMappedToNoGapPlusSeparateOverlapFieldSoTheFrameIsNeverRejected() {
        // N1 High: normal make-before-break switches produce raw gapMs = -25 (new started 25 ms
        // before the old tail ended). The old mapper sent -25 in lastRebuildGapMs; the gateway
        // only allowed -1 and silently dropped the WHOLE diagnostics frame after one switch.
        val raw = captureWithLastGap(-25L)
        assertEquals("internal raw overlap is preserved for diagnostics", -25L, raw.rebuilds.single().gapMs)
        val mapped = ClientDiagnosticsMapper.capture(raw)
        assertEquals("non-positive raw gap must be normalized to -1 (no hole)", -1L, mapped.lastRebuildGapMs)
        assertEquals("overlap is reported separately as a non-negative duration", 25L, mapped.lastRebuildOverlapMs)
        val json = JSONObject(ClientDiagnosticsReport(final = true, capture = mapped).encode())
        val capture = json.getJSONObject("capture")
        assertEquals(-1L, capture.getLong("lastRebuildGapMs"))
        assertEquals(25L, capture.getLong("lastRebuildOverlapMs"))
        assertTrue("key lives inside capture, not uplink: ${json.keys().asSequence().toList()}",
            json.getJSONObject("capture").has("lastRebuildOverlapMs") && !json.getJSONObject("uplink").has("lastRebuildOverlapMs"))

        // Gateway-style validation (the Host's relaxed whitelist for old clients is the backstop):
        // the mapped values must already satisfy the strict pre-fix bounds (-1 <= gap, overlap >= 0).
        val gap = capture.getLong("lastRebuildGapMs")
        val overlap = capture.getLong("lastRebuildOverlapMs")
        assertTrue("gap $gap must be -1 or a real positive hole", gap == -1L || gap > 0L)
        assertTrue("overlap $overlap must be a non-negative integer", overlap >= 0L)
        assertTrue("mapped frame is valid for the strict gateway whitelist", gap >= -1L && gap <= 60_000L && overlap in 0L..60_000L)

        // Other raw gap shapes.
        val unknown = ClientDiagnosticsMapper.capture(captureWithLastGap(-1L))
        assertEquals(-1L, unknown.lastRebuildGapMs)
        assertEquals("legacy -1 sentinel is unknown, not a 1 ms overlap", 0L, unknown.lastRebuildOverlapMs)

        val zero = ClientDiagnosticsMapper.capture(captureWithLastGap(0L))
        assertEquals(-1L, zero.lastRebuildGapMs)
        assertEquals(0L, zero.lastRebuildOverlapMs)

        val realHole = ClientDiagnosticsMapper.capture(captureWithLastGap(250L))
        assertEquals(250L, realHole.lastRebuildGapMs)
        assertEquals(0L, realHole.lastRebuildOverlapMs)

        val noRebuilds = ClientDiagnosticsMapper.capture(CaptureDiagnostics())
        assertEquals(-1L, noRebuilds.lastRebuildGapMs)
        assertEquals(0L, noRebuilds.lastRebuildOverlapMs)

        // Large overlap is normalized the same way and never emits a negative gap.
        val largeOverlap = ClientDiagnosticsMapper.capture(captureWithLastGap(-1_250L))
        assertEquals(-1L, largeOverlap.lastRebuildGapMs)
        assertEquals(1_250L, largeOverlap.lastRebuildOverlapMs)
    }

    @Test
    fun periodicPollIsThrottledToTwoSecondsAndFinalBypassesTheThrottle() {
        val clock = FakeClock(1_000L)
        var stats = UplinkStats(capturedFrames = 1L)
        var capture = CaptureDiagnostics(phase = "STARTING")
        val reporter = ClientDiagnosticsReporter(
            uplink = { stats },
            capture = { capture },
            clock = { clock.now },
            sessionStartedAtMs = 500L,
        )
        val first = reporter.poll(nowMs = clock.now)
        assertNotNull("first periodic report is sent immediately", first)
        assertEquals("client-diagnostics", JSONObject(first!!).getString("type"))
        assertEquals(1L, JSONObject(first).getJSONObject("uplink").getLong("capturedFrames"))
        assertEquals(1_000L, JSONObject(first).getLong("at"))
        assertEquals(500L, JSONObject(first).getLong("uptimeMs"))

        clock.now = 1_500L
        assertNull("throttled inside the 2 s window", reporter.poll(nowMs = clock.now))
        clock.now = 2_999L
        assertNull("still throttled at 1999 ms", reporter.poll(nowMs = clock.now))

        clock.now = 3_000L
        stats = UplinkStats(capturedFrames = 90L)
        capture = CaptureDiagnostics(phase = "LIVE", overrunSuspected = 1L)
        val second = reporter.poll(nowMs = clock.now)
        assertNotNull("next periodic report after 2 s", second)
        val secondJson = JSONObject(second!!)
        assertFalse(secondJson.getBoolean("final"))
        assertEquals(90L, secondJson.getJSONObject("uplink").getLong("capturedFrames"))
        assertEquals(1L, secondJson.getJSONObject("capture").getLong("overrunSuspected"))
        assertEquals(2_500L, secondJson.getLong("uptimeMs"))

        // End-of-call final frame bypasses the periodic throttle and is marked final=true.
        clock.now = 3_100L
        val finalFrame = reporter.poll(final = true, nowMs = clock.now)
        assertNotNull(finalFrame)
        assertTrue(JSONObject(finalFrame!!).getBoolean("final"))
        assertEquals(3_100L, JSONObject(finalFrame).getLong("at"))
        assertEquals(2_600L, JSONObject(finalFrame).getLong("uptimeMs"))
    }

    @Test
    fun registryDefaultsToEmptyCaptureAndCanBeUpdatedAndReset() {
        ClientDiagnosticsRegistry.reset()
        assertEquals(CaptureDiagnostics(), ClientDiagnosticsRegistry.capture)
        val d = CaptureDiagnostics(phase = "LIVE", framesProduced = 7L, overrunSuspected = 1L)
        ClientDiagnosticsRegistry.update(d)
        assertEquals(d, ClientDiagnosticsRegistry.capture)
        ClientDiagnosticsRegistry.reset()
        assertEquals(0L, ClientDiagnosticsRegistry.capture.framesProduced)
    }

    @Test
    fun aecAndScoDiagnosticsAreMappedAsIntegersWithMinusOneSentinelsAndSafeRebuildSummary() {
        // Defaults: no record / no route yet -> -1 sentinels and 0/1 flags, empty rebuild summary.
        val empty = ClientDiagnosticsMapper.capture(CaptureDiagnostics())
        assertEquals(0L, empty.source)
        assertEquals(-1L, empty.routedDeviceType)
        assertEquals(-1L, empty.routedDeviceId)
        assertEquals(-1L, empty.audioMode)
        assertEquals(0L, empty.aecAvailable)
        assertEquals(0L, empty.aecRequested)
        assertEquals(0L, empty.aecEnabled)
        assertEquals(-1L, empty.aecSessionId)
        assertEquals(0L, empty.playbackUsage)
        assertEquals(0L, empty.playbackContentType)
        assertEquals(0L, empty.outputSampleRate)
        assertEquals(-1L, empty.scoBandwidth)
        assertEquals("", empty.lastRebuildReason)
        // toJson() is the capture group payload itself.
        val emptyJson = empty.toJson()
        assertEquals(-1L, emptyJson.getLong("routedDeviceType"))
        assertEquals(-1L, emptyJson.getLong("routedDeviceId"))
        assertEquals(-1L, emptyJson.getLong("audioMode"))
        assertEquals(-1L, emptyJson.getLong("aecSessionId"))
        assertEquals(-1L, emptyJson.getLong("scoBandwidth"))
        assertEquals("", emptyJson.getString("lastRebuildReason"))

        // A record with an internal rebuild: reason category + source/rate transition only.
        val d = CaptureDiagnostics(
            phase = "LIVE",
            source = 6,
            aecAvailable = true,
            aecRequested = true,
            aecEnabled = false,
            aecSessionId = -1,
            audioMode = 3,
            playbackUsage = 2,
            playbackContentType = 1,
            outputSampleRate = 44_100,
            scoBandwidth = 1,
            routedDeviceType = 15,
            routedDeviceId = 3,
            rebuilds = listOf(
                CaptureRebuildRecord(
                    t = 10L, reason = "read-error -6", prevDevice = "dev:3/15", nextDevice = "dev:3/15",
                    prevRoute = "source=6,rate=16000", nextRoute = "source=6,rate=48000",
                    stopOldDurationMs = 0L, startNewDurationMs = 0L, timeToFirstFrameMs = 0L, gapMs = 100L,
                ),
            ),
        )
        val c = ClientDiagnosticsMapper.capture(d)
        assertEquals(6L, c.source)
        assertEquals(15L, c.routedDeviceType)
        assertEquals(3L, c.routedDeviceId)
        assertEquals(3L, c.audioMode)
        assertEquals(1L, c.aecAvailable)
        assertEquals(1L, c.aecRequested)
        assertEquals(0L, c.aecEnabled)
        assertEquals(-1L, c.aecSessionId)
        assertEquals(2L, c.playbackUsage)
        assertEquals(1L, c.playbackContentType)
        assertEquals(44_100L, c.outputSampleRate)
        assertEquals(1L, c.scoBandwidth)
        assertEquals("read-error src=6/16000->src=6/48000 dev=15->15", c.lastRebuildReason)

        val json = JSONObject(ClientDiagnosticsReport(final = false, capture = c).encode())
        val capture = json.getJSONObject("capture")
        assertEquals(6L, capture.getLong("source"))
        assertEquals(15L, capture.getLong("routedDeviceType"))
        assertEquals(3L, capture.getLong("audioMode"))
        assertEquals(1L, capture.getLong("aecAvailable"))
        assertEquals(0L, capture.getLong("aecEnabled"))
        assertEquals(-1L, capture.getLong("aecSessionId"))
        assertEquals(2L, capture.getLong("playbackUsage"))
        assertEquals(1L, capture.getLong("scoBandwidth"))
        assertEquals("read-error src=6/16000->src=6/48000 dev=15->15", capture.getString("lastRebuildReason"))
        for (key in listOf("source", "routedDeviceType", "routedDeviceId", "audioMode", "aecAvailable", "aecRequested",
            "aecEnabled", "aecSessionId", "playbackUsage", "playbackContentType", "outputSampleRate", "scoBandwidth",
            "lastRebuildReason")) {
            assertTrue("$key must live inside capture", capture.has(key) && !json.getJSONObject("uplink").has(key))
        }
        // Device names never leak: only ASCII reason category + source/rate transition.
        assertTrue(capture.getString("lastRebuildReason").all { it.code in 0x20..0x7E })
        assertTrue(capture.getString("lastRebuildReason").length <= 96)
    }

    @Test
    fun micNoticeAndRouteFailReasonAreSanitizedToBoundedAsciiAndNeverCarryDeviceNames() {
        val dirty = CaptureDiagnostics(
            micNotice = "蓝牙耳机（我的）\n\u0007bt-failed",
            routeFailReason = "sco-timeout-1-of-3-蓝牙耳机-" + "x".repeat(200),
            lastRouteFailure = "sco-timeout-1-of-3-蓝牙耳机-\u0007" + "y".repeat(200),
            lastRouteFailureAt = 1_766_300_000_123L,
        )
        val c = ClientDiagnosticsMapper.capture(dirty)
        assertTrue(c.micNotice.all { it.code in 0x20..0x7E })
        assertTrue(c.routeFailReason.all { it.code in 0x20..0x7E })
        assertTrue(c.lastRouteFailure.all { it.code in 0x20..0x7E })
        assertTrue(c.micNotice.length <= 96)
        assertTrue(c.routeFailReason.length <= 96)
        assertTrue(c.lastRouteFailure.length <= 96)
        assertFalse(c.micNotice.contains("蓝"))
        assertFalse(c.routeFailReason.contains("蓝"))
        assertFalse(c.lastRouteFailure.contains("蓝"))
        assertTrue(c.micNotice.contains("bt-failed"))
        assertTrue(c.routeFailReason.startsWith("sco-timeout-1-of-3"))
        assertTrue(c.lastRouteFailure.startsWith("sco-timeout-1-of-3"))
        val json = JSONObject(ClientDiagnosticsReport(capture = c).encode())
        val capture = json.getJSONObject("capture")
        assertEquals(c.micNotice, capture.getString("micNotice"))
        assertEquals(c.routeFailReason, capture.getString("routeFailReason"))
        assertEquals(c.lastRouteFailure, capture.getString("lastRouteFailure"))
        assertEquals(1_766_300_000_123L, capture.getLong("lastRouteFailureAt"))

        // Defaults stay an empty string / 0, and BOTH new keys are still written on the wire
        // (empty / 0 distinguish "new client, no failure in this call" from "old client").
        val empty = ClientDiagnosticsMapper.capture(CaptureDiagnostics())
        assertEquals("", empty.micNotice)
        assertEquals("", empty.routeFailReason)
        assertEquals("", empty.lastRouteFailure)
        assertEquals(0L, empty.lastRouteFailureAt)
        val emptyJson = JSONObject(ClientDiagnosticsReport(capture = empty).encode()).getJSONObject("capture")
        assertTrue("lastRouteFailure key must be present even when empty", emptyJson.has("lastRouteFailure"))
        assertEquals("", emptyJson.getString("lastRouteFailure"))
        assertTrue("lastRouteFailureAt key must be present even when 0", emptyJson.has("lastRouteFailureAt"))
        assertEquals(0L, emptyJson.getLong("lastRouteFailureAt"))

        // Ready clears routeFailReason (L1) but the failure history stays on the wire.
        val recovered = ClientDiagnosticsMapper.capture(
            CaptureDiagnostics(
                routeFailReason = "",
                lastRouteFailure = "sco-timeout-1-of-3",
                lastRouteFailureAt = 6_000L,
            ),
        )
        assertEquals("", recovered.routeFailReason)
        assertEquals("sco-timeout-1-of-3", recovered.lastRouteFailure)
        assertEquals(6_000L, recovered.lastRouteFailureAt)
        // Defensive mapping: a negative timestamp is never put on the wire.
        assertEquals(0L, ClientDiagnosticsMapper.capture(CaptureDiagnostics(lastRouteFailureAt = -7L)).lastRouteFailureAt)
    }

    @Test
    fun playbackGainVolumesAndPcmStatsAreMappedAsBoundedIntegers() {
        val d = CaptureDiagnostics(
            phase = "LIVE",
            playbackUsage = 1,
            playbackContentType = 1,
            playbackTrackGainPermille = 387,
            playbackPcmGainPermille = 150,
            playbackGainCapPermille = 250,
            playbackVoiceCallVolume = 6,
            playbackVoiceCallVolumeMax = 15,
            playbackMusicVolume = 9,
            playbackMusicVolumeMax = 15,
            playbackScoVolume = 3,
            playbackScoVolumeMax = 15,
            playbackPcmPeakLast = 32768,
            playbackPcmRmsLast = 1200,
            playbackPcmClipPermilleLast = 10,
            playbackPcmPeakMax = 32768,
            playbackPcmClipPermilleMax = 10,
            playbackUsageSwitches = 2L,
            playbackExpectedUsage = 1,
            playbackHeadsetExpectedUsage = 1,
            playbackUsageBuiltMask = 3,
            playbackHeadsetExperiment = 0,
            playbackHeadsetExperimentStatus = 2,
            playbackUsageOutputMismatchCount = 4L,
            playbackUsageOutputMismatchUsage = 2,
            playbackUsageOutputMismatchOutputType = 8,
            outputRoutedRetained = 1,
            audioModeRetained = 1,
        )
        val c = ClientDiagnosticsMapper.capture(d)
        assertEquals(1L, c.playbackUsage)
        assertEquals(1L, c.playbackContentType)
        assertEquals(387L, c.playbackTrackGainPermille)
        assertEquals(150L, c.playbackPcmGainPermille)
        assertEquals(250L, c.playbackGainCapPermille)
        assertEquals(6L, c.playbackVoiceCallVolume)
        assertEquals(15L, c.playbackVoiceCallVolumeMax)
        assertEquals(9L, c.playbackMusicVolume)
        assertEquals(15L, c.playbackMusicVolumeMax)
        assertEquals(3L, c.playbackScoVolume)
        assertEquals(15L, c.playbackScoVolumeMax)
        assertEquals(32768L, c.playbackPcmPeakLast)
        assertEquals(1200L, c.playbackPcmRmsLast)
        assertEquals(10L, c.playbackPcmClipPermilleLast)
        assertEquals(32768L, c.playbackPcmPeakMax)
        assertEquals(10L, c.playbackPcmClipPermilleMax)
        assertEquals(2L, c.playbackUsageSwitches)
        assertEquals(1L, c.playbackExpectedUsage)
        assertEquals(1L, c.playbackHeadsetExpectedUsage)
        assertEquals(3L, c.playbackUsageBuiltMask)
        assertEquals(0L, c.playbackHeadsetExperiment)
        assertEquals(2L, c.playbackHeadsetExperimentStatus)
        assertEquals(4L, c.playbackUsageOutputMismatchCount)
        assertEquals(2L, c.playbackUsageOutputMismatchUsage)
        assertEquals(8L, c.playbackUsageOutputMismatchOutputType)
        assertEquals(1L, c.outputRoutedRetained)
        assertEquals(1L, c.audioModeRetained)

        val capture = JSONObject(ClientDiagnosticsReport(capture = c).encode()).getJSONObject("capture")
        assertEquals(387L, capture.getLong("playbackTrackGainPermille"))
        assertEquals(150L, capture.getLong("playbackPcmGainPermille"))
        assertEquals(250L, capture.getLong("playbackGainCapPermille"))
        assertEquals(6L, capture.getLong("playbackVoiceCallVolume"))
        assertEquals(9L, capture.getLong("playbackMusicVolume"))
        assertEquals(3L, capture.getLong("playbackScoVolume"))
        assertEquals(32768L, capture.getLong("playbackPcmPeakLast"))
        assertEquals(1200L, capture.getLong("playbackPcmRmsLast"))
        assertEquals(10L, capture.getLong("playbackPcmClipPermilleLast"))
        assertEquals(2L, capture.getLong("playbackUsageSwitches"))
        assertEquals(1L, capture.getLong("playbackExpectedUsage"))
        assertEquals(1L, capture.getLong("playbackHeadsetExpectedUsage"))
        assertEquals(3L, capture.getLong("playbackUsageBuiltMask"))
        assertEquals(0L, capture.getLong("playbackHeadsetExperiment"))
        assertEquals(2L, capture.getLong("playbackHeadsetExperimentStatus"))
        assertEquals(4L, capture.getLong("playbackUsageOutputMismatchCount"))
        assertEquals(2L, capture.getLong("playbackUsageOutputMismatchUsage"))
        assertEquals(8L, capture.getLong("playbackUsageOutputMismatchOutputType"))
        assertEquals(1L, capture.getLong("outputRoutedRetained"))
        assertEquals(1L, capture.getLong("audioModeRetained"))

        // Defaults: no track yet -> gains/cap unknown (-1), -1 volumes, all keys present.
        val empty = JSONObject(ClientDiagnosticsReport(capture = ClientDiagnosticsMapper.capture(CaptureDiagnostics())).encode())
            .getJSONObject("capture")
        for (key in listOf(
            "playbackTrackGainPermille", "playbackPcmGainPermille", "playbackGainCapPermille",
            "playbackVoiceCallVolume", "playbackVoiceCallVolumeMax", "playbackMusicVolume",
            "playbackMusicVolumeMax", "playbackScoVolume", "playbackScoVolumeMax",
            "playbackPcmPeakLast", "playbackPcmRmsLast", "playbackPcmClipPermilleLast",
            "playbackPcmPeakMax", "playbackPcmClipPermilleMax", "playbackUsageSwitches",
            "playbackExpectedUsage", "playbackHeadsetExpectedUsage", "playbackUsageBuiltMask",
            "playbackHeadsetExperiment", "playbackHeadsetExperimentStatus",
            "playbackUsageOutputMismatchCount", "playbackUsageOutputMismatchUsage",
            "playbackUsageOutputMismatchOutputType", "outputRoutedRetained", "audioModeRetained",
        )) {
            assertTrue("$key must always be written", empty.has(key))
        }
        assertEquals(-1L, empty.getLong("playbackVoiceCallVolume"))
        assertEquals(-1L, empty.getLong("playbackMusicVolumeMax"))
        assertEquals(-1L, empty.getLong("playbackScoVolume"))
        assertEquals(0L, empty.getLong("playbackPcmPeakLast"))
        assertEquals("no track -> unknown track gain", -1L, empty.getLong("playbackTrackGainPermille"))
        assertEquals("no track -> unknown PCM gain", -1L, empty.getLong("playbackPcmGainPermille"))
        assertEquals("no track -> unknown cap", -1L, empty.getLong("playbackGainCapPermille"))
        assertEquals(-1L, empty.getLong("playbackUsageOutputMismatchOutputType"))
        assertEquals(0L, empty.getLong("outputRoutedRetained"))

        // Defensive bounds: each mapped value is clamped to the documented integer range.
        val bad = ClientDiagnosticsMapper.capture(
            CaptureDiagnostics(
                playbackTrackGainPermille = 9999,
                playbackPcmGainPermille = -5,
                playbackGainCapPermille = 5000,
                playbackVoiceCallVolume = -50,
                playbackVoiceCallVolumeMax = -2,
                playbackMusicVolume = -1,
                playbackPcmPeakLast = 999999,
                playbackPcmRmsLast = -10,
                playbackPcmClipPermilleLast = 5000,
                playbackPcmPeakMax = 32769,
                playbackPcmClipPermilleMax = -1,
                playbackUsageSwitches = -3L,
                playbackExpectedUsage = 9,
                playbackHeadsetExpectedUsage = -2,
                playbackUsageBuiltMask = 7,
                playbackHeadsetExperiment = 5,
                playbackHeadsetExperimentStatus = 9,
                playbackUsageOutputMismatchCount = -1L,
                playbackUsageOutputMismatchUsage = 9,
                playbackUsageOutputMismatchOutputType = -7,
                outputRoutedRetained = 7,
                audioModeRetained = -3,
            ),
        )
        assertEquals(1000L, bad.playbackTrackGainPermille)
        assertEquals("negative gain clamps to the unknown sentinel -1", -1L, bad.playbackPcmGainPermille)
        assertEquals(1000L, bad.playbackGainCapPermille)
        assertEquals(-1L, bad.playbackVoiceCallVolume)
        assertEquals(-1L, bad.playbackVoiceCallVolumeMax)
        assertEquals(-1L, bad.playbackMusicVolume)
        assertEquals(32768L, bad.playbackPcmPeakLast)
        assertEquals(0L, bad.playbackPcmRmsLast)
        assertEquals(1000L, bad.playbackPcmClipPermilleLast)
        assertEquals(32768L, bad.playbackPcmPeakMax)
        assertEquals(0L, bad.playbackPcmClipPermilleMax)
        assertEquals(0L, bad.playbackUsageSwitches)
        assertEquals(2L, bad.playbackExpectedUsage)
        assertEquals(0L, bad.playbackHeadsetExpectedUsage)
        assertEquals(3L, bad.playbackUsageBuiltMask)
        assertEquals(1L, bad.playbackHeadsetExperiment)
        assertEquals(3L, bad.playbackHeadsetExperimentStatus)
        assertEquals(0L, bad.playbackUsageOutputMismatchCount)
        assertEquals(2L, bad.playbackUsageOutputMismatchUsage)
        assertEquals(-1L, bad.playbackUsageOutputMismatchOutputType)
        assertEquals(1L, bad.outputRoutedRetained)
        assertEquals("non-zero retention flag is normalized to 1 (same as other 0/1 flags)", 1L, bad.audioModeRetained)
    }
}
