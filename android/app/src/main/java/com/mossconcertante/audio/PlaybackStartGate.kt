package com.mossconcertante.audio

/** Diagnostics snapshot of the bounded first-playback start gate (numbers / ASCII enum only). */
internal data class PlaybackGateSnapshot(
    /**
     * Actual wait in ms: final wait once released, live elapsed time while still waiting,
     * 0 when the gate never held playback.
     */
    val waitedMs: Long = 0L,
    /**
     * ASCII enum: "" (never held: non-Bluetooth target or Bluetooth route already effective),
     * `bt-route-pending` (currently waiting for a Bluetooth route),
     * `bt-route-settling` (READY observed, waiting for it to stay stable),
     * `bt-retry-wait` (temporary non-Bluetooth fallback while a budgeted Bluetooth retry
     * is still scheduled), `bt-route-ready`, `bt-output-routed`, `bt-route-fallback`,
     * `timeout`.
     */
    val reason: String = "",
    /** True only when the bounded wait elapsed and playback was released by the timeout. */
    val timedOut: Boolean = false,
    /** True while playback is still being held for this gate. */
    val waiting: Boolean = false,
)

/**
 * D: pure-Kotlin bounded start gate for the FIRST playback of a call whose target microphone
 * is Bluetooth.
 *
 * Why: even with the SCO readiness / dropped-link fixes, a TTS greeting can reach the playback
 * engine before Bluetooth SCO is actually live. Legacy MODE_IN_COMMUNICATION + speaker off +
 * no active SCO makes AudioPolicy pick the built-in earpiece for that window. The user chose
 * to delay the first utterance (bounded) instead of letting it leak into the earpiece.
 *
 * Rules:
 *  - Only a Bluetooth target ([isBluetoothTarget]) can arm a wait. Built-in / wired / USB
 *    targets never wait: [arm] returns false and playback starts exactly as before.
 *  - A Bluetooth target waits until real ground truth is observed: the SCO/communication
 *    route is ready (CONNECTED broadcast for this attempt or AudioRecord routed-device match,
 *    carried by [MicRouteUpdate.scoReady]/[MicRouteUpdate.bluetoothRoute]) or the REAL
 *    playback output route is a Bluetooth device.
 *  - READY is not sufficient on its own: it must stay stable for [readyStableMs] (default
 *    250 ms). Android 11 legacy SCO can broadcast CONNECTED and then DISCONNECTED right after
 *    the first codec setup; a DISCONNECTED / non-ready update inside the window revokes the
 *    candidate and keeps holding. The caller drives the window check via
 *    [onReadyStableElapsed] / [readyStableRemainingMs].
 *  - A temporary non-Bluetooth fallback does NOT open the gate while the Bluetooth failure is
 *    still in its bounded retry cooldown (retry budget left, retryPending=true): playback stays
 *    held so the retry can put the first utterance on the headset instead of the loudspeaker /
 *    earpiece. Only an exhausted budget (retryPending=false) opens as `bt-route-fallback`.
 *  - The wait is bounded by [timeoutMs] (default 2000 ms, configurable): [onTimeout] opens the
 *    gate unconditionally so playback starts normally (no permanent silence, no call error).
 *  - A Bluetooth target that falls back to a non-Bluetooth target before the route is ready
 *    with no retry left opens the gate at once (there is no Bluetooth route left to wait for).
 *  - Opening happens at most once; later route drops/retries never re-gate a call.
 *
 * The gate does NOT touch audio buffering itself. While it is waiting the PlaybackEngine only
 * postpones creating its first AudioTrack; incoming PCM frames keep entering the existing
 * bounded FIFO queue and are played in order once opened.
 *
 * Threading: owned by CallSession (main thread); [clock] is injectable for JVM tests.
 */
