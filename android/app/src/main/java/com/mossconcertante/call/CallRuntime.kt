package com.mossconcertante.call

import com.mossconcertante.audio.AudioFocusRequestOutcome
import com.mossconcertante.audio.CaptureDiagnostics
import com.mossconcertante.audio.MicDeviceOption
import com.mossconcertante.audio.PlaybackDiagnostics
import com.mossconcertante.audio.MicRouteUpdate
import com.mossconcertante.audio.MicSelectionCodec
import com.mossconcertante.net.ClientDiagnosticsMapper
import com.mossconcertante.net.ClientDiagnosticsRegistry
import com.mossconcertante.net.UplinkConfig
import com.mossconcertante.net.UplinkStats
import com.mossconcertante.protocol.InteractionRequest
import com.mossconcertante.protocol.CredentialReminderStore
import com.mossconcertante.protocol.Receipt
import com.mossconcertante.protocol.ServerFrame
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class TransportPhase { IDLE, CONNECTING, CONNECTED, RECONNECTING }

/**
 * Phone-side call setup phase. Distinct from the WebSocket transport ([TransportPhase])
 * and from the Host-reported call state (`CallUiState.callState`):
 *
 *  - [IDLE] no call session on this phone.
 *  - [CONNECTING_TRANSPORT] foreground service started; WebSocket is being established.
 *    An open microphone/WebSocket alone is NOT a call.
 *  - [STARTING_HOST] WebSocket is open and `POST /control/call.start` is in flight: the
 *    Host is starting the single MOSS call (or the phone is joining the existing one).
 *  - [ACTIVE] the Host reported a live call state for `call.start` and the phone has started
 *    its microphone capture + playback. This is the only "通话中" state.
 */
enum class CallSetupPhase { IDLE, CONNECTING_TRANSPORT, STARTING_HOST, ACTIVE }

data class TranscriptUi(
    val id: Long,
    val role: String,
    val text: String,
    val at: Long,
    /** Host turn key (string, e.g. "1"/"11") when the transcript frame carried one; drives in-place replacement. */
    val turn: String? = null,
)

data class InteractionUi(
    val request: InteractionRequest,
    val submitting: Boolean = false,
    val error: String? = null,
)

/**
 * Observable UI state for the single call session. Owned by the Application container and
 * mutated from the foreground service, the ViewModel and the WebSocket callbacks; every
 * mutation is serialized through [mutate].
 *
 * Deliberately contains NO token, NO credential value and NO audio content.
 */
