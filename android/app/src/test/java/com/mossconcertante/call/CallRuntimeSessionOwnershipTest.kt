package com.mossconcertante.call

import com.mossconcertante.audio.CaptureDiagnostics
import com.mossconcertante.net.ClientDiagnosticsRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * L3 + L6 (fix-uplink-review): the process-wide runtime/registry is session-scoped.
 *  - L3: a late unconfirmed-Host-stop result from an ended call must not write a warning into
 *    the next call; the current session's result is still recorded (also after local teardown,
 *    because the user is still looking at the just-ended call).
 *  - L6: a late capture snapshot from the previous session's capture thread must not overwrite
 *    the new session's runtime capture state or ClientDiagnosticsRegistry entry.
 */
class CallRuntimeSessionOwnershipTest {

    @Test
    fun lateHostStopResultFromPreviousSessionIsIgnoredWhileCurrentSessionIsRecorded() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        val token1 = runtime.sessionToken
        assertTrue("session token allocated", token1 > 0L)

        // The old call's hang-up result arrives only after a NEW call already started.
        runtime.onSessionStarting()
        val token2 = runtime.sessionToken
        assertNotEquals(token1, token2)

        assertFalse("stale token must be rejected", runtime.onHangupHostStopUnconfirmed(token1, "HTTP 502 call-stop-failed"))
        assertNull("new call must not show the old call's unconfirmed-stop warning", runtime.state.value.warning)

        // The current session's own failure is still recorded.
        assertTrue(runtime.onHangupHostStopUnconfirmed(token2, "请求超时（3000 ms）"))
        val warning = runtime.state.value.warning
        assertTrue("warning applied to the current call", warning != null && warning.contains("请求超时"))

        // Local teardown of the SAME session does not rotate the token: the late HTTP result
        // for the just-ended call still lands on the user-visible last-call state.
        runtime.onSessionStopped(preserveError = true)
        assertTrue("warning is kept across service stop", runtime.state.value.warning?.contains("请求超时") == true)
        assertTrue(
            "same session after local teardown is still the current session",
            runtime.onHangupHostStopUnconfirmed(token2, "HTTP 502 call-stop-failed"),
        )
        assertTrue(runtime.state.value.warning?.contains("HTTP 502") == true)

        // Legacy single-arg entry uses the current session token.
        assertTrue(runtime.onHangupHostStopUnconfirmed("legacy detail"))
        assertTrue(runtime.state.value.warning?.contains("legacy detail") == true)
    }

    @Test
    fun lateCaptureSnapshotFromPreviousSessionDoesNotOverwriteRuntimeStateOrRegistry() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        val token1 = runtime.sessionToken
        val old = CaptureDiagnostics(phase = "STOPPED", framesProduced = 99L)
        runtime.onCaptureDiagnostics(token1, old)
        assertEquals(99L, runtime.state.value.capture.framesProduced)
        assertEquals(old, ClientDiagnosticsRegistry.capture)

        // New call starts: runtime state + registry are reset under a new token.
        runtime.onSessionStarting()
        val token2 = runtime.sessionToken
        assertEquals(CaptureDiagnostics(), ClientDiagnosticsRegistry.capture)
        assertEquals(0L, runtime.state.value.capture.framesProduced)

        // The old capture thread's final teardown snapshot arrives late.
        runtime.onCaptureDiagnostics(token1, old)
        assertEquals("stale snapshot must not touch the new call's state", 0L, runtime.state.value.capture.framesProduced)
        assertEquals("stale snapshot must not touch the new call's registry", CaptureDiagnostics(), ClientDiagnosticsRegistry.capture)
        assertTrue(
            "an ended session's socket reads a blank snapshot, not the new call's registry",
            runtime.captureForSession(token1) == CaptureDiagnostics(),
        )

        val fresh = CaptureDiagnostics(phase = "LIVE", framesProduced = 5L)
        runtime.onCaptureDiagnostics(token2, fresh)
        assertEquals(5L, runtime.state.value.capture.framesProduced)
        assertEquals(fresh, ClientDiagnosticsRegistry.capture)
        assertEquals(fresh, runtime.captureForSession(token2))

        // Legacy single-arg call uses the current session token (existing wiring/tests).
        val fresh2 = CaptureDiagnostics(phase = "LIVE", framesProduced = 7L)
        runtime.onCaptureDiagnostics(fresh2)
        assertEquals(7L, runtime.state.value.capture.framesProduced)
        assertEquals(fresh2, ClientDiagnosticsRegistry.capture)
    }
}
