package com.mossconcertante.call

import com.mossconcertante.protocol.CredentialCaller
import com.mossconcertante.protocol.ServerFrame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CredentialReminderRuntimeTest {

    private fun notice(
        requestId: String,
        ref: String = "REF_$requestId",
        reason: String = "reason-$requestId",
        notifyCount: Long = 1L,
    ): ServerFrame.CredentialRequest = ServerFrame.CredentialRequest(
        requestId = requestId,
        ref = ref,
        reason = reason,
        caller = CredentialCaller(agentId = "agent-1", sessionId = "sess-1"),
        createdAt = 1_730_000_000_000L,
        lastRequestedAt = 1_730_000_000_000L,
        notifyCount = notifyCount,
    )

    private fun CallRuntime.ids(): List<String> = state.value.pendingCredentialRequests.map { it.requestId }

    @Test
    fun livePushesDedupeUpdateInPlaceAndResolvedRemoves() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onCredentialRequest(notice("cred_1", ref = "ALPHA"))
        runtime.onCredentialRequest(notice("cred_2", ref = "BETA"))
        runtime.onCredentialRequest(notice("cred_1", ref = "ALPHA", reason = "updated", notifyCount = 2))

        assertEquals(listOf("cred_1", "cred_2"), runtime.ids())
        assertEquals("updated", runtime.state.value.pendingCredentialRequests.first().reason)

        runtime.onCredentialRequestResolved("cred_1", "ALPHA")
        assertEquals(listOf("cred_2"), runtime.ids())
        // A resolved frame for an unknown reminder is harmless.
        runtime.onCredentialRequestResolved("cred_missing", "MISSING")
        assertEquals(listOf("cred_2"), runtime.ids())
    }

    @Test
    fun savedAndIgnoredCardsDisappearAndSnapshotMergeCannotResurrectThem() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onCredentialRequest(notice("cred_1", ref = "ALPHA"))
        runtime.onCredentialRequest(notice("cred_2", ref = "BETA"))
        runtime.onCredentialRequest(notice("cred_3", ref = "GAMMA"))

        runtime.onCredentialReminderSaved("cred_1")
        assertEquals(listOf("cred_2", "cred_3"), runtime.ids())
        runtime.dismissCredentialReminder("cred_2")
        assertEquals(listOf("cred_3"), runtime.ids())

        // Periodic re-notify of the ignored reminder (same requestId) stays hidden.
        runtime.onCredentialRequest(notice("cred_1", ref = "ALPHA", reason = "renotify", notifyCount = 5))
        assertEquals(listOf("cred_3"), runtime.ids())

        // Snapshot merge updates a still-pending card without duplicating or resurrecting settled ones.
        runtime.mergeCredentialRequestsSnapshot(
            listOf(
                notice("cred_1", ref = "ALPHA"),
                notice("cred_2", ref = "BETA"),
                notice("cred_3", ref = "GAMMA", reason = "from snapshot"),
            ),
        )
        assertEquals(listOf("cred_3"), runtime.ids())
        assertEquals("from snapshot", runtime.state.value.pendingCredentialRequests.single().reason)
    }

    @Test
    fun reconnectDropsVisibleCardsThenMergesSnapshotReplayWithoutResurrectingSettled() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onCredentialRequest(notice("cred_1", ref = "ALPHA"))
        runtime.onCredentialRequest(notice("cred_2", ref = "BETA"))
        runtime.onCredentialRequest(notice("cred_3", ref = "GAMMA"))
        runtime.onCredentialReminderSaved("cred_1")

        runtime.onTransportDropped()
        assertTrue(runtime.state.value.pendingCredentialRequests.isEmpty())
        runtime.onReconnecting(1, 1_000L)
        assertTrue(runtime.state.value.pendingCredentialRequests.isEmpty())

        // Reconnect: state first, then each pending reminder replay arrives as a normal frame.
        runtime.onConnected()
        runtime.onCallState("attached")
        runtime.onCredentialRequest(notice("cred_1", ref = "ALPHA"))
        runtime.onCredentialRequest(notice("cred_2", ref = "BETA", reason = "updated while offline"))
        runtime.onCredentialRequest(notice("cred_3", ref = "GAMMA"))
        assertEquals(listOf("cred_2", "cred_3"), runtime.ids())
        assertEquals("updated while offline", runtime.state.value.pendingCredentialRequests.first().reason)
    }

    @Test
    fun sessionStopClearsPendingAndSettledMemoryForTheNextCall() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onCredentialRequest(notice("cred_1", ref = "ALPHA"))
        runtime.dismissCredentialReminder("cred_1")
        runtime.onCredentialRequest(notice("cred_2", ref = "BETA"))
        runtime.onCredentialReminderSaved("cred_2")
        assertTrue(runtime.ids().isEmpty())

        runtime.onSessionStopped()
        assertTrue(runtime.ids().isEmpty())

        // A new call session has fresh settled memory (Host reminders may still be pending).
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onCredentialRequest(notice("cred_1", ref = "ALPHA"))
        runtime.onCredentialRequest(notice("cred_2", ref = "BETA"))
        assertEquals(listOf("cred_1", "cred_2"), runtime.ids())
    }
}
