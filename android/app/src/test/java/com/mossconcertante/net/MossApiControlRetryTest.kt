package com.mossconcertante.net

import kotlinx.coroutines.runBlocking
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.SocketException
import java.net.SocketTimeoutException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

/**
 * JVM regression tests for the explicit-hangup HTTP retry boundary. They drive the
 * real [MossApi.controlCallStop] with an OkHttp application interceptor that scripts
 * the connection outcomes, so no Android framework or network server is needed.
 *
 * Why the retry exists: the Host's Node HTTP server closes idle keep-alive
 * connections after its default 5 s timeout, while OkHttp pools them for minutes and
 * is built here with `retryOnConnectionFailure(false)`. The next single-shot
 * `POST /control/call.stop` then fails locally with a SocketException before it ever
 * reaches the Host (phone hang-up did not end the shared call / PC stayed "in call").
 * One immediate retry uses the fresh connection OkHttp opened after evicting the dead
 * one; timeouts and HTTP error responses must never be retried.
 */
class MossApiControlRetryTest {
    private val base = "http://127.0.0.1:1"
    private val token = "mlg_test_token_0123456789ABCDEFGHIJKLMNOP"
    private val json = "application/json; charset=utf-8".toMediaType()
    private val stoppedBody = """{"ok":true,"stopped":true,"state":"idle"}"""

    private fun response(
        request: Request,
        code: Int = 200,
        body: String = stoppedBody,
    ): Response = Response.Builder()
        .request(request)
        .protocol(Protocol.HTTP_1_1)
        .code(code)
        .message(if (code == 200) "OK" else "Error")
        .body(body.toResponseBody(json))
        .build()

    private class Scripted(private val onCall: (Request) -> Response) : Interceptor {
        val requests = CopyOnWriteArrayList<Request>()
        override fun intercept(chain: Interceptor.Chain): Response {
            val request = chain.request()
            requests.add(request)
            return onCall(request)
        }
    }

    private fun apiWith(interceptor: Interceptor, stopCallTimeoutMs: Long = 2500L): MossApi {
        val client = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            // Same failure policy as MossApi.defaultHttpClient(): a stale pooled socket
            // surfaces to the caller instead of being silently retried by OkHttp.
            .retryOnConnectionFailure(false)
            .addInterceptor(interceptor)
            .build()
        return MossApi(client, stopCallTimeoutMs)
    }

    @Test
    fun explicitStopRetriesOnceAfterImmediateStaleSocketFailureThenSucceeds() {
        var calls = 0
        val scripted = Scripted { request ->
            calls += 1
            if (calls == 1) throw SocketException("Connection reset: stale keep-alive")
            response(request)
        }
        val result = runBlocking { apiWith(scripted).controlCallStop(base, token, stopHost = true, expectedEpoch = 7) }

        assertEquals(ApiResult.Ok(HostCallStop("idle", true)), result)
        assertEquals("one immediate connection failure is retried exactly once", 2, scripted.requests.size)
        assertEquals(2, scripted.requests.count { it.url.encodedPath == "/control/call.stop" })
        assertEquals("close", scripted.requests.first().header("Connection"))
        assertTrue(scripted.requests.all { it.header("Authorization") == "Bearer $token" })
        assertTrue(scripted.requests.all { it.method == "POST" })
    }

    @Test
    fun explicitStopDoesNotRetryTimeouts() {
        val scripted = Scripted { throw SocketTimeoutException("timeout") }
        val result = runBlocking { apiWith(scripted).controlCallStop(base, token, stopHost = true, expectedEpoch = 7) }

        assertTrue("timeout must surface as NetworkError: $result", result is ApiResult.NetworkError)
        assertEquals("timeouts are never retried", 1, scripted.requests.size)
    }

    @Test
    fun explicitStopDoesNotRetryHttpErrorResponses() {
        val scripted = Scripted { request ->
            response(request, 502, """{"ok":false,"error":{"code":"call-stop-failed","message":"Host 无法结束通话"}}""")
        }
        val result = runBlocking { apiWith(scripted).controlCallStop(base, token, stopHost = true, expectedEpoch = 7) }

        assertEquals(ApiResult.HttpError(502, "call-stop-failed", "Host 无法结束通话"), result)
        assertEquals("HTTP error responses are never retried", 1, scripted.requests.size)
    }

    @Test
    fun noopStopQueryNeverRetriesConnectionFailures() {
        val scripted = Scripted { throw SocketException("stale keep-alive") }
        val result = runBlocking { apiWith(scripted).controlCallStop(base, token, stopHost = false, expectedEpoch = 7) }

        assertTrue(result is ApiResult.NetworkError)
        assertEquals("only the explicit user hang-up (stopHost:true) retries", 1, scripted.requests.size)
    }

    @Test
    fun explicitStopStopsAfterOneRetryWhenTheSecondAttemptAlsoFails() {
        val scripted = Scripted { throw SocketException("still down") }
        val result = runBlocking { apiWith(scripted).controlCallStop(base, token, stopHost = true, expectedEpoch = 7) }

        assertTrue(result is ApiResult.NetworkError)
        assertEquals("at most one retry (two attempts total)", 2, scripted.requests.size)
        assertEquals("close", scripted.requests.first().header("Connection"))
    }

    @Test
    fun explicitStopDoesNotRetryAConnectionFailureThatArrivesAfterTheFastRetryWindow() {
        // M-2: the old code retried any plain IOException and gave the retry a brand-new
        // full 2.5 s callTimeout (total wall clock up to ~5 s). Only an immediate failure
        // (stale socket fails in ~1 ms) may be retried; a slow failure is final.
        val scripted = Scripted {
            Thread.sleep(450L)
            throw SocketException("late connection reset")
        }
        val startedAt = System.nanoTime()
        val result = runBlocking { apiWith(scripted).controlCallStop(base, token, stopHost = true, expectedEpoch = 7) }
        val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L

        assertTrue("a slow connection failure must surface as NetworkError: $result", result is ApiResult.NetworkError)
        assertEquals("a failure after the fast-retry window is never retried", 1, scripted.requests.size)
        assertTrue("retry window must stay well under the 2.5 s total budget", MossApi.CALL_STOP_FAST_RETRY_MS in 50L..300L)
        assertTrue("slow failure must not be stretched by a retry (took ${elapsedMs}ms)", elapsedMs < 1_200L)
    }

    @Test
    fun callStartStaysSingleShotHereBecauseTheStartCoordinatorOwnsItsRetries() {
        val scripted = Scripted { throw SocketException("stale keep-alive") }
        val result = runBlocking { apiWith(scripted).controlCallStart(base, token) }

        assertTrue(result is ApiResult.NetworkError)
        assertEquals("controlCallStart itself does not retry (CallStartCoordinator retries)", 1, scripted.requests.size)
        assertEquals("close", scripted.requests.first().header("Connection"))
    }

    @Test
    fun controlInterruptAdvertisesConnectionClose() {
        val scripted = Scripted { request -> response(request, body = """{"ok":true}""") }
        val result = runBlocking { apiWith(scripted).controlInterrupt(base, token) }

        assertEquals(ApiResult.Ok(Unit), result)
        assertEquals(1, scripted.requests.size)
        assertEquals("/control/interrupt", scripted.requests.first().url.encodedPath)
        assertEquals("close", scripted.requests.first().header("Connection"))
    }
}
