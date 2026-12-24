package com.mossconcertante.call

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.mossconcertante.audio.AndroidCaptureUnit
import com.mossconcertante.audio.AudioFocusEvent
import com.mossconcertante.audio.AudioFocusNotice
import com.mossconcertante.audio.AudioFocusRequestOutcome
import com.mossconcertante.audio.AudioFocusRetryDecision
import com.mossconcertante.audio.AudioFocusRetryPolicy
import com.mossconcertante.audio.AudioFocusState
import com.mossconcertante.audio.AudioFocusStateMachine
import com.mossconcertante.audio.AudioFocusTransition
import com.mossconcertante.audio.AudioFocusUsageChangeAction
import com.mossconcertante.audio.AudioFocusUsagePolicy
import com.mossconcertante.audio.BluetoothPlaybackGate
import com.mossconcertante.audio.CallAudioPathPolicy
import com.mossconcertante.audio.CaptureDiagnostics
import com.mossconcertante.audio.CaptureDiagnosticsRecorder
import com.mossconcertante.audio.CaptureEngine
import com.mossconcertante.audio.CaptureTarget
import com.mossconcertante.audio.CaptureUnit
import com.mossconcertante.audio.CaptureUnitCallbacks
import com.mossconcertante.audio.CaptureUnitFactory
import com.mossconcertante.audio.DiagnosticsTokens
import com.mossconcertante.audio.HeadsetPlaybackUsageSetting
import com.mossconcertante.audio.HeadsetPlaybackUsageSnapshot
import com.mossconcertante.audio.captureTargetOfRoute
import com.mossconcertante.audio.MicDeviceCatalog
import com.mossconcertante.audio.MicRouteListener
import com.mossconcertante.audio.MicRouteManager
import com.mossconcertante.audio.MicRouteUpdate
import com.mossconcertante.audio.PlaybackDiagnostics
import com.mossconcertante.audio.PlaybackEngine
import com.mossconcertante.audio.PlaybackListener
import com.mossconcertante.audio.PlaybackOutputRoute
import com.mossconcertante.audio.PlaybackStreamVolumes
import com.mossconcertante.audio.RawMicDevice
import com.mossconcertante.audio.RetainedAudioModeDiagnostic
import com.mossconcertante.net.ApiResult
import com.mossconcertante.net.MossApi
import com.mossconcertante.net.MossConnectionListener
import com.mossconcertante.net.MossWebSocket
import com.mossconcertante.protocol.Endpoint
import com.mossconcertante.protocol.MuteSyncPolicy
import com.mossconcertante.protocol.Protocol
import com.mossconcertante.protocol.Receipt
import com.mossconcertante.protocol.ServerFrame
import com.mossconcertante.protocol.toWireFrame
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * One call session: foreground-service lifetime.
 *
 * Wiring:
 *   AudioCapture (16 kHz PCM16, 640-byte frames) ──► MossWebSocket.enqueueAudioFrame
 *     (non-blocking hand-off; Base64/JSON/WebSocket send happen on the uplink thread)
 *   MossWebSocket ──► ServerFrames ──► CallRuntime (UI state) / PlaybackEngine
 *   PlaybackEngine (AudioTrack playhead) ──► Receipt ──► MossWebSocket.sendReceipt(gen, …)
 *
 * Threading: OkHttp/timer callbacks arrive on background threads. [runtime] and the playback
 * engine are thread-safe; terminal handling and HTTP fallbacks are marshalled to the main
 * scope. No token, credential or audio content is ever logged.
 *
 * Call control: the phone does NOT assume the Host already has a MOSS call. On the first
 * WebSocket open the coordinator sends `POST /control/call.start` (idempotent on the Host:
 * start the single call, or join the one the desktop already started). Microphone capture
 * and playback start only after that request confirmed a live Host call state.
 *
 * Hang-up semantics (one shared Host call, ended by hanging up from EITHER side):
 *  - Explicit user hang-up ([hangup], UI button or notification action) first fires a
 *    best-effort `POST /control/call.stop {"stopHost":true}` on an independent IO scope
 *    and ALWAYS tears down local capture/playback/focus/socket/service, whether that
 *    request succeeds, fails or times out. On failure the runtime keeps a visible warning
 *    that the Host call may still be running.
 *  - Desktop hang-up → Host idle → gateway broadcasts `state` → [RemoteCallEndPolicy]
 *    detects it and this session cleans up locally (no second `call.stop`).
 *  - Fatal errors, terminal WS failures, transport drops and service destruction
 *    ([shutdown]) only clean up locally and NEVER call `host.stopCall` (a shared call
 *    must not be killed by one phone's network problem).
 */
class CallSession(
    context: Context,
    private val runtime: CallRuntime,
    private val endpoint: Endpoint,
    private val token: String,
    private val onFatal: (String) -> Unit,
    private val api: MossApi = MossApi(),
    private val micRoutes: MicRouteManager,
) : PlaybackListener, MossConnectionListener {

    private val appContext = context.applicationContext
    private val mainScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mute = MuteSyncPolicy()
    /**
     * L3/L6: identity of THIS call session's runtime scope (allocated by
     * [CallRuntime.onSessionStarting]). Late Host-stop results, late capture diagnostics and
     * this socket's final capture snapshot are all checked against it, so nothing from an old
     * session can touch the next call's warning or diagnostics registry.
     */
    private val sessionToken: Long = runtime.sessionToken
    private val connection = MossWebSocket(
        appContext,
        endpoint.wsUrl,
        token,
        this,
        mute,
        onUplinkStats = { runtime.onUplinkStats(it) },
        captureDiagnostics = { runtime.captureForSession(sessionToken) },
    )
    private val audioManager = appContext.getSystemService(AudioManager::class.java)
    /**
     * Playback engine. [streamVolumes] reads the three relevant AudioManager stream volumes:
     * they are reported as platform-volume evidence in the play-issued / track creation
     * diagnostics (STREAM_VOICE_CALL / STREAM_MUSIC / STREAM_BLUETOOTH_SCO) and NEVER scale
     * the app-side gain, which is a constant per-usage ceiling.
     */
    private val playback = PlaybackEngine(
        listener = this,
        streamVolumes = { readPlaybackStreamVolumes() },
    )
    /** F (diagnostics only): app versionName, read once; sanitized to printable ASCII <= 96. */
    private val appVersion: String = readAppVersion()
    private val terminating = AtomicBoolean(false)
    private val cleaned = AtomicBoolean(false)
    private val connectionShutdownStarted = AtomicBoolean(false)
    private val focusLock = Any()
    private val focusMachine = AudioFocusStateMachine()
    private val focusRetryPolicy = AudioFocusRetryPolicy()
    private val remoteEndPolicy = RemoteCallEndPolicy()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val focusRetryRunnable = Runnable { retryAudioFocus() }
    /** Dedicated IO scope for the explicit-hangup Host stop request; never cancelled by cleanup. */
    private val hangupIoScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val hangupCoordinator = HangupCoordinator(
        transport = HostStopTransport { base, auth, stopHost, expectedEpoch ->
            api.controlCallStop(base, auth, stopHost, expectedEpoch)
        },
        httpBase = endpoint.httpBase,
        token = token,
        ioScope = hangupIoScope,
        // L3: the callback carries THIS session's token; CallRuntime ignores a result that is
        // no longer the current session (a late failure from an ended call must never write a
        // warning into the next call).
        onFinished = { outcome -> onHostStopOutcome(sessionToken, outcome) },
        // M-3: carry the current call generation so a late stop can never end a newer call.
        expectedEpochProvider = { runtime.state.value.callEpoch },
    )
    private val hangupController = HangupController(
        coordinator = hangupCoordinator,
        localCleanup = { cleanupResources() },
    )

    /**
     * "开始通话" handshake, triggered by the first WebSocket open: POST /control/call.start
     * → on a live Host state start local capture/playback via onReady; on a fatal outcome
     * record the error and stop the service.
     */
    private val startCoordinator = CallStartCoordinator(
        runtime = runtime,
        httpBase = endpoint.httpBase,
        token = token,
        transport = CallStartTransport { base, auth -> api.controlCallStart(base, auth) },
        scope = mainScope,
        onReady = { startAudioPipeline() },
        onFatal = { message -> onFatal(message) },
        isClosed = { closed },
    )

    @Volatile
    private var closed = false
    // M1: bounded automatic re-issue of a target the capture engine rolled back / degraded
    // away from (per failed target identity; reset on a successful switch or a new target).
    private var revertReissueKey: String? = null
    private var revertReissues = 0
    // ---- Capture pipeline (all AudioRecord build/start/stop runs on captureControl) ----------
    private val captureClock: () -> Long = { SystemClock.elapsedRealtime() }
    private val captureDiagnostics = CaptureDiagnosticsRecorder()
    private val captureControl: ScheduledThreadPoolExecutor by lazy {
        ScheduledThreadPoolExecutor(1) { r ->
            Thread(r, "moss-capture-ctl").also { it.isDaemon = true }
        }
    }
    private var captureEngine: CaptureEngine? = null
    private var captureTickFuture: ScheduledFuture<*>? = null
    private var captureTickDeadlineMs: Long? = null
    @Volatile
    private var captureControlStopped = false
    @Volatile
    private var micRoute: MicRouteUpdate? = null
    private val micListener = MicRouteListener { update -> applyMicRoute(update) }
    private var focusRequest: AudioFocusRequest? = null
    /** AudioAttributes usage the cached [focusRequest] was built with (-1 none). */
    private var focusRequestUsage: Int = -1
    private var hasAudioFocus = false
    /**
     * Route-dependent playback usage requested for this call: USAGE_MEDIA on Bluetooth / wired /
     * USB-headset routes, USAGE_VOICE_COMMUNICATION on the built-in speaker / earpiece. Kept in
     * sync with PlaybackEngine.setPlaybackUsage and the cached AudioFocusRequest attributes.
     */
    @Volatile
    private var desiredPlaybackUsage: Int = CallAudioPathPolicy.PLAYBACK_USAGE
    /** Latest playback diagnostics from PlaybackEngine (actual track usage/gain/PCM stats). */
    @Volatile
    private var playbackDiagnostics: PlaybackDiagnostics? = null
    /** Last ACTUAL track usage seen in engine diagnostics (-1 = none reported yet). */
    @Volatile
    private var lastActualPlaybackUsage: Int = -1
    /** Retains the last in-call AudioManager mode for the end-of-call diagnostics snapshot. */
    private val audioModeDiag = RetainedAudioModeDiagnostic()
    /** True while AudioManager holds a granted OR delayed/pending focus request for us. */
    private var focusRequested = false
    /**
     * D: bounded first-playback gate for a Bluetooth-target call. Armed once at pipeline
     * start, opened by real route ground truth or the 2 s timeout; never re-armed in the call.
     */
    private val playbackStartGate = BluetoothPlaybackGate(
        timeoutMs = BLUETOOTH_PLAYBACK_START_WAIT_MS,
        clock = { SystemClock.elapsedRealtime() },
    )
    private val playbackGateTimeoutRunnable = Runnable { onPlaybackGateTimeout() }
    private val playbackGateReadyRunnable = Runnable { onPlaybackGateReadyStable() }
    /**
     * Persisted headset playback stream-type experiment (variant B = USAGE_VOICE_COMMUNICATION).
     * When the user flips the diagnostics switch during a call, re-evaluate the current route
     * so the existing usage-switch path drains/rebuilds the playback track. Capture, routing
     * and AEC are not touched.
     */
    private val playbackUsageSettingListener: () -> Unit = {
        if (!closed) {
            val route = micRoute
            if (route != null) {
                applyPlaybackUsage(
                    CallAudioPathPolicy.playbackUsageForUpdate(
                        route,
                        headsetUsesMedia = headsetPlaybackUsesMedia(),
                    ),
                )
            }
        }
    }

    init {
        HeadsetPlaybackUsageSetting.addListener(playbackUsageSettingListener)
    }

    /**
     * Opens the WebSocket. Call on the main thread after startForeground. Microphone
     * capture and playback are NOT started here: [startAudioPipeline] runs only after the
     * WebSocket is open and `POST /control/call.start` confirmed a live Host MOSS call.
     */
    fun start() {
        if (closed) return
        connection.start()
    }

    /**
     * Starts audio focus, the focus-gated playback thread and AudioRecord capture. Main
     * thread only.
     *
     * Order matters: focus is requested BEFORE the playback thread exists. Android 12+
     * mutes an AudioTrack that starts without audio focus (its playback head never
     * advances, which used to surface as "播放头停止推进" on the very first greeting).
     * When the request is delayed/failed, the focus transition marks PlaybackEngine as
     * paused/hard-paused before [PlaybackEngine.start]; its loop then refuses to dequeue
     * or create/start an AudioTrack until focus is actually granted. Microphone capture is
     * not gated on media focus and still starts right away.
     */
    private fun startAudioPipeline() {
        if (closed) return
        // 0) New call: forget the previous call's retained real output route (diagnostics only).
        PlaybackOutputRoute.resetRetainedForNewCall()
        // 1) Bind the microphone route first: the manager resolves the persisted selection,
        //    starts Bluetooth SCO when required and hands back the AudioRecord preferred
        //    device. The same route decision selects the playback usage below.
        val initialRoute = micRoutes.attach(micListener)
        if (closed) {
            try {
                micRoutes.detach()
            } catch (_: Exception) {
                // ignore
            }
            return
        }
        micRoute = initialRoute
        runtime.onMicRoute(initialRoute)
        // 2) H-2: determine the route-dependent playback usage BEFORE the FIRST audio-focus
        //    request, so the focus request is built with the route's usage (MEDIA on a headset,
        //    VC on built-in/pending) and startup never abandons + re-requests focus. Must also
        //    happen before the playback thread starts / the first-playback gate opens, so the
        //    first utterance is created with the right usage.
        applyPlaybackUsage(
            CallAudioPathPolicy.playbackUsageForUpdate(
                initialRoute,
                headsetUsesMedia = headsetPlaybackUsesMedia(),
            ),
        )
        // 3) Ask for audio focus exactly once, with that usage. The transition applies
        //    pause/hard-pause/resume effects to PlaybackEngine before its thread is started.
        synchronized(focusLock) {
            if (closed) return
            requestAudioFocusLocked()
        }
        // 4) D: when this call's target mic is Bluetooth and the route is not truly live yet,
        //    hold the FIRST playback track (bounded) so TTS cannot start on the built-in
        //    earpiece during the SCO connection window. Non-Bluetooth targets never wait.
        //    The gate is armed BEFORE the playback thread starts; incoming audio stays in the
        //    playback engine's bounded FIFO until the route is ready or the timeout fires.
        armPlaybackStartGate(initialRoute)
        // 5) Start the playback thread (focus-gated: no AudioTrack without focus; Bluetooth
        //    target additionally held by the start gate until route ground truth / timeout).
        playback.start()
        // 6) Capture construction/start runs on the capture-control thread (never on main).
        ensureCaptureEngine()
        applyCaptureTarget(initialRoute, "initial-route", immediate = true)
        mainHandler.postDelayed({ reportActualMic() }, MIC_ACTUAL_REFRESH_DELAY_MS)
    }

    /**
     * Toggle microphone uplink mute for THIS phone's connection only.
     *
     * The per-connection WS `mute` frame is the ONLY transport for this switch. Android
     * never calls `POST /control/mute`: that is the Host's explicit GLOBAL mute, which
     * changes every open connection (the PC's explicit mute would be overwritten and its
     * microphone could start uploading because of a phone toggle). If the frame cannot be
     * handed to the transport (not ready / reconnecting / send failed), the local gate and
     * UI still apply immediately and the value stays pending: a locally muted session
     * re-asserts `muted:true` on the next socket open, and the Host confirms it with the
     * connection-scoped `state.explicitMuted` handled in [onFrame].
     */
    fun setMuted(muted: Boolean) {
        if (closed) return
        runtime.setMuted(muted)
        val attempt = connection.setMuted(muted)
        if (!attempt.sentOverWs && !closed) {
            runtime.onServerWarning(
                "静音状态尚未送达 Host：本地已${if (muted) "静音" else "取消静音"}；" +
                    "连接恢复后会通过 WS mute 帧重新同步（仅影响本机连接）。",
            )
        }
    }

    /**
     * User interrupt/stop. With an open WS this sends the `interrupt` frame carrying the
     * actual rendered milliseconds (computed by the playback engine). If the WS is currently
     * unavailable, falls back to POST /control/interrupt (which cannot carry playedMs).
     */
    fun interrupt() {
        if (closed) return
        if (connection.isOpen()) {
            playback.requestInterrupt()
        } else {
            playback.requestInterrupt() // clears any local state (normally already empty)
            fallbackInterruptOverHttp()
        }
    }

    private fun fallbackInterruptOverHttp() {
        mainScope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    api.controlInterrupt(endpoint.httpBase, token)
                } catch (e: Exception) {
                    ApiResult.NetworkError("请求失败：${e.javaClass.simpleName}")
                }
            }
            when (result) {
                is ApiResult.Ok -> runtime.onServerWarning("已通过 HTTP 发送打断（连接恢复前无法携带已播毫秒）")
                is ApiResult.HttpError -> if (result.code == "unauthorized") {
                    mainScope.launch { handleTerminal("令牌无效或已吊销（401）。请更新令牌后重试。", true, false) }
                } else {
                    runtime.onServerWarning("打断请求失败：${result.message}")
                }
                is ApiResult.NetworkError -> runtime.onServerWarning("当前未连接到 Host，打断请求未送达；连接恢复后可再次打断")
            }
        }
    }

    /**
     * Explicit USER hang-up (UI button / notification action). Ends the single shared Host
     * call: fires a best-effort `POST /control/call.stop {"stopHost":true}` on an
     * independent IO scope (survives local teardown, hard-bounded timeout) and ALWAYS
     * performs local cleanup immediately, regardless of HTTP success/failure/timeout.
     * A failed/unconfirmed Host stop becomes a visible runtime warning.
     *
     * Not to be used for fatal errors, transport drops or service destruction — those
     * call [shutdown] and never ask the Host to stop the shared call.
     */
    fun hangup() {
        if (closed) return
        hangupController.onUserHangup()
    }

    private fun onHostStopOutcome(token: Long, outcome: HostStopOutcome) {
        when (outcome) {
            is HostStopOutcome.Stopped -> Unit
            // L3: token-checked in the process-wide runtime; a late result of an ended session
            // (or one superseded by a new call) is ignored instead of writing a stale warning.
            is HostStopOutcome.Failed -> runtime.onHangupHostStopUnconfirmed(token, outcome.reason)
        }
    }

    /**
     * Local teardown only (fatal error, terminal WS failure, service destruction, remote
     * Host hang-up). Idempotent. Never sends `call.stop` and never emits playedRun/interrupt
     * receipts for pending audio.
     */
    fun shutdown() {
        hangupController.onTerminalOrTransportFailure()
        mainScope.cancel()
    }

    private fun cleanupResources() {
        if (!cleaned.compareAndSet(false, true)) return
        closed = true
        try {
            HeadsetPlaybackUsageSetting.removeListener(playbackUsageSettingListener)
        } catch (_: Exception) {
            // ignore
        }
        mainHandler.removeCallbacks(focusRetryRunnable)
        mainHandler.removeCallbacks(playbackGateTimeoutRunnable)
        mainHandler.removeCallbacks(playbackGateReadyRunnable)
        stopCapturePipeline()
        micRoute = null
        try {
            // Restores any Bluetooth SCO / communication-device / audio-mode state we changed.
            micRoutes.detach()
        } catch (_: Exception) {
            // ignore
        }
        try {
            playback.release()
        } catch (_: Exception) {
            // ignore
        }
        // N2: the socket shutdown (and with it the final `client-diagnostics` frame) is NOT
        // called here. stopCapturePipeline() triggers it from the capture-control FIFO barrier,
        // after finishShutdown published the final capture snapshot (tail bytes / unresolved
        // rebuild gap); MossWebSocket.shutdown then closes the uplink first and reports final.
        abandonAudioFocus()
    }

    /**
     * N2: closes the WebSocket at most once, after the capture engine's teardown barrier.
     */
    private fun shutdownConnectionOnce() {
        if (!connectionShutdownStarted.compareAndSet(false, true)) return
        try {
            connection.shutdown()
        } catch (_: Exception) {
            // ignore
        }
    }

    /** A fatal error ends this call session and asks the service to stop. */
    private fun handleTerminal(message: String, tokenInvalid: Boolean, forbidden: Boolean) {
        if (!terminating.compareAndSet(false, true)) return
        runtime.onTerminalError(message, tokenInvalid, forbidden)
        // Fatal errors / token failures / network failures never stop the shared Host
        // call; only an explicit user hang-up sends call.stop {"stopHost":true}.
        hangupController.onTerminalOrTransportFailure()
        try {
            onFatal(message)
        } catch (_: Exception) {
            // ignore
        }
        mainScope.cancel()
    }

    /**
     * The Host already ended the shared call (e.g. desktop hang-up → state idle, or
     * offline/error after a live state): clean up locally, never call `call.stop` again.
     */
    private fun handleRemoteCallEnded() {
        if (closed) return
        if (!terminating.compareAndSet(false, true)) return
        runtime.onRemoteCallEnded()
        hangupController.onRemoteCallEnded()
        try {
            onFatal("remote-call-ended")
        } catch (_: Exception) {
            // ignore
        }
        mainScope.cancel()
    }

    // ---- PlaybackListener (called from the playback thread, partly under the engine lock) ----

    override fun onReceipt(gen: Long, receipt: Receipt) {
        // Must stay non-blocking: the engine lock is held. OkHttp send() only enqueues.
        val frame = receipt.toWireFrame()
        if (connection.sendReceipt(gen, frame)) {
            runtime.onReceipt(receipt)
        }
    }

    override fun onPlaybackActive(active: Boolean) {
        runtime.onPlaybackActive(active)
    }

    override fun onPlaybackProblem(message: String) {
        runtime.onServerWarning(message)
    }

    override fun onAudioTrackCreated(sampleRate: Int) {
        runtime.onAudioTrackCreated()
    }

    override fun onAudioTrackCreateFailed(sampleRate: Int) {
        runtime.onAudioTrackCreateFailed()
    }

    override fun onPlaybackDiagnostics(diag: PlaybackDiagnostics) {
        playbackDiagnostics = diag
        runtime.onPlaybackDiagnostics(diag)
        // M-2: refresh the UI volume reading whenever the ACTUAL track usage changes (new
        // track built after a route/experiment switch, or track closed -> 0). Never driven by
        // the desired usage alone, which would label the wrong stream before a rebuild.
        val actual = diag.playbackUsage
        if (actual != lastActualPlaybackUsage) {
            lastActualPlaybackUsage = actual
            updateMediaVolume()
        }
    }

    // ---- MossConnectionListener ------------------------------------------------------

    override fun onTransportConnecting(retry: Boolean) {
        if (closed) return
        runtime.onConnecting()
    }

    override fun onSocketOpen(generation: Long) {
        if (closed) return
        playback.onConnected(generation)
        runtime.onConnected()
        // First open triggers the WS-open → call.start → local-audio handshake; later
        // reconnects are ignored by the coordinator (capture/playback keep running).
        startCoordinator.onTransportReady()
    }

    override fun onSocketLost(generation: Long) {
        if (closed) return
        // A confirmation for the lost connection can never arrive on the next one.
        mute.onSocketClosed()
        playback.onDisconnected()
        runtime.onTransportDropped()
    }

    override fun onReconnecting(attempt: Int, delayMs: Long, note: String?) {
        if (closed) return
        runtime.onReconnecting(attempt, delayMs, note)
    }

    override fun onTerminalFailure(message: String, tokenInvalid: Boolean, forbidden: Boolean) {
        if (closed) return
        mainScope.launch { handleTerminal(message, tokenInvalid, forbidden) }
    }

    override fun onFrame(generation: Long, frame: ServerFrame) {
        if (closed) return
        when (frame) {
            is ServerFrame.State -> {
                runtime.onCallState(frame.state, frame.callEpoch, frame.callId, frame.recoverable)
                // Connection-scoped mute state for THIS socket:
                //  - explicitMuted is this connection's own WS mute flag and drives the UI /
                //    local switch; old Hosts without it fall back to `muted`, and a Host
                //    without either field keeps the local value;
                //  - muted is the effective uplink mute (legacy global layer folded in) and
                //    gates local capture inside MuteSyncPolicy.uplinkMuted (when the global
                //    layer is on, explicitMuted stays false, so the UI is NOT flipped to
                //    muted by the desktop's global action).
                //  - while a local toggle is pending only the matching explicit value is
                //    accepted; a stale mismatching frame is ignored entirely.
                mute.onServerState(frame.explicitMuted, frame.muted)?.let { confirmed ->
                    runtime.setMuted(confirmed)
                }
                // L1: a Host-driven effective mute change must wake the uplink sender so that
                // already-flushed replay / queued pre-mute speech is dropped instead of being
                // sent later (or replayed after an unmute).
                connection.onMuteStateChanged()
                // Which connection is currently feeding MOSS: only the opaque selected id and
                // the mode enum are parsed (no remote address / device label on the wire). The
                // UI shows "本机正在上行" vs "另一台设备正在上行" by comparing ids.
                frame.uplink?.let { uplink ->
                    runtime.onUplinkSelection(frame.connectionId, uplink.selectedConnectionId, uplink.mode)
                }
                // Desktop hang-up → Host idle → gateway broadcasts state. Only a terminal
                // state AFTER a live state (and once call.start confirmed this phone is
                // active) ends the session locally; the initial "idle" snapshot that the
                // gateway sends on socket open must NOT abort the start handshake.
                if (remoteEndPolicy.onStateFrame(frame.state, callActive = runtime.state.value.isActive)) {
                    mainScope.launch { handleRemoteCallEnded() }
                }
            }
            is ServerFrame.Transcript -> runtime.onTranscript(frame.role, frame.text, frame.at, frame.turn)
            is ServerFrame.Audio -> {
                runtime.onAudioFrameReceived()
                playback.onAudioFrame(generation, frame)
            }
            is ServerFrame.AudioEnd -> playback.onAudioEnd(generation, frame.runId, frame.dropped)
            is ServerFrame.Interaction -> runtime.onInteraction(frame.request)
            is ServerFrame.InteractionResolved -> runtime.onInteractionResolved(frame.requestId)
            is ServerFrame.CredentialRequest -> runtime.onCredentialRequest(frame)
            is ServerFrame.CredentialRequestResolved -> runtime.onCredentialRequestResolved(frame.requestId, frame.ref)
            is ServerFrame.ServerError -> handleServerError(frame)
            is ServerFrame.Pong -> Unit
            is ServerFrame.Malformed -> {
                // Malformed audio frames still carrying a runId taint that run so a later
                // audioEnd cannot emit a false playedRun (zero-chunk backpressure is
                // represented by an untainted run with no malformed frame).
                val runId = frame.runId
                if (runId != null) playback.onMalformedAudio(generation, runId, frame.reason)
            }
            is ServerFrame.Unknown -> Unit
        }
    }

    private fun handleServerError(error: ServerFrame.ServerError) {
        if (error.code == Protocol.ERR_UNAUTHORIZED) {
            mainScope.launch {
                handleTerminal(
                    "设备令牌已失效（unauthorized），可能已被桌面端吊销。请在 Host 设置页重新生成配对二维码，再回到这里点击“扫码配对”重新配对。",
                    tokenInvalid = true,
                    forbidden = false,
                )
            }
        } else {
            val text = when (error.code) {
                Protocol.ERR_AUDIO_SEQ, Protocol.ERR_AUDIO_INVALID ->
                    "上行音频被网关拒绝（${error.code}）：${error.message.take(120)}"
                Protocol.ERR_INTERNAL -> "网关内部错误（internal）：${error.message.take(120)}"
                else -> "服务器提示（${error.code}）：${error.message.take(120)}"
            }
            runtime.onServerWarning(text)
        }
    }

    override fun onProtocolWarning(message: String) {
        runtime.onServerWarning(message)
    }

    // ---- Audio focus ----------------------------------------------------------------
    //
    // The decision logic lives in the pure AudioFocusStateMachine; this section maps
    // Android AUDIOFOCUS_* callbacks to events and applies the returned effects.

    private fun buildFocusRequest(usage: Int): AudioFocusRequest? {
        return try {
            val attributes = AudioAttributes.Builder()
                .setUsage(usage)
                .setContentType(CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE)
                .build()
            AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(attributes)
                .setWillPauseWhenDucked(false)
                // Accept a delayed grant instead of treating "focus is busy right now"
                // as failure: the system will deliver AUDIOFOCUS_GAIN when available and
                // playback resumes automatically (queue kept, no false receipts).
                .setAcceptsDelayedFocusGain(true)
                .setOnAudioFocusChangeListener { change -> onAudioFocusChanged(change) }
                .build()
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Diagnostics/UI only: current volume of the stream controlling the ACTUAL playback track
     * (falls back to the desired usage while no track exists). Called when focus is requested
     * and refreshed whenever the real track usage changes after a rebuild (M-2).
     */
    private fun updateMediaVolume() {
        val manager = audioManager ?: return
        try {
            // The controlled stream follows the route-dependent playback usage:
            // STREAM_VOICE_CALL for the built-in speaker/earpiece (USAGE_VOICE_COMMUNICATION),
            // STREAM_MUSIC for Bluetooth / wired / USB headsets (USAGE_MEDIA).
            val usage = playbackDiagnostics?.playbackUsage?.takeIf { it != 0 } ?: desiredPlaybackUsage
            val stream = CallAudioPathPolicy.volumeStreamForUsage(usage)
            val volume = manager.getStreamVolume(stream)
            val max = manager.getStreamMaxVolume(stream)
            runtime.onMediaVolume(volume, max)
        } catch (_: Exception) {
            // ignore: diagnostics must never affect audio
        }
    }

    /**
     * Reads all three playback-relevant stream volumes (indices and maxima) as pure numbers.
     * Reported by PlaybackEngine as platform-volume evidence in the play-issued / track
     * diagnostics only; the app-side gain is a constant per-usage ceiling and never scales
     * with these values.
     * Any read failure reports -1 (unknown).
     */
    private fun readPlaybackStreamVolumes(): PlaybackStreamVolumes {
        fun index(stream: Int): Int = try {
            audioManager?.getStreamVolume(stream) ?: -1
        } catch (_: Exception) {
            -1
        }
        fun max(stream: Int): Int = try {
            audioManager?.getStreamMaxVolume(stream) ?: -1
        } catch (_: Exception) {
            -1
        }
        return PlaybackStreamVolumes(
            voiceCallVolume = index(CallAudioPathPolicy.STREAM_VOICE_CALL),
            voiceCallVolumeMax = max(CallAudioPathPolicy.STREAM_VOICE_CALL),
            musicVolume = index(CallAudioPathPolicy.STREAM_MUSIC),
            musicVolumeMax = max(CallAudioPathPolicy.STREAM_MUSIC),
            scoVolume = index(CallAudioPathPolicy.STREAM_BLUETOOTH_SCO),
            scoVolumeMax = max(CallAudioPathPolicy.STREAM_BLUETOOTH_SCO),
        )
    }

    /** Must be called with [focusLock] held. Drops the cached request (abandoning it if held). */
    private fun discardFocusRequestLocked() {
        val manager = audioManager
        val old = focusRequest
        if (manager != null && old != null && focusRequested) {
            try {
                manager.abandonAudioFocusRequest(old)
            } catch (_: Exception) {
                // ignore
            }
        }
        focusRequest = null
        focusRequestUsage = -1
        hasAudioFocus = false
        focusRequested = false
    }

    /**
     * Must be called with [focusLock] held. H-2: a playback usage change (route change,
     * headset plug/unplug, experiment toggle) is NEVER destructive to playback through the
     * focus path. It does not abandon a held request, does not re-request focus, and therefore
     * can never trigger REQUEST_FAILED / REQUEST_DELAYED (which would hard-pause playback or
     * clear the queue / abandon open runs).
     *
     *  - Focus held (granted or delayed): keep it. AudioAttributes on an AudioFocusRequest are
     *    advisory; actual routing / AEC follow the AudioTrack attributes, which PlaybackEngine
     *    rebuilds via its own drain-and-rebuild usage-switch path. The cached request is
     *    rebuilt with the new attributes only on the next NATURAL request (permanent loss ->
     *    user resume, retry budget, next call), where requestAudioFocusLocked sees the stale
     *    cached usage and replaces it then.
     *  - No focus held: drop only the unheld cached request (no abandon call, no state-machine
     *    event); the next natural request is built with the current desired usage.
     */
    private fun refreshFocusRequestForUsageLocked() {
        if (closed) return
        val action = AudioFocusUsagePolicy.actionForUsageChange(
            hasCachedRequest = focusRequest != null,
            cachedUsage = focusRequestUsage,
            desiredUsage = desiredPlaybackUsage,
            focusHeld = focusRequested,
        ) ?: return
        when (action) {
            AudioFocusUsageChangeAction.KEEP_HELD_REQUEST -> return
            AudioFocusUsageChangeAction.DROP_UNHELD_CACHED_REQUEST -> {
                focusRequest = null
                focusRequestUsage = -1
            }
        }
    }

    /** Must be called with [focusLock] held. */
    private fun requestAudioFocusLocked() {
        if (closed) return
        updateMediaVolume()
        val manager = audioManager
        val usage = desiredPlaybackUsage
        if (focusRequest != null && focusRequestUsage != usage) discardFocusRequestLocked()
        val request = focusRequest ?: buildFocusRequest(usage)?.also {
            focusRequest = it
            focusRequestUsage = usage
        }
        if (manager == null || request == null) {
            hasAudioFocus = false
            focusRequested = false
            runtime.onAudioFocusRequestResult(AudioFocusRequestOutcome.UNAVAILABLE)
            applyFocusTransition(focusMachine.onEvent(AudioFocusEvent.REQUEST_FAILED))
            scheduleFocusRetryLocked()
            return
        }
        val result = try {
            manager.requestAudioFocus(request)
        } catch (_: Exception) {
            AudioManager.AUDIOFOCUS_REQUEST_FAILED
        }
        val outcome = when (result) {
            AudioManager.AUDIOFOCUS_REQUEST_GRANTED -> AudioFocusRequestOutcome.GRANTED
            AudioManager.AUDIOFOCUS_REQUEST_DELAYED -> AudioFocusRequestOutcome.DELAYED
            else -> AudioFocusRequestOutcome.FAILED
        }
        hasAudioFocus = outcome == AudioFocusRequestOutcome.GRANTED
        focusRequested = outcome == AudioFocusRequestOutcome.GRANTED || outcome == AudioFocusRequestOutcome.DELAYED
        runtime.onAudioFocusRequestResult(outcome)
        when (outcome) {
            AudioFocusRequestOutcome.GRANTED -> {
                mainHandler.removeCallbacks(focusRetryRunnable)
                focusRetryPolicy.onGranted()
                runtime.onFocusRetryCount(0)
                applyFocusTransition(focusMachine.onEvent(AudioFocusEvent.REQUEST_GRANTED))
            }
            AudioFocusRequestOutcome.DELAYED -> {
                // No retry timer: hold the delayed request and wait for AUDIOFOCUS_GAIN.
                // PAUSED_TRANSIENT pauses playback but keeps the queue/ledger.
                mainHandler.removeCallbacks(focusRetryRunnable)
                applyFocusTransition(focusMachine.onEvent(AudioFocusEvent.REQUEST_DELAYED))
            }
            AudioFocusRequestOutcome.FAILED, AudioFocusRequestOutcome.UNAVAILABLE -> {
                applyFocusTransition(focusMachine.onEvent(AudioFocusEvent.REQUEST_FAILED))
                scheduleFocusRetryLocked()
            }
        }
    }

    /**
     * First REQUEST_FAILED is not terminal: schedule a bounded automatic retry on the main
     * Handler. Must be called with [focusLock] held.
     */
    private fun scheduleFocusRetryLocked() {
        if (closed) return
        when (val decision = focusRetryPolicy.onRequestFailed()) {
            is AudioFocusRetryDecision.Retry -> {
                runtime.onFocusRetryCount(decision.retryNumber)
                runtime.onAudioFocusRetryScheduled(decision.retryNumber, focusRetryPolicy.maxRetries)
                mainHandler.removeCallbacks(focusRetryRunnable)
                mainHandler.postDelayed(focusRetryRunnable, decision.delayMs)
            }
            is AudioFocusRetryDecision.Exhausted -> {
                mainHandler.removeCallbacks(focusRetryRunnable)
                runtime.onFocusRetryCount(decision.retries)
                runtime.onAudioFocusRetryExhausted(focusRetryPolicy.maxRetries)
            }
        }
    }

    /** Automatic focus retry tick (main thread); re-requests focus while still lost. */
    private fun retryAudioFocus() {
        synchronized(focusLock) {
            if (closed) return
            if (hasAudioFocus) return
            if (focusMachine.state != AudioFocusState.LOST_PERMANENT) return
            requestAudioFocusLocked()
        }
    }

    /** Must be called with [focusLock] held. */
    private fun applyFocusTransition(t: AudioFocusTransition) {
        when (t.notice) {
            AudioFocusNotice.PERMANENT_LOSS -> runtime.onAudioFocusPermanentlyLost()
            AudioFocusNotice.TRANSIENT_PAUSE -> runtime.onAudioFocusTransientlyPaused()
            AudioFocusNotice.DELAYED -> runtime.onAudioFocusDelayed()
            AudioFocusNotice.REQUEST_FAILED -> runtime.onAudioFocusRequestFailed()
            null -> Unit
        }
        if (t.resumePlayback && t.state == AudioFocusState.ACTIVE) {
            // Either a re-grant after LOST_PERMANENT or the system GAIN that completes a
            // delayed request: AudioManager now considers this app the focus owner.
            hasAudioFocus = true
            runtime.onAudioFocusResumed()
            focusRetryPolicy.onGranted()
            runtime.onFocusRetryCount(0)
            // A delayed request that later receives GAIN is effectively granted now.
            runtime.onAudioFocusRequestResult(AudioFocusRequestOutcome.GRANTED)
        }
        if (t.pausePlayback) playback.setFocusPaused(true)
        if (t.abandonPlayback) playback.onFocusLostPermanently()
        if (t.resumePlayback) playback.onFocusRegained()
        if (t.abandonFocus) {
            val manager = audioManager
            val request = focusRequest
            if (manager != null && request != null && focusRequested) {
                try {
                    manager.abandonAudioFocusRequest(request)
                } catch (_: Exception) {
                    // ignore
                }
            }
            hasAudioFocus = false
            focusRequested = false
            mainHandler.removeCallbacks(focusRetryRunnable)
        }
        if (t.requestFocus) {
            // Explicit user/foreground resume: start a fresh bounded retry budget.
            focusRetryPolicy.onUserResume()
            runtime.onFocusRetryCount(0)
            requestAudioFocusLocked()
        }
    }

    private fun onAudioFocusChanged(change: Int) {
        val event = when (change) {
            AudioManager.AUDIOFOCUS_LOSS -> AudioFocusEvent.LOSS_PERMANENT
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> AudioFocusEvent.LOSS_TRANSIENT
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> AudioFocusEvent.LOSS_TRANSIENT_CAN_DUCK
            AudioManager.AUDIOFOCUS_GAIN -> AudioFocusEvent.GAIN
            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT -> AudioFocusEvent.GAIN_TRANSIENT
            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK -> AudioFocusEvent.GAIN_TRANSIENT_MAY_DUCK
            else -> return
        }
        synchronized(focusLock) {
            if (closed) return
            applyFocusTransition(focusMachine.onEvent(event))
        }
    }

    /**
     * Explicit user "恢复播放" after a permanent focus loss (or a failed focus request).
     * Re-requests focus; playback resumes only when AudioManager grants it.
     */
    fun resumePlayback() {
        if (closed) return
        updateMediaVolume()
        synchronized(focusLock) {
            if (closed) return
            applyFocusTransition(focusMachine.onEvent(AudioFocusEvent.USER_RESUME))
        }
    }

    private fun abandonAudioFocus() {
        synchronized(focusLock) {
            mainHandler.removeCallbacks(focusRetryRunnable)
            focusRetryPolicy.reset()
            val t = focusMachine.onEvent(AudioFocusEvent.SESSION_END)
            val manager = audioManager
            val request = focusRequest
            if (t.abandonFocus && manager != null && request != null && focusRequested) {
                try {
                    manager.abandonAudioFocusRequest(request)
                } catch (_: Exception) {
                    // ignore
                }
            }
            hasAudioFocus = false
            focusRequested = false
            focusRequest = null
            focusRequestUsage = -1
        }
    }

    // ---- Microphone selection / routing (MicRouteManager, main thread) -----------------

    /**
     * Creates the capture engine. The engine is a pure-Kotlin state machine; every method and
     * callback runs serialized on the single `moss-capture-ctl` thread, which is also where
     * AudioRecord instances are built, started, stopped and released (never on main).
     *
     *  - Frames: read thread -> chunker -> [CaptureEngine] -> `connection.enqueueAudioFrame`
     *    (non-blocking; Base64/JSON/WebSocket send live on fix-uplink's uplink thread).
     *  - Microphone switches are make-before-break: start new AudioRecord and wait for its first
     *    USABLE frame (wrong route / all-zero candidate frames are not accepted); a candidate
     *    that never becomes usable is cancelled and retried/rolled back while the old capture
     *    keeps producing. The old one is only drained/flushed after that proof; at most
     *    3 switches / 10 s and a 300 ms debounce (CaptureRebuildGate).
     *  - Read errors / failed rebuilds never end the call: in-thread record rebuild with
     *    backoff, then engine-level retry with exponential backoff and fallback to the system
     *    default input. Only an initial capture that never worked after retries is fatal.
     */
    private fun ensureCaptureEngine(): CaptureEngine {
        captureEngine?.let { return it }
        val engine = CaptureEngine(
            factory = object : CaptureUnitFactory {
                override fun create(target: CaptureTarget, callbacks: CaptureUnitCallbacks): CaptureUnit =
                    AndroidCaptureUnit(
                        target = target,
                        diagnostics = captureDiagnostics,
                        resolvePreferredDevice = { t -> resolvePreferredDevice(t) },
                        callbacks = callbacks,
                        clock = captureClock,
                        onRoutedDeviceChanged = { reportActualMic() },
                        outputSampleRate = readOutputSampleRate(),
                        // Display-only diagnostics: tells whether AudioRecord kept reading while
                        // the uplink gate was muted (frames still dropped at enqueue).
                        isUplinkMuted = { connection.isMuted() },
                    )
            },
            clock = captureClock,
            post = { task -> runOnCaptureControl(task) },
            sink = { pcm -> connection.enqueueAudioFrame(pcm) },
            diagnostics = captureDiagnostics,
            // L6: session-scoped: a late snapshot from this session's capture thread can never
            // overwrite the next call's runtime state / ClientDiagnosticsRegistry.
            onStats = { d -> runtime.onCaptureDiagnostics(sessionToken, withPlatformAudio(d)) },
            onWarning = { message -> runtime.onServerWarning(message) },
            onInitialFailure = { message ->
                if (!closed) mainScope.launch { handleTerminal(message, tokenInvalid = false, forbidden = false) }
            },
            onSwitched = {
                runtime.onMicSwitched()
                reportActualMicLocked()
                // M1: a completed switch re-arms the bounded revert re-issue budget.
                revertReissueKey = null
                revertReissues = 0
            },
            // M1: the engine rolled back / self-degraded away from `requested` and now captures
            // `actual`. The route controller still believes `requested` is applied (identical
            // refreshes are swallowed), so explicitly re-issue the current route target. This
            // runs on the capture-control thread inside the engine call: post it (never
            // re-enter the engine synchronously) and bound it per failed target identity.
            onTargetReverted = { requested, actual, reason ->
                onCaptureTargetReverted(requested, actual, reason)
            },
        )
        captureDiagnostics.reset()
        // reset() clears the mic-route diagnostics sample; re-apply the route that was already
        // handed to this session (attach happened before the engine existed).
        mirrorMicRouteDiagnostics(micRoute)
        captureEngine = engine
        return engine
    }

    /** Runs [block] on the single capture-control thread, then re-arms the next engine timer. */
    private fun runOnCaptureControl(block: () -> Unit) {
        if (captureControlStopped) return
        try {
            captureControl.execute {
                if (captureControlStopped) return@execute
                try {
                    block()
                } catch (e: Exception) {
                    captureDiagnostics.setLastError("capture-control: ${e.javaClass.simpleName}")
                }
                scheduleCaptureTickLocked()
            }
        } catch (_: RejectedExecutionException) {
            // Session teardown; late frame/error callbacks are ignored.
        }
    }

    /** Control thread only: one scheduled tick at the engine's earliest deadline. */
    private fun scheduleCaptureTickLocked() {
        val engine = captureEngine ?: return
        if (captureControlStopped) return
        val deadline = engine.nextDeadlineMs()
        if (deadline == null) {
            captureTickFuture?.cancel(false)
            captureTickFuture = null
            captureTickDeadlineMs = null
            return
        }
        val existingFuture = captureTickFuture
        val existingDeadline = captureTickDeadlineMs
        if (existingFuture != null && !existingFuture.isDone && existingDeadline != null && existingDeadline <= deadline) {
            return
        }
        existingFuture?.cancel(false)
        val delayMs = (deadline - captureClock()).coerceAtLeast(0L)
        captureTickDeadlineMs = deadline
        try {
            captureTickFuture = captureControl.schedule(
                {
                    runOnCaptureControl {
                        captureTickDeadlineMs = null
                        captureTickFuture = null
                        captureEngine?.onTick()
                    }
                },
                delayMs,
                TimeUnit.MILLISECONDS,
            )
        } catch (_: RejectedExecutionException) {
            captureTickFuture = null
            captureTickDeadlineMs = null
        }
    }

    /** Feeds a route decision to the capture engine as a pure target identity. */
    private fun applyCaptureTarget(route: MicRouteUpdate?, reason: String, immediate: Boolean = false) {
        val engine = captureEngine ?: return
        val target = captureTargetOf(route)
        runOnCaptureControl { engine.onTarget(target, reason, immediate) }
    }

    /**
     * M1: the capture engine could not use [requested] and rolled back / degraded to [actual].
     * The controller still displays [requested] and will not re-notify for identical content,
     * so the session re-issues its CURRENT route target when that is still [requested].
     *
     * Bounded: at most [MAX_REVERT_REISSUES] automatic re-issues per failed target identity
     * (reset by a successful switch or a changed target). Each re-issue still passes through
     * the engine's normal CaptureRebuildGate (3 commits / 10 s; immediate only skips the 300 ms
     * debounce). After the budget is exhausted the capture stays on the surviving old input
     * (never a silent hole); an explicit user re-selection re-arms the attempt through
     * MicRouteController's forced notification, which re-sends the same target to the gate.
     * Runs on the capture-control thread; the re-issue is posted so the engine is never
     * re-entered synchronously from its own revert callback.
     */
    private fun onCaptureTargetReverted(requested: CaptureTarget, actual: CaptureTarget, reason: String) {
        if (closed || requested == actual) return
        val key = requested.identity
        if (revertReissueKey != key) {
            revertReissueKey = key
            revertReissues = 0
        }
        if (revertReissues >= MAX_REVERT_REISSUES) {
            captureDiagnostics.setLastError("capture-revert-retry-exhausted: $reason")
            return
        }
        val route = micRoute ?: return
        if (captureTargetOf(route) != requested) return
        val engine = captureEngine ?: return
        revertReissues += 1
        val why = "revert-reissue:${route.deviceName.ifEmpty { route.routeLabel }}"
        runOnCaptureControl {
            if (!closed) engine.onTarget(requested, why, immediate = true)
        }
    }

    /**
     * Pure mapping delegated to [captureTargetOfRoute] (JVM-tested end to end from
     * MicRouteController through CaptureEngine). It carries the effective source preference,
     * the AEC requirement, the preferred device and `scoReady`; the raw preferred device is a
     * [RouteDeviceRef] whose address/productName were already read defensively on the
     * AndroidMicDevices side, so no platform getter runs on this main-thread callback path.
     */
    private fun captureTargetOf(route: MicRouteUpdate?): CaptureTarget = captureTargetOfRoute(route)

    /**
     * Attaches the process-level audio-path state to every capture diagnostics snapshot:
     * AudioManager.mode (MODE_IN_COMMUNICATION while a call is live) and the playback
     * attributes actually used by AndroidAudioTrackFactory / the focus request. Capture-side
     * fields (source, routed device, AEC verification, SCO bandwidth) come from the recorder.
     */
    private fun withPlatformAudio(d: CaptureDiagnostics): CaptureDiagnostics {
        // F (diagnostics only): side-channel measured output route + SCO broadcast history from
        // the MicRouteManager's recorder. Reading this snapshot never influences routing.
        val route = try {
            micRoutes.routeDiagnostics()
        } catch (_: Exception) {
            null
        }
        // Actual playback track diagnostics (usage / contentType / gains / PCM stats) cached
        // from PlaybackEngine; the volumes are sampled fresh so volume-key changes are visible.
        val pd = playbackDiagnostics
        val volumes = try {
            readPlaybackStreamVolumes()
        } catch (_: Exception) {
            PlaybackStreamVolumes()
        }
        // End-of-call retention: teardown restores MODE_NORMAL and releases the AudioTrack before
        // the final snapshot, so a pure live sample would lose the mode/output actually used.
        val modeSample = audioModeDiag.observe(readAudioMode())
        val liveOutType = route?.outputRoutedDeviceType ?: -1
        val liveOutId = route?.outputRoutedDeviceId ?: -1
        val retainedOut = PlaybackOutputRoute.lastKnown()
        val outType = if (liveOutType >= 0) liveOutType else retainedOut?.type ?: -1
        val outId = if (liveOutId >= 0) liveOutId else retainedOut?.id ?: -1
        val outRetained = if (liveOutType < 0 && retainedOut != null) 1 else 0
        val headsetSetting = try {
            HeadsetPlaybackUsageSetting.snapshot(appContext)
        } catch (_: Exception) {
            HeadsetPlaybackUsageSnapshot(voiceCommunication = false, readOk = false, lastWriteOk = false)
        }
        return d.copy(
            audioMode = modeSample.audioMode,
            audioModeRetained = if (modeSample.retained) 1 else 0,
            // Actual AudioAttributes of the current/most recent real playback track (includes
            // route-dependent changes: 1 = USAGE_MEDIA on headsets, 2 = USAGE_VOICE_COMMUNICATION
            // on built-in speaker/earpiece; 0 before the first track exists).
            playbackUsage = pd?.playbackUsage ?: 0,
            playbackContentType = pd?.playbackContentType ?: 0,
            playbackTrackGainPermille = pd?.playbackTrackGainPermille ?: -1,
            playbackPcmGainPermille = pd?.playbackPcmGainPermille ?: -1,
            playbackGainCapPermille = pd?.playbackGainCapPermille ?: -1,
            playbackVoiceCallVolume = volumes.voiceCallVolume,
            playbackVoiceCallVolumeMax = volumes.voiceCallVolumeMax,
            playbackMusicVolume = volumes.musicVolume,
            playbackMusicVolumeMax = volumes.musicVolumeMax,
            playbackScoVolume = volumes.scoVolume,
            playbackScoVolumeMax = volumes.scoVolumeMax,
            playbackPcmPeakLast = pd?.playbackPcmPeakLast ?: 0,
            playbackPcmRmsLast = pd?.playbackPcmRmsLast ?: 0,
            playbackPcmClipPermilleLast = pd?.playbackPcmClipPermilleLast ?: 0,
            playbackPcmPeakMax = pd?.playbackPcmPeakMax ?: 0,
            playbackPcmClipPermilleMax = pd?.playbackPcmClipPermilleMax ?: 0,
            playbackUsageSwitches = pd?.playbackUsageSwitches ?: 0L,
            playbackExpectedUsage = desiredPlaybackUsage,
            playbackHeadsetExpectedUsage = if (headsetSetting.voiceCommunication) {
                CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION
            } else {
                CallAudioPathPolicy.USAGE_MEDIA
            },
            playbackUsageBuiltMask = pd?.playbackUsageBuiltMask ?: 0,
            playbackHeadsetExperiment = if (headsetSetting.voiceCommunication) 1 else 0,
            playbackHeadsetExperimentStatus = (if (!headsetSetting.readOk) 1 else 0) or
                (if (!headsetSetting.lastWriteOk) 2 else 0),
            playbackUsageOutputMismatchCount = pd?.playbackUsageOutputMismatchCount ?: 0L,
            playbackUsageOutputMismatchUsage = pd?.playbackUsageOutputMismatchUsage ?: 0,
            playbackUsageOutputMismatchOutputType = pd?.playbackUsageOutputMismatchOutputType ?: -1,
            sdkInt = Build.VERSION.SDK_INT,
            appVersion = appVersion,
            btCandidateAtAttach = route?.btCandidateAtAttach ?: -1,
            attachBranch = route?.attachBranch.orEmpty(),
            speakerphoneOn = route?.speakerphoneOn ?: -1,
            commDeviceType = route?.commDeviceType ?: -1,
            isBluetoothScoOn = route?.isBluetoothScoOn ?: -1,
            outputRoutedDeviceType = outType,
            outputRoutedDeviceId = outId,
            outputRoutedRetained = outRetained,
            scoLastState = route?.scoLastState ?: 0,
            scoLastStateAt = route?.scoLastStateAt ?: 0L,
            scoConnectingAt = route?.scoConnectingAt ?: 0L,
            scoConnectedAt = route?.scoConnectedAt ?: 0L,
            scoDisconnectedAt = route?.scoDisconnectedAt ?: 0L,
            scoErrorAt = route?.scoErrorAt ?: 0L,
            scoConnectingCount = route?.scoConnectingCount ?: 0L,
            scoConnectedCount = route?.scoConnectedCount ?: 0L,
            scoDisconnectedCount = route?.scoDisconnectedCount ?: 0L,
            scoErrorCount = route?.scoErrorCount ?: 0L,
            routeEvents = route?.routeEvents.orEmpty(),
        )
    }

    /** F (diagnostics only): app versionName as printable ASCII (<= 96 chars), empty on failure. */
    private fun readAppVersion(): String = try {
        val info = appContext.packageManager.getPackageInfo(appContext.packageName, 0)
        DiagnosticsTokens.clean(info.versionName.orEmpty())
    } catch (_: Exception) {
        ""
    }

    private fun readAudioMode(): Int = try {
        audioManager?.mode ?: -1
    } catch (_: Exception) {
        -1
    }

    /** AudioManager's primary output rate property (diagnostic only; NOT the SCO link rate). */
    private fun readOutputSampleRate(): Int = try {
        audioManager?.getProperty(AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE)?.toIntOrNull() ?: 0
    } catch (_: Exception) {
        0
    }

    /**
     * Resolves the AudioDeviceInfo for a target on the capture-control thread: looks the id up
     * in the current INPUT device inventory only. The route's own reference is not reused (it
     * is a pure snapshot without the platform handle), and null is returned when the device
     * vanished -> system default routing.
     */
    private fun resolvePreferredDevice(target: CaptureTarget): AudioDeviceInfo? {
        if (!target.hasPreferredDevice) return null
        return try {
            audioManager?.getDevices(AudioManager.GET_DEVICES_INPUTS)
                ?.firstOrNull { it.id == target.preferredDeviceId }
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Applies the route-dependent playback usage to the playback engine (AudioTrack), the
     * cached AudioFocusRequest attributes (non-destructively: a held grant is kept, the cached
     * request is only refreshed for the next natural request) and the EXPECTED usage shown in
     * the UI (the actual track usage comes from PlaybackEngine diagnostics, M-2). Media usage on headset routes restores
     * STREAM_MUSIC control (fixing the BTSCO voice-call volume regression); the built-in
     * speaker / earpiece stays on USAGE_VOICE_COMMUNICATION for platform AEC. AudioTrack usage
     * cannot be changed in place: PlaybackEngine drains the current track and rebuilds it with
     * the new usage without dropping frames or receipts.
     */
    private fun applyPlaybackUsage(usage: Int) {
        if (usage != CallAudioPathPolicy.USAGE_MEDIA &&
            usage != CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION
        ) {
            return
        }
        val changed = usage != desiredPlaybackUsage
        desiredPlaybackUsage = usage
        playback.setPlaybackUsage(usage)
        runtime.onPlaybackExpectedUsage(usage)
        if (changed) {
            updateMediaVolume()
            synchronized(focusLock) {
                if (!closed) refreshFocusRequestForUsageLocked()
            }
        }
    }

    /** Persisted diagnostics experiment: default (true) = headset USAGE_MEDIA (variant A). */
    private fun headsetPlaybackUsesMedia(): Boolean =
        !HeadsetPlaybackUsageSetting.isVoiceCommunication(appContext)

    /**
     * MicRouteManager callback (main thread). Every decision is handed to the engine as a
     * target identity; the engine ignores unchanged targets (pending->ready without an input
     * change, label/forced/bluetooth flag churn) and applies debounce + rate limiting itself.
     */
    private fun applyMicRoute(update: MicRouteUpdate) {
        if (closed) return
        micRoute = update
        mirrorMicRouteDiagnostics(update)
        // Must run BEFORE maybeOpenPlaybackStartGate: when this update opens the first-playback
        // gate the playback thread may create the first track immediately, with the new usage.
        applyPlaybackUsage(
            CallAudioPathPolicy.playbackUsageForUpdate(
                update,
                headsetUsesMedia = headsetPlaybackUsesMedia(),
            ),
        )
        maybeOpenPlaybackStartGate(update)
        runtime.onMicRoute(update)
        if (captureEngine == null) return
        // Machine-readable rebuild reason: route state + last Bluetooth failure reason. The
        // device display name is appended after ':' and stripped by RebuildReasonSummary.
        val tag = when {
            update.scoReady -> "route-sco-ready"
            update.bluetoothPending -> "route-sco-pending"
            update.routeFailReason.isNotEmpty() && !update.bluetoothRoute ->
                "route-fail-${update.routeFailReason}"
            else -> "route"
        }
        applyCaptureTarget(update, "$tag:${update.deviceName.ifEmpty { update.routeLabel }}")
    }

    /** Real playback-track routed output type (the only output-route source; -1 unknown). */
    private fun sampleRealOutputType(): Int = try {
        PlaybackOutputRoute.sample()?.type ?: -1
    } catch (_: Exception) {
        -1
    }

    /**
     * D: arms the first-playback gate from the attach-time route. Only a Bluetooth target can
     * hold playback, and only while no real ground truth exists yet. A Bluetooth target that is
     * already ready (or whose real output route is already Bluetooth) is not held.
     */
    private fun armPlaybackStartGate(initialRoute: MicRouteUpdate) {
        mainHandler.removeCallbacks(playbackGateTimeoutRunnable)
        mainHandler.removeCallbacks(playbackGateReadyRunnable)
        val hold = playbackStartGate.arm(
            targetIsBluetooth = BluetoothPlaybackGate.isBluetoothTarget(initialRoute),
            routeReady = BluetoothPlaybackGate.isRouteReady(initialRoute),
            outputRoutedType = sampleRealOutputType(),
        )
        if (hold) {
            playback.holdPlaybackStart()
            mainHandler.postDelayed(playbackGateTimeoutRunnable, playbackStartGate.timeoutMs)
        }
        mirrorPlaybackGateDiagnostics()
    }

    /**
     * D: while the gate is waiting, every route decision is checked for real readiness. The
     * gate opens when the SCO/communication route has stayed READY for the stable window
     * (CONNECTED broadcast for this attempt or AudioRecord routed-device match), when the REAL
     * playback output route is Bluetooth, or when the target fell back to a non-Bluetooth route
     * with no Bluetooth retry left. A READY candidate is scheduled for re-check after its
     * remaining stable window; a non-ready update inside that window revokes it. A temporary
     * non-Bluetooth fallback with a budgeted retry pending keeps holding. Opening releases the
     * PlaybackEngine first-playback hold immediately and cancels both timers.
     */
    private fun maybeOpenPlaybackStartGate(update: MicRouteUpdate) {
        if (!playbackStartGate.isWaiting) return
        mainHandler.removeCallbacks(playbackGateReadyRunnable)
        val opened = playbackStartGate.onRouteUpdate(
            routeReady = BluetoothPlaybackGate.isRouteReady(update),
            targetStillBluetooth = BluetoothPlaybackGate.isBluetoothTarget(update),
            outputRoutedType = sampleRealOutputType(),
            retryPending = update.bluetoothRetryPending,
        )
        if (opened) {
            mainHandler.removeCallbacks(playbackGateTimeoutRunnable)
            playback.releasePlaybackStart()
        } else if (playbackStartGate.isWaiting) {
            val remaining = playbackStartGate.readyStableRemainingMs()
            if (remaining != null) {
                if (remaining == 0L) {
                    if (playbackStartGate.onReadyStableElapsed()) {
                        mainHandler.removeCallbacks(playbackGateTimeoutRunnable)
                        playback.releasePlaybackStart()
                    }
                } else {
                    mainHandler.postDelayed(playbackGateReadyRunnable, remaining)
                }
            }
        }
        mirrorPlaybackGateDiagnostics()
    }

    /**
     * D: the READY candidate stayed valid for the stable window. Release playback and cancel
     * the overall timeout; if the handler fired marginally early, re-post for the remainder.
     */
    private fun onPlaybackGateReadyStable() {
        if (closed) return
        val remaining = playbackStartGate.readyStableRemainingMs()
        if (remaining != null && remaining > 0L) {
            mainHandler.postDelayed(playbackGateReadyRunnable, remaining)
            return
        }
        if (playbackStartGate.onReadyStableElapsed()) {
            mainHandler.removeCallbacks(playbackGateTimeoutRunnable)
            playback.releasePlaybackStart()
        }
        mirrorPlaybackGateDiagnostics()
    }

    /**
     * D: bounded wait elapsed. Release playback unconditionally (never permanent silence, never
     * an error) and record the timeout in diagnostics. A late timer after a ready release is a
     * no-op because the gate is already opened.
     */
    private fun onPlaybackGateTimeout() {
        if (closed) return
        if (playbackStartGate.onTimeout()) {
            mainHandler.removeCallbacks(playbackGateReadyRunnable)
            playback.releasePlaybackStart()
            mirrorPlaybackGateDiagnostics()
        }
    }

    /** D: mirrors the ASCII/number-only gate state into the capture diagnostics snapshot. */
    private fun mirrorPlaybackGateDiagnostics() {
        val gate = playbackStartGate.snapshot()
        captureDiagnostics.setPlaybackGate(
            reason = gate.reason,
            waitedMs = gate.waitedMs,
            timedOut = gate.timedOut,
        )
    }

    /** Feeds the sanitized mic-route notice / failure tokens into the capture diagnostics. */
    private fun mirrorMicRouteDiagnostics(update: MicRouteUpdate?) {
        captureDiagnostics.setMicNotice(update?.noticeCode.orEmpty())
        captureDiagnostics.setRouteFailReason(update?.routeFailReason.orEmpty())
        // A: per-call failure history (token + wall-clock time) is independent of the
        // cleared-on-ready routeFailReason, so a successful SCO retry still leaves evidence
        // that an earlier attempt failed and why.
        captureDiagnostics.setRouteFailureHistory(
            reason = update?.lastRouteFailure.orEmpty(),
            atMs = update?.lastRouteFailureAt ?: 0L,
        )
    }

    /**
     * Tears down the capture engine without blocking the caller (main) thread (M1): the
     * AudioRecord stop/drain/flush runs on the capture-control thread. A FIFO task queued
     * behind the engine's stop-frame posts flips [captureControlStopped] and shuts the control
     * executor down from that thread, so hang-up never waits seconds on the main thread.
     */
    private fun stopCapturePipeline() {
        val engine = captureEngine ?: run {
            // Capture never started (or was already torn down): close the socket immediately.
            shutdownConnectionOnce()
            return
        }
        captureEngine = null
        val control = captureControl
        captureTickFuture?.cancel(false)
        captureTickFuture = null
        captureTickDeadlineMs = null
        try {
            control.execute {
                try {
                    engine.shutdown()
                } catch (_: Exception) {
                    // ignore: teardown
                }
                // FIFO barrier: runs after finishShutdown(), which itself runs after the frames
                // posted by the AudioCapture stop-drain / chunker tail flush were forwarded and
                // the final capture diagnostics snapshot was published (onStats -> runtime ->
                // ClientDiagnosticsRegistry).
                try {
                    control.execute {
                        captureControlStopped = true
                        control.shutdown()
                        // N2: only now close the transport. MossWebSocket.shutdown() calls
                        // uplink.close() (final drop counters) and then emits the final=true
                        // client-diagnostics frame built from the settled capture + uplink state.
                        shutdownConnectionOnce()
                    }
                } catch (_: RejectedExecutionException) {
                    captureControlStopped = true
                    shutdownConnectionOnce()
                }
            }
        } catch (_: RejectedExecutionException) {
            captureControlStopped = true
            shutdownConnectionOnce()
        }
    }

    /** Reports AudioRecord.getRoutedDevice() (ground truth) to the audio diagnostics. */
    private fun reportActualMic() {
        runOnCaptureControl { reportActualMicLocked() }
    }

    /** Capture-control thread: routed device -> diagnostics + MicRouteManager readiness. */
    private fun reportActualMicLocked() {
        val unit = captureEngine?.currentUnit as? AndroidCaptureUnit ?: return
        val device = unit.currentRoutedDevice() ?: return
        val raw = RawMicDevice(
            type = device.type,
            address = try {
                device.address.orEmpty()
            } catch (_: Exception) {
                ""
            },
            productName = try {
                device.productName?.toString().orEmpty()
            } catch (_: Exception) {
                ""
            },
        )
        val option = MicDeviceCatalog.describe(raw, micRoute?.devices.orEmpty())
        runtime.onMicActual(option.key, option.displayName, option.type)
        micRoutes.onCaptureRoutedDevice(option.key)
    }

    private companion object {
        const val MIC_ACTUAL_REFRESH_DELAY_MS = 350L
        /** M1: bounded automatic re-issues of a target the engine rolled back (per target). */
        const val MAX_REVERT_REISSUES = 2
        /** D: bounded wait for a Bluetooth route before the first utterance starts playing. */
        const val BLUETOOTH_PLAYBACK_START_WAIT_MS = 2_000L
    }
}
