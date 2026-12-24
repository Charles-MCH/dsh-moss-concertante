package com.mossconcertante.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PairingPayloadTest {
    private val validToken = "mlg_" + "A".repeat(43)

    private fun json(
        host: String = "ws://100.64.1.2:17862",
        token: String = validToken,
        label: String? = "pairing-2026-12-20",
        version: String = "1",
    ): String {
        val labelPart = if (label == null) "" else ""","label":"$label""""
        return """{"v":$version,"host":"$host","token":"$token"$labelPart}"""
    }

    private fun valid(raw: String): PairingResult.Valid {
        val parsed = PairingPayload.parse(raw)
        assertTrue("expected valid payload but was $parsed", parsed is PairingResult.Valid)
        return parsed as PairingResult.Valid
    }

    private fun invalid(raw: String?): PairingResult.Invalid {
        val parsed = PairingPayload.parse(raw)
        assertTrue("expected invalid payload but was $parsed", parsed is PairingResult.Invalid)
        return parsed as PairingResult.Invalid
    }

    private fun clipboardToken(raw: String?): String {
        val parsed = PairingPayload.parseClipboard(raw)
        assertTrue("expected a bare token but was $parsed", parsed is ClipboardPairing.TokenOnly)
        return (parsed as ClipboardPairing.TokenOnly).token
    }

    private fun clipboardPayload(raw: String): PairingResult.Valid {
        val parsed = PairingPayload.parseClipboard(raw)
        assertTrue("expected a pairing payload but was $parsed", parsed is ClipboardPairing.Payload)
        return (parsed as ClipboardPairing.Payload).pairing
    }

    private fun clipboardInvalid(raw: String?): ClipboardPairing.Invalid {
        val parsed = PairingPayload.parseClipboard(raw)
        assertTrue("expected invalid clipboard text but was $parsed", parsed is ClipboardPairing.Invalid)
        return parsed as ClipboardPairing.Invalid
    }

    @Test
    fun validTailscaleIpv4PayloadFillsEndpointTokenAndLabel() {
        val result = valid(json())
        assertEquals("ws://100.64.1.2:17862/audio", result.endpoint.wsUrl)
        assertEquals("http://100.64.1.2:17862", result.endpoint.httpBase)
        assertEquals("100.64.1.2:17862", result.endpoint.displayAddress)
        assertEquals(validToken, result.token)
        assertEquals("pairing-2026-12-20", result.label)
        assertTrue(result.endpoint.isCleartext)
        // The bearer token must never be embedded into any URL.
        assertFalse(result.endpoint.wsUrl.contains(result.token))
        assertFalse(result.endpoint.httpBase.contains(result.token))
        assertFalse(result.endpoint.displayAddress.contains(result.token))
    }

    @Test
    fun acceptsTailscaleIpv6LoopbackTsNetAndWssHosts() {
        val ipv6 = valid(json(host = "ws://[fd7a:115c:a1e0::1]:17862"))
        assertEquals("ws://[fd7a:115c:a1e0::1]:17862/audio", ipv6.endpoint.wsUrl)

        val loopback = valid(json(host = "ws://127.0.0.1:17862"))
        assertEquals("ws://127.0.0.1:17862/audio", loopback.endpoint.wsUrl)

        val tsNet = valid(json(host = "ws://my-phone.tail1234.ts.net:17862"))
        assertEquals("ws://my-phone.tail1234.ts.net:17862/audio", tsNet.endpoint.wsUrl)

        val wss = valid(json(host = "wss://moss.example.com/audio"))
        assertTrue(wss.endpoint.wsUrl.startsWith("wss://moss.example.com"))
        assertTrue(wss.endpoint.wsUrl.endsWith("/audio"))
        assertFalse(wss.endpoint.isCleartext)

        val withAudioPath = valid(json(host = "ws://100.101.102.103:17862/audio"))
        assertEquals("ws://100.101.102.103:17862/audio", withAudioPath.endpoint.wsUrl)
    }

    @Test
    fun labelIsOptionalAndOuterWhitespaceIsIgnored() {
        val noLabel = valid(json(label = null))
        assertEquals("", noLabel.label)
        val padded = valid("\n  " + json() + "  \n")
        assertEquals(validToken, padded.token)
        assertEquals("ws://100.64.1.2:17862/audio", padded.endpoint.wsUrl)
        val labelWithUnicode = valid(json(label = "我的手机 pairing-2026-12-20"))
        assertEquals("我的手机 pairing-2026-12-20", labelWithUnicode.label)
    }

    @Test
    fun acceptsRealisticHostIssuedTokenShape() {
        val token = "mlg_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde"
        assertEquals(47, token.length)
        assertTrue(TokenRules.looksLikeHostToken(token))
        val result = valid(json(token = token))
        assertEquals(token, result.token)
    }

    @Test
    fun rejectsMalformedJsonAndWrongVersionOrShapes() {
        invalid(null)
        invalid("")
        invalid("   \n ")
        invalid("not json")
        invalid("[]")
        invalid("\"just a string\"")
        invalid("mlg_0123456789")
        invalid("a".repeat(PairingPayload.MAX_TEXT_CHARS + 1))
        assertTrue(invalid(json(version = "2")).message.contains("v: 1"))
        assertTrue(invalid(json(version = "\"1\"")).message.contains("v: 1"))
        assertTrue(invalid(json(version = "1.5")).message.contains("v: 1"))
        invalid("""{"host":"ws://100.64.1.2:17862","token":"$validToken"}""")
        invalid("""{"v":1,"token":"$validToken","label":"x"}""")
        invalid("""{"v":1,"host":123,"token":"$validToken"}""")
        invalid("""{"v":1,"host":"ws://100.64.1.2:17862"}""")
        invalid("""{"v":1,"host":"ws://100.64.1.2:17862","token":123}""")
        invalid("""{"v":1,"host":"ws://100.64.1.2:17862","token":"$validToken","label":7}""")
        invalid(json(label = "x".repeat(PairingPayload.MAX_LABEL_CHARS + 1)))
    }

    @Test
    fun rejectsHostsThatViolateTheAddressRules() {
        // Cleartext to public or LAN addresses is forbidden.
        invalid(json(host = "ws://8.8.8.8:17862"))
        invalid(json(host = "ws://192.168.1.5:17862"))
        invalid(json(host = "ws://100.63.255.255:17862"))
        invalid(json(host = "ws://100.128.0.1:17862"))
        // Pairing payloads only accept ws:// or wss://, never bare hosts or http(s).
        invalid(json(host = "100.64.1.2:17862"))
        invalid(json(host = "http://100.64.1.2:17862"))
        invalid(json(host = "https://100.64.1.2:17862"))
        // No credentials, query, fragment, foreign path or bad port.
        invalid(json(host = "ws://user:pass@100.64.1.2:17862"))
        invalid(json(host = "ws://100.64.1.2:17862/?token=leak"))
        invalid(json(host = "ws://100.64.1.2:17862#fragment"))
        invalid(json(host = "ws://100.64.1.2:17862/other"))
        invalid(json(host = "ws://100.64.1.2:99999"))
        invalid(json(host = "ws://"))
        invalid(json(host = "ws://100.64.1.2:17862 with space"))
    }

    @Test
    fun rejectsInvalidTokens() {
        invalid(json(token = ""))
        invalid(json(token = "mlg_abc def"))
        invalid(json(token = "mlg_abc\\ndef"))
        invalid(json(token = "a".repeat(PairingPayload.MAX_TOKEN_CHARS + 1)))
    }

    @Test
    fun clipboardPasteOfBareTokenFillsTheTokenFieldOnly() {
        assertEquals(validToken, clipboardToken(validToken))
        // Outer whitespace (a copied line with its newline) is ignored.
        assertEquals(validToken, clipboardToken("  \n$validToken\t "))
        val realistic = "mlg_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde"
        assertTrue(TokenRules.looksLikeHostToken(realistic))
        assertEquals(realistic, clipboardToken(realistic))
        // A bare token never yields an endpoint, so it can never reach a URL.
        assertFalse(PairingPayload.parseClipboard(validToken) is ClipboardPairing.Payload)
    }

    @Test
    fun clipboardPasteOfPairingJsonStillFillsHostAndToken() {
        val result = clipboardPayload(json())
        assertEquals("ws://100.64.1.2:17862/audio", result.endpoint.wsUrl)
        assertEquals("http://100.64.1.2:17862", result.endpoint.httpBase)
        assertEquals(validToken, result.token)
        assertEquals("pairing-2026-12-20", result.label)
        assertFalse(result.endpoint.wsUrl.contains(result.token))
        assertFalse(result.endpoint.httpBase.contains(result.token))
        assertFalse(result.endpoint.displayAddress.contains(result.token))
    }

    @Test
    fun clipboardRejectsTextThatIsNeitherTokenNorPayload() {
        assertTrue(clipboardInvalid(null).message.contains("空"))
        assertTrue(clipboardInvalid("").message.contains("空"))
        assertTrue(clipboardInvalid("   \n ").message.contains("空"))
        // Neither an mlg_ token nor JSON.
        clipboardInvalid("not json")
        clipboardInvalid("0123456789")
        clipboardInvalid("token=$validToken")
        // Malformed tokens keep the token rules' own messages.
        assertTrue(clipboardInvalid("mlg_abc def").message.contains("空白"))
        assertTrue(clipboardInvalid("mlg_abc\ndef").message.contains("空白"))
        assertTrue(clipboardInvalid("mlg_" + "a".repeat(PairingPayload.MAX_TOKEN_CHARS)).message.contains("过长"))
        // An invalid payload keeps the payload parser's own message.
        assertTrue(clipboardInvalid(json(host = "ws://8.8.8.8:17862")).message.contains("Host"))
        assertTrue(clipboardInvalid(json(version = "2")).message.contains("v: 1"))
        assertTrue(clipboardInvalid(json(token = "")).message.contains("令牌"))
        assertTrue(clipboardInvalid("a".repeat(PairingPayload.MAX_TEXT_CHARS + 1)).message.contains("过长"))
    }
}
