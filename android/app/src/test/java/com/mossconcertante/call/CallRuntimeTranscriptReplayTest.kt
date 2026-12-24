package com.mossconcertante.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Caption resilience on the phone side.
 *
 * The gateway now replays its newest finalized captions (bounded to 50) in the reconnect
 * snapshot as ordinary `transcript` frames with the same role/text/at it pushed live. The
 * CallRuntime keeps its in-memory captions across a transport drop, so without de-duplication a
 * reconnect would append the same lines a second time. `onTranscript` ignores a line whose
 * (role, text, at) triple is already held; everything else is appended in arrival order.
 */
class CallRuntimeTranscriptReplayTest {

    private fun runtimeWithSession(): CallRuntime {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        return runtime
    }

    @Test
    fun reconnectSnapshotReplayDoesNotDuplicateCaptionsAlreadyHeld() {
        val runtime = runtimeWithSession()
        runtime.onTranscript("user", "请修复登录超时", 1000L)
        runtime.onTranscript("assistant", "好的，我来处理。", 1100L)
        // Transport drops and comes back: the runtime keeps the captions it already showed.
        runtime.onTransportDropped()
        runtime.onConnecting()
        runtime.onConnected()
        assertEquals(2, runtime.state.value.transcripts.size)

        // Snapshot replay: the gateway resends the same lines as ordinary `transcript` frames.
        runtime.onTranscript("user", "请修复登录超时", 1000L)
        runtime.onTranscript("assistant", "好的，我来处理。", 1100L)
        val after = runtime.state.value.transcripts
        assertEquals("replayed snapshot captions must not be appended twice", 2, after.size)
        assertEquals(listOf("请修复登录超时", "好的，我来处理。"), after.map { it.text })
        assertEquals(listOf("user", "assistant"), after.map { it.role })
        assertEquals(listOf(1000L, 1100L), after.map { it.at })
        assertEquals("existing entries keep their ids", listOf(1L, 2L), after.map { it.id })
    }

    @Test
    fun replayFillsLinesMissedWhileOfflineInChronologicalOrder() {
        val runtime = runtimeWithSession()
        // Before the drop, only the user's line had arrived on this phone.
        runtime.onTranscript("user", "被截断前的字幕", 1000L)
        runtime.onTransportDropped()
        runtime.onConnecting()
        runtime.onConnected()
        // Meanwhile the assistant replied (missed while offline). Snapshot replay = held line + new lines.
        runtime.onTranscript("user", "被截断前的字幕", 1000L)
        runtime.onTranscript("assistant", "离线期间产生的字幕", 1100L)
        runtime.onTranscript("user", "重连后的新一句", 1200L)
        val lines = runtime.state.value.transcripts
        assertEquals(3, lines.size)
        assertEquals(listOf(1000L, 1100L, 1200L), lines.map { it.at })
        assertEquals(
            listOf("被截断前的字幕", "离线期间产生的字幕", "重连后的新一句"),
            lines.map { it.text },
        )
        assertEquals("new captions keep getting fresh ids", listOf(1L, 2L, 3L), lines.map { it.id })
    }

    @Test
    fun onlyTheSameRoleTextAndTimestampTripleIsTreatedAsReplay() {
        val runtime = runtimeWithSession()
        runtime.onTranscript("assistant", "请说。", 5000L)
        // Same text said again later: a new Host timestamp means a NEW caption.
        runtime.onTranscript("assistant", "请说。", 6000L)
        // Same text and timestamp but a different role is not the same line.
        runtime.onTranscript("user", "请说。", 5000L)
        // A brand-new live line is appended normally.
        runtime.onTranscript("assistant", "新的一句。", 7000L)
        val lines = runtime.state.value.transcripts
        assertEquals(4, lines.size)
        assertEquals(listOf(5000L, 6000L, 5000L, 7000L), lines.map { it.at })
        assertEquals(listOf("assistant", "assistant", "user", "assistant"), lines.map { it.role })
        assertEquals(listOf(1L, 2L, 3L, 4L), lines.map { it.id })
    }

    @Test
    fun emptyTextIsIgnoredAndTheHistoryStaysBounded() {
        val runtime = runtimeWithSession()
        runtime.onTranscript("assistant", "", 1L)
        assertTrue(runtime.state.value.transcripts.isEmpty())
        for (index in 1L..405L) runtime.onTranscript("assistant", "字幕$index", index)
        val lines = runtime.state.value.transcripts
        assertEquals("history is still capped at the newest 400 lines", 400, lines.size)
        assertEquals("字幕6", lines.first().text)
        assertEquals("字幕405", lines.last().text)
        // A replay of a line still held is ignored even at the cap.
        runtime.onTranscript("assistant", "字幕405", 405L)
        assertEquals(400, runtime.state.value.transcripts.size)
    }
}
