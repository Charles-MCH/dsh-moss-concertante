package com.mossconcertante.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Phone-side call setup state machine:
 * WS open alone is NOT "通话中"; only a confirmed POST /control/call.start (live Host state)
 * moves setup to ACTIVE (when capture/playback are started).
 */
class CallRuntimeSetupTest {

    @Test
    fun wsConnectedAloneIsNotAnActiveCall() {
        val runtime = CallRuntime()
        assertEquals(CallSetupPhase.IDLE, runtime.state.value.setup)
        assertFalse(runtime.state.value.isActive)

        runtime.onSessionStarting()
        assertTrue(runtime.state.value.running)
        assertEquals(CallSetupPhase.CONNECTING_TRANSPORT, runtime.state.value.setup)
        assertEquals(TransportPhase.CONNECTING, runtime.state.value.phase)
        assertFalse(runtime.state.value.isActive)

        // Socket open + Host snapshot "idle": the phone is connected but no MOSS call exists yet.
        runtime.onConnected()
        runtime.onCallState("idle")
        assertEquals(TransportPhase.CONNECTED, runtime.state.value.phase)
        assertEquals(CallSetupPhase.CONNECTING_TRANSPORT, runtime.state.value.setup)
        assertEquals("idle", runtime.state.value.callState)
        assertFalse(runtime.state.value.isActive)
    }

    @Test
    fun hostStartRequestedThenStartedMovesToActiveOnlyAfterCallStartSucceeds() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onCallState("idle")

        runtime.onHostStartRequested()
        assertEquals(CallSetupPhase.STARTING_HOST, runtime.state.value.setup)
        assertFalse(runtime.state.value.isActive)
        // A repeated request (e.g. duplicate socket-open callback) is a no-op.
        runtime.onHostStartRequested()
        assertEquals(CallSetupPhase.STARTING_HOST, runtime.state.value.setup)

        runtime.onHostCallStarted("attached", alreadyActive = false)
        val s = runtime.state.value
        assertEquals(CallSetupPhase.ACTIVE, s.setup)
        assertTrue(s.isActive)
        assertEquals("attached", s.callState)
        assertTrue(s.snapshotReceived)
        assertFalse(s.joinedExistingCall)
        assertNull(s.lastError)
    }

    @Test
    fun joiningExistingDesktopCallIsReportedSeparately() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onHostStartRequested()
        runtime.onHostCallStarted("attached", alreadyActive = true)
        assertTrue(runtime.state.value.isActive)
        assertTrue(runtime.state.value.joinedExistingCall)
        assertEquals("attached", runtime.state.value.callState)
    }

    @Test
    fun transportLossWhileActiveKeepsSetupActiveAcrossReconnect() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onHostStartRequested()
        runtime.onHostCallStarted("attached", alreadyActive = true)
        runtime.onTranscript("user", "hello", 1L)

        runtime.onTransportDropped()
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertTrue(runtime.state.value.isActive)
        assertTrue(runtime.state.value.joinedExistingCall)
        assertNull(runtime.state.value.callState)
        assertTrue(runtime.state.value.transcripts.isNotEmpty())

        runtime.onReconnecting(2, 4000L, "network reset")
        assertEquals(TransportPhase.RECONNECTING, runtime.state.value.phase)
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertEquals(2, runtime.state.value.reconnectAttempt)

        // Reconnect (socket open) resets transport/snapshot fields but never setup/joined.
        runtime.onConnected()
        assertEquals(TransportPhase.CONNECTED, runtime.state.value.phase)
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertTrue(runtime.state.value.joinedExistingCall)
        runtime.onCallState("attached")
        assertEquals("attached", runtime.state.value.callState)
    }

    @Test
    fun hostStartSucceedsWhileSocketIsReconnectingAndSurvivesReconnect() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onHostStartRequested()
        runtime.onTransportDropped()
        runtime.onReconnecting(1, 1000L, null)
        assertEquals(CallSetupPhase.STARTING_HOST, runtime.state.value.setup)
        assertFalse(runtime.state.value.isActive)

        // HTTP call.start can still complete while the WebSocket is between retries.
        runtime.onHostCallStarted("attached", alreadyActive = false)
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertTrue(runtime.state.value.isActive)
        assertEquals(TransportPhase.RECONNECTING, runtime.state.value.phase)
        runtime.onConnected()
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
    }

    @Test
    fun hostStartFailureRecordsTerminalErrorWithoutBecomingActive() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onHostStartRequested()
        runtime.onHostStartFailed("当前 Host 网关不支持从手机开始通话", tokenInvalid = false, forbidden = false)
        assertEquals(CallSetupPhase.STARTING_HOST, runtime.state.value.setup)
        assertFalse(runtime.state.value.isActive)
        assertEquals("当前 Host 网关不支持从手机开始通话", runtime.state.value.lastError)
        assertFalse(runtime.state.value.tokenInvalid)
        assertFalse(runtime.state.value.forbidden)

        val auth = CallRuntime()
        auth.onSessionStarting()
        auth.onHostStartFailed("令牌无效或已吊销（401）", tokenInvalid = true)
        assertTrue(auth.state.value.tokenInvalid)
        assertFalse(auth.state.value.isActive)
        assertTrue(auth.state.value.lastError!!.contains("令牌无效"))

        val forbidden = CallRuntime()
        forbidden.onSessionStarting()
        forbidden.onHostStartFailed("源地址被拒", forbidden = true)
        assertTrue(forbidden.state.value.forbidden)
        assertFalse(forbidden.state.value.tokenInvalid)
    }

    @Test
    fun sessionStopResetsSetupAndJoinedFlagButPreservesTerminalError() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onHostStartRequested()
        runtime.onHostCallStarted("attached", alreadyActive = true)
        runtime.onSessionStopped(preserveError = false)
        val s = runtime.state.value
        assertFalse(s.running)
        assertEquals(CallSetupPhase.IDLE, s.setup)
        assertFalse(s.isActive)
        assertFalse(s.joinedExistingCall)
        assertNull(s.callState)
        assertFalse(s.snapshotReceived)
        assertNull(s.lastError)

        runtime.onSessionStarting()
        // A new session starts without any leftover "joined existing call" marker.
        assertFalse(runtime.state.value.joinedExistingCall)
        runtime.onHostStartFailed("Host 无法开始通话：缺少 MOSS API Key")
        runtime.onSessionStopped(preserveError = true)
        assertEquals(CallSetupPhase.IDLE, runtime.state.value.setup)
        assertEquals("Host 无法开始通话：缺少 MOSS API Key", runtime.state.value.lastError)
    }

    @Test
    fun hostStartRequestedIsIgnoredWhenNoSessionIsRunningOrAlreadyActive() {
        val idle = CallRuntime()
        idle.onHostStartRequested()
        assertEquals(CallSetupPhase.IDLE, idle.state.value.setup)

        // onHostCallStarted before the service started the session is ignored.
        idle.onHostCallStarted("attached", alreadyActive = false)
        assertEquals(CallSetupPhase.IDLE, idle.state.value.setup)
        assertFalse(idle.state.value.isActive)

        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onHostStartRequested()
        runtime.onHostCallStarted("attached", alreadyActive = false)
        runtime.onHostStartRequested()
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertFalse(runtime.state.value.joinedExistingCall)
        // A later Host state frame keeps the setup active and updates callState.
        runtime.onCallState("reconnecting")
        assertEquals(CallSetupPhase.ACTIVE, runtime.state.value.setup)
        assertEquals("reconnecting", runtime.state.value.callState)
    }
}
