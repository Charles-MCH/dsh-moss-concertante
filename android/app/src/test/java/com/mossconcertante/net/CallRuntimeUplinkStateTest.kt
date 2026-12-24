package com.mossconcertante.net

import com.mossconcertante.audio.CaptureDiagnostics
import com.mossconcertante.call.CallRuntime
import com.mossconcertante.call.CallSetupPhase
import com.mossconcertante.call.buildDiagnosticsExportText
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * CallRuntime-side semantics of the uplink work: transcript bubbles are REPLACED in place when
 * a `turn` (string key, e.g. "1"/"11") is present (Host fix), and uplink/capture diagnostics
 * snapshots are exposed in the UI state and reset across sessions.
 */
class CallRuntimeUplinkStateTest {

    @Test
    fun transcriptWithTurnReplacesTheExistingBubbleInPlaceInsteadOfAppending() {
        val runtime = CallRuntime()
        runtime.onTranscript("assistant", "你好", 1_000L, "11")
        var list = runtime.state.value.transcripts
        assertEquals(1, list.size)
        assertEquals("11", list[0].turn)
        val id = list[0].id

        runtime.onTranscript("assistant", "你好，世界", 1_000L, "11")
        list = runtime.state.value.transcripts
        assertEquals("same (role, turn) must replace, not append", 1, list.size)
        assertEquals("你好，世界", list[0].text)
        assertEquals("bubble keeps its id/position", id, list[0].id)
        assertEquals("assistant", list[0].role)
        assertEquals("11", list[0].turn)

        runtime.onTranscript("assistant", "你好，世界！", 1_000L, "11")
        list = runtime.state.value.transcripts
        assertEquals(1, list.size)
        assertEquals("你好，世界！", list[0].text)

        // Same turn key but a different role is a different bubble.
        runtime.onTranscript("user", "问题", 900L, "11")
        assertEquals(2, runtime.state.value.transcripts.size)
        // A different turn string ("1" vs "11") is a new bubble (no numeric prefix collision).
        runtime.onTranscript("assistant", "下一回合", 1_100L, "1")
        list = runtime.state.value.transcripts
        assertEquals(3, list.size)
        // Bubbles keep their arrival order: the in-place replacement never moves a bubble.
        assertEquals(listOf("assistant", "user", "assistant"), list.map { it.role })
        assertEquals(listOf("11", "11", "1"), list.map { it.turn })
        assertEquals("你好，世界！", list[0].text)
        assertEquals("下一回合", list.last().text)
        runtime.onTranscript("assistant", "下一回合·定稿", 1_100L, "1")
        assertEquals(3, runtime.state.value.transcripts.size)
        assertEquals("下一回合·定稿", runtime.state.value.transcripts.last().text)
    }

    @Test
    fun turnReplayIsIdempotentAndAnOlderTimestampNeverOverwritesANewerText() {
        val runtime = CallRuntime()
        runtime.onTranscript("assistant", "草稿", 500L, "3")
        runtime.onTranscript("assistant", "定稿", 500L, "3")
        runtime.onTranscript("assistant", "定稿", 500L, "3") // exact replay -> ignored
        runtime.onTranscript("assistant", "草稿", 400L, "3") // older timestamp -> ignored
        val list = runtime.state.value.transcripts
        assertEquals(1, list.size)
        assertEquals("定稿", list[0].text)
        assertEquals(500L, list[0].at)
    }

    @Test
    fun transcriptWithoutTurnKeepsAppendAndRoleTextAtDedupe() {
        val runtime = CallRuntime()
        runtime.onTranscript("user", "同一句", 100L)
        runtime.onTranscript("user", "同一句", 100L) // replay: same role/text/at
        runtime.onTranscript("user", "同一句", 200L) // new utterance: new at
        runtime.onTranscript("assistant", "同一句", 100L) // different role
        val list = runtime.state.value.transcripts
        assertEquals(3, list.size)
        assertTrue(list.all { it.turn == null })
        assertEquals(listOf("user", "user", "assistant"), list.map { it.role })
    }