data class CallUiState(
    val running: Boolean = false,
    val phase: TransportPhase = TransportPhase.IDLE,
    /** Phone-side setup phase; see [CallSetupPhase]. */
    val setup: CallSetupPhase = CallSetupPhase.IDLE,
    /**
     * True when `POST /control/call.start` reported `alreadyActive=true`: the Host already
     * had the single MOSS call (e.g. started from the desktop) and this phone only joined
     * it to take over its own audio capture/playback — no second MOSS session was opened.
     */
    val joinedExistingCall: Boolean = false,
    val callState: String? = null,
    /** Host call generation (M-3) learned from call.start responses / state frames. */
    val callEpoch: Int? = null,
    /** Host call id (M-3) when provided. */
    val callId: String? = null,
    /** True when the latest state frame was flagged `recoverable` (Host reconfigure backoff). */
    val hostStateRecoverable: Boolean = false,
    /** True after the first `state` frame following a successful (re)connect. */
    val snapshotReceived: Boolean = false,
    val reconnectAttempt: Int = 0,
    val reconnectDelayMs: Long = 0,
    val muted: Boolean = false,
    /** This WS connection's gateway id (`state.connectionId`); null before a new-Host state frame. */
    val connectionId: Int? = null,
    /** Connection id currently selected as the single MOSS uplink source (`state.uplink.selectedConnectionId`). */
    val uplinkSelectedConnectionId: Int? = null,
    /** `state.uplink.mode` (`none` / `single` / `arbitrated`); null when the Host did not report it. */
    val uplinkMode: String? = null,
    val transcripts: List<TranscriptUi> = emptyList(),
    val interactions: List<InteractionUi> = emptyList(),
    /**
     * Pending "please enter credential <ref>" reminders from `credential-request` frames
     * (live pushes and reconnect snapshot replays). Contains only sanitized reminder
     * metadata — never a credential value.
     */
    val pendingCredentialRequests: List<ServerFrame.CredentialRequest> = emptyList(),
    /** Terminal error shown after the service stops (auth failure, capture failure, ...). */
    val lastError: String? = null,
    val tokenInvalid: Boolean = false,
    val forbidden: Boolean = false,
    val warning: String? = null,
    val playedCount: Long = 0,
    val playedRunCount: Long = 0,
    val lastInterruptMs: Long = 0,
    val playbackActive: Boolean = false,
    /** True after a permanent audio-focus loss until the user resumes and focus is re-granted. */
    val audioFocusLost: Boolean = false,
    /** User-facing diagnostic for audio-focus pause/loss (null when focus is healthy). */
    val audioFocusNotice: String? = null,
    // ---- Audio diagnostics (counts/state only; never audio content or tokens) ----------
    /** Downlink `audio` frames received from the gateway for this session (valid or not). */
    val receivedAudioFrames: Long = 0,
    /** Result of the most recent AudioTrack creation attempt (null = not attempted yet). */
    val createTrackSuccess: Boolean? = null,
    /** Number of AudioTrack instances created successfully (rate switches count again). */
    val audioTrackCreatedCount: Long = 0,
    /** Number of AudioTrack creation/start failures. */
    val audioTrackCreateFailedCount: Long = 0,
    /** Result of the most recent AudioManager.requestAudioFocus(...) call. */
    val focusRequestResult: AudioFocusRequestOutcome? = null,
    /** Automatic focus retries scheduled/attempted since the last grant (bounded). */
    val focusRetryCount: Int = 0,
    /**
     * Current volume (0..mediaVolumeMax) of the stream controlling playback, captured when focus
     * is requested or the playback route changes. The stream follows the route-dependent
     * playback usage: STREAM_VOICE_CALL ("通话音量") on the built-in speaker / earpiece
     * (USAGE_VOICE_COMMUNICATION, platform AEC path) and STREAM_MUSIC ("媒体音量") on
     * Bluetooth / wired / USB-headset routes (USAGE_MEDIA). The field name `mediaVolume` is kept
     * for source/UI compatibility only; the UI labels it according to [playbackUsage].
     */
    val mediaVolume: Int? = null,
    val mediaVolumeMax: Int? = null,
    /**
     * ACTUAL AudioAttributes.USAGE_* of the live playback track as reported by PlaybackEngine
     * diagnostics: 1 = USAGE_MEDIA (Bluetooth / wired / USB headset; STREAM_MUSIC controls
     * volume), 2 = USAGE_VOICE_COMMUNICATION (built-in speaker / earpiece or variant B;
     * STREAM_VOICE_CALL), 0 = no live track (not built yet or closed). The UI labels
     * [mediaVolume] from this value and marks a pending rebuild when it differs from
     * [playbackExpectedUsage]. M-2: this must never be set to the desired usage directly.
     */
    val playbackUsage: Int = 0,
    /**
     * EXPECTED (route / A/B experiment selected) AudioAttributes.USAGE_* for the NEXT playback
     * track: 1 = USAGE_MEDIA, 2 = USAGE_VOICE_COMMUNICATION, 0 unknown. Takes effect on the
     * next track build; differs from [playbackUsage] while an existing track still plays the
     * previous usage (or when no track exists yet).
     */
    val playbackExpectedUsage: Int = 0,
    /** Bitmask of usages ever built on a real track this call (bit0=MEDIA, bit1=VOICE_COMMUNICATION; 0..3). */
    val playbackUsageBuiltMask: Int = 0,
    // ---- Playback pipeline diagnostics (counts/state only; never audio content/tokens) --
    /** Valid decodable chunks accepted by the RunLedger and queued for playback. */
    val acceptedChunks: Long = 0,
    /** PCM frames refused by the RunLedger (onChunkAccepted == false); see ledgerRejectedDetail. */
    val ledgerRejectedFrames: Long = 0,
    /** Number of chunks refused by the RunLedger. */
    val ledgerRejectedChunks: Long = 0,
    /** Rejected frames by reason, e.g. "TAINTED=4800帧, ALREADY_FINISHED=2400帧". */
    val ledgerRejectedDetail: String = "",
    /** Chunks dropped unplayed because their run was tainted/abandoned/finished. */
    val skippedChunks: Long = 0,
    /** Chunks currently waiting in the pending queue. */
    val queuedChunks: Int = 0,
    /** Frames written to the current/most recent AudioTrack. */
    val writtenFrames: Long = 0,
    /** Last playback-head position read from the current/most recent AudioTrack (frames). */
    val lastHead: Long = -1,
    /** Chunks acknowledged as truly rendered (head crossed their last frame). */
    val playedChunks: Long = 0,
    /** Ledger: runs settled cleanly with playedRun. */
    val ledgerCleanFinishedRuns: Long = 0,
    /** Ledger: runs settled without playedRun because they were tainted/skipped. */
    val ledgerTaintedSettledRuns: Long = 0,
    /** Ledger: late/duplicate audioEnd frames ignored for already settled/abandoned runs. */
    val lateAudioEndsIgnored: Long = 0,
    /** Frames for a runId already finished/abandoned: possible same-connection runId reuse. */
    val runIdReuseWarnings: Long = 0,
    /** audioEnd frames carrying dropped>0 (gateway backpressure) that tainted their run. */
    val droppedAudioEnds: Long = 0,
    /** Sum of audioEnd.dropped values reported by the gateway. */
    val droppedChunksReported: Long = 0,
    /** Build.VERSION.SDK_INT at AudioTrack creation. */
    val sdkInt: Int = 0,
    /** Sample rate of the current/most recent AudioTrack. */
    val trackRate: Int = 0,
    /** Frames of the first chunk the current/most recent AudioTrack was created for. */
    val chunkFrames: Int = 0,
    /** AudioTrack.getMinBufferSize(...) in bytes. */
    val minBufferBytes: Int = 0,
    /** Buffer size requested from AudioTrack.Builder in bytes. */
    val requestedBufferBytes: Int = 0,
    /** AudioTrack.getBufferSizeInFrames(). */
    val bufferSizeInFrames: Int = -1,
    /** AudioTrack.getBufferCapacityInFrames(). */
    val bufferCapacityInFrames: Int = -1,
    /** AudioTrack.getStartThresholdInFrames() on API 31+ (-1 otherwise). */
    val startThresholdInFrames: Int = -1,
    /** True when setStartThresholdInFrames(1) was accepted. */
    val thresholdApplied: Boolean = false,
    /** AudioTrack.getState() (1 = initialized). */
    val trackState: Int = 0,
    /** AudioTrack.getPlayState() (1 stopped, 2 paused, 3 playing). */
    val trackPlayState: Int = 0,
    /** AudioTrack.getRoutedDevice()?.toString(). */
    val routedDevice: String = "",
    /** AudioTrack.getUnderrunCount() sampled at creation / first write / +100ms / +500ms. */
    val underrunCount: Int = -1,
    // ---- Microphone input / routing diagnostics (device labels only; never audio content) --
    /**
     * Persisted preference: `auto` or a MicDeviceOption.key. While manual fallback is shown
     * this keeps the saved key so the device resumes when it is available again.
     */
    val micSelection: String = MicSelectionCodec.AUTO,
    /** Input devices currently enumerated (includes Bluetooth hidden by the permission gate). */
    val micDevices: List<MicDeviceOption> = emptyList(),
    /** Device chosen by MicSelectionPolicy for the current selection. */
    val micExpectedKey: String = "",
    val micExpectedName: String = "",
    /** Actual input reported by AudioRecord.getRoutedDevice() (may lag right after a switch). */
    val micActualKey: String = "",
    val micActualName: String = "",
    val micActualType: Int = 0,
    /** Route handling in effect, e.g. "自动（系统默认输入）" or "蓝牙 SCO 路由（…）". */
    val micRoute: String = "",
    /** User-facing fallback / permission notice for the microphone selection (null when healthy). */
    val micNotice: String? = null,
    /** Number of AudioRecord rebuilds triggered by microphone selection/routing changes. */
    val micSwitchCount: Int = 0,
    // ---- Uplink transport / capture pipeline diagnostics (counts only; never audio/tokens) --
    /** Uplink queue/preroll/drop/seq/reconnect counters pushed by `MossWebSocket.uplinkStats()`. */
    val uplink: UplinkStats = UplinkStats(),
    /** AudioRecord/chunker diagnostics snapshot emitted by the capture pipeline. */
    val capture: CaptureDiagnostics = CaptureDiagnostics(),
    /** Wall-clock epoch ms when the current/last session started (0 before the first session). */
    val callStartedAtMs: Long = 0,
    // ---- Last-call snapshot (H7): survives call end AND the start of the next call ----------
    /**
     * Uplink counters of the most recently ENDED call. Kept until the next call ends so the
     * incident evidence (drop counters, preroll counters, seq gaps) is not lost when the live
     * counters reset.
     */
    val lastCallUplink: UplinkStats? = null,
    /** Capture counters of the most recently ended call (overrun, readDt, rebuild gaps). */
    val lastCallCapture: CaptureDiagnostics? = null,
    val lastCallStartedAtMs: Long = 0,
    val lastCallEndedAtMs: Long = 0,
) {
    val hasPendingInteractions: Boolean get() = interactions.isNotEmpty()

    /** True only once the Host call is live and local capture/playback has been started. */
    val isActive: Boolean get() = setup == CallSetupPhase.ACTIVE
}

