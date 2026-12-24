package com.mossconcertante.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CredentialReminderStoreTest {

    private fun notice(
        requestId: String,
        ref: String = "REF_$requestId",
        reason: String = "reason-$requestId",
        notifyCount: Long? = 1L,
    ): ServerFrame.CredentialRequest = ServerFrame.CredentialRequest(
        requestId = requestId,
        ref = ref,
        reason = reason,
        caller = CredentialCaller(sessionId = "sess-1"),
        createdAt = 1_730_000_000_000L,
        lastRequestedAt = 1_730_000_000_000L,
        notifyCount = notifyCount,
    )

    private fun ids(store: CredentialReminderStore): List<String> = store.pending().map { it.requestId }

    @Test
    fun addsAndDedupesByRequestIdUpdatingInPlace() {
        val store = CredentialReminderStore()
        val alpha = notice("cred_a", ref = "ALPHA", reason = "first")
        val beta = notice("cred_b", ref = "BETA", reason = "second")
        assertTrue(store.onRequest(alpha))
        assertTrue(store.onRequest(beta))
        assertEquals(listOf(alpha, beta), store.pending())

        val updated = notice("cred_a", ref = "ALPHA", reason = "updated", notifyCount = 3)
        assertTrue(store.onRequest(updated))
        assertEquals(listOf(updated, beta), store.pending())
        // An identical re-broadcast is a no-op and never stacks a duplicate card.
        assertFalse(store.onRequest(updated))
        assertEquals(2, store.pending().size)
        // pending() returns a defensive copy.
        val copy = store.pending().toMutableList()
        copy.clear()
        assertEquals(2, store.pending().size)
    }

    @Test
    fun dedupesByRefWhenTheRequestIdChanges() {
        val store = CredentialReminderStore()
        store.onRequest(notice("cred_1", ref = "SHARED", reason = "old"))
        store.onRequest(notice("cred_2", ref = "OTHER", reason = "other"))
        assertTrue(store.onRequest(notice("cred_3", ref = "SHARED", reason = "new")))
        assertEquals(listOf("cred_3", "cred_2"), ids(store))
        assertEquals("new", store.pending().first().reason)
    }

    @Test
    fun resolvedRemovesByRequestIdOrRefAndBlocksResurrection() {
        val store = CredentialReminderStore()
        store.onRequest(notice("cred_1", ref = "ALPHA"))
        store.onRequest(notice("cred_2", ref = "BETA"))
        store.onRequest(notice("cred_3", ref = "GAMMA"))

        // Matches by requestId even when the ref differs.
        assertTrue(store.onResolved("cred_1", "SOMETHING_ELSE"))
        assertEquals(listOf("cred_2", "cred_3"), ids(store))
        // Matches by ref even when the requestId differs (one reminder per ref).
        assertTrue(store.onResolved("cred_unknown", "GAMMA"))
        assertEquals(listOf("cred_2"), ids(store))
        // Already removed -> no change.
        assertFalse(store.onResolved("cred_1", "ALPHA"))

        // Late broadcasts / snapshot replays cannot resurrect resolved reminders.
        assertFalse(store.onRequest(notice("cred_1", ref = "ALPHA")))
        assertFalse(store.onRequest(notice("cred_3", ref = "GAMMA", reason = "updated")))
        assertFalse(store.mergeSnapshot(listOf(notice("cred_1", ref = "ALPHA"), notice("cred_3", ref = "GAMMA"))))
        assertEquals(listOf("cred_2"), ids(store))

        // A genuinely new reminder cycle (new requestId) for the same ref shows again.
        assertTrue(store.onRequest(notice("cred_9", ref = "ALPHA", reason = "again")))
        assertEquals(listOf("cred_2", "cred_9"), ids(store))
    }

    @Test
    fun savedReminderDisappearsAndCannotBeResurrected() {
        val store = CredentialReminderStore()
        store.onRequest(notice("cred_1", ref = "ALPHA"))
        store.onRequest(notice("cred_2", ref = "BETA"))

        assertTrue(store.onSaved("cred_1"))
        assertEquals(listOf("cred_2"), ids(store))
        assertFalse(store.onSaved("cred_1")) // idempotent
        assertFalse(store.onRequest(notice("cred_1", ref = "ALPHA", notifyCount = 9)))
        assertFalse(store.mergeSnapshot(listOf(notice("cred_1", ref = "ALPHA"))))
        assertEquals(listOf("cred_2"), ids(store))
        // Other reminders keep working normally.
        assertTrue(store.onRequest(notice("cred_2", ref = "BETA", reason = "fresh")))
        assertEquals("fresh", store.pending().single().reason)
    }

    @Test
    fun localIgnoreHidesForTheSessionWithoutConsumingNewRequestIds() {
        val store = CredentialReminderStore()
        store.onRequest(notice("cred_1", ref = "ALPHA"))
        store.onRequest(notice("cred_2", ref = "BETA"))

        assertTrue(store.onDismissed("cred_1"))
        assertEquals(listOf("cred_2"), ids(store))
        assertFalse(store.onDismissed("cred_1")) // idempotent

        // Periodic re-notify with the same requestId does not pop the ignored card back.
        assertFalse(store.onRequest(notice("cred_1", ref = "ALPHA", reason = "still pending", notifyCount = 4)))
        assertFalse(store.mergeSnapshot(listOf(notice("cred_1", ref = "ALPHA"))))
        assertEquals(listOf("cred_2"), ids(store))

        // A new reminder cycle (new requestId, e.g. after Host TTL) shows again.
        assertTrue(store.onRequest(notice("cred_9", ref = "ALPHA", reason = "later")))
        assertEquals(listOf("cred_2", "cred_9"), ids(store))

        // Transport loss clears visible cards but keeps settled memory across reconnect.
        assertTrue(store.clearPending())
        assertTrue(store.pending().isEmpty())
        assertFalse(store.onRequest(notice("cred_1", ref = "ALPHA")))
        assertTrue(store.onRequest(notice("cred_2", ref = "BETA")))

        // A new call session forgets settled ids: the Host reminder can be shown again.
        store.reset()
        assertTrue(store.pending().isEmpty())
        assertTrue(store.onRequest(notice("cred_1", ref = "ALPHA")))
    }

    @Test
    fun mergeSnapshotAppendsUpdatesAndIsIdempotent() {
        val store = CredentialReminderStore()
        store.onRequest(notice("cred_1", ref = "ALPHA", reason = "old"))

        val snapshot = listOf(
            notice("cred_1", ref = "ALPHA", reason = "new"),
            notice("cred_2", ref = "BETA"),
            notice("cred_3", ref = "GAMMA"),
        )
        assertTrue(store.mergeSnapshot(snapshot))
        assertEquals(listOf("cred_1", "cred_2", "cred_3"), ids(store))
        assertEquals("new", store.pending().first().reason)
        // Replaying the identical snapshot does not duplicate or reorder anything.
        assertFalse(store.mergeSnapshot(snapshot))
        assertEquals(3, store.pending().size)
    }

    @Test
    fun pendingAndSettledMemoryAreBounded() {
        val store = CredentialReminderStore(maxPending = 2, maxSettled = 2)
        assertTrue(store.onRequest(notice("cred_1", ref = "A")))
        assertTrue(store.onRequest(notice("cred_2", ref = "B")))
        assertTrue(store.onRequest(notice("cred_3", ref = "C")))
        // Oldest visible card is dropped once the pending cap is exceeded.
        assertEquals(listOf("cred_2", "cred_3"), ids(store))

        // Settled ids evict the least-recently-settled entry; re-settling refreshes recency.
        store.onResolved("cred_x", "NONE")
        store.onResolved("cred_y", "NONE")
        store.onResolved("cred_x", "NONE") // cred_y is now the oldest
        store.onResolved("cred_z", "NONE") // evicts cred_y, keeps cred_x + cred_z
        assertFalse(store.onRequest(notice("cred_x", ref = "X")))
        assertTrue(store.onRequest(notice("cred_y", ref = "Y")))
        assertEquals(listOf("Y"), store.pending().map { it.ref }.filter { it == "Y" || it == "X" })
    }
}
