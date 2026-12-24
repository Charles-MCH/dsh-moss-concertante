package com.mossconcertante.call

import com.mossconcertante.net.ApiResult
import com.mossconcertante.net.HostCallStart

/** Decision after one `POST /control/call.start` attempt. */
sealed interface CallStartDecision {
    /** Host call is live (started by this request or joined); local audio may start. */
    data class Ready(val host: HostCallStart) : CallStartDecision

    /** Transient failure (network / 429 / 5xx except 501/502); the idempotent POST may be retried. */
    data class Retry(val reason: String, val delayMs: Long) : CallStartDecision

    /** Permanent failure: surface [message] to the user and end this phone call attempt. */
    data class Fatal(
        val message: String,
        val tokenInvalid: Boolean = false,
        val forbidden: Boolean = false,
    ) : CallStartDecision
}

/**
 * Pure classification of `POST /control/call.start` outcomes.
 *
 * The important product rule: merely having an open WebSocket/microphone is NOT a call.
 * Only a 2xx whose `state` is a live Host call state (`connecting` / `attached` / `paused`
 * / `reconnecting`) lets the phone start capture/playback. An old Host gateway without the
 * endpoint (404/405), a host port without `startCall` (501) or a Host that reports
 * `idle`/`error`/`offline` is a hard error with an actionable message — the phone never
 * silently degrades back to "microphone connected but no MOSS session".
 */
object CallStartPolicy {
    const val MAX_ATTEMPTS = 3

    /** Backoff after completed attempt 1 and 2 (attempt 3 is final). */
    private val RETRY_DELAYS_MS = longArrayOf(600L, 1200L)

    /** Host call states in which the single MOSS session already exists / is being established. */
    private val LIVE_STATES = setOf("connecting", "attached", "paused", "reconnecting")

    /**
     * Strict allow-list: an unknown/empty state is NOT treated as live, so the phone never
     * starts microphone capture on an unconfirmed Host call.
     */
    fun isLiveHostState(state: String): Boolean = state in LIVE_STATES

    fun retryDelayMs(completedAttempt: Int): Long =
        RETRY_DELAYS_MS[(completedAttempt - 1).coerceIn(0, RETRY_DELAYS_MS.lastIndex)]

    /**
     * @param attempt 1-based number of the attempt whose [result] is being classified.
     * @param maxAttempts total attempts allowed (default [MAX_ATTEMPTS]).
     */
    fun classify(
        result: ApiResult<HostCallStart>,
        attempt: Int,
        maxAttempts: Int = MAX_ATTEMPTS,
    ): CallStartDecision {
        return when (result) {
            is ApiResult.Ok -> {
                val host = result.value
                if (isLiveHostState(host.state)) {
                    CallStartDecision.Ready(host)
                } else {
                    CallStartDecision.Fatal(
                        "Host 通话未能建立（state=${host.state.ifEmpty { "unknown" }}）。" +
                            "请检查桌面端 MOSS 配置与网络后重试。",
                    )
                }
            }

            is ApiResult.NetworkError -> {
                if (attempt < maxAttempts) {
                    CallStartDecision.Retry(result.detail, retryDelayMs(attempt))
                } else {
                    CallStartDecision.Fatal(
                        "无法连接 Host 开始通话：${result.detail}。请检查 Tailscale 与 Host 网关后重试。",
                    )
                }
            }

            is ApiResult.HttpError -> classifyHttp(result, attempt, maxAttempts)
        }
    }

    private fun classifyHttp(error: ApiResult.HttpError, attempt: Int, maxAttempts: Int): CallStartDecision {
        val status = error.status
        // 502 means the Host explicitly rejected the start (e.g. missing MOSS key) — retrying
        // the same start would only repeat the same failure. 501 is "host port has no hook".
        val retryable = status == 429 || (status in 500..599 && status != 501 && status != 502)
        if (retryable) {
            return if (attempt < maxAttempts) {
                CallStartDecision.Retry("HTTP $status ${error.code}", retryDelayMs(attempt))
            } else {
                CallStartDecision.Fatal(
                    "Host 暂时无法开始通话（HTTP $status ${error.code}）：${error.message.take(300)}。" +
                        "已尝试 $maxAttempts 次，请稍后再试。",
                )
            }
        }
        return when (status) {
            401 -> CallStartDecision.Fatal(
                "设备令牌无效或已被吊销（401）。请在 Host 设置页重新生成配对二维码，再回到这里点击“扫码配对”重新配对。",
                tokenInvalid = true,
            )

            403 -> CallStartDecision.Fatal(
                if (error.code == "forbidden-origin") {
                    "Host 拒绝了请求来源（403 forbidden-origin）。请检查 Host 的 Origin 白名单。"
                } else {
                    "Host 拒绝了此设备的源地址（403 forbidden-source）。请检查 Tailscale 与源地址白名单。"
                },
                forbidden = true,
            )

            404, 405, 501 -> CallStartDecision.Fatal(
                "当前 Host 网关不支持从手机开始通话（POST /control/call.start 返回 HTTP $status ${error.code}）。" +
                    "请升级并重启 Host 端的 MOSS 协奏插件后重试。",
            )

            502 -> CallStartDecision.Fatal(
                if (error.code == "call-start-failed") {
                    "Host 无法开始通话：${error.message.take(300)}"
                } else {
                    "Host 网关开始通话失败（HTTP 502 ${error.code}）：${error.message.take(300)}"
                },
            )

            else -> CallStartDecision.Fatal(
                "开始 Host 通话失败（HTTP $status ${error.code}）：${error.message.take(300)}",
            )
        }
    }
}
