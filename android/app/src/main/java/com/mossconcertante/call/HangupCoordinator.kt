package com.mossconcertante.call

import com.mossconcertante.net.ApiResult
import com.mossconcertante.net.HostCallStop
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Suspend transport for `POST /control/call.stop` (production:
 * `MossApi.controlCallStop`). The explicit `stopHost` flag is part of the transport
 * contract so the pure hang-up orchestration can be tested to always request `true`.
 */
fun interface HostStopTransport {
    suspend fun stopCall(
        httpBase: String,
        token: String,
        stopHost: Boolean,
        expectedEpoch: Int?,
    ): ApiResult<HostCallStop>
}

/** Outcome of the best-effort Host-stop request made by an explicit user hang-up. */
sealed interface HostStopOutcome {
    /** The Host confirmed the shared call ended (stopped=true or state idle/offline/error). */
    data class Stopped(val state: String, val stopped: Boolean) : HostStopOutcome

    /** HTTP error, network failure, timeout, unexpected exception or unconfirmed live state. */
    data class Failed(val reason: String) : HostStopOutcome
}

/**
 * Best-effort `POST /control/call.stop {"stopHost":true}` for an explicit user hang-up.
 *
 * - Runs on the injected [ioScope] (production: an IO scope independent from the
 *   session's mainScope), so local teardown cancelling the main scope can never cancel
 *   the in-flight HTTP request.
 * - Bounded by [timeoutMs] with `withTimeoutOrNull`; the real OkHttp client additionally
 *   applies ONE total callTimeout budget shared by both attempts of the bounded retry
 *   (M-2), so a stuck socket is actually aborted and the retry cannot double the budget.
 * - [onFinished] is always invoked exactly once with a [HostStopOutcome], even after the
 *   local session was torn down and the service stopped (the result feeds a visible
 *   warning through the process-wide runtime).
 * - Single-flight: a second [hangup] call is a no-op.
 *
 * It never performs local cleanup itself; [HangupController] pairs it with the cleanup
 * that must happen regardless of the HTTP result.
 */
class HangupCoordinator(
    private val transport: HostStopTransport,
    private val httpBase: String,
    private val token: String,
    private val ioScope: CoroutineScope,
    private val timeoutMs: Long = HOST_STOP_TIMEOUT_MS,
    private val onFinished: (HostStopOutcome) -> Unit,
    /** Current call generation (M-3) captured when hang-up starts; null on legacy hosts. */
    private val expectedEpochProvider: () -> Int? = { null },
    /** Gate that makes the next call.start wait for this stop request to settle. */
    private val gate: HostStopGate = HostStopGate.processWide,
) {
    private val started = AtomicBoolean(false)

    fun hangup() {
        if (!started.compareAndSet(false, true)) return
        val expectedEpoch = try {
            expectedEpochProvider()
        } catch (_: Exception) {
            null
        }
        gate.begin()
        try {
            ioScope.launch {
                try {
                    val result: ApiResult<HostCallStop>? = try {
                        withTimeoutOrNull(timeoutMs) {
                            transport.stopCall(httpBase, token, stopHost = true, expectedEpoch = expectedEpoch)
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        ApiResult.NetworkError("请求失败：${e.javaClass.simpleName}")
                    }
                    onFinished(classify(result))
                } finally {
                    gate.end()
                }
            }
        } catch (e: Throwable) {
            gate.end()
            throw e
        }
    }

    private fun classify(result: ApiResult<HostCallStop>?): HostStopOutcome = when (result) {
        null -> HostStopOutcome.Failed("请求超时（${timeoutMs} ms）")
        is ApiResult.Ok -> {
            val value = result.value
            if (value.stopped || value.state in TERMINAL_HOST_STATES) {
                HostStopOutcome.Stopped(value.state, value.stopped)
            } else {
                val why = value.reason?.takeIf { it.isNotEmpty() }?.let { ", reason=$it" } ?: ""
                val hint = if (value.reason == "epoch-mismatch") "；该通话已被新一次呼叫替代（epoch 不匹配），未结束新通话" else ""
                HostStopOutcome.Failed("Host 未确认结束通话（state=${value.state}$why）$hint")
            }
        }
        is ApiResult.HttpError -> HostStopOutcome.Failed("HTTP ${result.status} ${result.code}")
        is ApiResult.NetworkError -> HostStopOutcome.Failed(result.detail)
    }

    companion object {
        /**
         * Outer hard bound for the best-effort Host-stop request. The request is fired
         * first and local cleanup does not wait for it, so this only bounds how long the
         * failure warning can take to appear. MossApi bounds the whole stop — including
         * its one possible immediate retry — with a single 2.5 s total call timeout, so
         * this 3 s outer bound (and HostStopGate's wait beyond it) still holds.
         */
        const val HOST_STOP_TIMEOUT_MS = 3_000L

        /** Host CallState values meaning the shared call is no longer live. */
        val TERMINAL_HOST_STATES = setOf("idle", "offline", "error")
    }
}

/**
 * Pure hang-up orchestration shared by UI hang-up, notification hang-up, fatal errors and
 * remote (desktop) hang-up:
 *
 *  - [onUserHangup]: explicit user action. Fires the best-effort Host stop request and
 *    **always** runs [localCleanup], regardless of HTTP success/failure/timeout.
 *  - [onTerminalOrTransportFailure]: fatal error, persistent socket failure or service
 *    destruction — local cleanup only, NEVER `stopHost` (never kill the shared call).
 *  - [onRemoteCallEnded]: the Host already ended the call (state idle/offline/error seen
 *    after a live state) — local cleanup only, no `stopHost`.
 */
class HangupController(
    private val coordinator: HangupCoordinator,
    private val localCleanup: () -> Unit,
) {
    private val userHangupStarted = AtomicBoolean(false)

    fun onUserHangup() {
        if (!userHangupStarted.compareAndSet(false, true)) return
        // Fire the request BEFORE local cleanup. The coordinator launches on its own IO
        // scope, so cleanup/shutdown cannot cancel the in-flight request.
        coordinator.hangup()
        localCleanup()
    }

    fun onTerminalOrTransportFailure() {
        localCleanup()
    }

    fun onRemoteCallEnded() {
        localCleanup()
    }
}
