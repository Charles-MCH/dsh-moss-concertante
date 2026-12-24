package com.mossconcertante.call

import com.mossconcertante.net.ApiResult
import com.mossconcertante.net.HostCallStop
import com.mossconcertante.net.MossApi
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * JVM tests for the explicit-hangup orchestration (no Android classes):
 *
 *  - `hangup` ALWAYS asks for `stopHost = true` (ends the single shared Host call).
 *  - HTTP failure / timeout / thrown exception still runs local cleanup.
 *  - fatal errors, transport failures and remote (desktop) hang-up never send `call.stop`.
 */
class HangupCoordinatorTest {

    private val base = "http://100.64.0.9:17862"
    private val token = "mlg_test_token_0123456789abcdefghijklmnop"

    private class RecordingTransport(
        private val onCall: suspend (String, String, Boolean, Int?) -> ApiResult<HostCallStop>,
    ) : HostStopTransport {
        val calls = mutableListOf<Triple<String, String, Boolean>>()
        val expectedEpochs = mutableListOf<Int?>()
        override suspend fun stopCall(
            httpBase: String,
            token: String,
            stopHost: Boolean,
            expectedEpoch: Int?,
        ): ApiResult<HostCallStop> {
            calls.add(Triple(httpBase, token, stopHost))
            expectedEpochs.add(expectedEpoch)
            return onCall(httpBase, token, stopHost, expectedEpoch)
        }
    }

    private class Harness(
        timeoutMs: Long = 300L,
        transport: HostStopTransport,
        val outcomes: MutableList<HostStopOutcome> = mutableListOf(),
        val done: CompletableDeferred<HostStopOutcome> = CompletableDeferred(),
        expectedEpochProvider: () -> Int? = { null },
        val gate: HostStopGate = HostStopGate(),
    ) {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        var cleanupCount = 0
        val coordinator = HangupCoordinator(
            transport = transport,
            httpBase = "http://100.64.0.9:17862",
            token = "mlg_test_token_0123456789abcdefghijklmnop",
            ioScope = scope,
            timeoutMs = timeoutMs,
            onFinished = {
                outcomes.add(it)
                done.complete(it)
            },
            expectedEpochProvider = expectedEpochProvider,
            gate = gate,
        )
        val controller = HangupController(coordinator, localCleanup = { cleanupCount++ })
        fun awaitOutcome(): HostStopOutcome = runBlocking { withTimeout(3_000) { done.await() } }
    }

    private fun harness(
        timeoutMs: Long = 300L,
        expectedEpochProvider: () -> Int? = { null },
        gate: HostStopGate = HostStopGate(),
        onCall: suspend (String, String, Boolean, Int?) -> ApiResult<HostCallStop>,
    ): Pair<Harness, RecordingTransport> {
        val transport = RecordingTransport(onCall)
        return Harness(
            timeoutMs = timeoutMs,
            transport = transport,
            expectedEpochProvider = expectedEpochProvider,
            gate = gate,
        ) to transport
    }

    @Test
    fun explicitHangupAlwaysRequestsStopHostTrueAndConfirmsIdle() {
        val (h, transport) = harness { _, _, _, _ -> ApiResult.Ok(HostCallStop("idle", true)) }
        h.controller.onUserHangup()

        assertEquals(listOf(Triple(base, token, true)), transport.calls)
        assertEquals(1, h.cleanupCount)
        assertEquals(HostStopOutcome.Stopped("idle", true), h.awaitOutcome())
        assertEquals(listOf<HostStopOutcome>(HostStopOutcome.Stopped("idle", true)), h.outcomes)
        h.scope.cancel()
    }

