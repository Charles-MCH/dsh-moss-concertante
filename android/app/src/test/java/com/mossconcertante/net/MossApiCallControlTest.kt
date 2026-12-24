package com.mossconcertante.net

import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.BufferedInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Wire-level JVM tests for POST /control/call.start and POST /control/call.stop in [MossApi]
 * against a real loopback HTTP server (no Android framework classes).
 */
class MossApiCallControlTest {

    private data class Seen(
        val method: String,
        val rawPath: String,
        val authorization: String?,
        val contentType: String?,
        val accept: String?,
        val connection: String?,
        val body: String,
    )

    private lateinit var server: LoopbackHttpServer
    private val seen = CopyOnWriteArrayList<Seen>()

    @Volatile
    private var responseStatus = 200

    @Volatile
    private var responseBody = "{}"

    /** Artificial response delay for timeout tests (0 = answer immediately). */
    @Volatile
    private var responseDelayMs = 0L

    private val token = "mlg_test_token_0123456789ABCDEFGHIJKLMNOP"
    private val api = MossApi()
    private lateinit var base: String

    /**
     * Minimal HTTP/1.1 loopback server built only from `java.net` (available on the Android
     * unit-test bootclasspath): records method/path/headers/body and answers with the
     * current [responseStatus]/[responseBody], closing each connection.
     */
    private inner class LoopbackHttpServer {
        private val serverSocket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val thread = Thread({ acceptLoop() }, "moss-api-test-http").apply {
            isDaemon = true
            start()
        }

        val port: Int get() = serverSocket.localPort

        private fun acceptLoop() {
            while (!serverSocket.isClosed) {
                val socket = try {
                    serverSocket.accept()
                } catch (_: Exception) {
                    break
                }
                try {
                    socket.use { handle(it) }
                } catch (_: Exception) {
                    // A failed exchange only fails that request; keep serving.
                }
            }
        }

        private fun handle(socket: Socket) {
            socket.soTimeout = 5_000
            val input = BufferedInputStream(socket.getInputStream())
            val requestLine = readLine(input) ?: return
            val parts = requestLine.split(" ")
            if (parts.size < 2) return
            val headers = HashMap<String, String>()
            while (true) {
                val line = readLine(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
            }
            val length = headers["content-length"]?.toIntOrNull() ?: 0
            val bodyBytes = ByteArray(length)
            var read = 0
            while (read < length) {
                val n = input.read(bodyBytes, read, length - read)
                if (n < 0) break
                read += n
            }
            val body = String(bodyBytes, 0, read, Charsets.UTF_8)
            seen.add(
                Seen(
                    method = parts[0],
                    rawPath = parts[1],
                    authorization = headers["authorization"],
                    contentType = headers["content-type"],
                    accept = headers["accept"],
                    connection = headers["connection"],
                    body = body,
                ),
            )
            val delayMs = responseDelayMs
            if (delayMs > 0) {
                try {
                    Thread.sleep(delayMs)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            }
            val status = responseStatus
            val payload = responseBody.toByteArray(Charsets.UTF_8)
            val reason = when (status) {
                200 -> "OK"
                400 -> "Bad Request"
                401 -> "Unauthorized"
                404 -> "Not Found"
                500 -> "Internal Server Error"
                502 -> "Bad Gateway"
                503 -> "Service Unavailable"
                else -> "Status"
            }
            val head = buildString {
                append("HTTP/1.1 $status $reason\r\n")
                append("Content-Type: application/json; charset=utf-8\r\n")
                append("Content-Length: ${payload.size}\r\n")
                append("Connection: close\r\n")
                append("\r\n")
            }
            val out = socket.getOutputStream()
            out.write(head.toByteArray(Charsets.US_ASCII))
            out.write(payload)
            out.flush()
        }

        private fun readLine(input: BufferedInputStream): String? {
            val text = StringBuilder()
            while (true) {
                val b = input.read()
                if (b < 0) return if (text.isEmpty()) null else text.toString()
                if (b == '\n'.code) break
                if (b != '\r'.code) text.append(b.toChar())
            }
            return text.toString()
        }

        fun close() {
            try {
                serverSocket.close()
            } catch (_: Exception) {
                // ignore
            }
            try {
                thread.join(2_000)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
    }

    @Before
    fun setUp() {
        server = LoopbackHttpServer()
        base = "http://127.0.0.1:${server.port}"
    }

    @After
    fun tearDown() {
        server.close()
    }

    @Test
    fun controlCallStartSendsBearerJsonPostAndParsesNotAlreadyActive() {
        responseBody = """{"ok":true,"state":"attached","alreadyActive":false}"""
        val result = runBlocking { api.controlCallStart(base, token) }

        assertEquals(ApiResult.Ok(HostCallStart("attached", false)), result)
        val req = seen.single()
        assertEquals("POST", req.method)
        assertEquals("/control/call.start", req.rawPath)
        assertEquals("Bearer $token", req.authorization)
        assertTrue(req.contentType!!.startsWith("application/json"))
        assertEquals("{}", req.body)
        assertEquals("application/json", req.accept)
        assertEquals("control.call.start must not leave a reusable pooled socket", "close", req.connection)
        // The token only ever travels in the Authorization header, never in the URL.
        assertFalse(req.rawPath.contains(token))
        assertFalse(req.rawPath.contains("mlg_"))
    }

    @Test
    fun controlCallStartParsesAlreadyActiveAndEveryLiveState() {
        val cases = listOf(
            Triple("attached", true, """{"ok":true,"state":"attached","alreadyActive":true}"""),
            Triple("attached", false, """{"ok":true,"state":"attached","alreadyActive":false}"""),
            Triple("paused", true, """{"ok":true,"state":"paused","alreadyActive":true}"""),
            Triple("connecting", true, """{"ok":true,"state":"connecting","alreadyActive":true}"""),
            Triple("reconnecting", true, """{"ok":true,"state":"reconnecting","alreadyActive":true}"""),
        )
        for ((state, already, wire) in cases) {
            responseBody = wire
            val result = runBlocking { api.controlCallStart(base, token) }
            assertEquals(wire, ApiResult.Ok(HostCallStart(state, already)), result)
        }
        assertEquals(cases.size, seen.size)
    }

    @Test
    fun controlCallStartDefaultsMissingOrNonBooleanAlreadyActiveToFalse() {
        for (wire in listOf(
            """{"ok":true,"state":"attached"}""",
            """{"ok":true,"state":"attached","alreadyActive":"true"}""",
            """{"state":"paused"}""",
            """{"ok":true,"state":"attached","alreadyActive":1}""",
        )) {
            responseBody = wire
            val result = runBlocking { api.controlCallStart(base, token) }
            assertTrue("wire=$wire -> $result", result is ApiResult.Ok)
            assertEquals(HostCallStart(if (wire.contains("paused")) "paused" else "attached", false), (result as ApiResult.Ok).value)
        }
    }

    @Test
    fun controlCallStartMapsErrorEnvelopes() {
        responseStatus = 502
        responseBody = """{"ok":false,"error":{"code":"call-start-failed","message":"缺少 MOSS API Key"}}"""
        assertEquals(
            ApiResult.HttpError(502, "call-start-failed", "缺少 MOSS API Key"),
            runBlocking { api.controlCallStart(base, token) },
        )

        responseStatus = 404
        responseBody = """{"ok":false,"error":{"code":"not-found","message":"未知端点"}}"""
        assertEquals(
            ApiResult.HttpError(404, "not-found", "未知端点"),
            runBlocking { api.controlCallStart(base, token) },
        )

        responseStatus = 503
        responseBody = """{"ok":false,"error":{"code":"service-unavailable","message":"网关正在关闭"}}"""
        assertEquals(
            ApiResult.HttpError(503, "service-unavailable", "网关正在关闭"),
            runBlocking { api.controlCallStart(base, token) },
        )

        // Non-JSON error bodies keep the generic status error.
        responseStatus = 500
        responseBody = "boom"
        val generic = runBlocking { api.controlCallStart(base, token) }
        assertEquals(ApiResult.HttpError(500, "http-500", "HTTP 500"), generic)
    }

    @Test
    fun controlCallStartTreatsMalformedOrRejecting200AsBadResponse() {
        responseStatus = 200
        val malformed = listOf(
            "{}",
            "not-json",
            "",
            """{"state":""}""",
            """{"state":123}""",
            """{"ok":false,"state":"attached"}""",
            """{"ok":false,"error":{"code":"call-start-failed","message":"x"}}""",
            """{"ok":true}""",
        )
        for (wire in malformed) {
            responseBody = wire
            val result = runBlocking { api.controlCallStart(base, token) }
            assertTrue("wire=$wire -> $result", result is ApiResult.HttpError)
            val error = result as ApiResult.HttpError
            assertEquals("wire=$wire", 0, error.status)
            assertEquals("wire=$wire", "bad-response", error.code)
        }
    }

    @Test
    fun controlCallStopDefaultSendsEmptyObjectAndNeverAsksToStopHost() {
        responseBody = """{"ok":true,"stopped":false,"state":"attached"}"""
        val result = runBlocking { api.controlCallStop(base, token) }

        assertEquals(ApiResult.Ok(HostCallStop("attached", false)), result)
        val req = seen.single()
        assertEquals("POST", req.method)
        assertEquals("/control/call.stop", req.rawPath)
        assertEquals("Bearer $token", req.authorization)
        assertTrue(req.contentType!!.startsWith("application/json"))
        assertEquals("{}", req.body)
        assertFalse(JSONObject(req.body).has("stopHost"))

        // Explicit stopHost=false is also sent as a plain {} (no host stop requested).
        val explicitFalse = runBlocking { api.controlCallStop(base, token, stopHost = false) }
        assertEquals(ApiResult.Ok(HostCallStop("attached", false)), explicitFalse)
        assertEquals("{}", seen.last().body)
        assertEquals("/control/call.stop", seen.last().rawPath)
    }

    @Test
    fun controlCallStopExplicitStopHostSendsTrueAndParsesStopped() {
        responseBody = """{"ok":true,"stopped":true,"state":"idle"}"""
        val result = runBlocking { api.controlCallStop(base, token, stopHost = true) }

        assertEquals(ApiResult.Ok(HostCallStop("idle", true)), result)
        val req = seen.single()
        assertEquals("POST", req.method)
        assertEquals("/control/call.stop", req.rawPath)
        assertEquals("Bearer $token", req.authorization)
        assertEquals("control.call.stop must not reuse a stale pooled socket", "close", req.connection)
        val body = JSONObject(req.body)
        assertEquals(setOf("stopHost"), body.keySet())
        assertEquals(true, body.get("stopHost"))
    }

    @Test
    fun m3_callEpochIsParsedFromStartAndStopResponses_andSentAsExpectedEpochOnStop() {
        // call.start response with callEpoch + callId (gateway M-3 shape).
        responseBody = """{"ok":true,"state":"attached","alreadyActive":false,"callEpoch":12,"callId":"call-12"}"""
        val started = runBlocking { api.controlCallStart(base, token) }
        assertEquals(ApiResult.Ok(HostCallStart("attached", false, 12, "call-12")), started)
        // Malformed optional metadata is ignored leniently, never fails the start response.
        responseBody = """{"ok":true,"state":"attached","alreadyActive":false,"callEpoch":"x","callId":""}"""
        assertEquals(
            ApiResult.Ok(HostCallStart("attached", false, null, null)),
            runBlocking { api.controlCallStart(base, token) },
        )
        // Legacy response without metadata: fields stay null (stop omits expectedEpoch).
        responseBody = """{"ok":true,"state":"attached","alreadyActive":false}"""
        assertEquals(
            ApiResult.Ok(HostCallStart("attached", false)),
            runBlocking { api.controlCallStart(base, token) },
        )

        // call.stop with expectedEpoch: request body carries it as an integer.
        responseBody = """{"ok":true,"stopped":true,"state":"idle","callEpoch":13}"""
        val stopped = runBlocking { api.controlCallStop(base, token, stopHost = true, expectedEpoch = 12) }
        assertEquals(ApiResult.Ok(HostCallStop("idle", true, null, 13)), stopped)
        val body = JSONObject(seen.last().body)
        assertEquals(setOf("stopHost", "expectedEpoch"), body.keySet())
        assertEquals(true, body.get("stopHost"))
        assertEquals(12, body.get("expectedEpoch"))

        // epoch-mismatch: stopped=false, reason echoed, not treated as an HTTP error.
        responseBody = """{"ok":true,"stopped":false,"reason":"epoch-mismatch","state":"attached","callEpoch":13}"""
        val mismatch = runBlocking { api.controlCallStop(base, token, stopHost = true, expectedEpoch = 12) }
        assertEquals(ApiResult.Ok(HostCallStop("attached", false, "epoch-mismatch", 13)), mismatch)

        // Without expectedEpoch the body keeps the historical {"stopHost":true} shape.
        responseBody = """{"ok":true,"stopped":true,"state":"idle"}"""
        runBlocking { api.controlCallStop(base, token, stopHost = true) }
        val legacyBody = JSONObject(seen.last().body)
        assertEquals(setOf("stopHost"), legacyBody.keySet())
        // expectedEpoch is never sent with stopHost=false (no-op query).
        responseBody = """{"ok":true,"stopped":false,"state":"attached"}"""
        runBlocking { api.controlCallStop(base, token, stopHost = false, expectedEpoch = 12) }
        assertEquals("{}", seen.last().body)
    }

    @Test
    fun controlCallStopMapsErrorsAndMalformedResponses() {
        responseStatus = 502
        responseBody = """{"ok":false,"error":{"code":"call-stop-failed","message":"Host 无法结束通话"}}"""
        assertEquals(
            ApiResult.HttpError(502, "call-stop-failed", "Host 无法结束通话"),
            runBlocking { api.controlCallStop(base, token, stopHost = true) },
        )

        responseStatus = 501
        responseBody = """{"ok":false,"error":{"code":"not-implemented","message":"Host 未实现"}}"""
        assertEquals(
            ApiResult.HttpError(501, "not-implemented", "Host 未实现"),
            runBlocking { api.controlCallStop(base, token, stopHost = true) },
        )

        responseStatus = 200
        for (wire in listOf("{}", "not-json", "", """{"state":""}""", """{"state":42}""")) {
            responseBody = wire
            val result = runBlocking { api.controlCallStop(base, token, stopHost = true) }
            assertTrue("wire=$wire -> $result", result is ApiResult.HttpError)
            val error = result as ApiResult.HttpError
            assertEquals(0, error.status)
            assertEquals("bad-response", error.code)
        }

        // Missing "stopped" defaults to false (nothing was stopped).
        responseBody = """{"ok":true,"state":"attached"}"""
        assertEquals(
            ApiResult.Ok(HostCallStop("attached", false)),
            runBlocking { api.controlCallStop(base, token) },
        )
    }

    @Test
    fun unreachableHostIsReportedAsNetworkErrorWithoutThrowing() {
        val unusedPort = ServerSocket(0).use { it.localPort }
        val result = runBlocking { api.controlCallStart("http://127.0.0.1:$unusedPort", token) }
        assertTrue(result is ApiResult.NetworkError)
        assertTrue((result as ApiResult.NetworkError).detail.contains("无法连接 Host"))
    }

    @Test
    fun controlCallStopTimeoutIsAPathAwareNetworkErrorBoundedByCallTimeout() {
        // Explicit-hangup requests must not hang on an unresponsive Host.
        assertTrue(MossApi.CALL_STOP_TIMEOUT_MS in 2_000L..3_000L)
        responseDelayMs = 1_500L
        responseBody = """{"ok":true,"stopped":true,"state":"idle"}"""
        val fastTimeoutApi = MossApi(stopCallTimeoutMs = 250L)

        val startedAt = System.nanoTime()
        val result = runBlocking { fastTimeoutApi.controlCallStop(base, token, stopHost = true) }
        val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L

        assertTrue("hung call.stop must surface as NetworkError, got $result", result is ApiResult.NetworkError)
        assertTrue("timeout should abort the call far before the 1.5s response (took ${elapsedMs}ms)", elapsedMs < 1_300L)
        // The explicit stopHost:true request was really sent before timing out.
        val req = seen.single()
        assertEquals("POST", req.method)
        assertEquals("/control/call.stop", req.rawPath)
        assertEquals("Bearer $token", req.authorization)
        assertEquals(true, JSONObject(req.body).get("stopHost"))
    }
}
