package com.mossconcertante.call

import com.mossconcertante.net.ApiResult
import com.mossconcertante.net.HostCallStop
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure policy for "PC hung up → Host idle → gateway broadcasts state → Android cleans up".
 * The initial `idle` snapshot sent on WebSocket open must never be mistaken for a hang-up,
 * and a terminal state only ends the session after a live state was observed while the
 * local call is active.
 */
class RemoteCallEndPolicyTest {

    @Test
    fun initialIdleSnapshotBeforeCallStartNeverEndsTheSession() {
        val policy = RemoteCallEndPolicy()
        assertFalse(policy.onStateFrame("idle", callActive = false))
        // Even if it arrives late (after call.start confirmed active) it is still ignored,
        // because no live state frame has been observed yet.
        assertFalse(policy.onStateFrame("idle", callActive = true))
        assertFalse(policy.onStateFrame("idle", callActive = true))
    }

    @Test
    fun idleAfterLiveStateEndsAnActiveCall() {
        val policy = RemoteCallEndPolicy()
        assertFalse(policy.onStateFrame("attached", callActive = true))
        assertTrue(policy.onStateFrame("idle", callActive = true))
        // One-shot: duplicate idle frames do not trigger again.
        assertFalse(policy.onStateFrame("idle", callActive = true))
        assertFalse(policy.onStateFrame("attached", callActive = true))
    }

    @Test
    fun everyLiveStateArmsAndEveryTerminalStateTriggers() {
        for (live in listOf("connecting", "attached", "paused", "reconnecting")) {
            for (terminal in listOf("idle", "offline")) {
                val policy = RemoteCallEndPolicy()
                assertFalse("$live is live", policy.onStateFrame(live, callActive = true))
                assertTrue("$live then $terminal must end", policy.onStateFrame(terminal, callActive = true))
            }
        }
        assertEquals(setOf("idle", "offline"), RemoteCallEndPolicy.TERMINAL_STATES)
    }

    @Test
    fun terminalStatesAreOnlyHonouredWhileLocalCallIsActive() {
        for (terminal in listOf("idle", "offline")) {
            val policy = RemoteCallEndPolicy()
            // Live state seen during STARTING_HOST arms the policy…
            assertFalse(policy.onStateFrame("attached", callActive = false))
            // …but a terminal state while call.start is still in flight is ignored.
            assertFalse(policy.onStateFrame(terminal, callActive = false))
            // Once active, the next terminal broadcast ends the call.
            assertTrue(policy.onStateFrame(terminal, callActive = true))
        }
    }

    @Test
    fun liveSnapshotBeforeJoinArmsSoPcHangupRightAfterJoinIsDetected() {
        // The desktop already has a live call when the phone connects: its snapshot is
        // `attached` (callActive=false because call.start has not returned yet).
        val policy = RemoteCallEndPolicy()
        assertFalse(policy.onStateFrame("attached", callActive = false))
        // Phone joins (callActive becomes true) and the PC hangs up immediately.
        assertTrue(policy.onStateFrame("idle", callActive = true))
    }

    @Test
    fun unknownAndRepeatedStatesAreHarmless() {
        val policy = RemoteCallEndPolicy()
        assertFalse(policy.onStateFrame("something-new", callActive = true))
        assertFalse(policy.onStateFrame("idle", callActive = true)) // not armed yet
        assertFalse(policy.onStateFrame("reconnecting", callActive = true))
        assertFalse(policy.onStateFrame("reconnecting", callActive = true))
        assertFalse(policy.onStateFrame("something-new", callActive = true))
        assertTrue(policy.onStateFrame("offline", callActive = true))
        assertFalse(policy.onStateFrame("error", callActive = true))
    }

    @Test
    fun pcHangupBroadcastCleansUpLocallyWithoutSendingStopHost() {
        // Simulates CallSession wiring: state frame → policy → remote-end cleanup.
        val policy = RemoteCallEndPolicy()
        var stopHostCalls = 0
        var cleanups = 0
        val transport = HostStopTransport { _, _, _, _ ->
            stopHostCalls++
            ApiResult.Ok(HostCallStop("idle", true))
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val coordinator = HangupCoordinator(
            transport = transport,
            httpBase = "http://100.64.0.9:17862",
            token = "mlg_test_token_0123456789abcdefghijklmnop",
            ioScope = scope,
            onFinished = { },
        )
        val controller = HangupController(coordinator, localCleanup = { cleanups++ })

        // Phone joins the desktop's live call; initial idle snapshot came first.
        assertFalse(policy.onStateFrame("idle", callActive = false))
        assertFalse(policy.onStateFrame("attached", callActive = false))
        // call.start succeeded → local call active. PC then hangs up: Host idle broadcast.
        if (policy.onStateFrame("idle", callActive = true)) controller.onRemoteCallEnded()

        assertEquals(1, cleanups)
        assertEquals("remote hang-up must not POST call.stop from the phone", 0, stopHostCalls)
        scope.cancel()
    }

    @Test
    fun errorIsNotTerminal_recoverableErrorOrReconnectingNeverTearsDownALiveCall() {
        // Host may broadcast a recoverable `error` while reconfiguring (it also broadcasts
        // `reconnecting` during backoff). Neither may be mistaken for a hang-up.
        for (live in listOf("connecting", "attached", "paused", "reconnecting")) {
            val policy = RemoteCallEndPolicy()
            assertFalse(policy.onStateFrame(live, callActive = true))
            assertFalse("$live then error must NOT end the call", policy.onStateFrame("error", callActive = true))
            assertFalse(policy.onStateFrame("reconnecting", callActive = true))
            assertFalse(policy.onStateFrame("error", callActive = true))
            // Still armed: a real terminal state ends it afterwards.
            assertTrue("$live then error then idle must still end", policy.onStateFrame("idle", callActive = true))
        }
    }
}