class CallRuntime {
    private val lock = Any()
    private val _state = MutableStateFlow(CallUiState())
    val state: StateFlow<CallUiState> = _state.asStateFlow()

    /**
     * L3/L6: identity of the current session's runtime scope. Rotated at every
     * [onSessionStarting]; CallSession captures it and every session-owned late callback
     * (Host-stop outcome, capture diagnostics, final socket snapshot) must carry it.
     */
    private val sessionTokens = java.util.concurrent.atomic.AtomicLong(0L)
    @Volatile
    private var currentSessionToken: Long = 0L
    val sessionToken: Long get() = currentSessionToken

    private var nextTranscriptId = 1L
    private val resolvedIds = LinkedHashSet<String>()
    private val credentialReminders = CredentialReminderStore()
    private val maxResolvedIds = 256
    private val maxTranscripts = 400

    private fun mutate(block: (CallUiState) -> CallUiState) {
        synchronized(lock) { _state.value = block(_state.value) }
    }

    // ---- Session lifecycle (service) -------------------------------------------------

    fun onSessionStarting() {
        // L3/L6: rotate the session identity FIRST, so any callback still arriving from the
        // previous session's sockets / capture threads is rejected from this point on.
        val token = sessionTokens.incrementAndGet()
        currentSessionToken = token
        synchronized(lock) {
            credentialReminders.reset()
            val prev = _state.value
            // H7: a new call resets the live counters but never clears the last-call snapshot;
            // if the previous session was not explicitly stopped, snapshot it now.
            val lastUplink = if (prev.running) prev.uplink else prev.lastCallUplink
            val lastCapture = if (prev.running) prev.capture else prev.lastCallCapture
            val lastStarted = if (prev.running) prev.callStartedAtMs else prev.lastCallStartedAtMs
            val lastEnded = if (prev.running) System.currentTimeMillis() else prev.lastCallEndedAtMs
            _state.value = CallUiState(
                running = true,
                phase = TransportPhase.CONNECTING,
                setup = CallSetupPhase.CONNECTING_TRANSPORT,
                muted = false,
                callStartedAtMs = System.currentTimeMillis(),
                lastCallUplink = lastUplink,
                lastCallCapture = lastCapture,
                lastCallStartedAtMs = lastStarted,
                lastCallEndedAtMs = lastEnded,
            )
        }
        ClientDiagnosticsRegistry.reset(token)
    }

    fun onSessionStopped(preserveError: Boolean = true) {
        synchronized(lock) {
            resolvedIds.clear()
            credentialReminders.reset()
            val s = _state.value
            // H7: retain the ended call's final counters (until the next call ends) so the
            // post-call UI / export can still tell "in-stream silence hole" from "frame never
            // reached the gateway". The live fields below are reset for the next session.
            val lastUplink = if (s.running) s.uplink else s.lastCallUplink
            val lastCapture = if (s.running) s.capture else s.lastCallCapture
            val lastStarted = if (s.running) s.callStartedAtMs else s.lastCallStartedAtMs
            val lastEnded = if (s.running) System.currentTimeMillis() else s.lastCallEndedAtMs
            _state.value = s.copy(
                running = false,
                phase = TransportPhase.IDLE,
                setup = CallSetupPhase.IDLE,
                joinedExistingCall = false,
                callState = null,
                callEpoch = null,
                callId = null,
                hostStateRecoverable = false,
                snapshotReceived = false,
                reconnectAttempt = 0,
                reconnectDelayMs = 0,
                muted = false,
                connectionId = null,
                uplinkSelectedConnectionId = null,
                uplinkMode = null,
                interactions = emptyList(),
                pendingCredentialRequests = emptyList(),
                playbackActive = false,
                audioFocusLost = false,
                audioFocusNotice = null,
                receivedAudioFrames = 0,
                createTrackSuccess = null,
                audioTrackCreatedCount = 0,
                audioTrackCreateFailedCount = 0,
                focusRequestResult = null,
                focusRetryCount = 0,
                mediaVolume = null,
                mediaVolumeMax = null,
                playbackUsage = 0,
                playbackExpectedUsage = 0,
                playbackUsageBuiltMask = 0,
                acceptedChunks = 0,
                ledgerRejectedFrames = 0,
                ledgerRejectedChunks = 0,
                ledgerRejectedDetail = "",
                skippedChunks = 0,
                queuedChunks = 0,
                writtenFrames = 0,
                lastHead = -1,
                playedChunks = 0,
                ledgerCleanFinishedRuns = 0,
                ledgerTaintedSettledRuns = 0,
                lateAudioEndsIgnored = 0,
                runIdReuseWarnings = 0,
                droppedAudioEnds = 0,
                droppedChunksReported = 0,
                sdkInt = 0,
                trackRate = 0,
                chunkFrames = 0,
                minBufferBytes = 0,
                requestedBufferBytes = 0,
                bufferSizeInFrames = -1,
                bufferCapacityInFrames = -1,
                startThresholdInFrames = -1,
                thresholdApplied = false,
                trackState = 0,
                trackPlayState = 0,
                routedDevice = "",
                underrunCount = -1,
                micSelection = MicSelectionCodec.AUTO,
                micDevices = emptyList(),
                micExpectedKey = "",
                micExpectedName = "",
                micActualKey = "",
                micActualName = "",
                micActualType = 0,
                micRoute = "",
                micNotice = null,
                micSwitchCount = 0,
                uplink = UplinkStats(),
                capture = CaptureDiagnostics(),
                callStartedAtMs = 0L,
                lastCallUplink = lastUplink,
                lastCallCapture = lastCapture,
                lastCallStartedAtMs = lastStarted,
                lastCallEndedAtMs = lastEnded,
                lastError = if (preserveError) s.lastError else null,
            )
        }
    }