    @Test
    fun turnZeroStringIsAValidKeyAndTheHistoryStaysBounded() {
        val runtime = CallRuntime()
        runtime.onTranscript("user", "零号草稿", 1L, "0")
        runtime.onTranscript("user", "零号定稿", 1L, "0")
        var list = runtime.state.value.transcripts
        assertEquals(1, list.size)
        assertEquals("0", list[0].turn)
        assertEquals("零号定稿", list[0].text)

        val runtime2 = CallRuntime()
        for (turn in 1..405) runtime2.onTranscript("assistant", "字幕$turn", turn.toLong(), turn.toString())
        list = runtime2.state.value.transcripts
        assertEquals(400, list.size)
        assertEquals("字幕405", list.last().text)
        assertEquals("405", list.last().turn)
        assertEquals("oldest 5 fell off the 400-line history", "6", list.first().turn)
    }

    @Test
    fun uplinkStatsSnapshotIsExposedInStateAndResetOnSessionStartAndStop() {
        val runtime = CallRuntime()
        val stats = UplinkStats(
            capturedFrames = 100L,
            sentOk = 80L,
            dropNotReady = 3L,
            dropMuted = 1L,
            dropNoSocket = 1L,
            dropBackpressure = 2L,
            dropEncodeError = 0L,
            dropSendFalse = 1L,
            dropQueueOverflow = 12L,
            maxQueueBytes = 23_040L,
            queueAtDrop = 23_040L,
            prerollFlushedFrames = 30L,
            prerollDroppedFrames = 3L,
            notReadyTotalMs = 750L,
            maxNotReadyMs = 400L,
            reconnectCount = 2L,
            lastReconnectAtMs = 9_999L,
            reconnectTimesMs = listOf(7_000L, 9_999L),
            connectionCount = 3L,
            lastSeq = 77L,
            allocatedSeq = 79L,
            seqGapCount = 4L,
            seqSkippedTotal = 12L,
        )
        runtime.onUplinkStats(stats)
        assertEquals(stats, runtime.state.value.uplink)
        assertEquals(12L, runtime.state.value.uplink.dropQueueOverflow)
        assertEquals(listOf(7_000L, 9_999L), runtime.state.value.uplink.reconnectTimesMs)

        runtime.onSessionStarting()
        assertEquals(UplinkStats(), runtime.state.value.uplink)
        assertEquals(CallSetupPhase.CONNECTING_TRANSPORT, runtime.state.value.setup)

        runtime.onUplinkStats(stats)
        runtime.onSessionStopped()
        assertEquals(UplinkStats(), runtime.state.value.uplink)
    }

    @Test
    fun captureDiagnosticsSnapshotIsExposedInStateAndResetOnStop() {
        val runtime = CallRuntime()
        val diag = CaptureDiagnostics(
            phase = "LIVE",
            active = true,
            overrunCount = 2L,
            readCalls = 500L,
            readDtMaxMs = 180L,
            readDtOver150 = 1L,
            framesProduced = 480L,
            samplesProduced = 153_600L,
            startToFirstFrameMs = 42L,
            actualRate = 16_000,
            bufferBytes = 7_680,
            rebuildCount = 1,
            cumulativeGapMs = 35L,
        )
        runtime.onCaptureDiagnostics(diag)
        assertEquals(diag, runtime.state.value.capture)
        assertEquals(2L, runtime.state.value.capture.overrunCount)
        runtime.onSessionStopped()
        assertEquals(CaptureDiagnostics(), runtime.state.value.capture)
        assertEquals("IDLE", runtime.state.value.capture.phase)
    }

