package com.mossconcertante.net

import com.mossconcertante.protocol.Protocol
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

/** Result of classifying a failed WebSocket attempt. */
sealed interface ConnectionClassification {
    /** Permanent: stop reconnecting and show [message] (auth/forbidden/config/TLS). */
    data class Terminal(
        val message: String,
        val tokenInvalid: Boolean,
        val forbidden: Boolean,
    ) : ConnectionClassification

    /** Transient: back off and retry, surfacing [note] as a diagnostic reason. */
    data class Retry(val note: String) : ConnectionClassification
}

/**
 * Pure classification of WebSocket handshake/transport failures (docs/client-protocol.md
 * §5.2, §7). No Android types: covered by JVM tests.
 *
 * TLS/certificate failures are configuration problems that will not heal by retrying:
 * they become [ConnectionClassification.Terminal] with an actionable message instead of
 * an endless "重连中". Every retry carries a human-readable [ConnectionClassification.Retry.note]
 * that is reported to the UI as the reconnect diagnostic.
 */
object ConnectionClassifier {

    fun classify(httpCode: Int?, closeCode: Int?, error: Throwable?): ConnectionClassification {
        if (httpCode != null) {
            return when (httpCode) {
                401 -> ConnectionClassification.Terminal(
                    "设备令牌无效或已被吊销（401）。请在 Host 设置页重新生成配对二维码，再回到这里点击“扫码配对”重新配对。",
                    tokenInvalid = true,
                    forbidden = false,
                )
                403 -> ConnectionClassification.Terminal(
                    "Host 拒绝了此设备的源地址（403 forbidden-source）。请检查 Tailscale 连通性、Host 源地址白名单与地址是否正确。",
                    tokenInvalid = false,
                    forbidden = true,
                )
                404 -> ConnectionClassification.Terminal(
                    "网关路径不存在（404）。请确认 Host 地址是 MOSS 协奏网关（端口 17862）且网关已启用。",
                    tokenInvalid = false,
                    forbidden = false,
                )
                405 -> ConnectionClassification.Terminal(
                    "网关拒绝了握手方法（405）。请确认地址指向 MOSS 协奏网关。",
                    tokenInvalid = false,
                    forbidden = false,
                )
                503 -> ConnectionClassification.Retry("网关暂时不可用（503）")
                in 400..499 -> ConnectionClassification.Terminal(
                    "WebSocket 握手被拒绝（HTTP $httpCode）。请检查地址与令牌。",
                    tokenInvalid = false,
                    forbidden = false,
                )
                else -> ConnectionClassification.Retry("握手失败（HTTP $httpCode）")
            }
        }
        if (closeCode != null) {
            return when (closeCode) {
                Protocol.CLOSE_UNAUTHORIZED -> ConnectionClassification.Terminal(
                    "设备令牌已失效（WebSocket 4401 unauthorized），可能已被桌面端吊销。请在 Host 设置页重新生成配对二维码，再回到这里点击“扫码配对”重新配对。",
                    tokenInvalid = true,
                    forbidden = false,
                )
                Protocol.CLOSE_GOING_AWAY -> ConnectionClassification.Retry("网关正在重启（1001）")
                Protocol.CLOSE_TOO_BIG -> ConnectionClassification.Retry("消息过大（1009）")
                else -> ConnectionClassification.Retry("连接已关闭（$closeCode）")
            }
        }
        // Transport-level failure without HTTP response: DNS, refused, TLS, network switch, ...
        tlsTerminalMessage(error)?.let { return it }
        return ConnectionClassification.Retry(describeTransportError(error))
    }

    /**
     * Returns a Terminal classification when [error] (or any cause in its chain) is a
     * TLS/certificate failure; null for ordinary transient network errors.
     */
    private fun tlsTerminalMessage(error: Throwable?): ConnectionClassification.Terminal? {
        val chain = causeChain(error)
        val hostname = chain.any { it is SSLPeerUnverifiedException }
        val cert = chain.any {
            it is CertificateException || it is CertPathValidatorException ||
                it.javaClass.name.contains("CertPathValidatorException") ||
                it.javaClass.name.contains("ValidatorException")
        }
        val ssl = chain.any { it is SSLException || it is SSLHandshakeException }
        return when {
            hostname -> ConnectionClassification.Terminal(
                "TLS 主机名校验失败（SSLPeerUnverifiedException）：证书与 Host 地址不匹配。请确认 wss:// 使用证书覆盖的域名，或改用 Tailscale 私网地址。",
                tokenInvalid = false,
                forbidden = false,
            )
            cert -> ConnectionClassification.Terminal(
                "TLS 证书校验失败（证书链不受系统信任、已过期或不完整）。客户端只信任系统 CA：请为 Host 配置受信任的证书，或改用 Tailscale 私网 ws:// 地址。",
                tokenInvalid = false,
                forbidden = false,
            )
            ssl -> ConnectionClassification.Terminal(
                "TLS 握手失败（${chain.first { it is SSLException }.javaClass.simpleName}）。请检查 wss:// 端口与证书配置，或改用 Tailscale 私网 ws:// 地址。",
                tokenInvalid = false,
                forbidden = false,
            )
            else -> null
        }
    }

    /** Human-readable note for a transient transport failure (never contains secrets). */
    fun describeTransportError(error: Throwable?): String {
        if (error == null) return "网络连接中断"
        val chain = causeChain(error)
        val timeout = chain.any { it is SocketTimeoutException }
        val unknownHost = chain.any { it is UnknownHostException }
        val refused = chain.any { it is ConnectException }
        val name = error.javaClass.simpleName.ifEmpty { "IOException" }
        return when {
            timeout -> "连接超时（$name）"
            unknownHost -> "无法解析 Host 地址（$name）"
            refused -> "无法连接 Host，连接被拒绝或不可达（$name）"
            else -> "网络错误（$name）"
        }
    }

    private fun causeChain(error: Throwable?): List<Throwable> {
        val out = ArrayList<Throwable>()
        var cur: Throwable? = error
        var depth = 0
        while (cur != null && depth < 8 && cur !in out) {
            out.add(cur)
            cur = cur.cause
            depth++
        }
        return out
    }
}