    fun clearTerminalMessages() = mutate {
        it.copy(lastError = null, tokenInvalid = false, forbidden = false, warning = null)
    }

    // ---- Transport (MossWebSocket / CallSession) ------------------------------------

    fun onConnecting() = mutate {
        it.copy(phase = TransportPhase.CONNECTING, snapshotReceived = false, callState = null, hostStateRecoverable = false)
    }

    fun onConnected() = mutate {
        it.copy(
            phase = TransportPhase.CONNECTED,
            reconnectAttempt = 0,
            reconnectDelayMs = 0,
            snapshotReceived = false,
            callState = null,
            hostStateRecoverable = false,
            lastError = null,
            warning = null,
            playbackActive = false,
            connectionId = null,
            uplinkSelectedConnectionId = null,
            uplinkMode = null,
        )
    }

    // ---- Phone call setup (WS open → POST /control/call.start → local audio) ----------

    /** WebSocket is open; the phone is about to ask the Host to start (or join) the MOSS call. */
    fun onHostStartRequested() = mutate {
        if (it.running && it.setup == CallSetupPhase.CONNECTING_TRANSPORT) {
            it.copy(setup = CallSetupPhase.STARTING_HOST)
        } else {
            it
        }
    }

    /**
     * `POST /control/call.start` succeeded with a live Host state. Only now does the phone
     * start microphone capture/playback and present the session as active ("通话中").
     */
    fun onHostCallStarted(
        hostState: String,
        alreadyActive: Boolean,
        hostCallEpoch: Int? = null,
        hostCallId: String? = null,
    ) = mutate {
        if (!it.running) {
            it
        } else {
            it.copy(
                setup = CallSetupPhase.ACTIVE,
                callState = hostState,
                callEpoch = hostCallEpoch ?: it.callEpoch,
                callId = hostCallId ?: it.callId,
                hostStateRecoverable = false,
                snapshotReceived = true,
                joinedExistingCall = alreadyActive,
                lastError = null,
            )
        }
    }

    /**
     * `POST /control/call.start` failed permanently (old gateway, auth, Host connect error).
     * The error becomes the terminal message and the service stops; audio never starts.
     */
    fun onHostStartFailed(message: String, tokenInvalid: Boolean = false, forbidden: Boolean = false) =
        onTerminalError(message, tokenInvalid, forbidden)

    /** Called whenever the current socket is lost: local playback/pending are dropped. */
    fun onTransportDropped() = mutate {
        credentialReminders.clearPending()
        it.copy(
            snapshotReceived = false,
            callState = null,
            hostStateRecoverable = false,
            interactions = emptyList(),
            pendingCredentialRequests = emptyList(),
            playbackActive = false,
            // The uplink-source summary is connection-scoped: never show a dead connection's id.
            connectionId = null,
            uplinkSelectedConnectionId = null,
            uplinkMode = null,
        )
    }

    fun onReconnecting(attempt: Int, delayMs: Long, note: String? = null) = mutate {
        credentialReminders.clearPending()
        val diagnostic = note?.trim()?.takeIf { it.isNotEmpty() }?.let { "连接中断原因：${it.take(160)}" }
        it.copy(
            phase = TransportPhase.RECONNECTING,
            reconnectAttempt = attempt,
            reconnectDelayMs = delayMs,
            snapshotReceived = false,
            callState = null,
            hostStateRecoverable = false,
            interactions = emptyList(),
            pendingCredentialRequests = emptyList(),
            playbackActive = false,
            warning = diagnostic ?: it.warning,
        )
    }

    fun onTerminalError(message: String, tokenInvalid: Boolean = false, forbidden: Boolean = false) = mutate {
        it.copy(
            lastError = message,
            tokenInvalid = it.tokenInvalid || tokenInvalid,
            forbidden = it.forbidden || forbidden,
            warning = null,
        )
    }

    fun onCallState(
        state: String,
        hostCallEpoch: Int? = null,
        hostCallId: String? = null,
        recoverable: Boolean = false,
    ) = mutate {
        it.copy(
            callState = state,
            // Older Hosts omit callEpoch/callId: keep the last known generation instead of
            // clearing it, so a hang-up can still carry expectedEpoch.
            callEpoch = hostCallEpoch ?: it.callEpoch,
            callId = hostCallId ?: it.callId,
            hostStateRecoverable = recoverable,
            snapshotReceived = true,
        )
    }

