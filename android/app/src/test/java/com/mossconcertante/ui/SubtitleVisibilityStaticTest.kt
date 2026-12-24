package com.mossconcertante.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Static source guard for the Android "captions disappeared" fix (Compose layout needs a device
 * for a real screenshot; the deterministic structure is pinned here, the visual result is on the
 * manual acceptance checklist).
 *
 * Regression: the active-call screen was an outer Column with a fixed, non-scrollable header
 * (StatusHeader + optional banners) and the caption LazyColumn as the only `weight(1f)` child.
 * c3731e8 added three always-expanded multi-line audio diagnostics to StatusHeader; on a small
 * screen / large font / with a banner the weighted caption area got zero height, so audio played
 * with no visible subtitle.
 *
 * What must stay true:
 *  - the audio diagnostics are collapsed by default (`rememberSaveable { mutableStateOf(false) }`),
 *    only the "诊断" toggle flips them, and the expanded preview is capped at 2 lines + ellipsis;
 *    the full text lives in a height-bounded scrollable dialog;
 *  - the long 打断/挂断 paragraph is no longer a permanent ControlBar child (it moved to a help
 *    dialog), so the bottom bar cannot grow into the caption viewport;
 *  - the whole call screen is ONE LazyColumn built from the pure `callListPlan` (status header,
 *    banners, pending cards and captions are rows of it), keeps a minimum height of 120dp, and
 *    follows the newest caption through `callListAutoScrollIndex` rather than
 *    `state.transcripts.size`.
 */
class SubtitleVisibilityStaticTest {

