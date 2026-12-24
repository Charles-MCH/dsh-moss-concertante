package com.mossconcertante.protocol

/**
 * Pure JVM bookkeeping for pending credential-entry reminders
 * (`credential-request` / `credentialRequestResolved`, docs/client-protocol.md §4.2).
 *
 * The store is deliberately independent of Android and of transport so it can be unit
 * tested directly. It holds only sanitized reminder metadata (ref/reason/caller); it never
 * sees, stores or logs a credential value.
 *
 * Semantics:
 *  - One card per ref and per requestId. A repeated [ServerFrame.CredentialRequest] with
 *    the same requestId updates the existing card in place; a notice for a ref that is
 *    already shown replaces the older card (the gateway keeps one reminder per ref).
 *  - A `credentialRequestResolved` frame removes matching cards and remembers the
 *    requestId so a late/overlapping snapshot cannot resurrect them.
 *  - Saving from a card and local "ignore" both hide the card immediately and remember the
 *    requestId for the rest of this call session.
 *  - Reconnect snapshots replay live reminders; merging them never stacks duplicates,
 *    never resurrects a solved/saved/ignored requestId, and follows the snapshot order
 *    for newly added cards.
 *  - Memory is bounded: at most [maxPending] visible cards and [maxSettled] remembered ids.
 *
 * Not thread-safe by itself: the owner ([com.mossconcertante.call.CallRuntime]) serializes
 * every call under its lock.
 */
class CredentialReminderStore(
    private val maxPending: Int = MAX_PENDING,
    private val maxSettled: Int = MAX_SETTLED,
) {
    private val pending = ArrayList<ServerFrame.CredentialRequest>()
    private val settled = LinkedHashSet<String>()

    init {
        require(maxPending >= 1) { "maxPending must be >= 1" }
        require(maxSettled >= 1) { "maxSettled must be >= 1" }
    }

    /** Copy of the currently visible reminders, in display order. */
    fun pending(): List<ServerFrame.CredentialRequest> = pending.toList()

    /**
     * Adds a new reminder, or updates the existing card with the same requestId / ref.
     * Returns true when the visible list changed. A requestId that was resolved, saved or
     * locally ignored in this call session is ignored here (no resurrection).
     */
    fun onRequest(frame: ServerFrame.CredentialRequest): Boolean {
        if (frame.requestId in settled) return false
        val sameRequest = pending.indexOfFirst { it.requestId == frame.requestId }
        if (sameRequest >= 0) {
            if (pending[sameRequest] == frame) return false
            pending[sameRequest] = frame
            return true
        }
        val sameRef = pending.indexOfFirst { it.ref == frame.ref }
        if (sameRef >= 0) {
            if (pending[sameRef] == frame) return false
            pending[sameRef] = frame
            return true
        }
        pending.add(frame)
        while (pending.size > maxPending) pending.removeAt(0)
        return true
    }

    /**
     * Handles `credentialRequestResolved{requestId, ref}`: removes cards matching either
     * the requestId or the ref and remembers the removed requestIds so a replayed snapshot
     * cannot bring them back.
     */
    fun onResolved(requestId: String, ref: String): Boolean {
        settle(requestId)
        var changed = false
        val iterator = pending.iterator()
        while (iterator.hasNext()) {
            val notice = iterator.next()
            if (notice.requestId == requestId || notice.ref == ref) {
                settle(notice.requestId)
                iterator.remove()
                changed = true
            }
        }
        return changed
    }

    /** The owner saved the credential from this card: hide now and do not resurrect. */
    fun onSaved(requestId: String): Boolean {
        settle(requestId)
        return pending.removeAll { it.requestId == requestId }
    }

    /**
     * Local-only "ignore" (gateway v1 has no HTTP dismiss endpoint): hide the card for the
     * rest of this call session. The Host reminder is untouched, so a new call session (or
     * a new requestId) shows it again.
     */
    fun onDismissed(requestId: String): Boolean {
        settle(requestId)
        return pending.removeAll { it.requestId == requestId }
    }

    /**
     * Merges reconnect snapshot frames (or any replay batch) through the same dedupe rules
     * as live pushes. Returns true when the visible list changed.
     */
    fun mergeSnapshot(items: List<ServerFrame.CredentialRequest>): Boolean {
        var changed = false
        for (item in items) {
            if (onRequest(item)) changed = true
        }
        return changed
    }

    /** Drops visible cards when the transport is lost; settled ids survive for reconnect. */
    fun clearPending(): Boolean {
        if (pending.isEmpty()) return false
        pending.clear()
        return true
    }

    /** Full reset when a call session starts/stops: visible cards and settled memory. */
    fun reset() {
        pending.clear()
        settled.clear()
    }

    private fun settle(requestId: String) {
        if (requestId.isEmpty()) return
        // Re-insert to keep the set in least-recently-settled order for eviction.
        settled.remove(requestId)
        settled.add(requestId)
        while (settled.size > maxSettled) {
            val iterator = settled.iterator()
            if (!iterator.hasNext()) break
            iterator.next()
            iterator.remove()
        }
    }

    companion object {
        const val MAX_PENDING = 100
        const val MAX_SETTLED = 512
    }
}