    /**
     * Records the client-safe uplink source summary from a tailored `state` frame:
     * `connectionId` (this socket), the selected source id and the mode enum. A missing/old-Host
     * report (`uplinkMode == null`) leaves the state untouched.
     */
    fun onUplinkSelection(connectionId: Int?, selectedConnectionId: Int?, uplinkMode: String?) = mutate { s ->
        if (uplinkMode == null) {
            s
        } else {
            val nextConnectionId = connectionId ?: s.connectionId
            if (nextConnectionId == s.connectionId &&
                selectedConnectionId == s.uplinkSelectedConnectionId &&
                uplinkMode == s.uplinkMode
            ) {
                s
            } else {
                s.copy(
                    connectionId = nextConnectionId,
                    uplinkSelectedConnectionId = selectedConnectionId,
                    uplinkMode = uplinkMode,
                )
            }
        }
    }

    fun onServerWarning(text: String) = mutate { it.copy(warning = text.take(240)) }

    fun clearWarning() = mutate { it.copy(warning = null) }

    // ---- Transcripts (in-memory only, never persisted or replayed) -------------------

    /** Legacy 3-arg entry: append + `(role, text, at)` dedupe (no turn information). */
    fun onTranscript(role: String, text: String, at: Long) {
        onTranscript(role, text, at, null)
    }

    /**
     * Transcript handling with the optional Host turn key (wire type: string, e.g. "1"/"11").
     *
     *  - `turn != null`: the bubble for `(role, turn)` is replaced **in place** with [text]
     *    (the newest version of that turn's draft/final). No second bubble is appended; the
     *    bubble keeps its id, role, turn and position. An older timestamp never overwrites a
     *    newer one.
     *  - `turn == null`: historical append with `(role, text, at)` dedupe.
     */
    fun onTranscript(role: String, text: String, at: Long, turn: String?) {
        if (text.isEmpty()) return
        synchronized(lock) {
            val s = _state.value
            // Reconnect snapshot replay: the gateway resends the newest finalized captions as
            // the same `transcript` frames it pushes live. A line this session already holds
            // with the same role, text and Host timestamp is that same caption, not a new one,
            // so it is ignored instead of appended twice after a reconnect. A repeated
            // utterance is a new frame with a new Host timestamp and is still appended.
            if (s.transcripts.any { it.role == role && it.text == text && it.at == at }) return
            if (turn != null) {
                val index = s.transcripts.indexOfFirst { it.role == role && it.turn == turn }
                if (index >= 0) {
                    // Same turn, newer text (live draft -> final or revised draft): replace
                    // the existing bubble in place; keep its id, role, turn and position.
                    val existing = s.transcripts[index]
                    if (existing.text == text) return
                    if (at > 0 && existing.at > 0 && at < existing.at) return
                    val next = s.transcripts.toMutableList()
                    next[index] = existing.copy(text = text, at = if (at > 0) at else existing.at)
                    _state.value = s.copy(transcripts = next)
                    return
                }
                val next = s.transcripts + TranscriptUi(nextTranscriptId++, role, text, at, turn)
                _state.value = s.copy(
                    transcripts = if (next.size > maxTranscripts) next.takeLast(maxTranscripts) else next,
                )
                return
            }
            val next = s.transcripts + TranscriptUi(nextTranscriptId++, role, text, at)
            _state.value = s.copy(
                transcripts = if (next.size > maxTranscripts) next.takeLast(maxTranscripts) else next,
            )
        }
    }

    // ---- Pending interactions --------------------------------------------------------

    fun onInteraction(req: InteractionRequest) {
        synchronized(lock) {
            if (req.requestId in resolvedIds) return
            val s = _state.value
            val index = s.interactions.indexOfFirst { it.request.requestId == req.requestId }
            if (index >= 0) {
                // The Host re-pushes the same requestId when its payload is enriched or
                // completed (e.g. intent approval gains its normalized intent/tool args).
                // Upsert in place: keep card order and any in-flight submitting/error state,
                // never append a duplicate card.
                val existing = s.interactions[index]
                if (existing.request == req) return
                val next = s.interactions.toMutableList()
                next[index] = existing.copy(request = req)
                _state.value = s.copy(interactions = next)
            } else {
                _state.value = s.copy(interactions = s.interactions + InteractionUi(req))
            }
        }
    }

    fun onInteractionResolved(requestId: String) {
        synchronized(lock) {
            rememberResolved(requestId)
            val s = _state.value
            _state.value = s.copy(interactions = s.interactions.filterNot { it.request.requestId == requestId })
        }
    }

    fun markInteractionSubmitting(requestId: String, submitting: Boolean) = mutate { s ->
        s.copy(
            interactions = s.interactions.map {
                if (it.request.requestId == requestId) {
                    it.copy(submitting = submitting, error = if (submitting) null else it.error)
                } else {
                    it
                }
            },
        )
    }

    fun setInteractionError(requestId: String, message: String?) = mutate { s ->
        s.copy(
            interactions = s.interactions.map {
                if (it.request.requestId == requestId) it.copy(error = message) else it
            },
        )
    }

    /**
     * Merge a GET /interactions snapshot without resurrecting resolved cards or creating
     * duplicates. Existing cards with the same requestId are upserted in place with the
     * snapshot's newer payload/intent (preserving their order and submitting/error state);
     * unseen pending requests are appended in snapshot order.
     */
    fun mergeInteractionsSnapshot(items: List<InteractionRequest>) {
        synchronized(lock) {
            val s = _state.value
            val next = s.interactions.toMutableList()
            val indexById = HashMap<String, Int>()
            next.forEachIndexed { index, ui -> indexById[ui.request.requestId] = index }
            var changed = false
            for (req in items) {
                if (req.requestId in resolvedIds) continue
                val existingIndex = indexById[req.requestId]
                if (existingIndex != null) {
                    val existing = next[existingIndex]
                    if (existing.request != req) {
                        next[existingIndex] = existing.copy(request = req)
                        changed = true
                    }
                } else {
                    next.add(InteractionUi(req))
                    indexById[req.requestId] = next.lastIndex
                    changed = true
                }
            }
            if (changed) {
                _state.value = s.copy(interactions = next)
            }
        }
    }