    @Test
    fun httpFailureStillRunsLocalCleanupAndReportsUnconfirmedHostStop() {
        val (h, transport) = harness { _, _, _, _ ->
            ApiResult.HttpError(502, "call-stop-failed", "Host 无法结束通话")
        }
        h.controller.onUserHangup()

        assertEquals(listOf(Triple(base, token, true)), transport.calls)
        assertEquals("local cleanup must run even when HTTP fails", 1, h.cleanupCount)
        val outcome = h.awaitOutcome()
        assertTrue(outcome is HostStopOutcome.Failed)
        val reason = (outcome as HostStopOutcome.Failed).reason
        assertTrue("reason should carry the HTTP status/code: $reason", reason.contains("502") && reason.contains("call-stop-failed"))
        assertEquals(1, h.outcomes.size)
        h.scope.cancel()
    }

    @Test
    fun networkErrorStillRunsLocalCleanup() {
        val (h, transport) = harness { _, _, _, _ -> ApiResult.NetworkError("无法连接 Host：timeout") }
        h.controller.onUserHangup()

        assertEquals(1, transport.calls.size)
        assertEquals(1, h.cleanupCount)
        val outcome = h.awaitOutcome()
        assertTrue(outcome is HostStopOutcome.Failed)
        assertTrue((outcome as HostStopOutcome.Failed).reason.contains("无法连接 Host"))
        h.scope.cancel()
    }

    @Test
    fun timeoutIsBoundedAndStillRunsLocalCleanup() {
        val (h, transport) = harness(timeoutMs = 80L) { _, _, _, _ ->
            delay(10_000L) // unresponsive Host: transport hangs until cancelled
            ApiResult.Ok(HostCallStop("idle", true))
        }
        val startedAt = System.nanoTime()
        h.controller.onUserHangup()

        // Local cleanup happens immediately, not after the HTTP timeout.
        assertEquals(1, h.cleanupCount)
        assertEquals(1, transport.calls.size)
        assertEquals(Triple(base, token, true), transport.calls.single())

        val outcome = h.awaitOutcome()
        val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L
        assertTrue("timeout outcome expected, got $outcome", outcome is HostStopOutcome.Failed)
        assertTrue((outcome as HostStopOutcome.Failed).reason.contains("超时"))
        assertTrue("hangup must not wait for the hung request (took ${elapsedMs}ms)", elapsedMs < 2_000L)
        h.scope.cancel()
    }

    @Test
    fun thrownTransportExceptionIsReportedAsFailureAndStillCleansUp() {
        val (h, transport) = harness { _, _, _, _ -> throw IllegalStateException("kaboom") }
        h.controller.onUserHangup()

        assertEquals(1, transport.calls.size)
        assertEquals(1, h.cleanupCount)
        val outcome = h.awaitOutcome()
        assertTrue(outcome is HostStopOutcome.Failed)
        assertTrue((outcome as HostStopOutcome.Failed).reason.contains("IllegalStateException"))
        h.scope.cancel()
    }

    @Test
    fun okResponseThatDoesNotStopHostIsTreatedAsUnconfirmed() {
        val (h, transport) = harness { _, _, _, _ -> ApiResult.Ok(HostCallStop("attached", false)) }
        h.controller.onUserHangup()

        assertEquals(1, transport.calls.size)
        assertEquals(1, h.cleanupCount)
        val outcome = h.awaitOutcome()
        assertTrue("live state with stopped=false must not be reported as success", outcome is HostStopOutcome.Failed)
        assertTrue((outcome as HostStopOutcome.Failed).reason.contains("attached"))
        h.scope.cancel()
    }

    @Test
    fun idleWithStoppedFalseIsStillAcceptedAsEnded() {
        val (h, _) = harness { _, _, _, _ -> ApiResult.Ok(HostCallStop("idle", false)) }
        h.controller.onUserHangup()
        assertEquals(HostStopOutcome.Stopped("idle", false), h.awaitOutcome())
        assertEquals(1, h.cleanupCount)
        h.scope.cancel()
    }

    @Test
    fun repeatedUserHangupIsSingleFlight() {
        val (h, transport) = harness { _, _, _, _ -> ApiResult.Ok(HostCallStop("idle", true)) }
        h.controller.onUserHangup()
        h.controller.onUserHangup()
        h.controller.onUserHangup()

        assertEquals(1, transport.calls.size)
        assertEquals(1, h.cleanupCount)
        assertEquals(1, h.outcomes.size)
        assertEquals(HostStopOutcome.Stopped("idle", true), h.awaitOutcome())
        h.scope.cancel()
    }