    private fun moduleFile(relative: String): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val candidate = File(dir, relative)
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        throw AssertionError("cannot locate $relative from ${File("").absolutePath}")
    }

    private fun mossApp(): String = moduleFile("src/main/java/com/mossconcertante/ui/MossApp.kt").readText()

    private fun section(source: String, startMarker: String, endMarker: String): String {
        val start = source.indexOf(startMarker)
        assertTrue("missing marker: $startMarker", start >= 0)
        val end = source.indexOf(endMarker, start + startMarker.length)
        assertTrue("missing end marker: $endMarker after $startMarker", end > start)
        return source.substring(start, end)
    }

    private fun statusHeader(): String = section(mossApp(), "private fun StatusHeader(", "private fun MiniChip(")

    @Test
    fun audioDiagnosticsAreCollapsedByDefaultAndOnlyTheToggleExpandsThem() {
        val status = statusHeader()
        assertTrue(
            "diagnostics collapse state defaults to false and survives recomposition/config change",
            status.contains("var showDiag by rememberSaveable { mutableStateOf(false) }"),
        )
        assertTrue(
            "the full-diagnostics dialog defaults to closed",
            status.contains("var showFullDiag by rememberSaveable { mutableStateOf(false) }"),
        )
        assertTrue("the toggle flips showDiag", status.contains("clickable { showDiag = !showDiag }"))
        val guardAt = status.indexOf("if (showDiag) {")
        assertTrue("the diagnostic preview is behind `if (showDiag)`", guardAt > 0)
        val beforeGuard = status.substring(0, guardAt)
        // Nothing diagnostic is composed before the opt-in guard: the three strings are only
        // computed into vals (cheap) and the collapsed row is a single-line summary.
        assertFalse("audio diagnostics line must not be composed while collapsed", beforeGuard.contains("Text(audioDiagLine"))
        assertFalse("track line must not be composed while collapsed", beforeGuard.contains("Text(trackLine"))
        assertFalse("build/focus line must not be composed while collapsed", beforeGuard.contains("Text(buildLine"))
        assertTrue("collapsed summary stays on one line", beforeGuard.contains("maxLines = 1"))
        assertTrue(
            "collapsed row is just a compact summary (received frames / played chunks)",
            beforeGuard.contains("诊断：收 \${state.receivedAudioFrames} 帧 · 播 \${state.playedChunks} 块"),
        )
    }

    @Test
    fun expandedDiagnosticPreviewIsBoundedToTwoLinesWithEllipsis() {
        val status = statusHeader()
        for (name in listOf("audioDiagLine", "trackLine", "buildLine")) {
            val bounded = "Text($name, style = diagStyle, color = diagColor, maxLines = 2, overflow = TextOverflow.Ellipsis)"
            assertTrue("$name preview must be maxLines=2 with ellipsis: $bounded", status.contains(bounded))
        }
        val guardAt = status.indexOf("if (showDiag) {")
        val dialogAt = status.indexOf("if (showFullDiag) {")
        assertTrue(dialogAt > guardAt)
        // No diagnostic text outside the guarded preview / the full-text dialog.
        val previewBlock = status.substring(guardAt, status.indexOf("if (state.phase == TransportPhase.CONNECTING", guardAt))
        assertEquals("two-line preview: audioDiagLine", 1, Regex("Text\\(audioDiagLine, style = diagStyle").findAll(previewBlock).count())
        assertEquals("two-line preview: trackLine", 1, Regex("Text\\(trackLine, style = diagStyle").findAll(previewBlock).count())
        assertEquals("two-line preview: buildLine", 1, Regex("Text\\(buildLine, style = diagStyle").findAll(previewBlock).count())
    }

    @Test
    fun fullDiagnosticsRemainAvailableInAHeightBoundedScrollableDialog() {
        val status = statusHeader()
        assertTrue("full diagnostics are opt-in behind their own dialog state", status.contains("if (showFullDiag) {"))
        assertTrue(
            "the full-text dialog scrolls inside a bounded height (cannot push the caption list)",
            status.contains("Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState())"),
        )
        val dialog = status.substring(status.indexOf("if (showFullDiag) {"), status.indexOf("if (showHelp) {"))
        for (name in listOf("audioDiagLine", "trackLine", "buildLine")) {
            assertTrue("full text of $name is shown in the dialog", dialog.contains("Text($name, style = MaterialTheme.typography.bodySmall)"))
        }
    }

    @Test
    fun longInterruptAndHangupExplanationsMovedOutOfThePermanentControlBar() {
        val source = mossApp()
        val control = section(source, "private fun ControlBar(", "// Shared small pieces")
        assertFalse("ControlBar no longer renders the long explanation paragraph", control.contains("打断：清空本地播放队列"))
        assertFalse("ControlBar no longer renders the desktop hang-up sentence", control.contains("桌面端同步挂断"))
        // The bar itself only contains the three button labels (静音/取消静音, 打断, 挂断).
        assertEquals("ControlBar only renders the three button labels", 3, Regex("\\bText\\(").findAll(control).count())
        // The copy is still reachable from the help dialog opened in StatusHeader.
        val status = statusHeader()
        assertTrue("help dialog is opt-in", status.contains("if (showHelp) {"))
        assertTrue("help dialog keeps the interrupt explanation", status.contains("打断：清空本地播放队列并上报已真实播放的毫秒数"))
        assertTrue("help dialog keeps the hang-up / desktop sync explanation", status.contains("桌面端同步挂断"))
        assertTrue("the help entry point is a compact one-line label", status.contains("clickable { showHelp = true }"))
    }

    @Test
    fun callScreenIsOneScrollableListWithAMinimumHeightAndCaptionsBuiltFromThePlan() {
        val call = section(mossApp(), "private fun CallScreen(", "private fun StatusHeader(")
        assertEquals(
            "exactly one LazyColumn on the active-call screen (status + banners + cards + captions all rows of it)",
            1,
            Regex("LazyColumn\\(").findAll(call).count(),
        )
        assertTrue(
            "the single list is the weighted child and keeps a 120dp floor (never collapses to zero height)",
            call.contains("modifier = Modifier.weight(1f).fillMaxWidth().heightIn(min = 120.dp)"),
        )
        assertTrue(
            "rows come from the pure callListPlan consumed by CallListPlanTest",
            call.contains("items(callListPlan(state), key = { it.key })"),
        )
        for (row in listOf(
            "CallListRow.StatusHeader",
            "CallListRow.FocusBanner",
            "CallListRow.WarningBanner",
            "CallListRow.ErrorBanner",
            "CallListRow.CredentialHeader",
            "CallListRow.TranscriptHeader",
            "CallListRow.TranscriptEmpty",
            "is CallListRow.Transcript",
        )) {
            assertTrue("$row is rendered inside the single LazyColumn", call.contains(row))
        }
        // Banners must not be composed outside the LazyColumn items loop: between the LazyColumn's
        // closing brace and ControlBar(...) there is nothing but the ControlBar call.
        val betweenListAndBar = call.substring(call.indexOf("ControlBar("))
        assertFalse("no Banner is composed as a fixed sibling outside the list", betweenListAndBar.contains("Banner("))
        // Auto-scroll follows the newest caption via the plan index (old transcripts.size index gone).
        assertTrue(call.contains("val lastIndex = callListAutoScrollIndex(state)"))
        assertTrue(call.contains("if (lastIndex != null) listState.animateScrollToItem(lastIndex)"))
        assertFalse("old off-by-rows index must be gone", call.contains("val lastIndex = state.transcripts.size"))
        // The old fixed outer Column that wrapped StatusHeader + banners is gone.
        assertFalse(
            "no fixed header Column before the list",
            call.contains("Column(\n            Modifier.padding(horizontal = 16.dp),\n            verticalArrangement = Arrangement.spacedBy(8.dp),\n        )"),
        )
    }

    @Test
    fun callRuntimeStillDedupesReplayedSnapshotLines() {
        val runtime = moduleFile("src/main/java/com/mossconcertante/call/CallRuntime.kt").readText()
        val onTranscript = section(runtime, "fun onTranscript(role: String, text: String, at: Long) {", "// ---- Pending interactions")
        assertTrue(
            "onTranscript ignores a (role,text,at) triple already held (gateway snapshot replay)",
            onTranscript.contains("if (s.transcripts.any { it.role == role && it.text == text && it.at == at }) return"),
        )
        assertTrue("new lines are still appended after the dedupe guard", onTranscript.contains("val next = s.transcripts + TranscriptUi(nextTranscriptId++, role, text, at)"))
    }
}
