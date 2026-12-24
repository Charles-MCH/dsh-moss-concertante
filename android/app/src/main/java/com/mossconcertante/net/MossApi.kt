package com.mossconcertante.net

import com.mossconcertante.protocol.InteractionRequest
import com.mossconcertante.protocol.ServerFrames
import com.mossconcertante.protocol.TokenRules
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.ConnectionPool
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.TimeUnit

sealed interface ApiResult<out T> {
    data class Ok<T>(val value: T) : ApiResult<T>
    data class HttpError(val status: Int, val code: String, val message: String) : ApiResult<Nothing>
    data class NetworkError(val detail: String) : ApiResult<Nothing>
}

/**
 * Success payload of `POST /control/call.start`:
 * `200 {"ok":true,"state":CallState,"alreadyActive":boolean}`.
 *
 * [alreadyActive] is true when the Host was already connecting/attached/paused/reconnecting
 * and the phone merely joined that same single MOSS session (it never opens a second one).
 */
data class HostCallStart(
    val state: String,
    val alreadyActive: Boolean,
    /** Monotonic call generation (M-3) when the gateway/Host provides it. */
    val callEpoch: Int? = null,
    /** Host call id when provided. */
    val callId: String? = null,
)

/**
 * Success payload of `POST /control/call.stop`:
 * `200 {"ok":true,"stopped":boolean,"state":CallState,"reason"?:string,"callEpoch"?:number}`.
 * [reason] is `"epoch-mismatch"` when `expectedEpoch` did not match the current call
 * generation: the Host then refused to stop the newer call and `stopped` is false.
 */
data class HostCallStop(
    val state: String,
    val stopped: Boolean,
    val reason: String? = null,
    val callEpoch: Int? = null,
)

/**
 * Metadata of the long-lived device token record returned by `POST /pairing/redeem`
 * (`record: {id, label, kind: "device", createdAt}`). Never contains the plaintext.
 */
data class RedeemedTokenRecord(
    val id: String,
    val label: String,
    val kind: String,
    val createdAt: Long? = null,
)

/**
 * Success payload of `POST /pairing/redeem`:
 * `200 {"ok":true,"token":"mlg_…","record":{"id":"…","label":"…","kind":"device","createdAt":…},"expiresAt":null}`.
 *
 * [token] is the ONE-TIME plaintext of the long-lived device token that replaces the
 * short-lived pairing token. It is only ever handed to the Keystore-backed store; it is
 * never logged, echoed into UI state, or included in an error message.
 */
data class RedeemedPairing(
    val token: String,
    val record: RedeemedTokenRecord,
    /** Always null for device tokens; kept only so a non-expiring answer is explicit. */
    val expiresAt: Long? = null,
)

/**
 * REST client for the gateway HTTP endpoints (docs/client-protocol.md §3).
 *
 * Every request carries `Authorization: Bearer <token>` and never puts the token in a URL.
 * POST requests always send `Content-Type: application/json; charset=utf-8`. No logging
 * interceptor is installed and request/response bodies containing credentials are never
 * logged or surfaced.
 */
