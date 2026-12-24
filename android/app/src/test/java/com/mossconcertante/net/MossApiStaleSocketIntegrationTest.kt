package com.mossconcertante.net

import kotlinx.coroutines.runBlocking
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.io.Closeable
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * L-3: real-socket JVM integration tests for the explicit-hangup path.
 *
 * Unlike [MossApiControlRetryTest] (which scripts failures inside an application
 * interceptor), these tests run a real loopback HTTP/1.1 server over raw sockets and the
 * real OkHttp connection pool. They reproduce the Node-side behavior that caused the
 * phone hang-up to be lost: the first response keeps the connection alive and the server
 * then actively closes the idle socket (Node's 5 s keepAliveTimeout). `controlCallStop`
 * must still succeed, without reusing the server-closed socket.
 */
class MossApiStaleSocketIntegrationTest {
    private val token = "mlg_test_token_0123456789ABCDEFGHIJKLMNOP"

    private data class SeenRequest(
        val connectionId: Int,
        val method: String,
        val path: String,
        val connection: String?,
        val authorization: String?,
        val body: String,
    )

    /**
     * Minimal scripted HTTP/1.1 server built only from `java.net` (available on the
     * Android unit-test bootclasspath). One daemon thread per accepted connection so a
     * keep-alive socket can be held open independently of the next connection.
     */
    private class ScriptedServer(
        private val handler: (connectionId: Int, socket: Socket, request: SeenRequest) -> Unit,
    ) : Closeable {
        private val serverSocket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val port: Int get() = serverSocket.localPort
        val base: String get() = "http://127.0.0.1:$port"
        val accepted = AtomicInteger(0)
        val requests = CopyOnWriteArrayList<SeenRequest>()

        @Volatile
        private var closed = false
        private val connectionThreads = CopyOnWriteArrayList<Thread>()

        private val acceptThread = Thread({
            while (!closed) {
                val socket = try {
                    serverSocket.accept()
                } catch (_: Exception) {
                    break
                }
                val connectionId = accepted.incrementAndGet()
                val thread = Thread({
                    try {
                        socket.soTimeout = 5_000
                        val request = readRequest(connectionId, socket)
                        if (request != null) {
                            requests.add(request)
                            try {
                                handler(connectionId, socket, request)
                            } catch (_: Exception) {
                                // Aborted connections are part of the scenario.
                            }
                        }
                    } catch (_: Exception) {
                        // Aborted connections are part of the scenario.
                    } finally {
                        try {
                            socket.close()
                        } catch (_: Exception) {
                            // ignore
                        }
                    }
                }, "moss-api-real-socket-$connectionId")
                thread.isDaemon = true
                connectionThreads.add(thread)
                thread.start()
            }
        }, "moss-api-real-socket-accept").apply {
            isDaemon = true
            start()
        }

        private fun readRequest(connectionId: Int, socket: Socket): SeenRequest? {
            val input = BufferedInputStream(socket.getInputStream())
            val requestLine = readLine(input) ?: return null
            val parts = requestLine.split(" ")
            if (parts.size < 2) return null
            val headers = HashMap<String, String>()
            while (true) {
                val line = readLine(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
            }
            val length = headers["content-length"]?.toIntOrNull() ?: 0
            val bytes = ByteArray(length)
            var read = 0
            while (read < length) {
                val n = input.read(bytes, read, length - read)
                if (n < 0) break
                read += n
            }
            return SeenRequest(
                connectionId = connectionId,
                method = parts[0],
                path = parts[1],
                connection = headers["connection"],
                authorization = headers["authorization"],
                body = String(bytes, 0, read, Charsets.UTF_8),
            )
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

        override fun close() {
            closed = true
            try {
                serverSocket.close()
            } catch (_: Exception) {
                // ignore
            }
            try {
                acceptThread.join(2_000)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            for (thread in connectionThreads) {
                try {
                    thread.join(1_000)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            }
        }
    }

    private fun writeResponse(socket: Socket, body: String, keepAlive: Boolean) {
        val payload = body.toByteArray(Charsets.UTF_8)
        val head = buildString {
            append("HTTP/1.1 200 OK\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ${payload.size}\r\n")
            append("Connection: ${if (keepAlive) "keep-alive" else "close"}\r\n")
            append("\r\n")
        }
        val out = socket.getOutputStream()
        out.write(head.toByteArray(Charsets.US_ASCII))
        out.write(payload)
        out.flush()
    }

    /** Close the server side abortively (RST), like a dead/stale socket would surface. */
    private fun resetAndClose(socket: Socket) {
        try {
            socket.setSoLinger(true, 0)
        } catch (_: Exception) {
            // ignore
        }
        try {
            socket.close()
        } catch (_: Exception) {
            // ignore
        }
    }

    @Test
    fun explicitStopSucceedsAfterFirstKeepAliveResponseIsClosedByServer() {
        val firstClosed = CountDownLatch(1)
        val server = ScriptedServer { connectionId, socket, _ ->
            if (connectionId == 1) {
                writeResponse(
                    socket,
                    """{"ok":true,"state":"attached","alreadyActive":false}""",
                    keepAlive = true,
                )
                // Node-like keep-alive: hold the idle socket briefly, then actively close it.
                Thread.sleep(200L)
                resetAndClose(socket)
                firstClosed.countDown()
            } else {
                writeResponse(socket, """{"ok":true,"stopped":true,"state":"idle"}""", keepAlive = false)
            }
        }
        try {
            val api = MossApi()
            val started = runBlocking { api.controlCallStart(server.base, token) }
            assertTrue("warm-up call.start must succeed: $started", started is ApiResult.Ok)
            assertTrue(
                "the server must have actively closed the idle keep-alive socket",
                firstClosed.await(2, TimeUnit.SECONDS),
            )
            Thread.sleep(50L)

            val stopped = runBlocking { api.controlCallStop(server.base, token, stopHost = true, expectedEpoch = 7) }

            assertEquals(ApiResult.Ok(HostCallStop("idle", true)), stopped)
            assertEquals("the hang-up must reach the server on a fresh connection", 2, server.accepted.get())
            assertEquals(listOf("/control/call.start", "/control/call.stop"), server.requests.map { it.path })
            val stopRequest = server.requests.single { it.path == "/control/call.stop" }
            assertEquals("POST", stopRequest.method)
            assertEquals("Bearer $token", stopRequest.authorization)
            assertEquals("close", stopRequest.connection)
            assertTrue("the explicit stopHost body must be sent", stopRequest.body.contains("\"stopHost\":true"))
        } finally {
            server.close()
        }
    }

    @Test
    fun explicitStopRetriesOnceAfterRealSocketResetAndSucceedsOnFreshConnection() {
        val server = ScriptedServer { connectionId, socket, _ ->
            if (connectionId == 1) {
                // First attempt dies on a real socket after the request was sent and
                // before any response arrived.
                resetAndClose(socket)
            } else {
                writeResponse(socket, """{"ok":true,"stopped":true,"state":"idle"}""", keepAlive = false)
            }
        }
        try {
            val api = MossApi()
            val startedAt = System.nanoTime()
            val stopped = runBlocking { api.controlCallStop(server.base, token, stopHost = true, expectedEpoch = 4) }
            val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L

            assertEquals(ApiResult.Ok(HostCallStop("idle", true)), stopped)
            assertEquals("attempt 1 hit a real socket reset; the retry opened a fresh connection", 2, server.accepted.get())
            assertEquals(2, server.requests.size)
            assertTrue(server.requests.all { it.path == "/control/call.stop" })
            assertTrue(server.requests.all { it.method == "POST" && it.authorization == "Bearer $token" })
            assertTrue(
                server.requests.all { it.body.contains("\"stopHost\":true") && it.body.contains("\"expectedEpoch\":4") },
            )
            assertTrue("an immediate real-socket failure must retry quickly (took ${elapsedMs}ms)", elapsedMs < 2_000L)
        } finally {
            server.close()
        }
    }

    @Test
    fun retryAttemptIsCappedByTheRemainingPartOfOneTotalDeadline() {
        val attempts = AtomicInteger(0)
        val client = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .addInterceptor(Interceptor { chain ->
                if (attempts.incrementAndGet() == 1) {
                    // Consume 200 ms of the total budget, then fail like a stale socket.
                    Thread.sleep(200L)
                    throw SocketException("stale pooled socket")
                }
                chain.proceed(chain.request())
            })
            .build()
        val server = ScriptedServer { _, socket, _ ->
            // Longer than the remaining budget (~1.3 s) but shorter than a fresh full
            // 1.5 s callTimeout: only a retry that reuses the remaining budget times out.
            Thread.sleep(1_380L)
            writeResponse(socket, """{"ok":true,"stopped":true,"state":"idle"}""", keepAlive = false)
        }
        try {
            val api = MossApi(client, stopCallTimeoutMs = 1_500L)
            val startedAt = System.nanoTime()
            val result = runBlocking { api.controlCallStop(server.base, token, stopHost = true, expectedEpoch = 9) }
            val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L

            assertTrue("the retry must time out on the remaining budget, got $result", result is ApiResult.NetworkError)
            assertEquals("first attempt failed fast, second attempt was made", 2, attempts.get())
            assertEquals(1, server.accepted.get())
            assertEquals(1, server.requests.size)
            assertTrue("total wall clock must stay within the single 1500 ms budget (took ${elapsedMs}ms)", elapsedMs < 1_900L)
        } finally {
            server.close()
        }
    }
}