    private fun rememberResolved(requestId: String) {
        resolvedIds.add(requestId)
        while (resolvedIds.size > maxResolvedIds) {
            val oldest = resolvedIds.firstOrNull() ?: break
            resolvedIds.remove(oldest)
        }
    }

    // ---- Pending credential-entry reminders -------------------------------------------
    //
    // Live `credential-request` pushes and reconnect-snapshot replays share this path.
    // Visible cards are dropped on transport loss (like interactions) and rebuilt/merged
    // from the snapshot; the settled-id memory survives reconnect for this call session so
    // reminders already resolved, saved or locally ignored do not resurrect.

    fun onCredentialRequest(frame: ServerFrame.CredentialRequest) {
        synchronized(lock) {
            if (!credentialReminders.onRequest(frame)) return
            _state.value = _state.value.copy(pendingCredentialRequests = credentialReminders.pending())
        }
    }

    fun onCredentialRequestResolved(requestId: String, ref: String) {
        synchronized(lock) {
            if (!credentialReminders.onResolved(requestId, ref)) return
            _state.value = _state.value.copy(pendingCredentialRequests = credentialReminders.pending())
        }
    }

    /** Called by the ViewModel after POST /credentials succeeded for a reminder card. */
    fun onCredentialReminderSaved(requestId: String) {
        synchronized(lock) {
            if (!credentialReminders.onSaved(requestId)) return
            _state.value = _state.value.copy(pendingCredentialRequests = credentialReminders.pending())
        }
    }

    /** Local-only ignore: hides the card in this call session; Host reminder is untouched. */
    fun dismissCredentialReminder(requestId: String) {
        synchronized(lock) {
            if (!credentialReminders.onDismissed(requestId)) return
            _state.value = _state.value.copy(pendingCredentialRequests = credentialReminders.pending())
        }
    }

    /** Merges replayed snapshot frames without duplicating or resurrecting settled cards. */
    fun mergeCredentialRequestsSnapshot(items: List<ServerFrame.CredentialRequest>) {
        synchronized(lock) {
            if (!credentialReminders.mergeSnapshot(items)) return
            _state.value = _state.value.copy(pendingCredentialRequests = credentialReminders.pending())
        }
    }

    // ---- Controls / playback stats ---------------------------------------------------

    fun setMuted(muted: Boolean) = mutate { it.copy(muted = muted) }

    fun onReceipt(receipt: Receipt) = mutate { s ->
        when (receipt) {
            is Receipt.Played -> s.copy(playedCount = s.playedCount + 1)
            is Receipt.PlayedRun -> s.copy(playedRunCount = s.playedRunCount + 1)
            is Receipt.Interrupt -> s.copy(lastInterruptMs = receipt.playedMs.toLong().coerceAtLeast(0))
        }
    }

    fun onPlaybackActive(active: Boolean) = mutate { it.copy(playbackActive = active) }

    // ---- Audio diagnostics (PlaybackEngine / CallSession callbacks) -------------------

    fun onAudioFrameReceived() = mutate { it.copy(receivedAudioFrames = it.receivedAudioFrames + 1) }

    fun onAudioTrackCreated() = mutate {
        it.copy(
            createTrackSuccess = true,
            audioTrackCreatedCount = it.audioTrackCreatedCount + 1,
        )
    }

    fun onAudioTrackCreateFailed() = mutate {
        it.copy(
            createTrackSuccess = false,
            audioTrackCreateFailedCount = it.audioTrackCreateFailedCount + 1,
        )
    }

    fun onAudioFocusRequestResult(result: AudioFocusRequestOutcome) = mutate {
        it.copy(focusRequestResult = result)
    }

    fun onFocusRetryCount(count: Int) = mutate { it.copy(focusRetryCount = count.coerceAtLeast(0)) }

    fun onMediaVolume(volume: Int, max: Int) = mutate {
        it.copy(mediaVolume = volume.coerceAtLeast(0), mediaVolumeMax = max.coerceAtLeast(0))
    }

    /**
     * Route/experiment-selected EXPECTED playback usage for the next track. The actual track
     * usage ([playbackUsage]) is only updated from PlaybackEngine diagnostics (M-2).
     */
    fun onPlaybackExpectedUsage(usage: Int) = mutate {
        it.copy(playbackExpectedUsage = usage.coerceAtLeast(0))
    }

    // ---- Uplink transport / capture pipeline diagnostics -------------------------------

    /**
     * Replaces the uplink diagnostics snapshot (counts only) pushed by MossWebSocket
     * (`onUplinkStats` ~200 ms throttle + on every connect/loss/health tick).
     */
    fun onUplinkStats(stats: UplinkStats) = mutate { s ->
        // N2: the closing connection settles its final drop counters (purged queue / not-ready
        // window) in uplink.close(), which may run after onSessionStopped() already snapshotted
        // lastCallUplink. A late stats push for an ended session must update the retained
        // last-call snapshot too, never leave it with pre-close counters.
        if (s.running) s.copy(uplink = stats) else s.copy(uplink = stats, lastCallUplink = stats)
    }

    /**
     * Replaces the capture pipeline diagnostics snapshot (counts/durations/device labels only).
     * Also mirrors it into [ClientDiagnosticsRegistry] so the WebSocket's periodic
     * `client-diagnostics` report can include capture counters without extra wiring.
     */
    fun onCaptureDiagnostics(d: CaptureDiagnostics) = onCaptureDiagnostics(currentSessionToken, d)

    /**
     * L6: session-scoped capture snapshot. A late snapshot from a previous session's capture
     * thread (final teardown barrier or a queued onStats) is ignored: it must not overwrite
     * the new session's runtime state or its [ClientDiagnosticsRegistry] entry.
     */
    fun onCaptureDiagnostics(sessionToken: Long, d: CaptureDiagnostics) {
        if (sessionToken != currentSessionToken) return
        ClientDiagnosticsRegistry.update(sessionToken, d)
        mutate { s ->
            // N2: finishShutdown publishes the final snapshot (chunker tail bytes, unresolved
            // pendingRebuild gap, STOPPED phase) on the capture-control thread. CallService
            // may already have run onSessionStopped() before that; keep lastCallCapture final.
            if (s.running) s.copy(capture = d) else s.copy(capture = d, lastCallCapture = d)
        }
    }