    @Test
    fun lastCallSnapshotSurvivesStopAndTheStartOfTheNextCallUntilTheNextCallEnds() {
        val runtime = CallRuntime()
        val stats1 = UplinkStats(
            capturedFrames = 500L,
            sentOk = 470L,
            dropNotReady = 3L,
            dropBackpressure = 2L,
            dropQueueOverflow = 6L,
            prerollFlushedFrames = 45L,
            seqGapCount = 7L,
            seqSkippedTotal = 9L,
            maxNotReadyMs = 1_300L,
        )
        val diag1 = CaptureDiagnostics(
            phase = "STOPPED",
            framesProduced = 510L,
            overrunSuspected = 2L,
            readDtOver150 = 1L,
            rebuildCount = 2,
            cumulativeGapMs = 150L,
        )
        runtime.onSessionStarting()
        runtime.onUplinkStats(stats1)
        runtime.onCaptureDiagnostics(diag1)
        // The capture snapshot is mirrored for the WS `client-diagnostics` reporter.
        assertEquals(diag1, ClientDiagnosticsRegistry.capture)
        val startedAt = runtime.state.value.callStartedAtMs
        assertTrue(startedAt > 0L)

        runtime.onSessionStopped()
        var s = runtime.state.value
        // Live counters reset for the next call ...
        assertEquals(UplinkStats(), s.uplink)
        assertEquals(CaptureDiagnostics(), s.capture)
        // ... but the last-call snapshot is retained for the UI / copy / export.
        assertEquals(stats1, s.lastCallUplink)
        assertEquals(diag1, s.lastCallCapture)
        assertEquals(startedAt, s.lastCallStartedAtMs)
        assertTrue(s.lastCallEndedAtMs > 0L)
        assertEquals(0L, s.callStartedAtMs)

        // Starting a new call does NOT clear the last-call snapshot.
        runtime.onSessionStarting()
        s = runtime.state.value
        assertEquals(UplinkStats(), s.uplink)
        assertEquals(stats1, s.lastCallUplink)
        assertEquals(diag1, s.lastCallCapture)
        assertTrue(s.running)
        assertTrue(s.callStartedAtMs > 0L)

        // When the next call ends, the snapshot is replaced by that call's final counters.
        val stats2 = UplinkStats(capturedFrames = 20L, sentOk = 19L, dropMuted = 1L)
        val diag2 = CaptureDiagnostics(phase = "STOPPED", framesProduced = 21L, overrunSuspected = 1L)
        runtime.onUplinkStats(stats2)
        runtime.onCaptureDiagnostics(diag2)
        runtime.onSessionStopped()
        s = runtime.state.value
        assertEquals(stats2, s.lastCallUplink)
        assertEquals(diag2, s.lastCallCapture)
        // A duplicate stop must not overwrite the retained snapshot with zeroed live counters.
        runtime.onSessionStopped()
        s = runtime.state.value
        assertEquals(stats2, s.lastCallUplink)
        assertEquals(diag2, s.lastCallCapture)
    }

