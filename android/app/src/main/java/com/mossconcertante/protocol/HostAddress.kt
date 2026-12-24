package com.mossconcertante.protocol

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * A validated server endpoint. [wsUrl] is the only URL ever handed to OkHttp for the
 * WebSocket; [httpBase] is used for REST endpoints. Neither ever contains a token.
 */
data class Endpoint(
    val httpBase: String,
    val wsUrl: String,
    val displayAddress: String,
    val isCleartext: Boolean,
)

sealed interface AddressResult {
    data class Valid(val endpoint: Endpoint) : AddressResult
    data class Invalid(val message: String) : AddressResult
}

/**
 * Parses the Host address entered by the user.
 *
 * Accepted inputs: `100.x.y.z`, `100.x.y.z:17862`, `ws://100.x.y.z:17862`,
 * `http://100.x.y.z:17862`, `https://host[:port]`, `wss://host[:port]`, optionally with a
 * trailing `/` or `/audio` (as copied from the docs). Paths other than `/` or `/audio`,
 * queries, fragments and user-info are rejected so a token can never end up in a URL.
 *
 * Security boundary (defence in depth on top of Tailscale ACLs):
 *  - Cleartext `ws://` / `http://` is allowed ONLY for Tailscale addresses
 *    (100.64.0.0/10, fd7a:115c:a1e0::/48, *.ts.net) and loopback (127.0.0.1, ::1,
 *    localhost). Everything else must use `wss://` or `https://`.
 *  - Default port is 17862 for cleartext / bare-host input and 443 for TLS input.
 */
object HostAddress {
    private const val DEFAULT_PORT = 17862

    fun parse(raw: String): AddressResult {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return AddressResult.Invalid("请输入 Host 地址（例如 ws://100.x.y.z:17862）")
        if (trimmed.any { it.isWhitespace() || it.isISOControl() }) {
            return AddressResult.Invalid("Host 地址不能包含空白或控制字符")
        }
        val sep = trimmed.indexOf("://")
        val rawScheme = if (sep >= 0) trimmed.substring(0, sep).lowercase() else "ws"
        val rest = if (sep >= 0) trimmed.substring(sep + 3) else trimmed
        if (rest.isEmpty() || rest.startsWith("/")) {
            return AddressResult.Invalid("Host 地址缺少主机名")
        }
        val tls = when (rawScheme) {
            "wss", "https" -> true
            "ws", "http" -> false
            else -> return AddressResult.Invalid("仅支持 ws://、wss://、http://、https:// 地址")
        }
        val parsed = ("${if (tls) "https" else "http"}://$rest").toHttpUrlOrNull()
            ?: return AddressResult.Invalid("Host 地址格式不正确")

        if (parsed.encodedQuery != null || parsed.encodedFragment != null) {
            return AddressResult.Invalid("Host 地址不能带查询参数或片段（令牌只放在 Authorization 头）")
        }
        if (!parsed.username.isEmpty() || !parsed.password.isEmpty()) {
            return AddressResult.Invalid("Host 地址不能包含用户名或密码")
        }
        val path = parsed.encodedPath
        if (path != "/" && path != "" && path != "/audio") {
            return AddressResult.Invalid("只填写主机地址即可（可带 /audio），不要带其它路径")
        }

        val bareHost = parsed.host.removeSurrounding("[", "]")
        if (bareHost.isEmpty()) return AddressResult.Invalid("Host 地址缺少主机名")

        val authorityRaw = rest.substringBefore('/').substringBefore('?').substringBefore('#')
        val explicitPort = hasExplicitPort(authorityRaw)
        val port = if (explicitPort) parsed.port else if (tls) 443 else DEFAULT_PORT
        if (port !in 1..65535) return AddressResult.Invalid("端口必须在 1..65535 之间")

        if (!tls && !isAllowedCleartextHost(bareHost)) {
            return AddressResult.Invalid(
                "明文 ws://、http:// 仅允许 Tailscale 私网地址（100.64.0.0/10、fd7a:115c:a1e0::/48、*.ts.net）" +
                    "或本机回环；其它主机请使用 wss:// 或 https://",
            )
        }
        val hostPart = if (bareHost.contains(':')) "[$bareHost]" else bareHost
        val authority = "$hostPart:$port"
        val wsScheme = if (tls) "wss" else "ws"
        val httpScheme = if (tls) "https" else "http"
        return AddressResult.Valid(
            Endpoint(
                httpBase = "$httpScheme://$authority",
                wsUrl = "$wsScheme://$authority/audio",
                displayAddress = authority,
                isCleartext = !tls,
            ),
        )
    }

    private fun hasExplicitPort(authority: String): Boolean {
        if (authority.startsWith("[")) {
            val close = authority.indexOf(']')
            return close >= 0 && close + 1 < authority.length && authority[close + 1] == ':'
        }
        return authority.count { it == ':' } == 1
    }

    /** Visible for tests: Tailscale / loopback hosts permitted over plaintext. */
    fun isAllowedCleartextHost(host: String): Boolean {
        val h = host.lowercase()
        if (h == "localhost" || h == "127.0.0.1" || h == "::1") return true
        if (h.endsWith(".ts.net") && h.length > ".ts.net".length) return true
        if (h.startsWith("fd7a:115c:a1e0:")) return true
        val parts = h.split('.')
        if (parts.size == 4 && parts.all { it.isNotEmpty() && it.length <= 3 && it.all(Char::isDigit) }) {
            val octets = parts.map { it.toInt() }
            if (octets.any { it !in 0..255 }) return false
            // 100.64.0.0/10  =>  100.64.0.0 .. 100.127.255.255
            return octets[0] == 100 && octets[1] in 64..127
        }
        return false
    }
}

/** Client-side sanity checks for the bearer token (never logged, never placed in a URL). */
object TokenRules {
    fun validate(token: String): String? {
        if (token.isEmpty()) return "请输入访问令牌"
        if (token.length > 512) return "访问令牌过长"
        if (token.any { it.isWhitespace() || it.isISOControl() }) return "访问令牌不能包含空白或控制字符"
        return null
    }

    /** Host-issued v1 tokens are `mlg_` + 43 base64url characters. Purely informational. */
    fun looksLikeHostToken(token: String): Boolean =
        token.length == 47 && token.startsWith("mlg_") &&
            token.substring(4).all { it.isLetterOrDigit() || it == '_' || it == '-' }
}
