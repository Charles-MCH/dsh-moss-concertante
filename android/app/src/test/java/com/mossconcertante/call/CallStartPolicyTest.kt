package com.mossconcertante.call

import com.mossconcertante.net.ApiResult
import com.mossconcertante.net.HostCallStart
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CallStartPolicyTest {

    private fun ok(state: String, already: Boolean = false): ApiResult<HostCallStart> =
        ApiResult.Ok(HostCallStart(state, already))

    private fun http(status: Int, code: String = "x", message: String = "m"): ApiResult<HostCallStart> =
        ApiResult.HttpError(status, code, message)

    private fun net(detail: String = "timeout"): ApiResult<HostCallStart> = ApiResult.NetworkError(detail)

    @Test
    fun liveHostStatesAreReady() {
        for (state in listOf("attached", "paused", "connecting", "reconnecting")) {
            val d = CallStartPolicy.classify(ok(state, already = state == "attached"), attempt = 1)
            assertTrue(state, d is CallStartDecision.Ready)
            val ready = d as CallStartDecision.Ready
            assertEquals(state, ready.host.state)
            assertEquals(state == "attached", ready.host.alreadyActive)
            assertTrue(CallStartPolicy.isLiveHostState(state))
        }
    }

    @Test
    fun nonLiveOrUnknownHostStatesAreFatal() {
        for (state in listOf("idle", "error", "offline")) {
            val d = CallStartPolicy.classify(ok(state), attempt = 1)
            assertTrue(state, d is CallStartDecision.Fatal)
            val f = d as CallStartDecision.Fatal
            assertTrue(f.message.contains(state))
            assertFalse(f.tokenInvalid)
            assertFalse(f.forbidden)
            assertFalse(CallStartPolicy.isLiveHostState(state))
        }
        for (state in listOf("", "weird-future-state")) {
            val d = CallStartPolicy.classify(ok(state), attempt = 1)
            assertTrue("state='$state'", d is CallStartDecision.Fatal)
            assertFalse(CallStartPolicy.isLiveHostState(state))
        }
        val empty = CallStartPolicy.classify(ok(""), attempt = 1) as CallStartDecision.Fatal
        assertTrue(empty.message.contains("unknown"))
    }

    @Test
    fun authErrorsAreFatalAndFlagged() {
        val unauth = CallStartPolicy.classify(http(401, "unauthorized", "bad token"), 1) as CallStartDecision.Fatal
        assertTrue(unauth.tokenInvalid)
        assertFalse(unauth.forbidden)
        assertTrue(unauth.message.contains("401"))
        assertFalse(unauth.message.contains("bad token"))

        val forbiddenSource = CallStartPolicy.classify(http(403, "forbidden-source", "no"), 1) as CallStartDecision.Fatal
        assertTrue(forbiddenSource.forbidden)
        assertFalse(forbiddenSource.tokenInvalid)
        assertTrue(forbiddenSource.message.contains("forbidden-source"))

        val forbiddenOrigin = CallStartPolicy.classify(http(403, "forbidden-origin", "no"), 1) as CallStartDecision.Fatal
        assertTrue(forbiddenOrigin.forbidden)
        assertTrue(forbiddenOrigin.message.contains("forbidden-origin"))
    }

    @Test
    fun oldGatewayWithoutCallStartEndpointTellsUserToUpgrade() {
        for (status in listOf(404, 405, 501)) {
            val d = CallStartPolicy.classify(http(status, "not-found", "unknown"), 1)
            assertTrue("status=$status", d is CallStartDecision.Fatal)
            val f = d as CallStartDecision.Fatal
            assertTrue("status=$status -> ${f.message}", f.message.contains("升级"))
            assertTrue(f.message.contains("/control/call.start"))
            assertTrue(f.message.contains(status.toString()))
            assertFalse(f.tokenInvalid)
            assertFalse(f.forbidden)
        }
    }

    @Test
    fun hostRejectedStartIsFatalWithServerReasonAndNotRetried() {
        val d = CallStartPolicy.classify(http(502, "call-start-failed", "缺少 MOSS API Key"), 1) as CallStartDecision.Fatal
        assertTrue(d.message.contains("缺少 MOSS API Key"))
        assertTrue(d.message.startsWith("Host 无法开始通话"))
        // Even on the last attempt number 502 is still not retryable.
        assertTrue(CallStartPolicy.classify(http(502, "call-start-failed", "x"), 3) is CallStartDecision.Fatal)
        assertTrue(CallStartPolicy.classify(http(502, "bad-gateway", "x"), 1) is CallStartDecision.Fatal)
    }

    @Test
    fun badRequestAndOtherClientErrorsAreFatal() {
        for (status in listOf(400, 409, 410, 413, 415, 422)) {
            val d = CallStartPolicy.classify(http(status, "bad", "msg-$status"), 1)
            assertTrue("status=$status", d is CallStartDecision.Fatal)
            val f = d as CallStartDecision.Fatal
            assertTrue(f.message.contains(status.toString()))
            assertTrue(f.message.contains("msg-$status"))
            assertFalse(f.tokenInvalid)
            assertFalse(f.forbidden)
        }
    }

    @Test
    fun transientErrorsRetryWithBoundedBackoffThenFail() {
        val transient = listOf(
            net("boom"),
            http(429, "too-many-requests", "slow"),
            http(500, "internal", "oops"),
            http(503, "service-unavailable", "closing"),
            http(504, "timeout", "t"),
        )
        for (result in transient) {
            val r1 = CallStartPolicy.classify(result, 1)
            assertTrue("$result attempt 1", r1 is CallStartDecision.Retry)
            assertEquals(600L, (r1 as CallStartDecision.Retry).delayMs)
            val r2 = CallStartPolicy.classify(result, 2)
            assertTrue("$result attempt 2", r2 is CallStartDecision.Retry)
            assertEquals(1200L, (r2 as CallStartDecision.Retry).delayMs)
            val r3 = CallStartPolicy.classify(result, 3)
            assertTrue("$result attempt 3", r3 is CallStartDecision.Fatal)
            assertFalse((r3 as CallStartDecision.Fatal).tokenInvalid)
        }
        val netFinal = CallStartPolicy.classify(net("无法连接 Host：timeout"), CallStartPolicy.MAX_ATTEMPTS) as CallStartDecision.Fatal
        assertTrue(netFinal.message.contains("timeout"))
        assertTrue(netFinal.message.contains("Tailscale"))
    }

    @Test
    fun retryDelaysAreStableAndCapped() {
        assertEquals(600L, CallStartPolicy.retryDelayMs(1))
        assertEquals(1200L, CallStartPolicy.retryDelayMs(2))
        assertEquals(1200L, CallStartPolicy.retryDelayMs(3))
        assertEquals(600L, CallStartPolicy.retryDelayMs(0))
        assertEquals(3, CallStartPolicy.MAX_ATTEMPTS)
    }

    @Test
    fun customMaxAttemptsRespected() {
        assertTrue(CallStartPolicy.classify(net("x"), attempt = 1, maxAttempts = 1) is CallStartDecision.Fatal)
        assertTrue(CallStartPolicy.classify(http(503, "service-unavailable", "x"), attempt = 1, maxAttempts = 2) is CallStartDecision.Retry)
        assertTrue(CallStartPolicy.classify(http(503, "service-unavailable", "x"), attempt = 2, maxAttempts = 2) is CallStartDecision.Fatal)
    }
}
