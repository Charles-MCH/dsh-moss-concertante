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
 * Wire-level JVM tests for `POST /pairing/redeem` in [MossApi] against a real loopback
 * HTTP server (no Android framework classes, no MockWebServer dependency).
 */
class MossApiRedeemTest {

    private data class Seen(
        val method: String,
        val rawPath: String,
        val authorization: String?,
        val contentType: String?,
        val accept: String?,
        val body: String,
    )

    private lateinit var server: LoopbackHttpServer
    private val seen = CopyOnWriteArrayList<Seen>()

    @Volatile
    private var responseStatus = 200

    @Volatile
    private var responseBody = "{}"

    private val pairingToken = "mlg_" + "P".repeat(43)
    private val deviceToken = "mlg_" + "D".repeat(43)
    private val api = MossApi()
    private lateinit var base: String

    /** Minimal HTTP/1.1 loopback server built only from `java.net`. */
    private inner class LoopbackHttpServer {
        private val serverSocket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val thread = Thread({ acceptLoop() }, "moss-redeem-test-http").apply {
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
                    body = body,
                ),
            )
            val status = responseStatus
            val payload = responseBody.toByteArray(Charsets.UTF_8)
            val reason = when (status) {
                200 -> "OK"
                400 -> "Bad Request"
                401 -> "Unauthorized"
                405 -> "Method Not Allowed"
                410 -> "Gone"
                429 -> "Too Many Requests"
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

    private fun successBody(token: String = deviceToken): String =
        """{"ok":true,"token":"$token","record":{"id":"dev-1","label":"我的手机","kind":"device","createdAt":1780000000000},"expiresAt":null}"""

    @Test
    fun redeemSendsBearerPairingTokenJsonPostAndParsesDeviceTokenAndRecord() {
        responseBody = successBody()
        val result = runBlocking { api.redeemPairing(base, pairingToken) }

        assertEquals(
            ApiResult.Ok(
                RedeemedPairing(
                    token = deviceToken,
                    record = RedeemedTokenRecord(id = "dev-1", label = "我的手机", kind = "device", createdAt = 1780000000000L),
                    expiresAt = null,
                ),
            ),
            result,
        )
        val req = seen.single()
        assertEquals("POST", req.method)
        assertEquals("/pairing/redeem", req.rawPath)
        // The pairing token (never the device token) authorizes the exchange.
        assertEquals("Bearer $pairingToken", req.authorization)
        assertTrue(req.contentType!!.startsWith("application/json"))
        assertEquals("application/json", req.accept)
        assertEquals("{}", req.body)
        assertFalse(req.rawPath.contains(pairingToken))
        assertFalse(req.body.contains(pairingToken))
        assertFalse(req.body.contains(deviceToken))
        assertFalse(req.rawPath.contains("mlg_"))
    }

    @Test
    fun redeemWithLabelSendsLabelObjectAndTrimsNothing() {
        responseBody = successBody()
        val result = runBlocking { api.redeemPairing(base, pairingToken, "我的手机") }
        assertTrue(result is ApiResult.Ok)
        val body = JSONObject(seen.single().body)
        assertEquals(setOf("label"), body.keySet())
        assertEquals("我的手机", body.getString("label"))

        // Blank labels are omitted ({}), matching the Host's optional-label contract.
        runBlocking { api.redeemPairing(base, pairingToken, "   ") }
        assertEquals("{}", seen.last().body)
        runBlocking { api.redeemPairing(base, pairingToken, null) }
        assertEquals("{}", seen.last().body)
    }

    @Test
    fun redeemParsesLenientSuccessVariants() {
        // Older/minimal Host that omits optional kind/createdAt/expiresAt: kind defaults to device.
        responseBody = """{"ok":true,"token":"$deviceToken","record":{"id":"dev-2","label":"phone"}}"""
        val minimal = runBlocking { api.redeemPairing(base, pairingToken) }
        assertEquals(
            ApiResult.Ok(RedeemedPairing(deviceToken, RedeemedTokenRecord("dev-2", "phone", "device", null), null)),
            minimal,
        )
        // Record label may be empty; expiresAt is null for device tokens.
        responseBody = """{"ok":true,"token":"$deviceToken","record":{"id":"dev-3","label":"","kind":"device","createdAt":5},"expiresAt":null}"""
        val emptyLabel = runBlocking { api.redeemPairing(base, pairingToken) }
        assertEquals(
            ApiResult.Ok(RedeemedPairing(deviceToken, RedeemedTokenRecord("dev-3", "", "device", 5L), null)),
            emptyLabel,
        )
    }

    @Test
    fun redeemMapsCanonicalHttpErrors401And410And400() {
        val cases = listOf(
            Triple(401, "invalid-token", "配对令牌无效或已过期"),
            Triple(410, "already-consumed", "该配对令牌已兑换"),
            Triple(400, "bad-request", "label 非法"),
        )
        for ((status, code, message) in cases) {
            responseStatus = status
            responseBody = """{"ok":false,"error":{"code":"$code","message":"$message"}}"""
            val result = runBlocking { api.redeemPairing(base, pairingToken, "phone") }
            assertEquals("HTTP $status", ApiResult.HttpError(status, code, message), result)
        }
    }

    @Test
    fun redeemFillsCanonicalCodesWhenOnlyStatusIsSentAndKeepsOtherHostCodes() {
        // Plain-status error body (no JSON envelope): canonical redeem codes are filled in.
        responseStatus = 401
        responseBody = "unauthorized"
        assertEquals(ApiResult.HttpError(401, "invalid-token", "HTTP 401"), runBlocking { api.redeemPairing(base, pairingToken) })
        responseStatus = 410
        responseBody = ""
        assertEquals(ApiResult.HttpError(410, "already-consumed", "HTTP 410"), runBlocking { api.redeemPairing(base, pairingToken) })
        responseStatus = 400
        responseBody = "bad request"
        assertEquals(ApiResult.HttpError(400, "bad-request", "HTTP 400"), runBlocking { api.redeemPairing(base, pairingToken) })

        // Rate limiting / shutdown keep the Host's own error code and message.
        responseStatus = 429
        responseBody = """{"ok":false,"error":{"code":"too-many-requests","message":"稍后再试"}}"""
        assertEquals(
            ApiResult.HttpError(429, "too-many-requests", "稍后再试"),
            runBlocking { api.redeemPairing(base, pairingToken) },
        )
        responseStatus = 503
        responseBody = """{"ok":false,"error":{"code":"service-unavailable","message":"网关正在关闭"}}"""
        assertEquals(
            ApiResult.HttpError(503, "service-unavailable", "网关正在关闭"),
            runBlocking { api.redeemPairing(base, pairingToken) },
        )
    }

    @Test
    fun redeemTreatsMalformedOrRejecting200AsBadResponse() {
        responseStatus = 200
        val record = """{"id":"dev-1","label":"phone","kind":"device","createdAt":1}"""
        val malformed = listOf(
            "{}",
            "not-json",
            "",
            """{"ok":false,"token":"$deviceToken","record":$record}""",
            """{"token":"$deviceToken","record":$record}""",
            """{"ok":true,"record":$record}""",
            """{"ok":true,"token":"","record":$record}""",
            """{"ok":true,"token":42,"record":$record}""",
            """{"ok":true,"token":"mlg_bad token","record":$record}""",
            """{"ok":true,"token":"$deviceToken"}""",
            """{"ok":true,"token":"$deviceToken","record":"nope"}""",
            """{"ok":true,"token":"$deviceToken","record":{"label":"phone","kind":"device"}}""",
            """{"ok":true,"token":"$deviceToken","record":{"id":"","label":"phone","kind":"device"}}""",
            """{"ok":true,"token":"$deviceToken","record":{"id":"dev-1","label":"phone","kind":"pairing"}}""",
        )
        for (wire in malformed) {
            responseBody = wire
            val result = runBlocking { api.redeemPairing(base, pairingToken) }
            assertTrue("wire=$wire -> $result", result is ApiResult.HttpError)
            val error = result as ApiResult.HttpError
            assertEquals("wire=$wire", 0, error.status)
            assertEquals("wire=$wire", "bad-response", error.code)
        }
    }

    @Test
    fun unreachableHostIsReportedAsNetworkErrorWithoutThrowing() {
        val unusedPort = ServerSocket(0).use { it.localPort }
        val result = runBlocking { api.redeemPairing("http://127.0.0.1:$unusedPort", pairingToken) }
        assertTrue(result is ApiResult.NetworkError)
        assertTrue((result as ApiResult.NetworkError).detail.contains("无法连接 Host"))
        assertFalse(result.detail.contains(pairingToken))
    }
}