    /**
     * L6: capture snapshot supplier for one socket/session. A socket that outlives its session
     * (teardown ordering) reads a blank snapshot rather than the next call's registry entry.
     */
    fun captureForSession(sessionToken: Long): CaptureDiagnostics =
        if (sessionToken == currentSessionToken) ClientDiagnosticsRegistry.capture else CaptureDiagnostics()

    // ---- Microphone selection / routing (MicRouteManager / CallSession) ----------------

    /** Replaces the microphone routing diagnostics with the latest MicRouteManager decision. */
    fun onMicRoute(update: MicRouteUpdate?) = mutate { s ->
        if (update == null) {
            s.copy(
                micSelection = MicSelectionCodec.AUTO,
                micDevices = emptyList(),
                micExpectedKey = "",
                micExpectedName = "",
                micRoute = "",
                micNotice = null,
            )
        } else {
            s.copy(
                micSelection = MicSelectionCodec.normalize(update.selectionKey),
                micDevices = update.devices,
                micExpectedKey = update.deviceKey,
                micExpectedName = update.deviceName,
                micRoute = update.routeLabel,
                micNotice = update.notice,
            )
        }
    }

    /** Actual input device from AudioRecord.getRoutedDevice(): the ground truth on device. */
    fun onMicActual(key: String, name: String, type: Int) = mutate {
        it.copy(micActualKey = key, micActualName = name, micActualType = type)
    }

    fun onMicSwitched() = mutate { it.copy(micSwitchCount = it.micSwitchCount + 1) }

    /** Replaces the playback pipeline diagnostics snapshot emitted by PlaybackEngine. */
    fun onPlaybackDiagnostics(d: PlaybackDiagnostics) = mutate {
        it.copy(
            acceptedChunks = d.acceptedChunks,
            ledgerRejectedFrames = d.ledgerRejectedFrames,
            ledgerRejectedChunks = d.ledgerRejectedChunks,
            ledgerRejectedDetail = d.ledgerRejectedFramesByReason.entries.joinToString("，") { e ->
                "${e.key}=${e.value}帧"
            },
            skippedChunks = d.skippedChunks,
            queuedChunks = d.queuedChunks,
            writtenFrames = d.writtenFrames,
            lastHead = d.lastHead,
            playedChunks = d.playedChunks,
            ledgerCleanFinishedRuns = d.ledgerCleanFinishedRuns,
            ledgerTaintedSettledRuns = d.ledgerTaintedSettledRuns,
            lateAudioEndsIgnored = d.lateAudioEndsIgnored,
            runIdReuseWarnings = d.runIdReuseWarnings,
            droppedAudioEnds = d.droppedAudioEnds,
            droppedChunksReported = d.droppedChunksReported,
            sdkInt = d.sdkInt,
            trackRate = d.trackRate,
            chunkFrames = d.chunkFrames,
            minBufferBytes = d.minBufferBytes,
            requestedBufferBytes = d.requestedBytes,
            bufferSizeInFrames = d.bufferSizeInFrames,
            bufferCapacityInFrames = d.bufferCapacityInFrames,
            startThresholdInFrames = d.startThresholdInFrames,
            thresholdApplied = d.thresholdApplied,
            trackState = d.trackState,
            trackPlayState = d.trackPlayState,
            routedDevice = d.routedDevice,
            underrunCount = d.underrunCount,
            // M-2: actual usage of the real track (0 when no track is alive) and the
            // expected usage/rebuild history, straight from the engine diagnostics.
            playbackUsage = d.playbackUsage.coerceAtLeast(0),
            playbackExpectedUsage = d.playbackExpectedUsage.coerceAtLeast(0),
            playbackUsageBuiltMask = d.playbackUsageBuiltMask.coerceIn(0, 3),
        )
    }

    // ---- Audio focus (CallSession state machine) --------------------------------------

    fun onAudioFocusPermanentlyLost() = mutate {
        it.copy(
            audioFocusLost = true,
            audioFocusNotice = "音频焦点被其他应用占用（或系统收回）：已停止本次播报并释放音频焦点。点击“恢复播放”重新申请焦点。",
        )
    }

    fun onAudioFocusTransientlyPaused() = mutate {
        it.copy(
            audioFocusNotice = "音频焦点被暂时占用：播放已暂停且不会产生播报回执，焦点恢复后自动继续。",
        )
    }

    fun onAudioFocusRequestFailed() = mutate {
        it.copy(
            audioFocusLost = true,
            audioFocusNotice = "无法获取音频焦点（可能被通话/其他媒体占用）：播放保持暂停。点击“恢复播放”重试。",
        )
    }

    /** An automatic retry has been scheduled after a failed focus request. */
    fun onAudioFocusRetryScheduled(attempt: Int, maxRetries: Int) = mutate {
        it.copy(
            audioFocusLost = true,
            audioFocusNotice = "无法获取音频焦点（可能被通话/其他媒体占用）：正在自动重试（第 $attempt/$maxRetries 次）… 也可点击“恢复播放”立即重试。",
        )
    }

    /** The bounded automatic retry budget is exhausted; only a user/foreground resume retries. */
    fun onAudioFocusRetryExhausted(maxRetries: Int) = mutate {
        it.copy(
            audioFocusLost = true,
        audioFocusNotice = "自动重试 $maxRetries 次后仍无法获取音频焦点：播放保持暂停。请检查通话音量/媒体音量或其他占用音频的应用，再点击“恢复播放”重试。",
        )
    }