internal class BluetoothPlaybackGate(
    val timeoutMs: Long = DEFAULT_TIMEOUT_MS,
    val readyStableMs: Long = DEFAULT_READY_STABLE_MS,
    private val clock: () -> Long,
) {
    private var state = STATE_IDLE
    private var armedAtMs = 0L
    /** Clock time when the current READY candidate was first observed; null when none. */
    private var readySinceMs: Long? = null
    private var waitedMs = 0L
    private var reason = ""
    private var timedOut = false

    val isWaiting: Boolean get() = state == STATE_WAITING

    /**
     * Arms the gate once, before the playback thread starts. Returns true when playback must
     * be held (Bluetooth target, route not yet effective). Returns false (no wait) for a
     * non-Bluetooth target or an already effective Bluetooth route / real Bluetooth output.
     */
    fun arm(targetIsBluetooth: Boolean, routeReady: Boolean, outputRoutedType: Int): Boolean {
        if (state != STATE_IDLE) return state == STATE_WAITING
        if (!targetIsBluetooth) {
            state = STATE_OPENED
            return false
        }
        if (routeReady || isBluetoothOutputType(outputRoutedType)) {
            state = STATE_OPENED
            return false
        }
        state = STATE_WAITING
        armedAtMs = clock()
        readySinceMs = null
        reason = REASON_PENDING
        return true
    }

    /**
     * A route update / output sample arrived while waiting. Returns true when THIS call opened
     * the gate (the caller must release playback and cancel its timeout timer).
     *
     * @param routeReady true when the SCO/communication route is proven live (CONNECTED
     *   broadcast for this attempt or AudioRecord routed match); [MicRouteUpdate.scoReady].
     * @param targetStillBluetooth true when the effective target is still a Bluetooth mic
     *   (pending or ready) or the SCO/communication route is active; false on a built-in etc.
     *   fallback.
     * @param outputRoutedType AudioDeviceInfo.TYPE_* of the REAL playback track, -1 unknown.
     * @param retryPending true while the Bluetooth failure is still in its bounded per-call
     *   retry cooldown (budget left, automatic retry scheduled); keeps the gate held through a
     *   temporary non-Bluetooth fallback.
     */
    fun onRouteUpdate(
        routeReady: Boolean,
        targetStillBluetooth: Boolean,
        outputRoutedType: Int,
        retryPending: Boolean = false,
    ): Boolean {
        if (state != STATE_WAITING) return false
        return when {
            routeReady -> {
                // READY must stay stable for readyStableMs before the gate opens. Repeated
                // READY updates keep the original candidate start (the window never slides).
                if (readySinceMs == null) readySinceMs = clock()
                reason = REASON_SETTLING
                false
            }
            isBluetoothOutputType(outputRoutedType) -> {
                open(REASON_OUTPUT, timedOut = false)
                true
            }
            !targetStillBluetooth -> {
                readySinceMs = null
                if (retryPending) {
                    reason = REASON_RETRY
                    false
                } else {
                    open(REASON_FALLBACK, timedOut = false)
                    true
                }
            }
            else -> {
                // Still a Bluetooth target but not ready: any earlier READY candidate was
                // premature (e.g. CONNECTED -> DISCONNECTED within the stable window).
                readySinceMs = null
                reason = REASON_PENDING
                false
            }
        }
    }

    /** Remaining stable-ready window in ms, or null when there is no READY candidate/wait. */
    fun readyStableRemainingMs(nowMs: Long = clock()): Long? {
        if (state != STATE_WAITING) return null
        val since = readySinceMs ?: return null
        val elapsed = (nowMs - since).coerceAtLeast(0L)
        return (readyStableMs - elapsed).coerceAtLeast(0L)
    }

    /**
     * Stable-window timer elapsed. Opens the gate as `bt-route-ready` only when the READY
     * candidate has stayed valid for at least [readyStableMs]; never opens without a candidate.
     */
    fun onReadyStableElapsed(nowMs: Long = clock()): Boolean {
        if (state != STATE_WAITING) return false
        val since = readySinceMs ?: return false
        if (nowMs - since < readyStableMs) return false
        open(REASON_READY, timedOut = false, nowMs = nowMs)
        return true
    }

    /**
     * Bounded wait elapsed. Opens the gate unconditionally when still waiting and returns
     * true; returns false when already opened by route evidence (a late timeout is ignored).
     */
    fun onTimeout(nowMs: Long = clock()): Boolean {
        if (state != STATE_WAITING) return false
        open(REASON_TIMEOUT, timedOut = true, nowMs = nowMs)
        return true
    }

    fun snapshot(): PlaybackGateSnapshot {
        val now = clock()
        val currentWaitMs = if (state == STATE_WAITING) {
            (now - armedAtMs).coerceAtLeast(0L)
        } else {
            waitedMs
        }
        return PlaybackGateSnapshot(
            waitedMs = currentWaitMs,
            reason = reason,
            timedOut = timedOut,
            waiting = state == STATE_WAITING,
        )
    }

    private fun open(newReason: String, timedOut: Boolean, nowMs: Long = clock()) {
        state = STATE_OPENED
        readySinceMs = null
        reason = newReason
        this.timedOut = timedOut
        waitedMs = (nowMs - armedAtMs).coerceAtLeast(0L)
    }

    companion object {
        private const val STATE_IDLE = 0
        private const val STATE_WAITING = 1
        private const val STATE_OPENED = 2

        /** Default upper bound for holding the first playback while Bluetooth becomes live. */
        const val DEFAULT_TIMEOUT_MS = 2_000L

        /** READY must stay valid this long before it releases the first playback. */
        const val DEFAULT_READY_STABLE_MS = 250L

        /** ASCII diagnostic enum values for [PlaybackGateSnapshot.reason]. */
        const val REASON_PENDING = "bt-route-pending"
        const val REASON_SETTLING = "bt-route-settling"
        const val REASON_RETRY = "bt-retry-wait"
        const val REASON_READY = "bt-route-ready"
        const val REASON_OUTPUT = "bt-output-routed"
        const val REASON_FALLBACK = "bt-route-fallback"
        const val REASON_TIMEOUT = "timeout"

        /** Effective target microphone is a Bluetooth input type. */
        fun isBluetoothInputType(type: Int): Boolean =
            type == MicDeviceTypes.BLUETOOTH_SCO || type == MicDeviceTypes.BLE_HEADSET

        /**
         * Real output route is a Bluetooth device (SCO headset, A2DP, BLE headset/speaker).
         * Only ever fed with the REAL playback track's routed type, never a probe.
         */
        fun isBluetoothOutputType(type: Int): Boolean = type == MicDeviceTypes.BLUETOOTH_SCO ||
            type == MicDeviceTypes.BLUETOOTH_A2DP ||
            type == MicDeviceTypes.BLE_HEADSET ||
            type == MicDeviceTypes.BLE_SPEAKER

        /** True when the route update targets (or already uses) a Bluetooth microphone/route. */
        fun isBluetoothTarget(update: MicRouteUpdate): Boolean =
            update.bluetoothRoute || update.bluetoothPending || isBluetoothInputType(update.deviceType)

        /** True only for real route readiness: SCO CONNECTED broadcast / AudioRecord routed match. */
        fun isRouteReady(update: MicRouteUpdate): Boolean = update.scoReady || update.bluetoothRoute
    }
}
