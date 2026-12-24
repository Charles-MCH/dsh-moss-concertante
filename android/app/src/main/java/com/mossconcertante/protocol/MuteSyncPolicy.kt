package com.mossconcertante.protocol

/**
 * Pure mute-sync policy for one call session (docs/client-protocol.md §4.3 `mute`).
 *
 * Mute belongs to ONE WebSocket connection of the Host gateway:
 *  - The only transport for the local microphone switch is the WS `mute` frame. There is
 *    NO HTTP fallback: `POST /control/mute` is the explicit GLOBAL mute (it changes the
 *    Host-wide mute layer / every connected client) and must never be triggered by this
 *    phone's local mute/unmute.
 *  - The WS `mute` frame has no ack. The Host confirms it with a connection-scoped
 *    `state` frame: `state.muted` is the EFFECTIVE uplink mute (`globalMuted ||
 *    explicitMuted`), `state.explicitMuted` is this connection's own WS-set flag and
 *    `state.globalMuted` is the legacy Host-wide layer.
 *  - [muted] is the local EXPLICIT microphone switch that the UI shows. Reconciliation uses
 *    `state.explicitMuted` when the Host reports it; when that field is absent but
 *    `state.muted` is present (older per-connection Host without the global layer), [muted]
 *    is used as the explicit value. When neither is present (old Host) the local state is
 *    kept.
 *  - [hostEffectiveMuted] is the Host's effective uplink mute. [uplinkMuted] (the local
 *    capture gate) is `muted || hostEffectiveMuted`: while the Host's global layer mutes
 *    this connection the phone does not upload, but the explicit switch/UI stays unmuted
 *    (the desktop's global mute is not the phone's own switch). Once the global layer is
 *    cleared the gate opens automatically on the next state frame.
 *  - On socket open only an explicitly/local muted state is re-asserted (`muted:true`).
 *    `muted:false` is NEVER sent on open: it is only ever sent as the direct result of a
 *    local unmute toggle, and the new connection already starts with explicitMuted=false
 *    on the Host (a global mute layer is inherited by the Host and still reported as
 *    effective `muted:true`).
 *  - While a local toggle is pending confirmation ([pending] != null) only a matching
 *    explicit value may clear it; a mismatching (stale, in-flight) state frame is ignored
 *    so an old snapshot can never flip the user's explicit switch (privacy invariant: a
 *    stale `false` must never lift the local uplink gate). Its effective value is ignored
 *    with the rest of that stale frame.
 *  - Without a pending local toggle the Host's explicit value is authoritative for this
 *    connection (e.g. a Host-initiated explicit mute is mirrored into the local UI/gate);
 *    an explicit unmute while the global layer is on only clears the explicit bit — the
 *    Host then reports `explicitMuted:false, muted:true`, so the UI is unmuted and the
 *    gate stays closed until the global layer is lifted (subsequent state frames do that
 *    automatically).
 *  - A call session starts unmuted with no global layer; [onNewSession] resets the policy.
 *
 * Thread-safe. No Android dependencies: covered by JVM unit tests.
 */
class MuteSyncPolicy {
    /** Local explicit mute switch shown in the UI. */
    @Volatile
    var muted: Boolean = false
        private set

    /**
     * Explicit local value sent on THIS connection and still awaiting a matching Host
     * explicit mute value; `null` means local and Host agree (or an old Host never reports it).
     */
    @Volatile
    var pending: Boolean? = null
        private set

    /** Host-reported effective uplink mute for this connection (folded global layer included). */
    @Volatile
    var hostEffectiveMuted: Boolean = false
        private set

    /**
     * Local capture/uplink gate: drop frames while the local explicit switch is muted OR
     * the Host reports this connection effectively muted (global legacy layer active).
     */
    val uplinkMuted: Boolean
        get() = muted || hostEffectiveMuted

    private var revision: Long = 0L

    /** New call session: the local mute switch starts unmuted with a fresh revision. */
    @Synchronized
    fun onNewSession() {
        muted = false
        pending = null
        hostEffectiveMuted = false
        revision++
    }

    /**
     * Frame that MUST be sent when a socket opens, or null when nothing may be sent.
     * Only a locally muted session re-asserts `muted:true` (after a drop/reconnect the new
     * connection starts with explicitMuted=false on the Host, so it has to be told); an
     * unmuted session sends nothing — in particular it NEVER sends `muted:false` on open,
     * which on older Hosts could clear another connection's (e.g. the desktop's) mute.
     */
    @Synchronized
    fun onSocketOpened(): String? {
        if (!muted) {
            pending = null
            return null
        }
        // Re-assert the local mute on this connection and require a matching state frame.
        pending = true
        return Wire.encodeMute(true)
    }

    /** The socket was lost: a confirmation for it can never arrive on the next connection. */
    @Synchronized
    fun onSocketClosed() {
        pending = null
    }

    /**
     * Records one explicit local toggle. The caller sends `muted:value` over the WS and
     * keeps the value pending until a matching explicit state value confirms it. Unmuting
     * is only ever sent as this direct result of a local toggle (never on socket open).
     *
     * A redundant local toggle to the value already agreed with the Host does not create a
     * pending expectation: the Host treats an identical per-connection mute frame as a
     * no-op and may not broadcast a state frame for it.
     */
    @Synchronized
    fun onLocalChange(value: Boolean): Long {
        revision++
        if (value == muted && pending == null) return revision
        muted = value
        pending = value
        return revision
    }

    /**
     * Folds a connection-scoped `state` frame for THIS socket.
     *
     * @param reportedExplicitMuted `state.explicitMuted` (this connection's own WS mute flag).
     * @param reportedEffectiveMuted `state.muted` (effective uplink mute, global layer included).
     * @return the new local explicit muted value when a Host-initiated explicit change altered
     *         it (the caller mirrors it into the UI), or null otherwise.
     */
    @Synchronized
    fun onServerState(reportedExplicitMuted: Boolean?, reportedEffectiveMuted: Boolean?): Boolean? {
        // New Host: explicitMuted (+ muted). Older per-connection Host: only `muted`, which
        // was then this connection's own explicit value. Old Host: neither -> keep local.
        val explicit = reportedExplicitMuted ?: reportedEffectiveMuted ?: return null
        val effective = reportedEffectiveMuted ?: explicit
        val awaiting = pending
        if (awaiting != null) {
            if (explicit != awaiting) return null
            // Confirmed: the desired local value already equals the reported explicit one.
            pending = null
            hostEffectiveMuted = effective
            return null
        }
        hostEffectiveMuted = effective
        if (explicit == muted) return null
        muted = explicit
        revision++
        return muted
    }

    /**
     * Backwards-compatible fold for a single reported boolean (intermediate per-connection
     * Host without explicitMuted/globalMuted): it is treated as both explicit and effective.
     */
    @Synchronized
    fun onServerReported(serverMuted: Boolean?): Boolean? = onServerState(serverMuted, serverMuted)

    @Synchronized
    fun currentRevision(): Long = revision
}