    @Test
    fun terminalOrTransportFailureNeverCallsStopHost() {
        val (h, transport) = harness { _, _, _, _ -> ApiResult.Ok(HostCallStop("idle", true)) }
        h.controller.onTerminalOrTransportFailure()
        // Let any mistakenly launched coroutine run; there must be no stop request.
        Thread.sleep(50)

        assertTrue("terminal failure must never send call.stop", transport.calls.isEmpty())
        assertEquals(1, h.cleanupCount)
        assertTrue(h.outcomes.isEmpty())
        assertFalse(h.done.isCompleted)
        h.scope.cancel()
    }

    @Test
    fun remoteCallEndedNeverCallsStopHost() {
        val (h, transport) = harness { _, _, _, _ -> ApiResult.Ok(HostCallStop("idle", true)) }
        h.controller.onRemoteCallEnded()
        Thread.sleep(50)

        assertTrue("remote (desktop) hang-up must not send stopHost from the phone", transport.calls.isEmpty())
        assertEquals(1, h.cleanupCount)
        assertTrue(h.outcomes.isEmpty())
        h.scope.cancel()
    }

    @Test
    fun terminalFailureAfterUserHangupDoesNotStartASecondStopRequest() {
        val (h, transport) = harness { _, _, _, _ -> ApiResult.Ok(HostCallStop("idle", true)) }
        h.controller.onUserHangup()
        // e.g. service onDestroy → session.shutdown() after the explicit hangup already ran.
        h.controller.onTerminalOrTransportFailure()
        Thread.sleep(20)

        assertEquals(1, transport.calls.size)
        assertEquals(Triple(base, token, true), transport.calls.single())
        assertEquals(HostStopOutcome.Stopped("idle", true), h.awaitOutcome())
        h.scope.cancel()
    }

    // ---- M-3: expectedEpoch on call.stop + pending-stop gate ----------------------------

    @Test
    fun explicitHangupCarriesCurrentCallEpochInStopRequest() {
        val gate = HostStopGate()
        val (h, transport) = harness(
            onCall = { _, _, _, _ -> ApiResult.Ok(HostCallStop("idle", true)) },
            expectedEpochProvider = { 7 },
            gate = gate,
        )
        h.controller.onUserHangup()

        assertEquals(listOf<Int?>(7), transport.expectedEpochs)
        assertEquals(Triple(base, token, true), transport.calls.single())
        assertEquals(HostStopOutcome.Stopped("idle", true), h.awaitOutcome())
        assertEquals("gate must be released after the stop settles", 0, gate.inFlightCount())
        assertTrue(gate.isIdle())
        h.scope.cancel()
    }

    @Test
    fun legacyHostWithoutEpochSendsNullExpectedEpoch() {
        val (h, transport) = harness { _, _, _, _ -> ApiResult.Ok(HostCallStop("idle", true)) }
        h.controller.onUserHangup()
        assertEquals(listOf<Int?>(null), transport.expectedEpochs)
        h.awaitOutcome()
        h.scope.cancel()
    }

    @Test
    fun epochMismatchResponseIsReportedUnconfirmedWithoutClaimingStopped() {
        val (h, transport) = harness(
            onCall = { _, _, _, _ ->
                ApiResult.Ok(HostCallStop("attached", stopped = false, reason = "epoch-mismatch", callEpoch = 9))
            },
            expectedEpochProvider = { 7 },
        )
        h.controller.onUserHangup()
        assertEquals(listOf<Int?>(7), transport.expectedEpochs)
        assertEquals("local cleanup still runs", 1, h.cleanupCount)
        val outcome = h.awaitOutcome()
        assertTrue(outcome is HostStopOutcome.Failed)
        val reason = (outcome as HostStopOutcome.Failed).reason
        assertTrue("reason should mention epoch-mismatch: $reason", reason.contains("epoch-mismatch"))
        assertTrue("reason should still carry the live state: $reason", reason.contains("attached"))
        h.scope.cancel()
    }

