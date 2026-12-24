package com.mossconcertante.protocol

import kotlin.random.Random

/**
 * Reconnect backoff: 1s, 2s, 4s, 8s, 16s, then 30s cap, with 0..20% additive jitter.
 * The final delay never exceeds [MAX_MS] (so even the capped step stays at <= 30s).
 */
object Backoff {
    const val BASE_MS = 1_000L
    const val MAX_MS = 30_000L
    private const val JITTER_FRACTION = 0.2

    /** attempt is 1-based: the delay before reconnect attempt N. */
    fun baseDelayMs(attempt: Int): Long {
        var delay = BASE_MS
        repeat((attempt - 1).coerceAtLeast(0)) {
            delay = (delay * 2).coerceAtMost(MAX_MS)
        }
        return delay.coerceAtMost(MAX_MS)
    }

    fun delayMs(attempt: Int, random: Random = Random.Default): Long {
        val base = baseDelayMs(attempt)
        if (base >= MAX_MS) return MAX_MS
        val jitter = (base * JITTER_FRACTION * random.nextDouble()).toLong()
        return (base + jitter).coerceAtMost(MAX_MS)
    }
}
