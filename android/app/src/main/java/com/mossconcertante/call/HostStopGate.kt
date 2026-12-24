package com.mossconcertante.call

import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Process-wide gate coordinating an explicit hang-up's in-flight `POST /control/call.stop`
 * with the next call's `POST /control/call.start` (M-3 client-side fallback).
 *
 * The primary protection against a late stop killing a newer call is `expectedEpoch` on
 * `POST /control/call.stop` (the gateway refuses to stop a newer call generation and
 * answers `{ok:true, stopped:false, reason:"epoch-mismatch"}`). A legacy gateway that
 * ignores `expectedEpoch` would still apply a stop that arrives after a new start, so a
 * new `call.start` additionally waits (bounded) for the previous stop request to settle.
 */
class HostStopGate {
    private val lock = Any()
    private var inFlight = 0

    /** Called synchronously when a stop request is about to be launched. */
    fun begin() {
        synchronized(lock) { inFlight++ }
    }

    /** Called from the stop request's `finally` block (success, failure, timeout, cancel). */
    fun end() {
        synchronized(lock) { if (inFlight > 0) inFlight-- }
    }

    fun isIdle(): Boolean = synchronized(lock) { inFlight == 0 }

    fun inFlightCount(): Int = synchronized(lock) { inFlight }

    /** Waits until no stop request is in flight, bounded by [timeoutMs]; never throws on timeout. */
    suspend fun awaitIdle(timeoutMs: Long = DEFAULT_WAIT_MS, pollMs: Long = 25L) {
        if (isIdle()) return
        withTimeoutOrNull(timeoutMs) {
            while (!isIdle()) delay(pollMs)
        }
    }

    companion object {
        /**
         * Covers the WHOLE worst-case stop, not just one attempt: MossApi's single total
         * budget (2.5 s, shared by both attempts of the immediate-failure retry) plus the
         * [HangupCoordinator.HOST_STOP_TIMEOUT_MS] outer bound (3 s), with 500 ms of
         * scheduling slack so a retry that is still in flight can never observe the next
         * `call.start` being sent before it settles.
         */
        const val DEFAULT_WAIT_MS = HangupCoordinator.HOST_STOP_TIMEOUT_MS + 500L

        /** Shared instance used by production HangupCoordinator/CallStartCoordinator. */
        val processWide: HostStopGate = HostStopGate()
    }
}
