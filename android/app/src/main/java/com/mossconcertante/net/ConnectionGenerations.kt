package com.mossconcertante.net

import java.util.concurrent.atomic.AtomicLong

/**
 * Process-wide monotonic allocator for WebSocket connection generations.
 *
 * A per-socket counter that restarts at 1 after every reconnect or new call session can
 * collide with the generation a stale playback thread or late receipt still refers to.
 * A single process-wide counter never reuses a value, so `sendReceipt`, PlaybackEngine
 * and the `audio`/`audioEnd`/`Malformed` paths can compare generations safely.
 */
object ConnectionGenerations {
    private val next = AtomicLong(0L)

    /** Returns a strictly increasing positive generation. */
    fun next(): Long = next.incrementAndGet()
}
