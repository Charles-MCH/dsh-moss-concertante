package com.mossconcertante.call

import com.mossconcertante.net.ApiResult
import com.mossconcertante.net.HostCallStart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean

/** Suspend transport for `POST /control/call.start` (production: [com.mossconcertante.net.MossApi]). */
fun interface CallStartTransport {
    suspend fun startCall(httpBase: String, token: String): ApiResult<HostCallStart>
}

/**
 * Orchestrates the phone "开始通话" handshake, independent of Android audio classes so it can
 * be exercised by plain JVM tests:
 *
 *   WebSocket open ([onTransportReady])
 *     → runtime.onHostStartRequested()            (UI: "正在启动 Host 通话…")
 *     → POST /control/call.start (bounded retries on transient failures)
 *     → runtime.onHostCallStarted(state, alreadyActive)   (UI: 通话中 / 已加入已有通话)
 *     → onReady()                                  (start AudioRecord capture + AudioTrack playback)
 *
 * On a fatal outcome runtime.onHostStartFailed(...) records the user-facing error and
 * onFatal() asks the service to stop; audio capture is never started in that case.
 *
 * Single-flight: only the first socket open (or reconnect) triggers the handshake; later
 * reconnects keep the already-started phone session (capture/playback keep running and the
 * WebSocket transport auto-reconnects underneath).
 */
class CallStartCoordinator(
    private val runtime: CallRuntime,
    private val httpBase: String,
    private val token: String,
    private val transport: CallStartTransport,
    private val scope: CoroutineScope,
    private val onReady: () -> Unit,
    private val onFatal: (String) -> Unit,
    private val isClosed: () -> Boolean,
    private val sleep: suspend (Long) -> Unit = { delay(it) },
    private val maxAttempts: Int = CallStartPolicy.MAX_ATTEMPTS,
    /**
     * M-3 fallback: waits (bounded) for a previous explicit hang-up's in-flight
     * `call.stop` request to settle before sending the next `call.start`. Uses
     * [HostStopGate.DEFAULT_WAIT_MS] (3.5 s), which covers MossApi's total 2.5 s retry
     * budget AND HangupCoordinator's 3 s outer bound, so the wait never expires while a
     * retry attempt is still in flight.
     */
    private val awaitPendingStop: suspend () -> Unit = { HostStopGate.processWide.awaitIdle() },
) {
    private val started = AtomicBoolean(false)

    /** Called on every WebSocket open (OkHttp thread); only the first one starts the flow. */
    fun onTransportReady() {
        if (isClosed()) return
        if (!started.compareAndSet(false, true)) return
        scope.launch { runStartFlow() }
    }

    private suspend fun runStartFlow() {
        if (isClosed()) return
        runtime.onHostStartRequested()
        try {
            awaitPendingStop()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // The gate is best-effort and must never prevent starting a call.
        }
        if (isClosed()) return
        var attempt = 1
        while (true) {
            if (isClosed()) return
            val result = try {
                transport.startCall(httpBase, token)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ApiResult.NetworkError("请求失败：${e.javaClass.simpleName}")
            }
            if (isClosed()) return
            when (val decision = CallStartPolicy.classify(result, attempt, maxAttempts)) {
                is CallStartDecision.Ready -> {
                    if (isClosed()) return
                    runtime.onHostCallStarted(
                        decision.host.state,
                        decision.host.alreadyActive,
                        decision.host.callEpoch,
                        decision.host.callId,
                    )
                    onReady()
                    return
                }

                is CallStartDecision.Retry -> {
                    try {
                        sleep(decision.delayMs)
                    } catch (e: CancellationException) {
                        throw e
                    }
                    attempt++
                }

                is CallStartDecision.Fatal -> {
                    if (isClosed()) return
                    runtime.onHostStartFailed(decision.message, decision.tokenInvalid, decision.forbidden)
                    onFatal(decision.message)
                    return
                }
            }
        }
    }
}
