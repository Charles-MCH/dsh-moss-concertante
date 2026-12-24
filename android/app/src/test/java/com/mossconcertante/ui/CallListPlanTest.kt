package com.mossconcertante.ui

import com.mossconcertante.audio.AudioFocusRequestOutcome
import com.mossconcertante.call.CallUiState
import com.mossconcertante.call.InteractionUi
import com.mossconcertante.call.TranscriptUi
import com.mossconcertante.protocol.InteractionRequest
import com.mossconcertante.protocol.ServerFrame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Layout-regression guard for "captions disappeared" (Android).
 *
 * The call screen used to be an outer Column whose fixed, non-scrollable header held the status
 * card with THREE always-expanded multi-line audio diagnostics plus optional warning / focus /
 * error banners, and whose caption LazyColumn was the only `weight(1f)` child. On a small screen,
 * a large font scale or whenever a banner appeared, the weighted caption area was squeezed to
 * zero height: the user heard audio but saw no subtitle.
 *
 * The fix puts the WHOLE call screen into one LazyColumn (status header, banners, pending
 * credential / interaction cards and captions are all rows of that list, in this order). These
 * pure JVM tests pin the row plan and the auto-scroll index that the Compose code consumes.
 */
class CallListPlanTest {

    private fun transcript(id: Long, text: String = "字幕$id", role: String = "assistant", at: Long = 1000L + id) =
        TranscriptUi(id, role, text, at)

    @Test
    fun emptyCallStillListsTheCaptionSectionAsTrailingRows() {
        val plan = callListPlan(CallUiState())
        assertEquals(listOf("status-header", "transcript-header", "transcript-empty"), plan.map { it.key })
        assertTrue("no caption bubble exists before the first line", plan.none { it is CallListRow.Transcript })
        assertNull(callListAutoScrollIndex(CallUiState()))
    }

    @Test
    fun allThreeBannersStayInTheSameListAndCaptionsRemainTheTrailingRows() {
        val state = CallUiState(
            audioFocusNotice = "音频焦点被其他应用占用",
            audioFocusLost = true,
            focusRequestResult = AudioFocusRequestOutcome.FAILED,
            warning = "上行音频被网关拒绝",
            lastError = "通话即将结束：设备令牌失效",
            transcripts = listOf(transcript(1), transcript(2)),
        )
        val plan = callListPlan(state)
        assertEquals(
            listOf(
                "status-header",
                "banner-focus",
                "banner-warning",
                "banner-error",
                "transcript-header",
                "transcript:1",
                "transcript:2",
            ),
            plan.map { it.key },
        )
        // Captions are the last rows of the same scrollable list, never a squeezed sibling.
        assertTrue(plan.last() is CallListRow.Transcript)
        // Auto-scroll targets the NEWEST caption, not an index derived from transcripts.size.
        val index = callListAutoScrollIndex(state)
        assertEquals(6, index)
        assertEquals("transcript:2", plan[index!!].key)
        assertNotEquals(state.transcripts.size, index)
    }

    @Test
    fun warningBannerAloneShiftsTheAutoScrollIndexByTheRowsBeforeTheCaptions() {
        val state = CallUiState(
            warning = "提示横幅",
            transcripts = listOf(transcript(1), transcript(2), transcript(3)),
        )
        val plan = callListPlan(state)
        assertEquals(
            listOf("status-header", "banner-warning", "transcript-header", "transcript:1", "transcript:2", "transcript:3"),
            plan.map { it.key },
        )
        // Keeping the old `transcripts.size` (= 3) as a row index in the merged list would land
        // on caption #1, not the newest: rows before the captions shift every caption index.
        val index = callListAutoScrollIndex(state)!!
        assertEquals(5, index)
        assertEquals("transcript:3", plan[index].key)
        assertEquals("transcript:1", plan[state.transcripts.size].key)
    }

    @Test
    fun pendingCredentialRemindersAndInteractionsStayScrollableAboveCaptions() {
        val reminder = ServerFrame.CredentialRequest(
            requestId = "cred-1",
            ref = "SITE_PASSWORD",
            reason = "登录需要",
        )
        val request = InteractionRequest(
            requestId = "req-1",
            kind = "approval",
            sessionId = "s1",
            toolName = "run_command",
            payloadJson = "{}",
            createdAt = 1L,
        )
        val state = CallUiState(
            pendingCredentialRequests = listOf(reminder),
            interactions = listOf(InteractionUi(request)),
            transcripts = listOf(transcript(7, "仍然可见的字幕")),
        )
        val plan = callListPlan(state)
        assertEquals(
            listOf(
                "status-header",
                "credential-header",
                "credential:cred-1",
                "interaction:req-1",
                "transcript-header",
                "transcript:7",
            ),
            plan.map { it.key },
        )
        // While the owner is answering / entering a credential the list does not jump down to
        // captions (existing behaviour) ...
        assertNull(callListAutoScrollIndex(state))
        // ... but the caption rows are still part of the list and reachable by scrolling.
        val caption = plan.last() as CallListRow.Transcript
        assertEquals("仍然可见的字幕", caption.entry.text)
        assertEquals("assistant", caption.entry.role)
    }

    @Test
    fun autoScrollIndexTracksTheNewestCaptionInALongHistoryAndKeysStayUnique() {
        val transcripts = (1L..400L).map { transcript(it) }
        val state = CallUiState(warning = "提示", transcripts = transcripts)
        val plan = callListPlan(state)
        assertEquals(403, plan.size)
        val index = callListAutoScrollIndex(state)
        assertEquals(402, index)
        assertEquals("transcript:400", plan[index!!].key)
        assertEquals("all row keys are unique", plan.size, plan.map { it.key }.toSet().size)
        assertEquals(400, plan.count { it is CallListRow.Transcript })
        assertEquals("transcript:1", plan.first { it is CallListRow.Transcript }.key)
        // The row plan carries the exact entries from state, in arrival order.
        assertEquals(transcripts, plan.filterIsInstance<CallListRow.Transcript>().map { it.entry })
    }
}
