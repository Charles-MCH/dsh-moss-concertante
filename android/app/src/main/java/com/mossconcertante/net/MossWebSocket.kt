package com.mossconcertante.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import com.mossconcertante.audio.CaptureDiagnostics
import com.mossconcertante.protocol.Backoff
import com.mossconcertante.protocol.MuteSyncPolicy
import com.mossconcertante.protocol.Protocol
import com.mossconcertante.protocol.ServerFrame
import com.mossconcertante.protocol.ServerFrames
import com.mossconcertante.protocol.Wire
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/** Callbacks from [MossWebSocket] into the call session. Invoked on OkHttp/timer threads. */
interface MossConnectionListener {
    fun onTransportConnecting(retry: Boolean)
    /** Socket is open; [generation] identifies this connection for seq/receipt/playback state. */
    fun onSocketOpen(generation: Long)
    /** The open socket was lost (any reason). Old receipts must not be sent any more. */
    fun onSocketLost(generation: Long)
    /** [note] is the classifier's diagnostic reason for the retry (e.g. a 503 or timeout). */
    fun onReconnecting(attempt: Int, delayMs: Long, note: String? = null)
    /** Permanent failure: 401/403/404/405, WS 4401, or invalid TLS/HTTP handshake. No retry. */
    fun onTerminalFailure(message: String, tokenInvalid: Boolean, forbidden: Boolean)
    fun onFrame(generation: Long, frame: ServerFrame)
    fun onProtocolWarning(message: String)
}

/** Outcome of [MossWebSocket.setMuted]: whether the WS frame was handed to OkHttp, and the mute revision. */
data class MuteAttempt(val sentOverWs: Boolean, val revision: Long)

/**
 * OkHttp WebSocket transport implementing docs/client-protocol.md §2.3, §4, §5.2, §7, §10.5.
 *
 *  - `GET <wsUrl>` with `Authorization: Bearer <token>` header (never in the URL) and
 *    `Sec-WebSocket-Protocol: moss-concertante.v1`.
 *  - Uplink `audio` frames are handed to [enqueueAudioFrame], which is O(1) and never blocks the
 *    capture thread. A dedicated sender thread ("moss-uplink-sender") encodes canonical base64
 *    + JSON and hands frames to OkHttp. The live queue is bounded by a **time budget**
 *    ([UplinkConfig.liveBudgetMs], 700 ms): when full the OLDEST frame is evicted, the newest
 *    speech is kept. The old `ws.queueSize() > 256 KiB → drop newest frame` policy is gone.
 *  - While the transport is not ready (connecting / reconnecting / heartbeat timeout) real
 *    captured audio is kept in a preroll ring ([UplinkConfig.prerollMs], 3000 ms) and
 *    replayed, oldest first, when the next connection opens. Frames still unsent when a
 *    connection is lost are retained and replayed ahead of them. No synthetic silence is
 *    inserted. The ring covers the measured first-reconnect window (1.0–1.2 s backoff +
 *    handshake, see UplinkReconnectRealClockTest).
 *  - Uplink `seq`: allocated at capture time per connection (starting at 0 on every open, i.e.
 *    reset to -1 on reconnect as before) for UNMUTED frames only; dropped frames consume their
 *    seq so the Host/gateway can observe gaps (protocol allows skipping seq,
 *    docs/client-protocol.md §4.4). Frames captured while muted neither send nor consume seq.
 *  - Healthy-connection recycling: uplink congestion/backlog evidence reconnects after a
 *    short delay ([ReconnectRetryPolicy.DEFAULT_FAST_RECYCLE_DELAY_MS], 150 ms) instead of
 *    the 1 s+ first backoff, and the unsent queue is retained (never purged on loss).
 *    N3: opening a socket never clears the failure history. Only a connection that stays open
 *    for [ReconnectRetryPolicy.DEFAULT_STABLE_ONLINE_MS] (5 s) is stable and resets it; a
 *    connection that dies sooner keeps the accumulated counter and uses the grown normal
 *    backoff. At most [ReconnectRetryPolicy.DEFAULT_MAX_FAST_RECYCLES] (3) consecutive health
 *    recycles use the 150 ms delay; after that the recycle escalates to normal exponential
 *    backoff (1/2/4/… s), so a link that keeps failing ~150 ms after every attach can no
 *    longer loop at 150 ms forever.
 *  - H7 observability: a compact `client-diagnostics` text frame (counts only) is reported
 *    over the WebSocket every 2 s while ready and once (final=true) on graceful shutdown, so
 *    the Host can persist capture/uplink counters (overrun, readDt buckets, drop counters,
 *    preroll counters, seq gaps, rebuild gaps) into its per-call diagnostics file
 *    (`clientDiagnostics` section, docs/client-protocol.md §13.4).
 *  - All drop reasons are classified and exposed via [uplinkStats] (plus the throttled
 *    [onUplinkStats] callback) and surfaced in the UI diagnostics card.
 *  - Uplink receipts are accepted only for the currently open generation (stale events from
 *    a previous socket are dropped).
 *  - Reconnect with 1/2/4/8/16/30 s backoff (+0..20% jitter, never above 30 s). 401, 403,
 *    404, 405 and close 4401 are permanent: no automatic retry.
 *  - ConnectivityManager default-network callback: network available/switch only retries
 *    immediately when no socket is open (backoff pending); it NEVER proactively replaces a
 *    healthy open socket. Open sockets are recycled only on evidence: ping timeout, send
 *    backlog, sustained queue depth or drop rate ([UplinkPipeline.healthTick]).
 *  - Keepalive: OkHttp protocol ping every 10 s plus application-level ping every 10 s;
 *    an outstanding ping unanswered for 8 s forces a reconnect. The OkHttp outbound backlog
 *    (`ws.queueSize()`) and the uplink queue/drop counters are additional health criteria.
 *  - Redirects are never followed (a gateway must not be able to bounce the bearer token
 *    to another origin).
 *  - Mute is per-connection. On socket open only a locally muted session re-asserts
 *    `muted:true`; `muted:false` is NEVER sent on open (it is only sent on an explicit local
 *    unmute). The Host confirms with connection-scoped `state.explicitMuted` (UI/switch)
 *    and `state.muted` (effective uplink mute, including the Host's legacy global layer,
 *    which gates capture via MuteSyncPolicy.uplinkMuted); the frame has no ack and there is
 *    no HTTP global-mute fallback (`POST /control/mute` sets the Host-wide layer).
 *  - TLS/certificate failures are terminal (diagnosed), not an endless reconnect loop.
 *  - Connection generations are allocated from a process-wide monotonic counter.
 *  - Optional local-only PCM tap (`pcmTap`, default: [UplinkTap] app-private writer, disabled
 *    unless the user explicitly enables it in the diagnostics dialog). Never logged/uploaded.
 *
 * @param onUplinkStats throttled (~200 ms) uplink counters callback; wire to
 *        `CallRuntime.onUplinkStats` from the session so the diagnostics card stays live.
 */