class MossApi(
    private val client: OkHttpClient = defaultHttpClient(),
    /** Hard call timeout for the best-effort explicit-hangup `POST /control/call.stop`. */
    private val stopCallTimeoutMs: Long = CALL_STOP_TIMEOUT_MS,
) {
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    /**
     * Dedicated zero-idle pool for one-shot control requests (call.start / call.stop /
     * interrupt). `ConnectionPool(0, ...)` never retains an idle connection, so a control
     * request can never reuse a socket the Host already closed. The `Connection: close`
     * request header is kept only as a hint: OkHttp's ExchangeFinder checks the pool
     * before it ever looks at a new request's headers, so that header alone prevents
     * nothing. The server's response close (Host) and this empty pool are the guarantee.
     */
    private val controlConnectionPool = ConnectionPool(0, 1, TimeUnit.SECONDS)

    /**
     * Derived client for POST /control/call.start: the Host may wait on MOSS connect.
     * Uses the dedicated zero-idle control pool so start never reuses a stale socket.
     */
    private val controlClient: OkHttpClient by lazy {
        client.newBuilder()
            .connectionPool(controlConnectionPool)
            .readTimeout(CALL_START_READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
    }

    /**
     * Derived client for `POST /control/call.stop`: the explicit user hang-up must never
     * block local teardown or leave the UI waiting for an unresponsive Host. OkHttp's
     * `callTimeout` bounds the whole call (connect + write + read) and actually aborts it.
     * The dedicated zero-idle control pool (not the shared API pool) means a stop never
     * picks up a previously closed idle socket in the first place.
     */
    private val stopControlClient: OkHttpClient by lazy {
        client.newBuilder()
            .connectionPool(controlConnectionPool)
            .callTimeout(stopCallTimeoutMs, TimeUnit.MILLISECONDS)
            .build()
    }

    /**
     * Derived client for the one-shot fallback `POST /control/interrupt` (same timeouts
     * as the base client, but the dedicated zero-idle control pool).
     */
    private val interruptControlClient: OkHttpClient by lazy {
        client.newBuilder()
            .connectionPool(controlConnectionPool)
            .build()
    }

    suspend fun getState(httpBase: String, token: String): ApiResult<String> {
        val request = authedRequest(httpBase, token, listOf("state")).get().build()
        return when (val r = execute(request)) {
            is Raw.Ok -> {
                val state = try {
                    JSONObject(r.body).optString("state", "")
                } catch (_: Exception) {
                    ""
                }
                if (state.isEmpty()) ApiResult.HttpError(0, "bad-response", "GET /state 响应格式异常")
                else ApiResult.Ok(state)
            }
            is Raw.Error -> r.error
        }
    }

    suspend fun getInteractions(httpBase: String, token: String): ApiResult<List<InteractionRequest>> {
        val request = authedRequest(httpBase, token, listOf("interactions")).get().build()
        return when (val r = execute(request)) {
            is Raw.Ok -> {
                val list = try {
                    val array = JSONObject(r.body).optJSONArray("interactions")
                        ?: return ApiResult.HttpError(0, "bad-response", "GET /interactions 响应格式异常")
                    val out = ArrayList<InteractionRequest>()
                    for (i in 0 until array.length()) {
                        val obj = array.optJSONObject(i) ?: continue
                        ServerFrames.parseInteraction(obj)?.let { out.add(it) }
                    }
                    out
                } catch (_: Exception) {
                    return ApiResult.HttpError(0, "bad-response", "GET /interactions 响应格式异常")
                }
                ApiResult.Ok(list)
            }
            is Raw.Error -> r.error
        }
    }

    /**
     * POST /interactions/:id/answer. [answer] is the explicit canonical body
     * (`kind:"question"|"approval"`). 200 = accepted and pending at acceptance time.
     */
    suspend fun answerInteraction(
        httpBase: String,
        token: String,
        requestId: String,
        answer: JSONObject,
    ): ApiResult<Unit> {
        val request = authedRequest(httpBase, token, listOf("interactions", requestId, "answer"))
            .post(answer.toString().toRequestBody(jsonMediaType))
            .build()
        return when (val r = execute(request)) {
            is Raw.Ok -> ApiResult.Ok(Unit)
            is Raw.Error -> r.error
        }
    }

    /**
     * POST /credentials. The value is placed only in this request body; it is never logged,
     * echoed into UI state, or included in any error text produced here.
     */
    suspend fun setCredential(
        httpBase: String,
        token: String,
        ref: String,
        value: String,
        allowBackendModelRead: Boolean?,
    ): ApiResult<Unit> {
        val body = JSONObject().put("ref", ref).put("value", value)
        if (allowBackendModelRead != null) body.put("allowBackendModelRead", allowBackendModelRead)
        val request = authedRequest(httpBase, token, listOf("credentials"))
            .post(body.toString().toRequestBody(jsonMediaType))
            .build()
        return when (val r = execute(request)) {
            is Raw.Ok -> ApiResult.Ok(Unit)
            is Raw.Error -> r.error
        }
    }

    // NOTE: there is deliberately NO wrapper for `POST /control/mute` here.
    // That endpoint is the Host's explicit GLOBAL mute: it changes EVERY currently open
    // gateway connection (desktop included) and calls host.mute(). The phone's own mute
    // switch is per-connection and travels only as a WS `mute` frame (see MossWebSocket);
    // a phone mute/unmute must never be able to silence or un-silence the PC.

    /** POST /control/interrupt with `{}` (used only when the WS interrupt frame is unavailable). */
    suspend fun controlInterrupt(httpBase: String, token: String): ApiResult<Unit> {
        val request = authedRequest(httpBase, token, listOf("control", "interrupt"))
            // Kept as a harmless hint only. It does NOT stop OkHttp from reusing a pooled
            // connection (the pool is consulted before request headers); the empty
            // dedicated control pool and the Host's response close are what prevent reuse.
            .header("Connection", "close")
            .post("{}".toRequestBody(jsonMediaType))
            .build()
        return when (val r = execute(request, interruptControlClient)) {
            is Raw.Ok -> ApiResult.Ok(Unit)
            is Raw.Error -> r.error
        }
    }

    /**
     * POST /control/call.start with `{}`. Asks the Host gateway to start the single
     * host-wide MOSS call, or to join it when the desktop already started one. The Host is
     * idempotent; [HostCallStart.alreadyActive] tells which case happened. This is the
     * call-control request the phone sends BEFORE it starts microphone capture/playback.
     *
     * A dedicated derived client uses a longer read timeout because the Host may spend
     * several seconds connecting the upstream MOSS session before answering.
     */
    suspend fun controlCallStart(httpBase: String, token: String): ApiResult<HostCallStart> {
        val request = authedRequest(httpBase, token, listOf("control", "call.start"))
            // Harmless hint only: this header does not prevent pooled-socket reuse; the
            // dedicated zero-idle control pool does. The caller already retries start on
            // transient failures.
            .header("Connection", "close")
            .post("{}".toRequestBody(jsonMediaType))
            .build()
        return when (val r = execute(request, controlClient)) {
            is Raw.Ok -> parseCallStart(r.body)
            is Raw.Error -> r.error
        }
    }

    /**
     * POST /control/call.stop. With [stopHost] = false (sent as `{}`) the gateway must NOT
     * call `host.stopCall`; this is only a diagnostic/no-op query. An explicit phone user
     * hang-up uses [stopHost] = true (`{"stopHost":true}`) to end the single shared Host
     * MOSS session so the desktop/PC call synchronizes to idle. The request runs on a
     * derived client with a single [stopCallTimeoutMs] total hard budget (2.5 s by
     * default) covering every attempt; a timeout/network error is returned as
     * [ApiResult.NetworkError] and the caller still cleans up locally.
     *
     * With [stopHost] = true this is the explicit user hang-up. The whole operation is
     * bounded by ONE [stopCallTimeoutMs] deadline shared by at most two attempts (M-2):
     * only a plain [IOException] that fails within [CALL_STOP_FAST_RETRY_MS] of the first
     * attempt (the typical immediate stale-socket / connection-reset failure) is retried
     * once, and the second attempt's call timeout is shrunk to the remaining budget.
     * [InterruptedIOException] (call/read/connect timeout) is never retried, HTTP error
     * responses are never retried, and the no-op diagnostic form ([stopHost] = false) is
     * never retried. In addition the dedicated zero-idle control pool normally prevents
     * reuse of a server-closed idle socket altogether; the bounded retry also covers an
     * abrupt connection failure that happens after the request was sent.
     */
    suspend fun controlCallStop(
        httpBase: String,
        token: String,
        stopHost: Boolean = false,
        expectedEpoch: Int? = null,
    ): ApiResult<HostCallStop> {
        val body = if (stopHost) {
            val json = JSONObject().put("stopHost", true)
            // M-3: only sent when the current call generation is known; omitted on legacy hosts.
            if (expectedEpoch != null) json.put("expectedEpoch", expectedEpoch)
            json.toString()
        } else {
            "{}"
        }
        val request = authedRequest(httpBase, token, listOf("control", "call.stop"))
            // Harmless hint only; reuse is prevented by the zero-idle control pool and
            // by the Host closing every non-/state response.
            .header("Connection", "close")
            .post(body.toRequestBody(jsonMediaType))
            .build()
        val maxAttempts = if (stopHost) 2 else 1
        return when (val r = execute(request, stopControlClient, maxAttempts, totalBudgetMs = stopCallTimeoutMs)) {
            is Raw.Ok -> parseCallStop(r.body)
            is Raw.Error -> r.error
        }
    }

    /**
     * POST /pairing/redeem with `Authorization: Bearer <pairingToken>`.
     *
     * Exchanges the short-lived, one-time pairing token from the QR / copied pairing payload
     * for a long-lived device token. The Host consumes the pairing token on success; the
     * caller must therefore persist the returned device token immediately and must never
     * fall back to storing the old pairing token when this call fails.
     *
     * Body is `{}` when [label] is null/blank, otherwise `{"label": label}` (the Host may
     * override the replacement device record's label). Failures map to
     * [ApiResult.HttpError] with the Host's canonical codes: 401 `invalid-token`
     * (unknown / expired / revoked — or a device token was presented instead of a pairing
     * token), 410 `already-consumed` (already redeemed) and 400 `bad-request`; other
     * statuses such as 429/503 keep the Host's code/message. Neither token is logged or
     * placed into a URL or error text.
     */
    suspend fun redeemPairing(
        httpBase: String,
        pairingToken: String,
        label: String? = null,
    ): ApiResult<RedeemedPairing> {
        val body = if (label.isNullOrBlank()) "{}" else JSONObject().put("label", label).toString()
        val request = authedRequest(httpBase, pairingToken, listOf("pairing", "redeem"))
            .post(body.toRequestBody(jsonMediaType))
            .build()
        return when (val r = execute(request)) {
            is Raw.Ok -> parseRedeemedPairing(r.body)
            is Raw.Error -> canonicalRedeemError(r.error)
        }
    }

    /** Fills in the canonical redeem error codes when the Host/plain HTTP sent only a status. */
    private fun canonicalRedeemError(error: ApiResult<Nothing>): ApiResult<Nothing> {
        if (error !is ApiResult.HttpError) return error
        val canonical = when (error.status) {
            400 -> "bad-request"
            401 -> "invalid-token"
            410 -> "already-consumed"
            else -> null
        } ?: return error
        if (error.code == "http-${error.status}" || error.code.isEmpty()) {
            return error.copy(code = canonical)
        }
        return error
    }

    private fun parseRedeemedPairing(body: String): ApiResult<RedeemedPairing> {
        val invalid = ApiResult.HttpError(0, "bad-response", "POST /pairing/redeem 响应格式异常")
        return try {
            val obj = JSONObject(body)
            if (obj.opt("ok") != true) return invalid
            val token = obj.opt("token") as? String ?: return invalid
            // The plaintext must be a usable bearer token: non-empty, bounded, no whitespace.
            if (TokenRules.validate(token) != null) return invalid
            val record = obj.optJSONObject("record") ?: return invalid
            val id = (record.opt("id") as? String)?.takeIf { it.isNotEmpty() } ?: return invalid
            val label = record.opt("label") as? String ?: ""
            val kind = (record.opt("kind") as? String)?.takeIf { it.isNotEmpty() } ?: "device"
            if (kind != "device") return invalid
            val createdAt = (record.opt("createdAt") as? Number)?.toLong()
            val expiresAt = (obj.opt("expiresAt") as? Number)?.toLong()
            ApiResult.Ok(
                RedeemedPairing(
                    token = token,
                    record = RedeemedTokenRecord(id = id, label = label, kind = kind, createdAt = createdAt),
                    expiresAt = expiresAt,
                ),
            )
        } catch (_: Exception) {
            invalid
        }
    }

    private fun parseCallStart(body: String): ApiResult<HostCallStart> {
        return try {
            val obj = JSONObject(body)
            val state = obj.opt("state") as? String ?: ""
            if (state.isEmpty()) return ApiResult.HttpError(0, "bad-response", "POST /control/call.start 响应格式异常")
            val ok = obj.opt("ok")
            if (ok is Boolean && !ok) {
                return ApiResult.HttpError(0, "bad-response", "POST /control/call.start 被 Host 拒绝")
            }
            val alreadyActive = obj.opt("alreadyActive") as? Boolean ?: false
            val callEpoch = obj.opt("callEpoch").asEpochOrNull()
            val callId = (obj.opt("callId") as? String)?.takeIf { it.isNotEmpty() }
            ApiResult.Ok(HostCallStart(state = state, alreadyActive = alreadyActive, callEpoch = callEpoch, callId = callId))
        } catch (_: Exception) {
            ApiResult.HttpError(0, "bad-response", "POST /control/call.start 响应格式异常")
        }
    }

    private fun parseCallStop(body: String): ApiResult<HostCallStop> {
        return try {
            val obj = JSONObject(body)
            val state = obj.opt("state") as? String ?: ""
            if (state.isEmpty()) return ApiResult.HttpError(0, "bad-response", "POST /control/call.stop 响应格式异常")
            val stopped = obj.opt("stopped") as? Boolean ?: false
            val reason = (obj.opt("reason") as? String)?.takeIf { it.isNotEmpty() }
            val callEpoch = obj.opt("callEpoch").asEpochOrNull()
            ApiResult.Ok(HostCallStop(state = state, stopped = stopped, reason = reason, callEpoch = callEpoch))
        } catch (_: Exception) {
            ApiResult.HttpError(0, "bad-response", "POST /control/call.stop 响应格式异常")
        }
    }

    /** Lenient non-negative-integer parse for optional `callEpoch` metadata. */
    private fun Any?.asEpochOrNull(): Int? {
        val n = this as? Number ?: return null
        val d = n.toDouble()
        if (!d.isFinite() || d < 0.0 || d != Math.floor(d) || d > Int.MAX_VALUE.toDouble()) return null
        return d.toInt()
    }

    private fun authedRequest(httpBase: String, token: String, segments: List<String>): Request.Builder {
        val base: HttpUrl = httpBase.toHttpUrl()
        val builder = base.newBuilder()
        for (segment in segments) builder.addPathSegment(segment)
        return Request.Builder()
            .url(builder.build())
            .header("Authorization", "Bearer $token")
            .header("Accept", "application/json")
    }

    private sealed interface Raw {
        data class Ok(val body: String) : Raw
        data class Error(val error: ApiResult<Nothing>) : Raw
    }

    /**
     * Execute one request, optionally retrying an immediate connection-level failure
     * up to [maxAttempts] (default 1 = no retry). Only a plain [IOException] is
     * retryable: an [InterruptedIOException] is an OkHttp call/read/connect timeout
     * and must surface at once; non-2xx HTTP responses are returned as [Raw.Error]
     * without retrying.
     *
     * When [totalBudgetMs] is positive, every attempt of this call shares ONE deadline
     * starting now: the retry is allowed only if the first failure arrived within
     * [CALL_STOP_FAST_RETRY_MS] and at least [MIN_RETRY_BUDGET_MS] of the deadline is
     * left, and each attempt's OkHttp call timeout is overridden to only the remaining
     * budget. A fresh `newCall()` would otherwise get a brand-new full client callTimeout
     * and stretch a 2.5 s operation to roughly 5 s (M-2).
     */
    private suspend fun execute(
        request: Request,
        httpClient: OkHttpClient = client,
        maxAttempts: Int = 1,
        totalBudgetMs: Long = 0L,
    ): Raw = withContext(Dispatchers.IO) {
        val attempts = maxAttempts.coerceAtLeast(1)
        val budgeted = attempts > 1 && totalBudgetMs > 0L
        val deadlineNanos = if (budgeted) System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(totalBudgetMs) else Long.MAX_VALUE
        var attempt = 0
        var lastFailure: ApiResult.NetworkError? = null
        while (attempt < attempts) {
            attempt += 1
            val attemptStartedNanos = System.nanoTime()
            try {
                val call = httpClient.newCall(request)
                if (budgeted) {
                    val remainingMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
                    if (remainingMs <= 0L) {
                        return@withContext Raw.Error(
                            lastFailure ?: ApiResult.NetworkError("无法连接 Host：请求超时（${totalBudgetMs} ms）"),
                        )
                    }
                    // Override the client-wide callTimeout for THIS call: a retry only
                    // gets what is left of the single total budget.
                    call.timeout().timeout(remainingMs, TimeUnit.MILLISECONDS)
                }
                call.execute().use { response ->
                    val body = response.body?.string().orEmpty()
                    return@withContext if (response.isSuccessful) {
                        Raw.Ok(body)
                    } else {
                        Raw.Error(parseError(response.code, body))
                    }
                }
            } catch (e: InterruptedIOException) {
                return@withContext Raw.Error(
                    ApiResult.NetworkError("无法连接 Host：${e.message?.take(160) ?: e.javaClass.simpleName}"),
                )
            } catch (e: IOException) {
                val failure = ApiResult.NetworkError("无法连接 Host：${e.message?.take(160) ?: e.javaClass.simpleName}")
                lastFailure = failure
                if (attempt >= attempts) return@withContext Raw.Error(failure)
                if (budgeted) {
                    val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - attemptStartedNanos)
                    val remainingMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime())
                    if (elapsedMs > CALL_STOP_FAST_RETRY_MS || remainingMs < MIN_RETRY_BUDGET_MS) {
                        return@withContext Raw.Error(failure)
                    }
                }
                // Immediate connection-level failure (typical stale pooled socket /
                // connection reset): the dead connection has been discarded, so the next
                // attempt opens a fresh connection within the same total budget.
            } catch (e: Exception) {
                return@withContext Raw.Error(ApiResult.NetworkError("请求失败：${e.javaClass.simpleName}"))
            }
        }
        Raw.Error(lastFailure ?: ApiResult.NetworkError("无法连接 Host：请求失败"))
    }

    private fun parseError(status: Int, body: String): ApiResult.HttpError {
        var code = "http-$status"
        var message = "HTTP $status"
        try {
            val err = JSONObject(body).optJSONObject("error")
            if (err != null) {
                code = err.optString("code", code).ifEmpty { code }
                message = err.optString("message", message).ifEmpty { message }
            }
        } catch (_: Exception) {
            // Keep generic status text; never include response bodies that might contain data.
        }
        return ApiResult.HttpError(status, code.take(64), message.take(300))
    }

    companion object {
        /** Long read timeout for POST /control/call.start: it waits for the Host's MOSS connect. */
        private const val CALL_START_READ_TIMEOUT_SECONDS = 75L

        /** Hard upper bound for the best-effort explicit-hangup POST /control/call.stop. */
        const val CALL_STOP_TIMEOUT_MS = 2_500L

        /**
         * A plain connection failure is retried only when it happens this quickly
         * (stale pooled sockets fail in about a millisecond). Slower failures are not
         * retried, so a retry can never stretch the hang-up budget.
         */
        const val CALL_STOP_FAST_RETRY_MS = 300L

        /** Do not start a retry attempt with less than this much of the total budget left. */
        private const val MIN_RETRY_BUDGET_MS = 50L

        fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }
}
