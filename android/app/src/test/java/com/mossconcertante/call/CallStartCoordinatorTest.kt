package com.mossconcertante.call

import com.mossconcertante.net.ApiResult
import com.mossconcertante.net.HostCallStart
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * JVM tests for the "开始通话" handshake orchestration:
 * WS open → runtime STARTING_HOST → POST /control/call.start (bounded retries) →
 * runtime ACTIVE → onReady() (audio pipeline). No Android classes are involved.
 */
class CallStartCoordinatorTest {

    private val base = "http://100.64.0.9:17862"
    private val token = "mlg_test_token_0123456789abcdefghijklmnop"

    private fun connectedRuntime(): CallRuntime = CallRuntime().apply {
        onSessionStarting()
        onConnected()
        // Host snapshot before call.start typically reports idle.
        onCallState("idle")
    }

    private fun unconfinedScope(): CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

    @Test
    fun successCallsHostStartWhileStartingThenActivatesBeforeStartingAudio() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        val events = mutableListOf<String>()
        val fatal = mutableListOf<String>()
        val calls = mutableListOf<Pair<String, String>>()
        val sleeps = mutableListOf<Long>()
        var readyCount = 0
        val transport = CallStartTransport { httpBase, auth ->
            calls.add(httpBase to auth)
            events.add("http:${runtime.state.value.setup}")
            assertFalse(runtime.state.value.isActive)
            ApiResult.Ok(HostCallStart("attached", alreadyActive = false))
        }
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = transport,
            scope = scope,
            onReady = {
                readyCount++
                events.add("audio:${runtime.state.value.setup}:${runtime.state.value.isActive}")
            },
            onFatal = { fatal.add(it) },
            isClosed = { false },
            sleep = { sleeps.add(it) },
        )
        coordinator.onTransportReady()

        // The HTTP request is sent only after the setup moved to STARTING_HOST, and local
        // audio starts only after the runtime is ACTIVE.
        assertEquals(listOf("http:STARTING_HOST", "audio:ACTIVE:true"), events)
        assertEquals(listOf(base to token), calls)
        assertEquals(1, readyCount)
        assertTrue(fatal.isEmpty())
        assertTrue(sleeps.isEmpty())
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertTrue(runtime.state.value.isActive)
        assertEquals("attached", runtime.state.value.callState)
        assertFalse(runtime.state.value.joinedExistingCall)
        assertNull(runtime.state.value.lastError)
        scope.cancel()
    }

    @Test
    fun joiningExistingHostCallMarksJoinedAndStartsAudioWithoutStartingSecondSession() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        var calls = 0
        var ready = 0
        val fatal = mutableListOf<String>()
        val transport = CallStartTransport { _, _ ->
            calls++
            ApiResult.Ok(HostCallStart("paused", alreadyActive = true))
        }
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = transport,
            scope = scope,
            onReady = { ready++ },
            onFatal = { fatal.add(it) },
            isClosed = { false },
            sleep = {},
        )
        coordinator.onTransportReady()

        // Exactly one idempotent call.start request; the Host decides it is an existing session.
        assertEquals(1, calls)
        assertEquals(1, ready)
        assertTrue(fatal.isEmpty())
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertTrue(runtime.state.value.joinedExistingCall)
        assertEquals("paused", runtime.state.value.callState)
        scope.cancel()
    }

    @Test
    fun transientFailureIsRetriedWithBackoffThenActivates() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        val results = ArrayDeque(
            listOf(
                ApiResult.NetworkError("reset by peer"),
                ApiResult.Ok(HostCallStart("attached", alreadyActive = false)),
            ),
        )
        val events = mutableListOf<String>()
        val sleeps = mutableListOf<Long>()
        val fatal = mutableListOf<String>()
        var calls = 0
        var ready = 0
        val transport = CallStartTransport { _, _ ->
            calls++
            events.add("http:${runtime.state.value.setup}")
            results.removeFirst()
        }
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = transport,
            scope = scope,
            onReady = {
                ready++
                events.add("audio")
            },
            onFatal = { fatal.add(it) },
            isClosed = { false },
            sleep = {
                sleeps.add(it)
                events.add("sleep:$it")
            },
        )
        coordinator.onTransportReady()

        assertEquals(2, calls)
        assertEquals(listOf(600L), sleeps)
        assertEquals(1, ready)
        assertTrue(fatal.isEmpty())
        assertTrue(sleeps.single() > 0)
        assertEquals(listOf("http:STARTING_HOST", "sleep:600", "http:STARTING_HOST", "audio"), events)
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertFalse(runtime.state.value.joinedExistingCall)
        scope.cancel()
    }

    @Test
    fun retriesAreBoundedAndFinalFailureNeverStartsAudioAndReportsFatal() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        val sleeps = mutableListOf<Long>()
        val fatal = mutableListOf<String>()
        var calls = 0
        var ready = 0
        val transport = CallStartTransport { _, _ ->
            calls++
            ApiResult.NetworkError("still offline")
        }
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = transport,
            scope = scope,
            onReady = { ready++ },
            onFatal = { fatal.add(it) },
            isClosed = { false },
            sleep = { sleeps.add(it) },
        )
        coordinator.onTransportReady()

        assertEquals(CallStartPolicy.MAX_ATTEMPTS, calls)
        assertEquals(listOf(600L, 1200L), sleeps)
        assertEquals(0, ready)
        assertEquals(1, fatal.size)
        assertTrue(fatal.single().contains("still offline"))
        assertEquals(fatal.single(), runtime.state.value.lastError)
        assertEquals(CallSetupPhase.STARTING_HOST, runtime.state.value.setup)
        assertFalse(runtime.state.value.isActive)
        assertFalse(runtime.state.value.tokenInvalid)
        scope.cancel()
    }

    @Test
    fun oldGateway404FailsImmediatelyWithUpgradeMessage() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        val sleeps = mutableListOf<Long>()
        val fatal = mutableListOf<String>()
        var calls = 0
        var ready = 0
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = CallStartTransport { _, _ ->
                calls++
                ApiResult.HttpError(404, "not-found", "未知端点")
            },
            scope = scope,
            onReady = { ready++ },
            onFatal = { fatal.add(it) },
            isClosed = { false },
            sleep = { sleeps.add(it) },
        )
        coordinator.onTransportReady()

        assertEquals(1, calls)
        assertTrue(sleeps.isEmpty())
        assertEquals(0, ready)
        assertEquals(1, fatal.size)
        assertTrue(fatal.single().contains("升级"))
        assertTrue(fatal.single().contains("/control/call.start"))
        assertEquals(fatal.single(), runtime.state.value.lastError)
        assertEquals(CallSetupPhase.STARTING_HOST, runtime.state.value.setup)
        assertFalse(runtime.state.value.isActive)
        scope.cancel()
    }

    @Test
    fun unauthorizedMarksTokenInvalidAndDoesNotStartAudio() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        val fatal = mutableListOf<String>()
        var ready = 0
        var calls = 0
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = CallStartTransport { _, _ ->
                calls++
                ApiResult.HttpError(401, "unauthorized", "bad token")
            },
            scope = scope,
            onReady = { ready++ },
            onFatal = { fatal.add(it) },
            isClosed = { false },
            sleep = {},
        )
        coordinator.onTransportReady()

        assertEquals(1, calls)
        assertEquals(0, ready)
        assertEquals(1, fatal.size)
        assertTrue(runtime.state.value.tokenInvalid)
        assertFalse(runtime.state.value.forbidden)
        assertFalse(runtime.state.value.isActive)
        scope.cancel()
    }

    @Test
    fun transportReadyIsSingleFlightAcrossRepeatedSocketOpens() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        var calls = 0
        var ready = 0
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = CallStartTransport { _, _ ->
                calls++
                ApiResult.Ok(HostCallStart("attached", alreadyActive = false))
            },
            scope = scope,
            onReady = { ready++ },
            onFatal = { },
            isClosed = { false },
            sleep = {},
        )
        // First open completes the handshake; subsequent opens (reconnects) and duplicate
        // callbacks must not call call.start again nor restart local audio.
        coordinator.onTransportReady()
        coordinator.onTransportReady()
        coordinator.onTransportReady()
        assertEquals(1, calls)
        assertEquals(1, ready)
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        scope.cancel()
    }

    @Test
    fun closedBeforeTransportReadyDoesNothing() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        var calls = 0
        var ready = 0
        val fatal = mutableListOf<String>()
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = CallStartTransport { _, _ ->
                calls++
                ApiResult.Ok(HostCallStart("attached", alreadyActive = false))
            },
            scope = scope,
            onReady = { ready++ },
            onFatal = { fatal.add(it) },
            isClosed = { true },
            sleep = {},
        )
        coordinator.onTransportReady()

        assertEquals(0, calls)
        assertEquals(0, ready)
        assertTrue(fatal.isEmpty())
        assertEquals(CallSetupPhase.CONNECTING_TRANSPORT, runtime.state.value.setup)
        assertFalse(runtime.state.value.isActive)
        assertNull(runtime.state.value.lastError)
        scope.cancel()
    }

    @Test
    fun closedDuringRetryBackoffStopsWithoutActivationOrError() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        var closed = false
        var calls = 0
        var ready = 0
        val fatal = mutableListOf<String>()
        val sleeps = mutableListOf<Long>()
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = CallStartTransport { _, _ ->
                calls++
                ApiResult.NetworkError("reset")
            },
            scope = scope,
            onReady = { ready++ },
            onFatal = { fatal.add(it) },
            isClosed = { closed },
            sleep = {
                sleeps.add(it)
                closed = true // user hung up while waiting to retry
            },
        )
        coordinator.onTransportReady()

        assertEquals(1, calls)
        assertEquals(listOf(600L), sleeps)
        assertEquals(0, ready)
        assertTrue(fatal.isEmpty())
        assertEquals(CallSetupPhase.STARTING_HOST, runtime.state.value.setup)
        assertFalse(runtime.state.value.isActive)
        assertNull(runtime.state.value.lastError)
        scope.cancel()
    }

    @Test
    fun closedWhileHttpInFlightDiscardsSuccessfulResult() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        var closed = false
        var calls = 0
        var ready = 0
        val fatal = mutableListOf<String>()
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = CallStartTransport { _, _ ->
                calls++
                closed = true // session torn down before the response arrived
                ApiResult.Ok(HostCallStart("attached", alreadyActive = false))
            },
            scope = scope,
            onReady = { ready++ },
            onFatal = { fatal.add(it) },
            isClosed = { closed },
            sleep = {},
        )
        coordinator.onTransportReady()

        assertEquals(1, calls)
        assertEquals(0, ready)
        assertTrue(fatal.isEmpty())
        assertEquals(CallSetupPhase.STARTING_HOST, runtime.state.value.setup)
        assertFalse(runtime.state.value.isActive)
        assertNull(runtime.state.value.lastError)
        scope.cancel()
    }

    @Test
    fun thrownTransportExceptionIsTreatedAsTransientNetworkError() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        var calls = 0
        var ready = 0
        val fatal = mutableListOf<String>()
        val sleeps = mutableListOf<Long>()
        val transport = CallStartTransport { _, _ ->
            calls++
            throw IllegalStateException("kaboom")
        }
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = transport,
            scope = scope,
            onReady = { ready++ },
            onFatal = { fatal.add(it) },
            isClosed = { false },
            sleep = { sleeps.add(it) },
        )
        coordinator.onTransportReady()

        assertEquals(3, calls)
        assertEquals(listOf(600L, 1200L), sleeps)
        assertEquals(0, ready)
        assertEquals(1, fatal.size)
        assertTrue(fatal.single().contains("请求失败：IllegalStateException"))
        assertTrue(fatal.single().contains("无法连接 Host 开始通话"))
        assertEquals(fatal.single(), runtime.state.value.lastError)
        assertFalse(runtime.state.value.isActive)
        scope.cancel()
    }

    @Test
    fun alreadyActiveTrueStillInvokesOnReadyExactlyOnceAfterMarkingJoined() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        val events = mutableListOf<String>()
        var calls = 0
        var readyCount = 0
        val fatal = mutableListOf<String>()
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = CallStartTransport { _, _ ->
                calls++
                events.add("http:${runtime.state.value.setup}")
                ApiResult.Ok(HostCallStart("attached", alreadyActive = true))
            },
            scope = scope,
            onReady = {
                readyCount++
                val s = runtime.state.value
                // Explicit: joining an already active Host call MUST still start local audio,
                // with the joined flag and ACTIVE setup already visible to the pipeline.
                assertTrue("joinedExistingCall must be set before onReady", s.joinedExistingCall)
                assertTrue("setup must be ACTIVE before onReady", s.isActive)
                events.add("audio:${s.setup}:${s.isActive}:joined=${s.joinedExistingCall}")
            },
            onFatal = { fatal.add(it) },
            isClosed = { false },
            sleep = {},
        )
        coordinator.onTransportReady()

        assertEquals(1, calls)
        assertEquals("alreadyActive=true must invoke onReady exactly once", 1, readyCount)
        assertEquals(listOf("http:STARTING_HOST", "audio:ACTIVE:true:joined=true"), events)
        assertTrue(fatal.isEmpty())
        assertTrue(runtime.state.value.joinedExistingCall)
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertEquals("attached", runtime.state.value.callState)
        scope.cancel()
    }

    // ---- M-3: previous stop gate + callEpoch propagation --------------------------------

    @Test
    fun newStartWaitsForPreviousStopGateToSettleBeforeSendingCallStart() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        val gate = HostStopGate()
        val events = mutableListOf<String>()
        var calls = 0
        gate.begin() // simulate an in-flight previous explicit hang-up call.stop
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = CallStartTransport { _, _ ->
                calls++
                events.add("start")
                ApiResult.Ok(HostCallStart("attached", alreadyActive = false, callEpoch = 4, callId = "call-4"))
            },
            scope = scope,
            onReady = { events.add("ready") },
            onFatal = { events.add("fatal") },
            isClosed = { false },
            sleep = {},
            awaitPendingStop = { gate.awaitIdle(timeoutMs = 2_000L, pollMs = 5L) },
        )
        coordinator.onTransportReady()
        // Unconfined dispatch runs until the gate suspends: no call.start yet.
        assertEquals("call.start must wait for the pending stop", 0, calls)
        assertEquals(CallSetupPhase.STARTING_HOST, runtime.state.value.setup)

        gate.end()
        val deadline = System.currentTimeMillis() + 3_000L
        while (runtime.state.value.setup != CallSetupPhase.ACTIVE && System.currentTimeMillis() < deadline) {
            Thread.sleep(5)
        }
        assertEquals(1, calls)
        assertEquals(listOf("start", "ready"), events)
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertEquals(4, runtime.state.value.callEpoch)
        assertEquals("call-4", runtime.state.value.callId)
        scope.cancel()
    }

    @Test
    fun callStartAndStateFramesPropagateCallEpochAndPreserveItWhenOmitted() {
        val runtime = connectedRuntime()
        val scope = unconfinedScope()
        val coordinator = CallStartCoordinator(
            runtime = runtime,
            httpBase = base,
            token = token,
            transport = CallStartTransport { _, _ ->
                ApiResult.Ok(HostCallStart("attached", alreadyActive = false, callEpoch = 7, callId = "call-7"))
            },
            scope = scope,
            onReady = {},
            onFatal = {},
            isClosed = { false },
            sleep = {},
            awaitPendingStop = {},
        )
        coordinator.onTransportReady()
        assertEquals(7, runtime.state.value.callEpoch)
        assertEquals("call-7", runtime.state.value.callId)

        // An older/no-metadata state frame must not clear the known generation.
        runtime.onCallState("reconnecting")
        assertEquals(7, runtime.state.value.callEpoch)
        assertEquals("call-7", runtime.state.value.callId)
        assertFalse(runtime.state.value.hostStateRecoverable)

        // A newer state frame with metadata replaces the generation and recoverable flag.
        runtime.onCallState("reconnecting", hostCallEpoch = 8, hostCallId = "call-8", recoverable = true)
        assertEquals(8, runtime.state.value.callEpoch)
        assertEquals("call-8", runtime.state.value.callId)
        assertTrue(runtime.state.value.hostStateRecoverable)
        runtime.onCallState("attached", recoverable = false)
        assertEquals(8, runtime.state.value.callEpoch)
        assertFalse(runtime.state.value.hostStateRecoverable)

        runtime.onSessionStopped()
        assertNull(runtime.state.value.callEpoch)
        assertNull(runtime.state.value.callId)
        assertFalse(runtime.state.value.hostStateRecoverable)
        scope.cancel()
    }
}