    @Test
    fun gateStaysBusyWhileStopIsPendingAndIsReleasedAfterTimeoutOrFailure() {
        val gate = HostStopGate()
        val gateRelease = CompletableDeferred<Unit>()
        val transport = object : HostStopTransport {
            override suspend fun stopCall(
                httpBase: String,
                token: String,
                stopHost: Boolean,
                expectedEpoch: Int?,
            ): ApiResult<HostCallStop> {
                gateRelease.await()
                return ApiResult.Ok(HostCallStop("idle", true))
            }
        }
        val h = Harness(timeoutMs = 2_000L, transport = transport, gate = gate)
        assertTrue(gate.isIdle())
        h.controller.onUserHangup()
        assertFalse("gate must be busy synchronously once hang-up starts", gate.isIdle())
        assertEquals(1, gate.inFlightCount())
        gateRelease.complete(Unit)
        assertEquals(HostStopOutcome.Stopped("idle", true), h.awaitOutcome())
        assertTrue("gate must be released after completion", gate.isIdle())

        // Failure path (HTTP error) also releases the gate.
        val gate2 = HostStopGate()
        val (h2, _) = harness(onCall = { _, _, _, _ -> ApiResult.HttpError(502, "call-stop-failed", "x") }, gate = gate2)
        h2.controller.onUserHangup()
        assertTrue(h2.awaitOutcome() is HostStopOutcome.Failed)
        assertTrue(gate2.isIdle())
        h.scope.cancel()
        h2.scope.cancel()
    }

    @Test
    fun gateStaysBusyDuringNetworkErrorStopAndIsReleasedAfterItSettles() {
        val gate = HostStopGate()
        val release = CompletableDeferred<Unit>()
        val transport = object : HostStopTransport {
            override suspend fun stopCall(
                httpBase: String,
                token: String,
                stopHost: Boolean,
                expectedEpoch: Int?,
            ): ApiResult<HostCallStop> {
                release.await()
                return ApiResult.NetworkError("无法连接 Host：Connection reset")
            }
        }
        val h = Harness(timeoutMs = 2_000L, transport = transport, gate = gate)
        assertTrue(gate.isIdle())
        h.controller.onUserHangup()
        assertFalse("gate must be busy synchronously once hang-up starts", gate.isIdle())
        assertEquals(1, gate.inFlightCount())
        release.complete(Unit)
        val outcome = h.awaitOutcome()
        assertTrue("a connection failure is an unconfirmed Host stop", outcome is HostStopOutcome.Failed)
        assertTrue("gate must be released after the failed stop settles", gate.isIdle())
        assertEquals(0, gate.inFlightCount())
        h.scope.cancel()
    }

    @Test
    fun gateWaitWindowCoversTheWholeStopBudgetIncludingItsRetry() {
        // M-2: MossApi bounds stop + its one immediate retry with a single 2.5 s budget,
        // HangupCoordinator's outer timeout is 3 s, and HostStopGate waits longer still so
        // the next call.start can never be sent while a retry is still in flight.
        assertEquals(2_500L, MossApi.CALL_STOP_TIMEOUT_MS)
        assertTrue(MossApi.CALL_STOP_FAST_RETRY_MS in 50L..300L)
        assertTrue(
            "the outer stop timeout must exceed MossApi's total retry budget",
            HangupCoordinator.HOST_STOP_TIMEOUT_MS > MossApi.CALL_STOP_TIMEOUT_MS,
        )
        assertTrue(
            "the gate wait must cover the outer stop timeout plus scheduling slack",
            HostStopGate.DEFAULT_WAIT_MS >= HangupCoordinator.HOST_STOP_TIMEOUT_MS + 250L,
        )
    }
}
