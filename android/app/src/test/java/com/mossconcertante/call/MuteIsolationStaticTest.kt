package com.mossconcertante.call

import com.mossconcertante.net.MossApi
import com.mossconcertante.net.MuteAttempt
import com.mossconcertante.protocol.MuteSyncPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * H3 regression guards: Android's local mute switch is per-connection and WS-only.
 *
 * The Host HTTP `POST /control/mute` is the explicit GLOBAL mute (all gateway connections,
 * desktop included). A failed WS mute frame must never fall back to it: the desired value
 * stays pending in MuteSyncPolicy, a locally muted session re-asserts `muted:true` when the
 * transport is ready again, and the Host's connection-scoped `state.muted` confirms it.
 */
class MuteIsolationStaticTest {

    private fun moduleFile(relative: String): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val candidate = File(dir, relative)
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        throw AssertionError("cannot locate $relative from ${File("").absolutePath}")
    }

    private fun source(relative: String): String =
        moduleFile("src/main/java/com/mossconcertante/$relative").readText()

    private fun codeOnly(text: String): String =
        text.replace(Regex("/\\*.*?\\*/", RegexOption.DOT_MATCHES_ALL), "")
            .replace(Regex("//[^\\n]*"), "")

    private fun section(source: String, startMarker: String, endMarker: String): String {
        val start = source.indexOf(startMarker)
        assertTrue("missing marker: $startMarker", start >= 0)
        val end = source.indexOf(endMarker, start + startMarker.length)
        assertTrue("missing end marker: $endMarker after $startMarker", end > start)
        return source.substring(start, end)
    }

    @Test
    fun mossApiNoLongerExposesTheGlobalHttpMuteEndpoint() {
        // No source-level wrapper and no declaration on the compiled class at all.
        val apiCode = codeOnly(source("net/MossApi.kt"))
        assertFalse(apiCode.contains("controlMute"))
        assertFalse(apiCode.contains("\"mute\""))
        assertFalse(apiCode.contains("/control/mute"))
        assertFalse(MossApi::class.java.declaredMethods.any { it.name.startsWith("controlMute") })
        // The remaining POST control endpoints are only call.start / call.stop / interrupt.
        assertTrue(apiCode.contains("listOf(\"control\", \"call.start\")"))
        assertTrue(apiCode.contains("listOf(\"control\", \"call.stop\")"))
        assertTrue(apiCode.contains("listOf(\"control\", \"interrupt\")"))
    }

    @Test
    fun callSessionSetMutedOnlyUsesTheWebSocketAndNeverHttp() {
        val session = source("call/CallSession.kt")
        val setMuted = codeOnly(section(session, "fun setMuted(muted: Boolean)", "fun interrupt()"))
        assertTrue(setMuted.contains("connection.setMuted(muted)"))
        assertFalse("the global HTTP mute fallback must be gone", setMuted.contains("controlMute"))
        assertFalse(setMuted.contains("fallbackMute"))
        assertFalse(setMuted.contains("/control/mute"))
        assertFalse(setMuted.contains("endpoint.httpBase"))
        assertFalse(setMuted.contains("api."))
        assertFalse(setMuted.contains("withContext"))
        assertFalse(setMuted.contains("delay("))

        val allCode = codeOnly(session)
        assertFalse(allCode.contains("MUTE_HTTP_ATTEMPTS"))
        assertFalse(allCode.contains("MUTE_HTTP_RETRY_DELAY_MS"))
        assertFalse(allCode.contains("api.controlMute"))
        assertFalse(allCode.contains("controlMute("))
        // A failed WS hand-off only warns; the local value stays pending for the next open.
        assertTrue(setMuted.contains("attempt.sentOverWs"))
        assertTrue(setMuted.contains("runtime.onServerWarning("))
    }

    @Test
    fun failedWebSocketMuteSendNeverCallsGlobalMuteAndReassertsOnReconnect() {
        // A WS send that could not be handed to OkHttp is reported as sentOverWs=false.
        // CallSession has no HTTP path to call (MossApi.controlMute does not exist); the
        // pure policy below shows the intended recovery: pending stays, reconnect re-sends.
        val policy = MuteSyncPolicy()
        val revision = policy.onLocalChange(true)
        val failedAttempt = MuteAttempt(sentOverWs = false, revision = revision)
        assertFalse(failedAttempt.sentOverWs)
        assertTrue(policy.muted)
        assertEquals(true, policy.pending)

        // Transport becomes ready: muted:true is the only frame emitted (no HTTP fallback).
        val frame = policy.onSocketOpened()
        assertNotNull(frame)
        assertTrue(frame!!.contains("\"muted\":true"))
        assertFalse(frame.contains("\"muted\":false"))
        // The Host's connection-scoped state confirms it; pending clears, local stays muted.
        assertNull(policy.onServerReported(true))
        assertNull(policy.pending)
        assertTrue(policy.muted)

        // Even for an explicit unmute that fails to send, no HTTP global unmute exists; the
        // local gate and Host's other connections are unaffected and the next open sends
        // nothing (the new connection is unmuted by default on the per-connection Host).
        val rev2 = policy.onLocalChange(false)
        assertFalse(MuteAttempt(sentOverWs = false, revision = rev2).sentOverWs)
        assertFalse(policy.muted)
        assertEquals(false, policy.pending)
        assertNull(policy.onSocketOpened())
        assertNull(policy.pending)
        assertFalse(policy.muted)
    }

    @Test
    fun webSocketOpenOnlySendsThePolicyFrameWhenPresentAndNeverForcesUnmuted() {
        val ws = codeOnly(source("net/MossWebSocket.kt"))
        val open = section(ws, "override fun onOpen(", "override fun onMessage(webSocket: WebSocket, text: String)")
        assertTrue(open.contains("val muteFrame = mute.onSocketOpened()"))
        assertTrue("null (unmuted) must skip sending", open.contains("if (muteFrame == null)"))
        assertTrue(open.contains("webSocket.send(muteFrame)"))
        assertFalse("muted:false is never sent automatically", open.contains("\"muted\":false"))
        assertFalse(ws.contains("controlMute"))
        assertFalse(ws.contains("control/mute"))

        val setMuted = section(ws, "fun setMuted(value: Boolean)", "fun shutdown()")
        assertTrue(setMuted.contains("mute.onLocalChange(value)"))
        assertTrue(setMuted.contains("ws.send(Wire.encodeMute(value))"))
        assertFalse(setMuted.contains("http"))
        assertFalse(setMuted.contains("api"))
    }

    @Test
    fun sessionFeedsConnectionScopedExplicitAndEffectiveMuteIntoThePolicyAndUi() {
        val session = source("call/CallSession.kt")
        val onFrame = codeOnly(section(session, "override fun onFrame(", "private fun handleServerError("))
        assertTrue(onFrame.contains("mute.onServerState(frame.explicitMuted, frame.muted)"))
        assertTrue(onFrame.contains("runtime.setMuted(confirmed)"))
        assertFalse("Host removed the full per-connection mute map from WS state", onFrame.contains("mutedConnections"))
        val lost = codeOnly(section(session, "override fun onSocketLost(", "override fun onReconnecting("))
        assertTrue(lost.contains("mute.onSocketClosed()"))
        val protocol = codeOnly(source("protocol/Protocol.kt"))
        assertTrue(protocol.contains("val muted = obj.opt(\"muted\") as? Boolean"))
        assertTrue(protocol.contains("val explicitMuted = obj.opt(\"explicitMuted\") as? Boolean"))
        assertTrue(protocol.contains("val globalMuted = obj.opt(\"globalMuted\") as? Boolean"))
        assertTrue(protocol.contains("ServerFrame.State("))
        assertTrue(protocol.contains("connectionId, uplink,"))
        assertFalse("Android must not read state.mutedConnections", protocol.contains("mutedConnections"))
    }

    @Test
    fun localMuteStillDrivesTheUplinkGateAndRuntimeImmediately() {
        val policy = MuteSyncPolicy()
        policy.onLocalChange(true)
        // MossWebSocket's uplink pipeline reads mute.uplinkMuted as isMuted (the local explicit
        // mute or the Host's effective mute gate applies even when the WS frame could not be
        // sent) - guard that wiring is intact.
        val ws = codeOnly(source("net/MossWebSocket.kt"))
        assertTrue(ws.contains("isMuted = { mute.uplinkMuted }"))
        assertTrue(policy.muted)
        assertTrue(policy.uplinkMuted)
    }
}
