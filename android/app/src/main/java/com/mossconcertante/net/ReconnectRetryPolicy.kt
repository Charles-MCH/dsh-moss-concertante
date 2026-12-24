package com.mossconcertante.net

import com.mossconcertante.protocol.Backoff

/**
 * Pure-Kotlin reconnect backoff state for [MossWebSocket] (N3), with an injectable clock.
 *
 * Why this exists: a successful WebSocket open used to reset `reconnectAttempt` immediately,
 * and a health-triggered recycle (`fastRecycle`, 150 ms) never raised it. A socket that
 * attached and then broke again ~150 ms later (congestion / backlog that the fast recycle did
 * not cure) therefore reconnected every ~150 ms forever, draining battery and hammering the
 * gateway, while a connection that died right after a successful handshake restarted the
 * normal backoff from 1 s every time.
 *
 * Rules:
 *  - Opening a socket NEVER clears the failure history by itself ([onOpened]).
 *  - A connection is "stable" only once it has stayed open for [stableOnlineMs] (5 s). Only a
 *    stable connection clears the failure counter and the health-recycle streak
 *    ([onStableTick], and re-checked at loss time in [onDisconnected]).
 *  - A connection lost before [stableOnlineMs] keeps the accumulated failure count, so the
 *    next reconnect uses the grown normal backoff.
 *  - A health recycle is counted in the healthy-recycle streak. The first [maxFastRecycles]
 *    consecutive health recycles keep the short [fastRecycleDelayMs] delay (still keyed on the
 *    unchanged failure counter so no normal backoff step is consumed). Once the streak is
 *    exhausted — the fast recycles clearly did not cure the link — the next recycle escalates
 *    to the normal exponential [Backoff.delayMs] and increments the failure count like any
 *    other failure.
 */
class ReconnectRetryPolicy(
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val stableOnlineMs: Long = DEFAULT_STABLE_ONLINE_MS,
    private val maxFastRecycles: Int = DEFAULT_MAX_FAST_RECYCLES,
    private val fastRecycleDelayMs: Long = DEFAULT_FAST_RECYCLE_DELAY_MS,
    private val delayForAttempt: (Int) -> Long = { Backoff.delayMs(it) },
) {
    /** One planned reconnect. */
    data class Plan(
        /** 1-based attempt ordinal shown to the user ("第 N 次重连"). */
        val attemptNumber: Int,
        val delayMs: Long,
        /** Token checked by `runReconnect` so a stale timer can never open a socket. */
        val scheduleKey: Int,
        /** True when this reconnect uses the short health-recycle delay. */
        val fastRecycle: Boolean,
    )

    /** Consecutive failures/backoff steps since the last stable connection. */
    var attempts: Int = 0
        private set

    /** Health-triggered recycles since the last stable connection (capped at [maxFastRecycles]). */
    var fastRecycles: Int = 0
        private set

    /** Wall-clock timestamp of the current socket's open (-1 while no connection is open). */
    private var openedAtMs: Long = -1L

    /** A socket handshake just completed. Never clears the failure history on its own. */
    fun onOpened() {
        openedAtMs = clock()
    }

    /**
     * Periodic check while the socket is open (MossWebSocket heartbeat tick). A connection that
     * stayed open for at least [stableOnlineMs] is stable: its failure history and health
     * recycle streak are cleared. Returns true when this call reset the counters.
     */
    fun onStableTick(): Boolean {
        val opened = openedAtMs
        if (opened < 0) return false
        if (clock() - opened < stableOnlineMs) return false
        if (attempts == 0 && fastRecycles == 0) return false
        attempts = 0
        fastRecycles = 0
        return true
    }

    /**
     * Plans the reconnect after the current connection was lost, failed or health-recycled.
     * A connection that was open for less than [stableOnlineMs] keeps the accumulated counters.
     */
    fun onDisconnected(fastRecycle: Boolean): Plan {
        val opened = openedAtMs
        openedAtMs = -1L
        if (opened >= 0 && clock() - opened >= stableOnlineMs) {
            attempts = 0
            fastRecycles = 0
        }
        if (fastRecycle && fastRecycles < maxFastRecycles) {
            fastRecycles += 1
            return Plan(
                attemptNumber = attempts + 1,
                delayMs = fastRecycleDelayMs,
                scheduleKey = attempts,
                fastRecycle = true,
            )
        }
        attempts += 1
        return Plan(
            attemptNumber = attempts,
            delayMs = delayForAttempt(attempts),
            scheduleKey = attempts,
            fastRecycle = false,
        )
    }

    /** Terminal failure / shutdown / new socket: forget all history. */
    fun reset() {
        attempts = 0
        fastRecycles = 0
        openedAtMs = -1L
    }

    companion object {
        /** A connection must stay open this long before it counts as stable (5 s). */
        const val DEFAULT_STABLE_ONLINE_MS = 5_000L
        /** Consecutive health recycles allowed at the short delay before escalating. */
        const val DEFAULT_MAX_FAST_RECYCLES = 3
        /** Short delay for recycling a still-working socket on health evidence (<= 200 ms). */
        const val DEFAULT_FAST_RECYCLE_DELAY_MS = 150L
    }
}