class MossWebSocket(
    context: Context,
    private val wsUrl: String,
    private val token: String,
    private val listener: MossConnectionListener,
    private val mute: MuteSyncPolicy = MuteSyncPolicy(),
    private val onUplinkStats: (UplinkStats) -> Unit = {},
    private val uplinkConfig: UplinkConfig = UplinkConfig(),
    pcmTap: PcmTap? = null,
    /** Capture diagnostics source for the `client-diagnostics` report (defaults to the runtime mirror). */
    private val captureDiagnostics: () -> CaptureDiagnostics = { ClientDiagnosticsRegistry.capture },
) {

    private val appContext = context.applicationContext
    private val stateLock = Any()
    private val sendLock = Any()

    private val wsClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .pingInterval(10, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "moss-ws-timer").apply { isDaemon = true }
    }

    // ---- State guarded by stateLock ------------------------------------------------
    private var started = false
    private var stopped = false
    private var attemptId = 0L
    private var connecting = false
    @Volatile
    private var currentSocket: WebSocket? = null
    /**
     * L4: the WebSocket returned by newWebSocket() while its handshake is still in flight.
     * OkHttp's WebSocket.cancel() aborts a connecting call too; shutdown() cancels this so a
     * pending handshake can never complete after the session was torn down.
     */
    @Volatile
    private var connectingSocket: WebSocket? = null
    @Volatile
    private var open = false
    private var generation = 0L
    /** N3: backoff/fast-recycle state; only a stable (>= 5 s) connection clears it. */
    private val retryPolicy = ReconnectRetryPolicy()
    private var reconnectFuture: ScheduledFuture<*>? = null
    private var pingFuture: ScheduledFuture<*>? = null
    private var outstandingPingT: Long? = null
    private var pingSentAt = 0L
    private var lastPingAt = 0L
    private var pendingPeerCloseCode: Int? = null
    private var pendingPeerCloseReason: String? = null
    private var networkRegistered = false

    // ---- State guarded by sendLock --------------------------------------------------
    // Uplink seq / queue / preroll state lives in [uplink] (UplinkPipeline).
    @Volatile
    private var activeGeneration = 0L
    @Volatile
    private var transportReady = false

    /** Local-only PCM tap: app-private, off by default, enabled only from the diagnostics UI. */
    private val tapSink: PcmTap? = pcmTap ?: UplinkTap.writer(appContext)

    /** Time-budget live queue + preroll ring + dedicated sender thread + counters. */
    private val uplink: UplinkPipeline = UplinkPipeline(
        transport = object : UplinkTransport {
            override fun encodeAudio(seq: Long, pcm: ByteArray): String = Wire.encodeAudio(seq, pcm)

            override fun sendAudioText(generation: Long, text: String): SendResult {
                if (!transportReady || activeGeneration != generation) return SendResult.NO_SOCKET
                val ws = currentSocket ?: return SendResult.NO_SOCKET
                return try {
                    if (ws.send(text)) SendResult.SENT else SendResult.REJECTED
                } catch (_: Exception) {
                    SendResult.FAILED
                }
            }
        },
        config = uplinkConfig,
        clock = { System.currentTimeMillis() },
        isMuted = { mute.uplinkMuted },
        tap = tapSink,
        onStats = onUplinkStats,
    )

    /** Periodic / final `client-diagnostics` frames (compact counts only; H7). */
    private val diagnosticsReporter = ClientDiagnosticsReporter(
        uplink = { uplink.stats() },
        capture = { captureDiagnostics() },
        prerollCapacityMs = uplinkConfig.prerollMs,
    )

    private val connectivityManager: ConnectivityManager? =
        appContext.getSystemService(ConnectivityManager::class.java)

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            onNetworkEvent()
        }

        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            if (capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                onNetworkEvent()
            }
        }
    }

    fun start() {
        synchronized(stateLock) {
            if (started || stopped) return
            started = true
        }
        registerNetworkCallback()
        openSocket()
    }

    /** True while the current socket is open and ready to carry frames. */
    fun isOpen(): Boolean = transportReady

    /** True while local capture is gated (explicit local mute or Host effective mute). */
    fun isMuted(): Boolean = mute.uplinkMuted

    /**
     * Non-blocking uplink entry for the capture thread: offers one PCM16 frame (typically 640
     * bytes = 20 ms @ 16 kHz; short even tail frames <= 640 B are fine). Never waits for
     * encoding, disk or the socket — the dedicated sender thread does Base64/JSON + `ws.send`.
     *
     * Returns true when the frame was accepted into the live time-budget queue or, while the
     * transport is not ready, into the short preroll ring; returns false when it was dropped
     * immediately (muted, closed, invalid PCM, preroll disabled). The caller must not modify
     * [pcm] after this call (the pipeline keeps the reference; the tap copies when enabled).
     *
     * Drop classification is recorded in [uplinkStats]: every captured frame ends in `sentOk`
     * or exactly one `drop*` counter; frames dropped while a connection is ready consume a seq
     * so the gap is visible to the Host/gateway.
     */
    fun enqueueAudioFrame(pcm: ByteArray): Boolean = uplink.enqueue(pcm)

    /**
     * Legacy synchronous-looking entry kept for compatibility: now delegates to the same
     * non-blocking queue as [enqueueAudioFrame]. Prefer calling [enqueueAudioFrame] directly.
     */
    fun sendAudioFrame(pcm: ByteArray): Boolean = enqueueAudioFrame(pcm)

    /** Latest uplink counters snapshot (counts only — no audio content or tokens). */
    fun uplinkStats(): UplinkStats = uplink.stats()

    /** Sends a playback receipt (`played` / `playedRun` / `interrupt`) for [generation]. */
    fun sendReceipt(generation: Long, text: String): Boolean {
        synchronized(sendLock) {
            if (!transportReady || activeGeneration != generation || generation == 0L) return false
            val ws = currentSocket ?: return false
            return try {
                ws.send(text)
            } catch (_: Exception) {
                false
            }
        }
    }

    /**
     * Updates the desired muted state and sends a per-connection `mute` frame when connected.
     * [MuteAttempt.sentOverWs] is false when the frame could not be handed to OkHttp (not
     * connected / socket gone / send threw). It has NO HTTP fallback: POST /control/mute is
     * the explicit GLOBAL mute (all clients, desktop included) and must never be called for
     * the phone's own switch. The desired value stays pending in [MuteSyncPolicy]; a locally
     * muted session re-asserts `muted:true` as soon as the transport is ready again and the
     * Host's connection-scoped `state.explicitMuted` confirms it. An explicit unmute while
     * the Host's legacy global layer is active clears only this connection's explicit bit;
     * the effective `state.muted` stays true (capture gate stays closed) until the global
     * layer is lifted.
     */
    fun setMuted(value: Boolean): MuteAttempt {
        val revision = mute.onLocalChange(value)
        // L1: wake the sender and purge pre-mute replay/queued audio on entering mute.
        uplink.onMuteChanged()
        val sent = synchronized(sendLock) {
            if (!transportReady) return@synchronized false
            val ws = currentSocket ?: return@synchronized false
            try {
                ws.send(Wire.encodeMute(value))
            } catch (_: Exception) {
                false
            }
        }
        return MuteAttempt(sent, revision)
    }

    /**
     * L1: the effective mute gate changed outside [setMuted] (a Host `state` frame changed
     * explicit/effective mute). Wakes the uplink sender so pre-mute replay/queued frames are
     * dropped at once rather than lingering until a later live frame or after an unmute.
     */
    fun onMuteStateChanged() {
        uplink.onMuteChanged()
    }

    /**
     * Explicit client shutdown (user hang-up or fatal session error): no reconnect, sends a
     * normal 1000 close and releases timers/network callback.
     *
     * N2: the final `client-diagnostics` frame is built only AFTER `uplink.close()` settled the
     * close-time counters (purged live queue → dropBackpressure, purged preroll → dropNotReady,
     * closed not-ready window → notReadyTotalMs) and AFTER the capture engine's teardown FIFO
     * barrier (CallSession awaits it before calling this method): chunker tail bytes and an
     * unresolved pendingRebuild gap are then part of the snapshot. The frame is sent over the
     * captured still-open socket reference before the normal close.
     */
    fun shutdown() {
        var ws: WebSocket? = null
        var handshake: WebSocket? = null
        synchronized(stateLock) {
            if (stopped && !started) return
            stopped = true
            reconnectFuture?.cancel(false)
            reconnectFuture = null
            pingFuture?.cancel(false)
            pingFuture = null
            ws = currentSocket
            handshake = connectingSocket
            connectingSocket = null
        }
        synchronized(stateLock) {
            open = false
            connecting = false
            currentSocket = null
            generation = 0L
            attemptId++
            outstandingPingT = null
        }
        synchronized(sendLock) {
            transportReady = false
            activeGeneration = 0L
        }
        // L4: abort an in-flight WebSocket handshake. WebSocket.cancel() cancels the
        // underlying OkHttp call, so a connecting attempt can never open after teardown.
        if (handshake != null) {
            try {
                handshake?.cancel()
            } catch (_: Exception) {
                // already finished / cancelled
            }
        }
        // N2: settle the uplink FIRST (purge counted as drop*, not-ready window closed, sender
        // stopped), then build + send the FINAL diagnostics frame over the captured socket ref.
        val finalFrame = finalClientDiagnosticsFrame(
            settleUplink = { uplink.close(System.currentTimeMillis()) },
            encodeFinal = { diagnosticsReporter.poll(final = true) },
        )
        sendFinalClientDiagnostics(ws, finalFrame, sendLock)
        unregisterNetworkCallback()
        // L1: the opt-in raw PCM tap never stays on across calls.
        try {
            UplinkTap.onCallEnded(appContext)
        } catch (_: Throwable) {
            // Tap cleanup must never affect hang-up.
        }
        if (ws != null) {
            try {
                ws.close(Protocol.CLOSE_NORMAL, "client hangup")
            } catch (_: Exception) {
                // Already closed.
            }
        }
        try {
            scheduler.shutdownNow()
        } catch (_: Exception) {
            // ignore
        }
        // L4: each session owns its OkHttpClient (per-call isolation); release its dispatcher
        // executor and connection pool so a finished session leaves no threads/sockets behind.
        releaseHttpResources()
    }

    /**
     * L4: tears down the per-session OkHttpClient resources. Idempotent (OkHttp tolerates a
     * second shutdown/evict); never throws into hang-up/terminal paths.
     */
    private fun releaseHttpResources() {
        try {
            wsClient.dispatcher.cancelAll()
        } catch (_: Exception) {
            // ignore
        }
        try {
            wsClient.dispatcher.executorService.shutdown()
        } catch (_: Exception) {
            // ignore
        }
        try {
            wsClient.connectionPool.evictAll()
        } catch (_: Exception) {
            // ignore
        }
    }

    // ------------------------------------------------------------------------------------
    // Connection establishment
    // ------------------------------------------------------------------------------------

    private fun openSocket() {
        val myAttempt: Long
        synchronized(stateLock) {
            if (stopped || open || connecting) return
            connecting = true
            attemptId++
            myAttempt = attemptId
            pingFuture?.cancel(false)
            pingFuture = null
            outstandingPingT = null
            pendingPeerCloseCode = null
            pendingPeerCloseReason = null
        }
        val request = try {
            buildRequest()
        } catch (_: Exception) {
            synchronized(stateLock) { if (attemptId == myAttempt) connecting = false }
            failAttempt(myAttempt, "无法构造连接请求（地址或令牌格式不合法）", tokenInvalid = false)
            return
        }
        listener.onTransportConnecting(retry = synchronized(stateLock) { retryPolicy.attempts > 0 })
        try {
            val ws = wsClient.newWebSocket(request, SocketListener(myAttempt))
            // L4: remember the in-flight handshake so shutdown()/failure paths can cancel it.
            var keep = false
            synchronized(stateLock) {
                if (!stopped && connecting && attemptId == myAttempt) {
                    connectingSocket = ws
                    keep = true
                }
            }
            if (!keep) {
                try {
                    ws.cancel()
                } catch (_: Exception) {
                    // already finished / cancelled
                }
            }
        } catch (_: Exception) {
            synchronized(stateLock) { if (attemptId == myAttempt) connecting = false }
            failAttempt(myAttempt, "无法发起 WebSocket 连接")
        }
    }

    private fun buildRequest(): Request = Request.Builder()
        .url(wsUrl)
        .header("Authorization", "Bearer $token")
        .header("Sec-WebSocket-Protocol", Protocol.WS_SUBPROTOCOL)
        .build()

    private inner class SocketListener(private val myAttempt: Long) : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            var accepted = false
            var muteHanded = true
            // Everything from the attempt/generation check through installing the transport
            // generation, resetting seq, sending the mute sync and notifying the listener
            // happens under stateLock (nesting sendLock with the fixed order
            // stateLock -> sendLock). A concurrent endAttempt therefore either runs before
            // this block (and the stale open is rejected) or after onSocketOpen was already
            // delivered, so onSocketLost can never overtake onSocketOpen for the same gen.
            synchronized(stateLock) {
                if (stopped || attemptId != myAttempt || !connecting) {
                    // Stale open (attempt superseded/stopped). Reject outside the lock.
                } else {
                    connecting = false
                    connectingSocket = null
                    currentSocket = webSocket
                    open = true
                    // N3: opening does NOT reset the failure counter. Only a connection that
                    // stays open for ReconnectRetryPolicy.DEFAULT_STABLE_ONLINE_MS clears it.
                    retryPolicy.onOpened()
                    val gen = ConnectionGenerations.next()
                    generation = gen
                    accepted = true
                    pendingPeerCloseCode = null
                    pendingPeerCloseReason = null
                    synchronized(sendLock) {
                        activeGeneration = gen
                        // Only a locally muted session re-asserts muted:true on open. NEVER
                        // send muted:false here: it is only ever the direct result of a local
                        // unmute toggle, and sending it on open could clear another client's
                        // mute on older Hosts. A new connection already starts unmuted.
                        val muteFrame = mute.onSocketOpened()
                        muteHanded = if (muteFrame == null) {
                            true
                        } else {
                            try {
                                webSocket.send(muteFrame)
                            } catch (_: Exception) {
                                false
                            }
                        }
                        transportReady = true
                    }
                    // New connection: uplink seq restarts at 0 (allocatedSeq = lastSeq = -1) and
                    // the preroll ring captured while not ready is flushed first, oldest first.
                    // Called while holding stateLock so a concurrent endAttempt can never
                    // invalidate the socket before the pipeline is marked ready for this gen.
                    uplink.onTransportReady(gen, System.currentTimeMillis())
                    // Deliver onSocketOpen while holding stateLock so it can never be
                    // reordered after a concurrent onSocketLost for this generation.
                    // CallSession.onSocketOpen only touches playback/runtime (no WS locks).
                    listener.onSocketOpen(gen)
                    if (stopped || !open || generation != gen) return
                    outstandingPingT = null
                    lastPingAt = System.currentTimeMillis()
                    pingFuture?.cancel(false)
                    pingFuture = scheduler.scheduleAtFixedRate(
                        { heartbeatTick(gen) },
                        HEARTBEAT_TICK_MS,
                        HEARTBEAT_TICK_MS,
                        TimeUnit.MILLISECONDS,
                    )
                }
            }
            if (!accepted) {
                try {
                    webSocket.close(Protocol.CLOSE_NORMAL, "stale")
                } catch (_: Exception) {
                    // ignore
                }
                return
            }
            if (!muteHanded) {
                listener.onProtocolWarning("连接已建立，但本连接的静音同步帧未能交给传输层；重连或下次切换静音时会通过 WS mute 帧重新同步（不会调用全局静音）")
            }
            // First (throttled) diagnostics snapshot of this connection.
            sendClientDiagnostics(final = false)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val gen: Long
            synchronized(stateLock) {
                if (attemptId != myAttempt || !open || generation == 0L) return
                gen = generation
            }
            val frame = ServerFrames.parse(text)
            when (frame) {
                is ServerFrame.Pong -> {
                    synchronized(stateLock) {
                        if (generation == gen) outstandingPingT = null
                    }
                    listener.onFrame(gen, frame)
                }
                is ServerFrame.Malformed -> {
                    // Malformed audio that still carries a runId must reach PlaybackEngine so
                    // the run is tainted and its audioEnd can never produce a false playedRun.
                    if (frame.runId != null) listener.onFrame(gen, frame)
                    listener.onProtocolWarning("收到格式不合法的服务器帧（${frame.reason}），已忽略")
                }
                is ServerFrame.Unknown -> {
                    // Forward-compatible: ignore frame types unknown to v1.
                }
                else -> listener.onFrame(gen, frame)
            }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            synchronized(stateLock) {
                if (attemptId != myAttempt || !open) return
            }
            listener.onProtocolWarning("收到不支持的二进制帧，已忽略")
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            synchronized(stateLock) {
                if (attemptId == myAttempt) {
                    pendingPeerCloseCode = code
                    pendingPeerCloseReason = reason
                }
            }
            // Acknowledge the peer's close so the connection completes promptly. The peer's
            // original code/reason were captured above for classification.
            try {
                webSocket.close(Protocol.CLOSE_NORMAL, null)
            } catch (_: Exception) {
                // ignore
            }
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            endAttempt(myAttempt, httpCode = null, closeCode = code, reason = reason, error = null)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            endAttempt(myAttempt, httpCode = response?.code, closeCode = null, reason = null, error = t)
        }
    }

    // ------------------------------------------------------------------------------------
    // Failure / reconnect handling
    // ------------------------------------------------------------------------------------

    private fun endAttempt(
        myAttempt: Long,
        httpCode: Int?,
        closeCode: Int?,
        reason: String?,
        error: Throwable?,
    ) {
        var lostGen = 0L
        var lostAttempt = false
        var terminal: Terminal? = null
        var retryNote: String? = null
        var nextAttempt = 0
        var delayMs = 0L
        var scheduleKey = 0
        synchronized(stateLock) {
            if (attemptId != myAttempt) return
            if (stopped) return
            val wasOpen = open
            lostGen = if (wasOpen) generation else 0L
            // The peer's close frame captured in onClosing is authoritative: the code OkHttp
            // reports in onClosed may be our own 1000 acknowledgment.
            val effectiveClose = pendingPeerCloseCode ?: closeCode
            val effectiveReason = reason ?: pendingPeerCloseReason
            // Invalidate any further callbacks/ticks from this attempt.
            attemptId++
            open = false
            connecting = false
            connectingSocket = null
            currentSocket = null
            generation = 0L
            outstandingPingT = null
            pingFuture?.cancel(false)
            pingFuture = null
            reconnectFuture?.cancel(false)
            reconnectFuture = null
            lostAttempt = true

            val classified = ConnectionClassifier.classify(httpCode, effectiveClose, error)
            if (classified is ConnectionClassification.Terminal) {
                terminal = Terminal(classified.message, classified.tokenInvalid, classified.forbidden)
                stopped = true
                retryPolicy.reset()
            } else {
                retryNote = (classified as ConnectionClassification.Retry).note
                // N3: a failure before the connection became stable keeps the accumulated
                // counters and continues the normal exponential backoff.
                val plan = retryPolicy.onDisconnected(fastRecycle = false)
                nextAttempt = plan.attemptNumber
                delayMs = plan.delayMs
                scheduleKey = plan.scheduleKey
            }
        }
        if (!lostAttempt) return
        invalidateTransport(lostGen)
        if (lostGen != 0L) listener.onSocketLost(lostGen)
        val t = terminal
        if (t != null) {
            uplink.close(System.currentTimeMillis())
            try {
                UplinkTap.onCallEnded(appContext)
            } catch (_: Throwable) {
                // Tap cleanup must never affect teardown.
            }
            unregisterNetworkCallback()
            try {
                scheduler.shutdownNow()
            } catch (_: Exception) {
                // ignore
            }
            releaseHttpResources()
            listener.onTerminalFailure(t.message, t.tokenInvalid, t.forbidden)
            return
        }
        listener.onReconnecting(nextAttempt, delayMs, retryNote)
        scheduleReconnect(scheduleKey, delayMs)
    }

    private data class Terminal(val message: String, val tokenInvalid: Boolean, val forbidden: Boolean)

    private fun failAttempt(myAttempt: Long, message: String, tokenInvalid: Boolean = false) {
        synchronized(stateLock) {
            if (attemptId != myAttempt) return
            attemptId++
            connecting = false
            open = false
            connectingSocket = null
            stopped = true
            retryPolicy.reset()
        }
        uplink.close(System.currentTimeMillis())
        try {
            UplinkTap.onCallEnded(appContext)
        } catch (_: Throwable) {
            // Tap cleanup must never affect teardown.
        }
        unregisterNetworkCallback()
        try {
            scheduler.shutdownNow()
        } catch (_: Exception) {
            // ignore
        }
        releaseHttpResources()
        listener.onTerminalFailure(message, tokenInvalid, false)
    }

    private fun scheduleReconnect(scheduleKey: Int, delayMs: Long) {
        val future: ScheduledFuture<*> = try {
            scheduler.schedule({ runReconnect(scheduleKey) }, delayMs, TimeUnit.MILLISECONDS)
        } catch (_: Exception) {
            return
        }
        synchronized(stateLock) {
            if (!stopped && retryPolicy.attempts == scheduleKey && !open && !connecting) {
                reconnectFuture = future
            } else {
                future.cancel(false)
            }
        }
    }

    private fun runReconnect(expectedScheduleKey: Int) {
        synchronized(stateLock) {
            if (stopped || open || connecting || retryPolicy.attempts != expectedScheduleKey) return
            reconnectFuture = null
        }
        openSocket()
    }

    private fun invalidateTransport(gen: Long) {
        var invalidated = false
        synchronized(sendLock) {
            if (gen == 0L || activeGeneration == gen) {
                transportReady = false
                activeGeneration = 0L
                invalidated = true
            }
        }
        if (invalidated) {
            // Purges stale live-queue frames (dropBackpressure), closes the connection record
            // and opens a not-ready window; captured audio now goes to the preroll ring.
            uplink.onTransportLost(gen, System.currentTimeMillis())
        }
    }

    // ------------------------------------------------------------------------------------
    // Heartbeat
    // ------------------------------------------------------------------------------------

    private fun heartbeatTick(gen: Long) {
        val now = System.currentTimeMillis()
        var sendPingT: Long? = null
        var timedOut = false
        var socketNow: WebSocket? = null
        synchronized(stateLock) {
            if (stopped || !open || generation != gen) return
            // N3: a connection that has been open for >= 5 s is stable: clear the failure
            // history and the health-recycle streak.
            retryPolicy.onStableTick()
            socketNow = currentSocket
            val outstanding = outstandingPingT
            if (outstanding != null) {
                if (now - pingSentAt > PONG_TIMEOUT_MS) {
                    timedOut = true
                }
            } else if (now - lastPingAt >= PING_INTERVAL_MS) {
                sendPingT = now
                // Register the outstanding ping BEFORE sending: on a fast link the pong can
                // arrive on OkHttp's reader thread before ws.send() even returns here.
                outstandingPingT = now
                pingSentAt = now
                lastPingAt = now
            }
        }
        if (timedOut) {
            dropForRetry(gen, "心跳超时：8 秒内未收到 pong 响应")
            return
        }
        // Uplink queue depth / drop rate / stale frames / send failures / OkHttp outbound
        // backlog are additional link-health criteria: a congested uplink is recycled early
        // (before a 500 ms audio hole can truncate a sentence); healthTick also refreshes the
        // throttled uplink stats snapshot pushed to the UI.
        val uplinkProblem = uplink.healthTick(now, socketNow?.queueSize() ?: 0L)
        if (uplinkProblem != null) {
            // Healthy-connection recycle: short delay (<=200 ms) instead of the 1 s+ first
            // backoff; the unsent queue is retained and replayed on the replacement socket.
            dropForRetry(gen, uplinkProblem.note, fastRecycle = true)
            return
        }
        // H7: periodic compact uplink/capture counters (reporter throttles to 2 s).
        sendClientDiagnostics(final = false)
        val t = sendPingT ?: return
        val frame = Wire.encodePing(t)
        val sent = synchronized(sendLock) {
            if (!transportReady || activeGeneration != gen) return@synchronized false
            val ws = currentSocket ?: return@synchronized false
            try {
                ws.send(frame)
            } catch (_: Exception) {
                false
            }
        }
        synchronized(stateLock) {
            if (!sent && open && generation == gen && outstandingPingT == t) {
                // Could not hand the ping to OkHttp: do not count it as outstanding.
                outstandingPingT = null
            }
        }
    }

    /**
     * Terminates the current socket and schedules a reconnect.
     *
     * @param fastRecycle true for link-health recycling (congestion / backlog / send-failure
     *        burst): the first [ReconnectRetryPolicy.DEFAULT_MAX_FAST_RECYCLES] consecutive
     *        health recycles use the short 150 ms delay without bumping the failure counter;
     *        after that they escalate to the normal exponential backoff like any other failure.
     *        False for heartbeat timeouts (normal Backoff.delayMs).
     */
    private fun dropForRetry(gen: Long, note: String, fastRecycle: Boolean = false) {
        var ws: WebSocket? = null
        var nextAttempt = 0
        var delayMs = 0L
        var scheduleKey = 0
        synchronized(stateLock) {
            if (stopped || !open || generation != gen) return
            ws = currentSocket
            open = false
            connecting = false
            connectingSocket = null
            currentSocket = null
            generation = 0L
            attemptId++
            outstandingPingT = null
            pingFuture?.cancel(false)
            pingFuture = null
            reconnectFuture?.cancel(false)
            reconnectFuture = null
            val plan = retryPolicy.onDisconnected(fastRecycle = fastRecycle)
            nextAttempt = plan.attemptNumber
            scheduleKey = plan.scheduleKey
            delayMs = plan.delayMs
        }
        invalidateTransport(gen)
        try {
            ws?.cancel()
        } catch (_: Exception) {
            // ignore
        }
        listener.onSocketLost(gen)
        listener.onReconnecting(nextAttempt, delayMs, note)
        scheduleReconnect(scheduleKey, delayMs)
    }

    /**
     * Sends one compact `client-diagnostics` text frame (H7). Periodic while ready (throttled
     * by [ClientDiagnosticsReporter]); `final = true` bypasses the throttle for call end.
     * Best effort only: failures never affect the call or the uplink pipeline.
     */
    private fun sendClientDiagnostics(final: Boolean) {
        val text = try {
            diagnosticsReporter.poll(final) ?: return
        } catch (_: Throwable) {
            return
        }
        synchronized(sendLock) {
            if (!transportReady) return
            val ws = currentSocket ?: return
            try {
                ws.send(text)
            } catch (_: Throwable) {
                // Observability must never affect the call.
            }
        }
    }

    // ------------------------------------------------------------------------------------
    // ConnectivityManager
    // ------------------------------------------------------------------------------------

    private fun registerNetworkCallback() {
        val cm = connectivityManager ?: return
        synchronized(stateLock) {
            if (networkRegistered) return
        }
        try {
            cm.registerDefaultNetworkCallback(networkCallback)
            synchronized(stateLock) { networkRegistered = true }
        } catch (_: Exception) {
            // Missing permission or API restriction: reconnect still works via ping/backoff.
        }
    }

    private fun unregisterNetworkCallback() {
        val cm = connectivityManager ?: return
        val shouldUnregister = synchronized(stateLock) {
            if (!networkRegistered) false else {
                networkRegistered = false
                true
            }
        }
        if (shouldUnregister) {
            try {
                cm.unregisterNetworkCallback(networkCallback)
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    /**
     * Network became available / validated / the default network changed.
     *  - No socket open (waiting in backoff / between attempts): retry immediately (once;
     *    further failures continue the normal backoff).
     *  - Open socket: do NOTHING. `onAvailable` fires spuriously on Android (and on every
     *    capability re-validation); proactively replacing a healthy socket tore down a working
     *    connection and opened a not-ready window for every frame captured during the swap.
     *    Open sockets are recycled only on evidence: ping/pong timeout, sustained OkHttp
     *    outbound backlog, sustained uplink queue depth or drop rate ([UplinkPipeline.healthTick]).
     *  - Connecting: ignore (already trying).
     */
    private fun onNetworkEvent() {
        var retryNow = false
        synchronized(stateLock) {
            if (stopped || connecting) return
            if (open) return
            val pending = reconnectFuture
            if (pending != null) {
                pending.cancel(false)
                reconnectFuture = null
            }
            retryNow = true
        }
        if (retryNow) openSocket()
    }

    companion object {
        private const val HEARTBEAT_TICK_MS = 2_000L
        private const val PING_INTERVAL_MS = 10_000L
        private const val PONG_TIMEOUT_MS = 8_000L
    }
}
