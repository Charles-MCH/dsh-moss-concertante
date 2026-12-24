package com.mossconcertante.call

import com.mossconcertante.protocol.MuteSyncPolicy
import com.mossconcertante.protocol.ServerFrame
import com.mossconcertante.protocol.ServerFrames
import com.mossconcertante.protocol.Wire
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.File
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * H3 Android+Host integration: the REAL Host gateway (current src/gateway/server.ts, started
 * by a small Node bridge on an ephemeral loopback port) against the Android wire code
 * (ServerFrames / MuteSyncPolicy, the exact code CallSession uses) and plain OkHttp sockets.
 *
 * Covers:
 *  - a phone local mute whose WS frame could not be sent triggers NO HTTP global mute
 *    (host.mute calls stay empty, globalMuted stays false) and the PC's explicit mute stays;
 *  - when the transport is ready again only `muted:true` is re-sent, the Host confirms this
 *    connection through state.muted, and pending clears;
 *  - the phone's explicit unmute only affects its own connection: the PC stays muted;
 *  - state.muted reconciliation: Host-initiated global mute/unmute is mirrored into the
 *    Android policy/UI, while a global unmute never clears the PC's explicit mute;
 *  - opening the phone connection (unmuted policy -> no frame) never sends muted:false and
 *    never overwrites the PC's mute.
 *
 * The test is skipped when no usable Node runtime (>= 22 with TypeScript stripping) is on
 * PATH; the pure JVM contract tests (MuteSyncPolicyTest / MuteIsolationStaticTest) still
 * cover the same Android logic without Node.
 */
class HostMuteContractIntegrationTest {

    private var process: Process? = null
    private var writer: BufferedWriter? = null
    private var lines: LinkedBlockingQueue<String>? = null
    private var stderr = StringBuilder()
    private var port: Int = 0
    private val sockets = ArrayList<WebSocket>()
    private val client = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(10, TimeUnit.SECONDS)
        .build()

    @Before
    fun setUp() {
        val root = findRepoRoot()
        val node = findUsableNode() ?: return
        val script = File(root, "android/app/src/test/resources/host_mute_bridge.mjs")
        assumeTrue("missing Host bridge script", script.isFile)
        val builder = ProcessBuilder(node + script.absolutePath)
            .directory(root)
        builder.environment()["MOSS_REPO_ROOT"] = root.absolutePath
        val p = builder.start()
        process = p
        writer = BufferedWriter(OutputStreamWriter(p.outputStream, Charsets.UTF_8))
        val queue = LinkedBlockingQueue<String>()
        lines = queue
        Thread({
            try {
                BufferedReader(InputStreamReader(p.inputStream, Charsets.UTF_8)).use { reader ->
                    while (true) {
                        val line = reader.readLine() ?: break
                        queue.put(line)
                    }
                }
            } catch (_: Exception) {
                // process ended
            }
        }, "moss-host-it-stdout").apply { isDaemon = true; start() }
        Thread({
            try {
                BufferedReader(InputStreamReader(p.errorStream, Charsets.UTF_8)).use { reader ->
                    while (true) {
                        val line = reader.readLine() ?: break
                        synchronized(stderr) { stderr.appendLine(line) }
                    }
                }
            } catch (_: Exception) {
                // process ended
            }
        }, "moss-host-it-stderr").apply { isDaemon = true; start() }

        val deadline = System.currentTimeMillis() + 30_000
        while (port == 0) {
            val remaining = deadline - System.currentTimeMillis()
            val line = queue.poll(remaining.coerceAtLeast(1), TimeUnit.MILLISECONDS)
                ?: error("Host bridge did not report a port; stderr=${synchronized(stderr) { stderr.toString() }}")
            if (line.startsWith(PORT_PREFIX)) {
                port = line.removePrefix(PORT_PREFIX).trim().toInt()
            } else if (line.startsWith("MOSS_ERROR")) {
                error(line)
            }
        }
        sockets.clear()
    }

    @After
    fun tearDown() {
        for (socket in sockets) {
            try {
                socket.close(1000, "test done")
            } catch (_: Exception) {
                // ignore
            }
        }
        sockets.clear()
        try {
            writer?.write("STOP\n")
            writer?.flush()
        } catch (_: Exception) {
            // ignore
        }
        try {
            process?.let { p ->
                if (!p.waitFor(3, TimeUnit.SECONDS)) {
                    p.destroy()
                    if (!p.waitFor(2, TimeUnit.SECONDS)) p.destroyForcibly()
                }
            }
        } catch (_: Exception) {
            try {
                process?.destroyForcibly()
            } catch (_: Exception) {
                // ignore
            }
        }
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
        process = null
    }