    /** The system accepted a delayed focus request; the next GAIN resumes playback automatically. */
    fun onAudioFocusDelayed() = mutate {
        it.copy(
            audioFocusLost = false,
            audioFocusNotice = "音频焦点延迟授予：播放已暂停并保留待播队列，其他应用释放焦点后会自动开始播放（期间不会产生虚假回执）。",
        )
    }

    fun onAudioFocusResumed() = mutate {
        it.copy(audioFocusLost = false, audioFocusNotice = null, focusRetryCount = 0)
    }

    fun dismissAudioFocusNotice() = mutate { it.copy(audioFocusNotice = null) }

    // ---- Call end / hang-up notices --------------------------------------------------

    /**
     * The Host ended the shared call (e.g. the desktop hung up) and broadcast `state`
     * idle/offline/error. Local audio/socket is torn down without calling call.stop.
     */
    fun onRemoteCallEnded() = mutate {
        it.copy(warning = "通话已在其他设备结束（Host 已挂断本次共享通话），本机已停止采集、播放并释放音频焦点。")
    }

    /**
     * Explicit phone hang-up always cleans up locally; when the best-effort
     * `POST /control/call.stop {"stopHost":true}` did not confirm that the Host stopped,
     * keep a visible warning telling the user the Host call may still be running.
     */
    fun onHangupHostStopUnconfirmed(detail: String): Boolean =
        onHangupHostStopUnconfirmed(currentSessionToken, detail)

    /**
     * L3: records the unconfirmed-Host-stop warning ONLY when [sessionToken] is still the
     * current session. A late HTTP result from an ended call (the stop callback waits on an
     * independent IO scope for up to 3 s) arriving after a new session started is ignored, so
     * it can never write its warning into the new call's UI state.
     *
     * @return true when the warning was applied to the current session.
     */
    fun onHangupHostStopUnconfirmed(sessionToken: Long, detail: String): Boolean {
        synchronized(lock) {
            if (sessionToken != currentSessionToken) return false
            val reason = detail.trim().take(120)
            val suffix = if (reason.isEmpty()) "" else "（$reason）"
            _state.value = _state.value.copy(
                warning = "已结束本机通话，但未能确认结束 Host 通话$suffix。Host 通话可能仍在继续，请在桌面端挂断。",
            )
            return true
        }
    }

    /** Clears auth/forbidden markers after the user edits and saves connection settings. */
    fun onSettingsUpdated() = mutate {
        if (it.tokenInvalid || it.forbidden) {
            it.copy(tokenInvalid = false, forbidden = false, lastError = null)
        } else {
            it
        }
    }
}

/**
 * Builds the text for the "copy / export diagnostics" action (H7). Pretty-printed JSON with
 * the live session report (when running) and the retained last-call snapshot (`final=true`).
 * Counts only — never audio samples, transcripts, credentials or tokens. Pure Kotlin/JVM so
 * the export content is covered by unit tests.
 */
fun buildDiagnosticsExportText(state: CallUiState, nowMs: Long = System.currentTimeMillis()): String {
    val root = org.json.JSONObject()
    root.put("schema", "moss-concertante/client-diagnostics-export/v1")
    root.put("exportedAt", nowMs)
    root.put("running", state.running)
    val capacityMs = UplinkConfig().prerollMs
    if (state.running) {
        val started = state.callStartedAtMs.takeIf { it > 0L } ?: nowMs
        root.put(
            "current",
            ClientDiagnosticsMapper.report(
                uplink = state.uplink,
                capture = state.capture,
                final = false,
                nowMs = nowMs,
                sessionStartedAtMs = started,
                prerollCapacityMs = capacityMs,
            ).toJson(),
        )
    } else {
        root.put("current", org.json.JSONObject.NULL)
    }
    val lastUplink = state.lastCallUplink
    val lastCapture = state.lastCallCapture
    if (lastUplink != null || lastCapture != null) {
        val ended = state.lastCallEndedAtMs.takeIf { it > 0L } ?: nowMs
        val started = state.lastCallStartedAtMs.takeIf { it > 0L } ?: ended
        root.put(
            "lastCall",
            ClientDiagnosticsMapper.report(
                uplink = lastUplink ?: UplinkStats(),
                capture = lastCapture ?: CaptureDiagnostics(),
                final = true,
                nowMs = ended,
                sessionStartedAtMs = started,
                prerollCapacityMs = capacityMs,
            ).toJson(),
        )
    } else {
        root.put("lastCall", org.json.JSONObject.NULL)
    }
    return root.toString(2)
}

/** Who currently feeds MOSS, from this phone's point of view (UI-only mapping). */
enum class UplinkUiRole { UNKNOWN, NONE, LOCAL, OTHER }

/**
 * Pure mapping from the Host's client-safe uplink summary to the UI role:
 *  - `UNKNOWN`: no new-Host report yet (old Host, or no state frame received);
 *  - `NONE`: nothing is selected (all connections muted, or no frames yet);
 *  - `LOCAL`: this phone's connection is the current uplink source;
 *  - `OTHER`: another connection (e.g. the desktop) is the current source.
 */
fun uplinkUiRole(connectionId: Int?, selectedConnectionId: Int?, uplinkMode: String?): UplinkUiRole {
    if (connectionId == null || uplinkMode == null) return UplinkUiRole.UNKNOWN
    if (uplinkMode != "none" && uplinkMode != "single" && uplinkMode != "arbitrated") return UplinkUiRole.UNKNOWN
    if (uplinkMode == "none" || selectedConnectionId == null) return UplinkUiRole.NONE
    return if (selectedConnectionId == connectionId) UplinkUiRole.LOCAL else UplinkUiRole.OTHER
}

/** UI role of the current uplink source for this call screen state. */
val CallUiState.uplinkRole: UplinkUiRole
    get() = uplinkUiRole(connectionId, uplinkSelectedConnectionId, uplinkMode)

/**
 * True when this phone's own microphone switch is muted while ANOTHER device is still the
 * selected uplink source (e.g. "本机已静音，但电脑仍在采集并上行"). Display-only.
 */
val CallUiState.mutedWhileOtherUplink: Boolean
    get() = muted && uplinkRole == UplinkUiRole.OTHER
