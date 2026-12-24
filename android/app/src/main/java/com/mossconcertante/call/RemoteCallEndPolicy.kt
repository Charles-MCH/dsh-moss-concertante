package com.mossconcertante.call

/**
 * Pure policy deciding when a downlink `state` frame means "the Host ended the shared call"
 * so the phone must tear down locally (desktop hung up → Host idle → gateway broadcasts
 * `state` → phone cleans up WITHOUT calling `/control/call.stop` again).
 *
 * Why this is not simply "state == idle":
 *  - The WebSocket handshake snapshot is sent immediately on open and is usually
 *    `{type:"state",state:"idle"}` BEFORE the phone's `POST /control/call.start` has
 *    created/joined the Host call. Treating that snapshot as a hang-up would abort the
 *    start handshake (and a delayed snapshot frame can even arrive after call.start).
 *  - Therefore the policy arms only after a *live* state frame
 *    (connecting / attached / paused / reconnecting) has been observed on this session.
 *  - A terminal state (idle / offline) ends the session only when the policy is armed AND
 *    the local call is active (call.start confirmed + local audio started). `error` is
 *    NOT terminal (it may be a recoverable Host error / reconfigure backoff; the Host
 *    also broadcasts `reconnecting`, which is a live state).
 *  - Unknown state values are ignored. The decision is one-shot.
 */
class RemoteCallEndPolicy {
    private var armed = false
    private var ended = false

    /**
     * Feed one `state` frame value. Returns true exactly once when this frame should
     * trigger local hang-up cleanup.
     */
    fun onStateFrame(state: String, callActive: Boolean): Boolean {
        if (ended) return false
        if (state in LIVE_STATES) {
            armed = true
            return false
        }
        if (state in TERMINAL_STATES && armed && callActive) {
            ended = true
            return true
        }
        return false
    }

    companion object {
        /** Host CallState values that mean the single shared MOSS call is live. */
        val LIVE_STATES = setOf("connecting", "attached", "paused", "reconnecting")

        /**
         * Host CallState values that mean the shared call is over. `error` is deliberately
         * NOT terminal: the Host may broadcast a recoverable `error` (e.g. during
         * reconfigure backoff, which is also signalled as `reconnecting`), and treating it
         * as a hang-up would tear down a live call. Only an explicit idle/offline ends it.
         */
        val TERMINAL_STATES = setOf("idle", "offline")
    }
}