    @Test
    fun lateFinalCaptureSnapshotAndCloseTimeUplinkStatsStillUpdateTheLastCallSnapshotAfterStop() {
        // N2: CallService.onDestroy calls runtime.onSessionStopped() immediately after
        // CallSession.shutdown(), while the capture engine's finishShutdown FIFO barrier and the
        // uplink.close() drop settlement run asynchronously afterwards. Those late final
        // snapshots must update the retained last-call snapshot (used by the export), not be
        // lost while the live fields have already been reset for the next session.
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onUplinkStats(UplinkStats(capturedFrames = 10L, sentOk = 7L))
        runtime.onCaptureDiagnostics(CaptureDiagnostics(phase = "LIVE", framesProduced = 7L))
        runtime.onSessionStopped()
        var s = runtime.state.value
        assertFalse(s.running)
        assertEquals(0L, s.lastCallUplink!!.dropBackpressure)
        assertEquals(0L, s.lastCallCapture!!.chunkerTailFlushedBytes)

        // Final capture snapshot published by engine.finishShutdown after the FIFO barrier.
        val finalCapture = CaptureDiagnostics(
            phase = "STOPPED",
            active = false,
            framesProduced = 9L,
            chunkerTailFlushedBytes = 320L,
            rebuildCount = 1,
            cumulativeGapMs = 180L,
        )
        runtime.onCaptureDiagnostics(finalCapture)
        s = runtime.state.value
        assertEquals("late final capture snapshot retained for export", finalCapture, s.lastCallCapture)
        assertEquals("registry mirrored for the final client-diagnostics frame", finalCapture, ClientDiagnosticsRegistry.capture)

        // Final uplink stats settled by UplinkPipeline.close() (queued frames purged as drop).
        val finalUplink = UplinkStats(
            capturedFrames = 10L,
            sentOk = 7L,
            dropBackpressure = 3L,
            droppedBackpressureMs = 60L,
        )
        runtime.onUplinkStats(finalUplink)
        s = runtime.state.value
        assertEquals("close-time drop counters retained for export", finalUplink, s.lastCallUplink)
        val stopped = JSONObject(buildDiagnosticsExportText(s, nowMs = 60_000L))
        val lastCall = stopped.getJSONObject("lastCall")
        assertTrue(lastCall.getBoolean("final"))
        assertEquals(3L, lastCall.getJSONObject("uplink").getLong("dropBackpressure"))
        assertEquals(320L, lastCall.getJSONObject("capture").getLong("chunkerTailFlushedBytes"))
        assertEquals("STOPPED", lastCall.getJSONObject("capture").getString("phase"))
    }

    @Test
    fun exportTextContainsLiveAndLastCallSnapshotsAndNoAudioOrTokens() {
        val runtime = CallRuntime()
        val stats1 = UplinkStats(capturedFrames = 100L, sentOk = 90L, dropQueueOverflow = 5L, seqGapCount = 1L)
        val diag1 = CaptureDiagnostics(phase = "STOPPED", overrunSuspected = 3L, framesProduced = 101L, cumulativeGapMs = 80L)
        runtime.onSessionStarting()
        runtime.onUplinkStats(stats1)
        runtime.onCaptureDiagnostics(diag1)

        // While running: "current" is the live snapshot; lastCall is still whatever came before.
        val runningText = buildDiagnosticsExportText(runtime.state.value, nowMs = 50_000L)
        val running = JSONObject(runningText)
        assertEquals("moss-concertante/client-diagnostics-export/v1", running.getString("schema"))
        assertTrue(running.getBoolean("running"))
        assertEquals(100L, running.getJSONObject("current").getJSONObject("uplink").getLong("capturedFrames"))
        assertEquals(3L, running.getJSONObject("current").getJSONObject("capture").getLong("overrunSuspected"))
        assertTrue(running.isNull("lastCall"))

        runtime.onSessionStopped()
        val stoppedText = buildDiagnosticsExportText(runtime.state.value, nowMs = 60_000L)
        val stopped = JSONObject(stoppedText)
        assertFalse(stopped.getBoolean("running"))
        assertTrue(stopped.isNull("current"))
        val lastCall = stopped.getJSONObject("lastCall")
        assertTrue("lastCall snapshot is marked final", lastCall.getBoolean("final"))
        assertEquals(100L, lastCall.getJSONObject("uplink").getLong("capturedFrames"))
        assertEquals(5L, lastCall.getJSONObject("uplink").getLong("dropQueueOverflow"))
        assertEquals(3L, lastCall.getJSONObject("capture").getLong("overrunSuspected"))
        assertEquals(80L, lastCall.getJSONObject("capture").getLong("cumulativeGapMs"))
        assertNotNull(stopped.optJSONObject("lastCall"))
        for (forbidden in listOf("\"data\"", "\"pcm\"", "\"token\"", "\"transcript\"")) {
            assertFalse("export must not contain $forbidden", stoppedText.contains(forbidden))
        }
        assertNull(stopped.optJSONObject("current"))
    }
}
