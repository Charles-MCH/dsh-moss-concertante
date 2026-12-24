package com.mossconcertante.net

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * L4 + L1 wiring guards (MossWebSocket needs an Android Context, so its lifecycle wiring is
 * pinned on the source; the replay/mute behaviour itself is covered by UplinkReplayWakeTest).
 */
class WebSocketLifecycleStaticTest {

    private fun moduleFile(relative: String): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val candidate = File(dir, relative)
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        throw AssertionError("cannot locate $relative from ${File("").absolutePath}")
    }

    private fun main(relative: String): String =
        moduleFile("src/main/java/com/mossconcertante/$relative").readText().replace("\r\n", "\n")

    private fun section(source: String, startMarker: String, endMarker: String): String {
        val start = source.indexOf(startMarker)
        assertTrue("missing marker: $startMarker", start >= 0)
        val end = source.indexOf(endMarker, start + startMarker.length)
        assertTrue("missing end marker: $endMarker after $startMarker", end > start)
        return source.substring(start, end)
    }

    @Test
    fun shutdownCancelsInFlightHandshakeAndReleasesPerSessionOkHttpResources() {
        val ws = main("net/MossWebSocket.kt")
        val open = section(ws, "private fun openSocket()", "private fun buildRequest()")
        assertTrue("in-flight handshake socket is remembered", open.contains("connectingSocket = ws"))
        assertTrue("a socket that lost the race is cancelled", open.contains("ws.cancel()"))
        assertTrue("connectingSocket field exists", ws.contains("private var connectingSocket: WebSocket? = null"))

        val shutdown = section(ws, "fun shutdown()", "private fun releaseHttpResources()")
        assertTrue("shutdown snapshots the in-flight handshake", shutdown.contains("handshake = connectingSocket"))
        assertTrue("shutdown cancels a connecting handshake", shutdown.contains("handshake?.cancel()"))
        assertTrue("shutdown releases the per-session client resources", shutdown.contains("releaseHttpResources()"))

        val release = section(ws, "private fun releaseHttpResources()", "private fun openSocket()")
        assertTrue("dispatcher calls are cancelled", release.contains("wsClient.dispatcher.cancelAll()"))
        assertTrue("per-session dispatcher executor is shut down", release.contains("wsClient.dispatcher.executorService.shutdown()"))
        assertTrue("per-session connection pool is evicted", release.contains("wsClient.connectionPool.evictAll()"))

        // Terminal failure / startup failure also release the per-session resources.
        val fail = section(ws, "private fun failAttempt(", "private fun scheduleReconnect(")
        assertTrue("failAttempt releases client resources", fail.contains("releaseHttpResources()"))
        val end = section(ws, "private fun endAttempt(", "private data class Terminal")
        assertTrue("terminal endAttempt releases client resources", end.contains("releaseHttpResources()"))
        assertFalse("shutdown must still build the final diagnostics over the captured socket",
            shutdown.indexOf("sendFinalClientDiagnostics(ws, finalFrame, sendLock)") > shutdown.indexOf("releaseHttpResources()"))
    }

    @Test
    fun muteTransitionsWakeTheUplinkSenderForLocalAndHostDrivenChanges() {
        val ws = main("net/MossWebSocket.kt")
        val setMuted = section(ws, "fun setMuted(value: Boolean): MuteAttempt", "/**\n     * L1: the effective mute gate changed")
        val changeIdx = setMuted.indexOf("uplink.onMuteChanged()")
        val sendIdx = setMuted.indexOf("ws.send(Wire.encodeMute(value))")
        assertTrue("local mute change notifies the pipeline before handing over the WS frame",
            changeIdx in 0 until sendIdx)
        assertTrue("Host-driven mute change entry exists", ws.contains("fun onMuteStateChanged()"))
        val callSession = main("call/CallSession.kt")
        val frame = section(callSession, "override fun onFrame(generation: Long, frame: ServerFrame)", "private fun handleServerError(")
        assertTrue("Host state frames notify the socket/pipeline about mute changes",
            frame.contains("connection.onMuteStateChanged()"))
    }
}