    private fun findRepoRoot(): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            if (File(dir, "src/gateway/server.ts").isFile && File(dir, "package.json").isFile) return dir
            dir = dir.parentFile
        }
        error("cannot locate repository root from ${File("").absolutePath}")
    }

    /** Returns the node command prefix, or null when unavailable/too old. */
    private fun findUsableNode(): List<String>? {
        return try {
            val p = ProcessBuilder("node", "--version").redirectErrorStream(true).start()
            val version = p.inputStream.bufferedReader().readLine()?.trim().orEmpty()
            p.waitFor(5, TimeUnit.SECONDS)
            val major = Regex("^v(\\d+)\\.").find(version)?.groupValues?.get(1)?.toIntOrNull() ?: return null
            if (major < 22) return null
            if (major == 22) listOf("node", "--experimental-strip-types") else listOf("node")
        } catch (_: Exception) {
            null
        }
    }

    private fun bridge(command: String, expectedPrefix: String): String {
        val w = writer ?: error("Host bridge not started")
        val q = lines ?: error("Host bridge output queue missing")
        w.write(command)
        w.newLine()
        w.flush()
        val deadline = System.currentTimeMillis() + 15_000
        while (true) {
            val remaining = deadline - System.currentTimeMillis()
            assertTrue("timed out waiting for $expectedPrefix; stderr=${synchronized(stderr) { stderr.toString() }}", remaining > 0)
            val line = q.poll(remaining, TimeUnit.MILLISECONDS) ?: continue
            if (line.startsWith("MOSS_ERROR")) error(line)
            if (line.startsWith(expectedPrefix)) return line
        }
    }

    private fun report(): JSONObject {
        val line = bridge("REPORT", "MOSS_REPORT ")
        return JSONObject(line.removePrefix("MOSS_REPORT ").trim())
    }

    private fun globalMute(muted: Boolean) {
        val line = bridge("MUTE_GLOBAL $muted", "MOSS_HTTP ")
        assertTrue("explicit global mute HTTP call must succeed: $line", line.contains("status=200"))
    }

    private inner class HostSocket : WebSocketListener() {
        val frames = LinkedBlockingQueue<ServerFrame>()
        val openLatch = CountDownLatch(1)
        val connectionId = AtomicInteger(-1)
        lateinit var socket: WebSocket
        @Volatile
        var failure: Throwable? = null
        @Volatile
        var closed = false

        fun connect() {
            val request = Request.Builder()
                .url("ws://127.0.0.1:$port/audio")
                .header("Authorization", "Bearer $TOKEN")
                .build()
            socket = client.newWebSocket(request, this)
            sockets += socket
            assertTrue(
                "WebSocket did not open: ${failure?.message}; stderr=${synchronized(stderr) { stderr.toString() }}",
                openLatch.await(10, TimeUnit.SECONDS),
            )
        }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            openLatch.countDown()
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            try {
                val json = JSONObject(text)
                if (json.optString("type") == "state" && json.has("connectionId")) {
                    connectionId.set(json.optInt("connectionId", -1))
                }
            } catch (_: Exception) {
                // parser below reports malformed
            }
            frames.put(ServerFrames.parse(text))
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            failure = t
            openLatch.countDown()
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            closed = true
        }

        fun awaitState(
            timeoutMs: Long = 5_000,
            label: String = "state",
            predicate: (ServerFrame.State) -> Boolean,
        ): ServerFrame.State {
            val deadline = System.currentTimeMillis() + timeoutMs
            while (true) {
                val remaining = deadline - System.currentTimeMillis()
                assertTrue("timed out waiting for $label ($label); failure=${failure?.message}", remaining > 0)
                val frame = frames.poll(remaining, TimeUnit.MILLISECONDS) ?: continue
                if (frame is ServerFrame.State && predicate(frame)) return frame
            }
        }

        fun send(text: String): Boolean = socket.send(text)
        fun awaitConnectionId(): Int {
            val deadline = System.currentTimeMillis() + 5_000
            while (connectionId.get() <= 0 && System.currentTimeMillis() < deadline) {
                Thread.sleep(10)
            }
            val id = connectionId.get()
            assertTrue("connectionId was not present on the Host state frame", id > 0)
            return id
        }
    }

    @Test
    fun phoneMuteFailureIsWsOnlyAndStateMutedReconcilesAgainstTheRealHost() {
        assumeTrue("Host bridge was not started (Node runtime unavailable)", process != null && port > 0)

        // ---- 1) PC joins and explicitly mutes itself over its own WS connection ----
        val pc = HostSocket().also { it.connect() }
        val pcInitial = pc.awaitState(label = "PC initial state") { it.state == "attached" && it.muted == false }
        assertNull("PC initial state is unmuted", pcInitial.muted?.let { if (it) "muted" else null })
        assertEquals(false, pcInitial.explicitMuted)
        assertEquals(false, pcInitial.globalMuted)
        val pcId = pc.awaitConnectionId()
        pc.send(Wire.encodeMute(true))
        pc.awaitState(label = "PC own muted state") { it.muted == true && it.explicitMuted == true }

        var r = report()
        assertEquals(200, r.getInt("httpStatus"))
        assertFalse("WS mute must not toggle the global mute layer", r.getBoolean("globalMuted"))
        assertEquals("WS mute must never call host.mute", 0, r.getJSONArray("muteCalls").length())
        assertTrue(r.getJSONObject("mutedConnections").getBoolean(pcId.toString()))

        // ---- 2) Android opens; an unmuted policy sends NOTHING on open ----
        val policy = MuteSyncPolicy()
        val phoneOnOpenFrame = policy.onSocketOpened()
        assertNull("fresh unmuted Android socket open must not send muted:false", phoneOnOpenFrame)
        val phone = HostSocket().also { it.connect() }
        val phoneInitial = phone.awaitState(label = "phone initial state") {
            it.muted == false && it.explicitMuted == false && it.globalMuted == false
        }
        // Same fold CallSession.onFrame performs for state.explicitMuted/state.muted.
        assertNull(policy.onServerState(phoneInitial.explicitMuted, phoneInitial.muted))
        assertFalse(policy.muted)
        val phoneId = phone.awaitConnectionId()
        assertTrue(pcId != phoneId)

        r = report()
        assertFalse("opening the phone connection must not touch global mute", r.getBoolean("globalMuted"))
        assertEquals("opening the phone connection must not call host.mute", 0, r.getJSONArray("muteCalls").length())
        val mapAfterOpen = r.getJSONObject("mutedConnections")
        assertTrue("PC's explicit mute survives phone socket open", mapAfterOpen.getBoolean(pcId.toString()))
        assertFalse(mapAfterOpen.getBoolean(phoneId.toString()))

        // ---- 3) Android local mute whose WS frame could not be sent: no HTTP global mute ----
        // This is exactly what CallSession.setMuted does when MossWebSocket.setMuted returns
        // sentOverWs=false: the policy holds the desired value pending; MossApi has no global
        // mute endpoint at all. Wait briefly to give any (forbidden) HTTP fallback time to land.
        policy.onLocalChange(true)
        assertTrue(policy.muted)
        assertEquals(true, policy.pending)
        Thread.sleep(300)
        r = report()
        assertFalse("failed phone WS mute must not mute the PC/global layer", r.getBoolean("globalMuted"))
        assertEquals("failed phone WS mute must not call host.mute", 0, r.getJSONArray("muteCalls").length())
        val mapAfterFailedSend = r.getJSONObject("mutedConnections")
        assertTrue("PC must still be explicitly muted", mapAfterFailedSend.getBoolean(pcId.toString()))
        assertFalse("phone is not muted on the Host until its WS frame is delivered", mapAfterFailedSend.getBoolean(phoneId.toString()))

        // ---- 4) Transport ready again: the policy re-asserts muted:true; Host confirms ----
        val reassert = policy.onSocketOpened()
        assertNotNull(reassert)
        assertTrue(JSONObject(reassert!!).getBoolean("muted"))
        assertTrue(phone.send(reassert))
        val phoneMuted = phone.awaitState(label = "phone own muted confirmation") {
            it.muted == true && it.explicitMuted == true
        }
        assertNull(policy.onServerState(phoneMuted.explicitMuted, phoneMuted.muted))
        assertNull("matching state.explicitMuted clears pending", policy.pending)
        assertTrue(policy.muted)
        assertTrue(policy.uplinkMuted)
        // The PC receives its own state frames only; it remains muted.
        val pcStillMuted = pc.awaitState(label = "PC still muted after phone mute") {
            it.muted == true && it.explicitMuted == true
        }
        assertTrue(pcStillMuted.muted == true)
        r = report()
        assertFalse(r.getBoolean("globalMuted"))
        assertEquals(0, r.getJSONArray("muteCalls").length())
        assertTrue(r.getJSONObject("mutedConnections").getBoolean(pcId.toString()))
        assertTrue(r.getJSONObject("mutedConnections").getBoolean(phoneId.toString()))

        // ---- 5) Explicit Android unmute affects only the phone connection ----
        policy.onLocalChange(false)
        assertFalse(policy.muted)
        assertEquals(false, policy.pending)
        assertTrue("explicit unmute is sent directly as muted:false on this connection only", phone.send(Wire.encodeMute(false)))
        val phoneUnmuted = phone.awaitState(label = "phone own unmuted confirmation") {
            it.muted == false && it.explicitMuted == false
        }
        assertNull(policy.onServerState(phoneUnmuted.explicitMuted, phoneUnmuted.muted))
        assertNull(policy.pending)
        assertFalse(policy.muted)
        assertFalse(policy.uplinkMuted)
        pc.awaitState(label = "PC still muted after phone unmute") { it.muted == true && it.explicitMuted == true }
        r = report()
        assertTrue("phone unmute must never unmute the PC", r.getJSONObject("mutedConnections").getBoolean(pcId.toString()))
        assertFalse(r.getJSONObject("mutedConnections").getBoolean(phoneId.toString()))
        assertFalse(r.getBoolean("globalMuted"))
        assertEquals(0, r.getJSONArray("muteCalls").length())

        // ---- 6) Host global layer: effective muted gates the phone without flipping its UI ----
        // Global mute (explicit Host HTTP endpoint, used here only as test setup).
        globalMute(true)
        val phoneGlobalMuted = phone.awaitState(label = "phone effective muted state") {
            it.muted == true && it.explicitMuted == false && it.globalMuted == true
        }
        assertNull(policy.onServerState(phoneGlobalMuted.explicitMuted, phoneGlobalMuted.muted))
        assertFalse("global layer must not flip the phone's own explicit mute switch/UI", policy.muted)
        assertTrue("effective Host mute keeps the local capture gate closed", policy.uplinkMuted)
        pc.awaitState(label = "PC state muted during global mute") { it.muted == true && it.explicitMuted == true }

        // Phone explicitly mutes and then unmutes itself while the global layer stays on:
        // only its own explicit bit changes; effective muted stays true until global lifts.
        policy.onLocalChange(true)
        assertTrue(phone.send(Wire.encodeMute(true)))
        val phoneExplicitOnDuringGlobal = phone.awaitState(label = "phone explicit mute during global mute") {
            it.muted == true && it.explicitMuted == true && it.globalMuted == true
        }
        assertNull(policy.onServerState(phoneExplicitOnDuringGlobal.explicitMuted, phoneExplicitOnDuringGlobal.muted))
        assertNull(policy.pending)
        assertTrue(policy.muted)
        assertTrue(policy.uplinkMuted)
        policy.onLocalChange(false)
        assertTrue(phone.send(Wire.encodeMute(false)))
        val phoneExplicitOffDuringGlobal = phone.awaitState(label = "phone explicit unmute during global mute") {
            it.muted == true && it.explicitMuted == false && it.globalMuted == true
        }
        assertNull(policy.onServerState(phoneExplicitOffDuringGlobal.explicitMuted, phoneExplicitOffDuringGlobal.muted))
        assertNull(policy.pending)
        assertFalse("own explicit unmute is reflected in the UI", policy.muted)
        assertTrue("global layer still blocks the uplink until it is lifted", policy.uplinkMuted)

        // Global unmute via HTTP: the PC's own explicit mute MUST survive; the phone's
        // effective state returns to unmuted and the local capture gate opens automatically.
        globalMute(false)
        val phoneAfterGlobalOff = phone.awaitState(label = "phone effective unmuted state") {
            it.muted == false && it.explicitMuted == false && it.globalMuted == false
        }
        assertNull(policy.onServerState(phoneAfterGlobalOff.explicitMuted, phoneAfterGlobalOff.muted))
        assertFalse(policy.muted)
        assertFalse(policy.uplinkMuted)
        pc.awaitState(label = "PC explicit mute survives global unmute") {
            it.muted == true && it.explicitMuted == true
        }

        r = report()
        assertEquals(200, r.getInt("httpStatus"))
        assertFalse(r.getBoolean("globalMuted"))
        val finalMap = r.getJSONObject("mutedConnections")
        assertTrue("PC explicit mute must survive the Host global unmute", finalMap.getBoolean(pcId.toString()))
        assertFalse("phone has no explicit mute and follows the Host", finalMap.getBoolean(phoneId.toString()))
        val muteCalls = r.getJSONArray("muteCalls")
        assertEquals("only the two explicit HTTP global mute calls reach host.mute", 2, muteCalls.length())
        assertEquals(true, muteCalls.getBoolean(0))
        assertEquals(false, muteCalls.getBoolean(1))
    }

    private companion object {
        const val PORT_PREFIX = "MOSS_HOST_PORT="
        const val TOKEN = "mlg_test_token_android_host_integration_0123456789"
    }
}
