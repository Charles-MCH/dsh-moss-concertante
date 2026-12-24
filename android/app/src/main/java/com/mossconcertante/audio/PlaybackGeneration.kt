package com.mossconcertante.audio

/**
 * Guard that ties playback state (queue, ledger, receipts) to exactly one connection
 * generation. Generations come from [com.mossconcertante.net.ConnectionGenerations], which
 * is process-wide and strictly monotonic, so neither a reconnect nor a brand-new call
 * session can ever reuse a generation that an old playback thread still holds.
 *
 * The `current` value is read/written only under the PlaybackEngine lock in production;
 * it is volatile so helper checks are safe to read from any thread.
 */
class PlaybackGeneration {
    @Volatile
    var current: Long = NONE
        private set

    /** Installs a fresh generation. Returns true when it differs from the previous one. */
    fun connect(gen: Long): Boolean {
        require(gen > 0) { "generation must be positive" }
        val changed = current != gen
        current = gen
        return changed
    }

    fun disconnect() {
        current = NONE
    }

    /** True only for the generation currently owning playback. */
    fun owns(gen: Long): Boolean = gen > 0 && gen == current

    companion object {
        const val NONE = -1L
    }
}
