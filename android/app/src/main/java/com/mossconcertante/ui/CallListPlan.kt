package com.mossconcertante.ui

import com.mossconcertante.call.CallUiState
import com.mossconcertante.call.InteractionUi
import com.mossconcertante.call.TranscriptUi
import com.mossconcertante.protocol.ServerFrame

/**
 * One row of the active-call screen.
 *
 * The whole call screen is a SINGLE [androidx.compose.foundation.lazy.LazyColumn] whose rows are
 * produced by [callListPlan]: status header, banners, pending interactions / credential reminders
 * and the live captions all live in that one list. Captions are therefore never a weighted
 * leftover that can be squeezed to zero height by a tall status header or by banners (the
 * subtitle-loss regression: c3731e8's always-expanded multi-line audio diagnostics, plus
 * warning / audio-focus / error banners, sat in the non-scrollable outer Column while the
 * caption LazyColumn was the only weighted child).
 *
 * Keeping the ordering in a pure function lets the JVM tests pin:
 *  - captions are always part of the list (empty placeholder when there is no line yet);
 *  - banners and pending cards are rows of the same scrollable list, never siblings that steal
 *    the caption's height;
 *  - the auto-scroll target index always matches the row that is actually rendered.
 */
sealed interface CallListRow {
    /** Stable key for `items(plan, key = ...)`; keeps the existing keys of the old caption list. */
    val key: String

    data object StatusHeader : CallListRow {
        override val key: String = "status-header"
    }

    data object FocusBanner : CallListRow {
        override val key: String = "banner-focus"
    }

    data object WarningBanner : CallListRow {
        override val key: String = "banner-warning"
    }

    data object ErrorBanner : CallListRow {
        override val key: String = "banner-error"
    }

    data object CredentialHeader : CallListRow {
        override val key: String = "credential-header"
    }

    data class Credential(val notice: ServerFrame.CredentialRequest) : CallListRow {
        override val key: String get() = "credential:${notice.requestId}"
    }

    data class Interaction(val item: InteractionUi) : CallListRow {
        override val key: String get() = "interaction:${item.request.requestId}"
    }

    data object TranscriptHeader : CallListRow {
        override val key: String = "transcript-header"
    }

    data object TranscriptEmpty : CallListRow {
        override val key: String = "transcript-empty"
    }

    data class Transcript(val entry: TranscriptUi) : CallListRow {
        override val key: String get() = "transcript:${entry.id}"
    }
}

/**
 * Pure row list of the active-call screen, top to bottom:
 * status header → focus banner → warning banner → error banner → credential reminders →
 * pending interactions → caption header → caption placeholder or caption bubbles.
 *
 * Captions are ALWAYS the trailing rows, so the newest line is the final row even when banners
 * and pending cards are visible at the same time.
 */
fun callListPlan(state: CallUiState): List<CallListRow> {
    val rows = ArrayList<CallListRow>()
    rows += CallListRow.StatusHeader
    if (state.audioFocusNotice != null) rows += CallListRow.FocusBanner
    if (state.warning != null) rows += CallListRow.WarningBanner
    if (state.lastError != null) rows += CallListRow.ErrorBanner
    if (state.pendingCredentialRequests.isNotEmpty()) {
        rows += CallListRow.CredentialHeader
        for (notice in state.pendingCredentialRequests) rows += CallListRow.Credential(notice)
    }
    for (item in state.interactions) rows += CallListRow.Interaction(item)
    rows += CallListRow.TranscriptHeader
    if (state.transcripts.isEmpty()) {
        rows += CallListRow.TranscriptEmpty
    } else {
        for (entry in state.transcripts) rows += CallListRow.Transcript(entry)
    }
    return rows
}

/**
 * Index the caption list should follow when a new finalized caption line arrives.
 *
 * Returns null while an interaction or a credential reminder is pending (the owner is looking at
 * the top of the list; the existing behaviour scrolled to the cards instead) and when there is
 * no caption yet. Otherwise it is the index of the NEWEST caption row in [callListPlan] — note
 * this is NOT `transcripts.size`: banners / credential rows / interactions are list rows too, so
 * the old `animateScrollToItem(transcripts.size)` offset scrolled to the wrong row once those
 * rows were folded into the same list.
 */
fun callListAutoScrollIndex(state: CallUiState): Int? {
    if (state.transcripts.isEmpty()) return null
    if (state.interactions.isNotEmpty() || state.pendingCredentialRequests.isNotEmpty()) return null
    return callListPlan(state).indexOfLast { it is CallListRow.Transcript }
}
