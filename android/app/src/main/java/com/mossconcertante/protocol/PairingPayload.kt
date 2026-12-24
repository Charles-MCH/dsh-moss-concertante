package com.mossconcertante.protocol

import org.json.JSONObject

/** Result of validating a pairing QR / clipboard payload. Never carries a URL with a token. */
sealed interface PairingResult {
    /** `endpoint.wsUrl` is the only URL handed to OkHttp; [token] stays in memory / Keystore. */
    data class Valid(val endpoint: Endpoint, val token: String, val label: String) : PairingResult
    data class Invalid(val message: String) : PairingResult
}

/**
 * What a clipboard paste turned out to be. The "paste access token" action
 * accepts either the full pairing payload (Host address + token) or a bare
 * access token, so the UI needs to know which fields to fill.
 */
sealed interface ClipboardPairing {
    /** A full v1 pairing payload: fills the Host address and the access token. */
    data class Payload(val pairing: PairingResult.Valid) : ClipboardPairing
    /** A bare `mlg_…` access token: fills the token field only, the Host address stays as typed. */
    data class TokenOnly(val token: String) : ClipboardPairing
    data class Invalid(val message: String) : ClipboardPairing
}

/**
 * Parser for the Host pairing payload (the exact text encoded in the QR code):
 *
 * `{"v":1,"host":"ws://100.64.1.2:17862","token":"mlg_...","label":"pairing-2026-12-20"}`
 *
 * Rules (mirrors Host `src/gateway/pairing.ts` and desktop `client/pairing.ts`):
 *  - strict JSON object, `v` must be the number 1;
 *  - `host` must be an explicit `ws://` or `wss://` URL and pass [HostAddress.parse]
 *    (Tailscale / loopback only for cleartext; never credentials, query or foreign paths);
 *  - `token` must pass [TokenRules.validate]; it is never put into a URL or logged;
 *  - `label` is optional metadata, only used for a short UI notice.
 */
object PairingPayload {
    const val VERSION = 1
    const val MAX_TEXT_CHARS = 4096
    const val MAX_HOST_CHARS = 512
    const val MAX_TOKEN_CHARS = 512
    const val MAX_LABEL_CHARS = 128
    /** Prefix of every Host-issued v1 access token (see [TokenRules.looksLikeHostToken]). */
    const val TOKEN_PREFIX = "mlg_"

    /**
     * Classify text pasted from the clipboard: a bare `mlg_…` access token fills
     * only the token field, anything else must be a full pairing payload
     * (parsed by [parse]). A token is never placed into a URL or logged.
     */
    fun parseClipboard(raw: String?): ClipboardPairing {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return ClipboardPairing.Invalid("剪贴板内容为空")
        if (text.startsWith(TOKEN_PREFIX)) {
            if (text.length > MAX_TOKEN_CHARS) return ClipboardPairing.Invalid("访问令牌过长")
            val issue = TokenRules.validate(text)
            return if (issue != null) ClipboardPairing.Invalid(issue) else ClipboardPairing.TokenOnly(text)
        }
        return when (val parsed = parse(text)) {
            is PairingResult.Valid -> ClipboardPairing.Payload(parsed)
            is PairingResult.Invalid -> ClipboardPairing.Invalid(parsed.message)
        }
    }

    fun parse(raw: String?): PairingResult {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return PairingResult.Invalid("配对内容为空")
        if (text.length > MAX_TEXT_CHARS) return PairingResult.Invalid("配对内容过长")
        val obj = try {
            JSONObject(text)
        } catch (_: Exception) {
            return PairingResult.Invalid("配对内容不是合法 JSON")
        }
        val version = obj.opt("v")
        if (version !is Number || version.toDouble() != VERSION.toDouble()) {
            return PairingResult.Invalid("仅支持 v: 1 的配对内容")
        }
        val rawHost = obj.opt("host")
        if (rawHost !is String) return PairingResult.Invalid("配对内容缺少 Host 地址")
        val host = rawHost.trim()
        if (host.isEmpty() || host.length > MAX_HOST_CHARS) return PairingResult.Invalid("Host 地址为空或过长")
        if (host.any { it.isWhitespace() || it.isISOControl() }) {
            return PairingResult.Invalid("Host 地址不能包含空白或控制字符")
        }
        val lower = host.lowercase()
        if (!lower.startsWith("ws://") && !lower.startsWith("wss://")) {
            return PairingResult.Invalid("配对内容中的 Host 仅支持 ws:// 或 wss:// 地址")
        }
        val endpoint = when (val parsed = HostAddress.parse(host)) {
            is AddressResult.Valid -> parsed.endpoint
            is AddressResult.Invalid -> return PairingResult.Invalid("Host 地址无效：${parsed.message}")
        }
        val rawToken = obj.opt("token")
        if (rawToken !is String) return PairingResult.Invalid("配对内容缺少访问令牌")
        if (rawToken.length > MAX_TOKEN_CHARS) return PairingResult.Invalid("访问令牌过长")
        val tokenIssue = TokenRules.validate(rawToken)
        if (tokenIssue != null) return PairingResult.Invalid(tokenIssue)
        val rawLabel = obj.opt("label")
        val label = when (rawLabel) {
            null, JSONObject.NULL -> ""
            is String -> rawLabel
            else -> return PairingResult.Invalid("label 必须是字符串")
        }
        if (label.codePointCount(0, label.length) > MAX_LABEL_CHARS) {
            return PairingResult.Invalid("label 过长")
        }
        return PairingResult.Valid(endpoint = endpoint, token = rawToken, label = label)
    }
}
