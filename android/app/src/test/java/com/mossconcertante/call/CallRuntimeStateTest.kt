package com.mossconcertante.call

import com.mossconcertante.audio.AudioFocusRequestOutcome
import com.mossconcertante.protocol.IntentRemember
import com.mossconcertante.protocol.InteractionIntent
import com.mossconcertante.protocol.InteractionRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CallRuntimeStateTest {

    @Test
    fun permanentFocusLossSurfacesResumeNoticeAndClearsOnlyAfterResume() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        assertFalse(runtime.state.value.audioFocusLost)
        assertNull(runtime.state.value.audioFocusNotice)

        runtime.onAudioFocusPermanentlyLost()
        assertTrue(runtime.state.value.audioFocusLost)
        assertTrue(runtime.state.value.audioFocusNotice!!.contains("恢复播放"))

        // A socket reconnect does not magically grant focus: the notice stays visible.
        runtime.onTransportDropped()
        runtime.onReconnecting(1, 2_000L, "网络错误（IOException）")
        assertTrue(runtime.state.value.audioFocusLost)
        runtime.onConnected()
        assertTrue(runtime.state.value.audioFocusLost)
        assertTrue(runtime.state.value.audioFocusNotice != null)

        runtime.onAudioFocusResumed()
        assertFalse(runtime.state.value.audioFocusLost)
        assertNull(runtime.state.value.audioFocusNotice)
    }

    @Test
    fun transientPauseNoticeDoesNotMarkFocusPermanentlyLostAndCanBeDismissed() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onAudioFocusTransientlyPaused()
        assertFalse(runtime.state.value.audioFocusLost)
        assertTrue(runtime.state.value.audioFocusNotice!!.contains("暂时"))
        runtime.dismissAudioFocusNotice()
        assertNull(runtime.state.value.audioFocusNotice)
        assertFalse(runtime.state.value.audioFocusLost)

        runtime.onAudioFocusPermanentlyLost()
        assertTrue(runtime.state.value.audioFocusLost)
        runtime.onAudioFocusRequestFailed()
        assertTrue(runtime.state.value.audioFocusLost)
        assertTrue(runtime.state.value.audioFocusNotice!!.contains("无法获取音频焦点"))

        // Session stop resets focus UI state for the next call.
        runtime.onSessionStopped()
        assertFalse(runtime.state.value.audioFocusLost)
        assertNull(runtime.state.value.audioFocusNotice)
    }

    @Test
    fun reconnectNoteIsReportedAsDiagnosticAndClearedOnConnect() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onTransportDropped()
        runtime.onReconnecting(2, 4_000L, "网关暂时不可用（503）")
        assertEquals(TransportPhase.RECONNECTING, runtime.state.value.phase)
        assertEquals(2, runtime.state.value.reconnectAttempt)
        assertEquals(4_000L, runtime.state.value.reconnectDelayMs)
        assertTrue(runtime.state.value.warning!!.contains("503"))

        // A retry without a note keeps any existing warning instead of erasing diagnostics.
        runtime.onReconnecting(3, 8_000L, null)
        assertTrue(runtime.state.value.warning!!.contains("503"))

        // Terminal TLS failure message replaces the warning and is persisted as lastError.
        runtime.onTerminalError("TLS 证书校验失败（证书链不受系统信任）", tokenInvalid = false, forbidden = false)
        assertNull(runtime.state.value.warning)
        assertTrue(runtime.state.value.lastError!!.contains("TLS"))

        runtime.onSessionStarting()
        runtime.onConnected()
        assertNull(runtime.state.value.warning)
    }

    @Test
    fun repeatedInteractionPushUpsertsSameRequestIdInPlacePreservingCardState() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        val first = InteractionRequest(
            requestId = "intent_1",
            kind = "approval",
            sessionId = "s-1",
            toolName = "voice_ask",
            payloadJson = """{"questions":[{"id":"q1","question":"Approve?"}]}""",
            createdAt = 100L,
            intent = InteractionIntent("approval", "Approve", "Reject", null, "Plan", null, true),
        )
        runtime.onInteraction(first)
        runtime.onInteraction(first) // identical re-push is a no-op, never a duplicate
        assertEquals(1, runtime.state.value.interactions.size)

        runtime.markInteractionSubmitting("intent_1", true)
        runtime.setInteractionError("intent_1", "临时错误")
        val enriched = first.copy(
            payloadJson = """{"questions":[{"id":"q1","question":"Approve?"}],"args":{"plan":"v2"}}""",
            intent = InteractionIntent(
                kind = "approval",
                approve = "Approve once",
                reject = "Reject",
                remember = IntentRemember("Always approve", "Always reject"),
                subject = "Plan v2",
                display = "Review the completed plan",
                valid = true,
            ),
        )
        runtime.onInteraction(enriched)
        val list = runtime.state.value.interactions
        assertEquals(1, list.size)
        val ui = list.single()
        assertEquals("intent_1", ui.request.requestId)
        assertEquals(enriched, ui.request)
        assertEquals("Plan v2", ui.request.intent!!.subject)
        assertEquals("Always approve", ui.request.intent!!.remember!!.approve)
        // Upsert keeps card order and in-flight/error state instead of resetting the UI.
        assertTrue(ui.submitting)
        assertEquals("临时错误", ui.error)

        // A second distinct card stays after the first; re-pushing the first keeps order.
        val other = first.copy(requestId = "intent_2", createdAt = 200L)
        runtime.onInteraction(other)
        assertEquals(listOf("intent_1", "intent_2"), runtime.state.value.interactions.map { it.request.requestId })
        runtime.onInteraction(enriched.copy(createdAt = 150L))
        assertEquals(listOf("intent_1", "intent_2"), runtime.state.value.interactions.map { it.request.requestId })
        assertEquals(150L, runtime.state.value.interactions.first().request.createdAt)
    }

    @Test
    fun snapshotMergeUpsertsExistingCardsWithoutDuplicatesOrResurrection() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        val aOld = InteractionRequest("a", "approval", "s", "t", """{"v":1}""", 1L)
        val b = InteractionRequest("b", "question", "s", "t", """{"v":1}""", 2L)
        runtime.onInteraction(aOld)
        runtime.onInteraction(b)
        runtime.onInteractionResolved("b")

        val aNew = aOld.copy(
            payloadJson = """{"v":2}""",
            intent = InteractionIntent("approval", "A", "R", IntentRemember("AA", "RR"), null, "new", true),
        )
        val c1 = InteractionRequest("c", "approval", "s", "t", """{"v":1}""", 3L)
        val c2 = c1.copy(payloadJson = """{"v":2}""")
        runtime.mergeInteractionsSnapshot(listOf(aNew, b, c1, c2))

        val list = runtime.state.value.interactions
        assertEquals(listOf("a", "c"), list.map { it.request.requestId })
        assertEquals(aNew, list[0].request)
        assertEquals(c2, list[1].request)

        // A later live re-push also upserts rather than duplicating, while resolved ids stay gone.
        val aNewest = aNew.copy(payloadJson = """{"v":3}""", createdAt = 9L)
        runtime.onInteraction(aNewest)
        runtime.onInteraction(b)
        assertEquals(listOf("a", "c"), runtime.state.value.interactions.map { it.request.requestId })
        assertEquals(aNewest, runtime.state.value.interactions[0].request)
    }

    @Test
    fun audioDiagnosticsTrackFramesTrackCreationFocusAndMediaVolumeAndResetOnStop() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        val fresh = runtime.state.value
        assertEquals(0L, fresh.receivedAudioFrames)
        assertNull(fresh.createTrackSuccess)
        assertEquals(0L, fresh.audioTrackCreatedCount)
        assertEquals(0L, fresh.audioTrackCreateFailedCount)
        assertNull(fresh.focusRequestResult)
        assertEquals(0, fresh.focusRetryCount)
        assertNull(fresh.mediaVolume)
        assertNull(fresh.mediaVolumeMax)

        runtime.onAudioFrameReceived()
        runtime.onAudioFrameReceived()
        runtime.onAudioFrameReceived()
        assertEquals(3L, runtime.state.value.receivedAudioFrames)

        runtime.onAudioTrackCreated()
        assertEquals(true, runtime.state.value.createTrackSuccess)
        assertEquals(1L, runtime.state.value.audioTrackCreatedCount)
        runtime.onAudioTrackCreated()
        assertEquals(2L, runtime.state.value.audioTrackCreatedCount)
        // A later failed creation attempt flips the latest-attempt flag; counters accumulate.
        runtime.onAudioTrackCreateFailed()
        assertEquals(false, runtime.state.value.createTrackSuccess)
        assertEquals(2L, runtime.state.value.audioTrackCreatedCount)
        assertEquals(1L, runtime.state.value.audioTrackCreateFailedCount)

        runtime.onAudioFocusRequestResult(AudioFocusRequestOutcome.FAILED)
        assertEquals(AudioFocusRequestOutcome.FAILED, runtime.state.value.focusRequestResult)
        runtime.onFocusRetryCount(3)
        assertEquals(3, runtime.state.value.focusRetryCount)
        runtime.onAudioFocusRequestResult(AudioFocusRequestOutcome.DELAYED)
        assertEquals(AudioFocusRequestOutcome.DELAYED, runtime.state.value.focusRequestResult)

        runtime.onMediaVolume(7, 15)
        assertEquals(7, runtime.state.value.mediaVolume)
        assertEquals(15, runtime.state.value.mediaVolumeMax)
        runtime.onMediaVolume(-1, -1)
        assertEquals(0, runtime.state.value.mediaVolume)
        assertEquals(0, runtime.state.value.mediaVolumeMax)
        runtime.onFocusRetryCount(-5)
        assertEquals(0, runtime.state.value.focusRetryCount)

        runtime.onSessionStopped()
        val stopped = runtime.state.value
        assertEquals(0L, stopped.receivedAudioFrames)
        assertNull(stopped.createTrackSuccess)
        assertEquals(0L, stopped.audioTrackCreatedCount)
        assertEquals(0L, stopped.audioTrackCreateFailedCount)
        assertNull(stopped.focusRequestResult)
        assertEquals(0, stopped.focusRetryCount)
        assertNull(stopped.mediaVolume)
        assertNull(stopped.mediaVolumeMax)
    }

    @Test
    fun focusRetryAndDelayedNoticesExplainAutomaticRecovery() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()

        runtime.onAudioFocusRequestFailed()
        assertTrue(runtime.state.value.audioFocusLost)
        runtime.onAudioFocusRetryScheduled(attempt = 3, maxRetries = 10)
        assertTrue(runtime.state.value.audioFocusLost)
        val retrying = runtime.state.value.audioFocusNotice!!
        assertTrue(retrying.contains("自动重试"))
        assertTrue(retrying.contains("3/10"))
        assertTrue(retrying.contains("恢复播放"))

        runtime.onAudioFocusRetryExhausted(maxRetries = 10)
        assertTrue(runtime.state.value.audioFocusLost)
        val exhausted = runtime.state.value.audioFocusNotice!!
        assertTrue(exhausted.contains("自动重试 10 次"))
        assertTrue(exhausted.contains("恢复播放"))

        // A delayed grant is not a permanent loss: it is a soft pause with auto-resume.
        runtime.onAudioFocusDelayed()
        assertFalse(runtime.state.value.audioFocusLost)
        val delayed = runtime.state.value.audioFocusNotice!!
        assertTrue(delayed.contains("延迟"))
        assertTrue(delayed.contains("自动"))

        runtime.onFocusRetryCount(4)
        runtime.onAudioFocusResumed()
        assertFalse(runtime.state.value.audioFocusLost)
        assertNull(runtime.state.value.audioFocusNotice)
        assertEquals(0, runtime.state.value.focusRetryCount)
    }

    @Test
    fun hangupUnconfirmedWarningAndRemoteEndedNoticeSurviveServiceStopUntilNextSession() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()

        runtime.onHangupHostStopUnconfirmed("HTTP 502 call-stop-failed")
        val warning = runtime.state.value.warning!!
        assertTrue(warning.contains("未能确认结束 Host 通话"))
        assertTrue(warning.contains("Host 通话可能仍在继续，请在桌面端挂断"))
        assertTrue(warning.contains("502"))
        // The service stops right after the local hang-up; the notice must stay visible on
        // the idle setup screen so the user knows to hang up on the desktop.
        runtime.onSessionStopped(preserveError = true)
        assertTrue(runtime.state.value.warning!!.contains("Host 通话可能仍在继续"))

        // A new session clears it.
        runtime.onSessionStarting()
        assertNull(runtime.state.value.warning)

        // Desktop hung up → local cleanup notice, also surviving the service stop.
        runtime.onConnected()
        runtime.onRemoteCallEnded()
        assertTrue(runtime.state.value.warning!!.contains("其他设备"))
        runtime.onSessionStopped(preserveError = true)
        assertTrue(runtime.state.value.warning!!.contains("其他设备"))
    }
}
