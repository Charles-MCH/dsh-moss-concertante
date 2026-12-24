package com.mossconcertante.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HostAddressTest {

    private fun valid(raw: String): Endpoint {
        val r = HostAddress.parse(raw)
        if (r !is AddressResult.Valid) throw AssertionError("expected valid: '$raw' -> $r")
        return r.endpoint
    }

    private fun invalid(raw: String) {
        val r = HostAddress.parse(raw)
        if (r !is AddressResult.Invalid) throw AssertionError("expected invalid: '$raw' -> $r")
        assertTrue(r.message.isNotEmpty())
    }

    @Test
    fun tailscaleIpv4BareAndCleartextSchemesNormalizeToWsAudioUrl() {
        val bare = valid("100.101.102.103:17862")
        assertEquals("ws://100.101.102.103:17862/audio", bare.wsUrl)
        assertEquals("http://100.101.102.103:17862", bare.httpBase)
        assertTrue(bare.isCleartext)

        assertEquals(bare.wsUrl, valid("ws://100.101.102.103:17862").wsUrl)
        assertEquals(bare.wsUrl, valid("http://100.101.102.103:17862/").wsUrl)
        assertEquals(bare.wsUrl, valid("  ws://100.101.102.103:17862/audio  ").wsUrl)
        assertEquals("http://100.101.102.103:17862", valid("http://100.101.102.103:17862/audio").httpBase)
    }

    @Test
    fun defaultPortIs17862ForCleartextAnd443ForTls() {
        assertEquals("ws://100.64.0.1:17862/audio", valid("100.64.0.1").wsUrl)
        assertEquals("ws://100.64.0.1:17862/audio", valid("ws://100.64.0.1").wsUrl)
        assertEquals("ws://100.64.0.1:17862/audio", valid("http://100.64.0.1").wsUrl)
        val tls = valid("wss://gateway.example.com")
        assertEquals("wss://gateway.example.com:443/audio", tls.wsUrl)
        assertEquals("https://gateway.example.com:443", tls.httpBase)
        assertFalse(tls.isCleartext)
        assertEquals("https://gateway.example.com:8443", valid("https://gateway.example.com:8443").httpBase)
        assertEquals("ws://100.64.0.1:80/audio", valid("ws://100.64.0.1:80").wsUrl)
    }

    @Test
    fun cleartextTailscaleRangesBoundaries() {
        // 100.64.0.0/10 = 100.64.0.0 .. 100.127.255.255
        valid("ws://100.64.0.0:17862")
        valid("ws://100.64.0.1:17862")
        valid("ws://100.127.255.254:17862")
        invalid("ws://100.63.255.255:17862")
        invalid("ws://100.128.0.1:17862")
        invalid("ws://100.0.0.1:17862")
        invalid("ws://99.64.0.1:17862")
        // LAN, public, and CGNAT-adjacent addresses are not allowed in cleartext.
        invalid("ws://192.168.1.20:17862")
        invalid("ws://10.0.0.5:17862")
        invalid("ws://172.16.0.1:17862")
        invalid("ws://8.8.8.8:17862")
        invalid("ws://example.com:17862")
        invalid("http://example.com")
        // But they are fine over TLS.
        valid("wss://example.com:17862")
        valid("https://192.168.1.20:17862")
    }

    @Test
    fun cleartextTailscaleIpv6MagicDnsAndLoopback() {
        val v6 = valid("ws://[fd7a:115c:a1e0::1]:17862")
        assertEquals("ws://[fd7a:115c:a1e0::1]:17862/audio", v6.wsUrl)
        valid("http://[fd7a:115c:a1e0:ab12::2]:17862")
        invalid("ws://[2001:db8::1]:17862")
        invalid("ws://[fe80::1]:17862")
        valid("wss://[2001:db8::1]")

        valid("ws://host.tail1234.ts.net:17862")
        valid("ws://host.tail1234.ts.net")
        invalid("ws://ts.net:17862")
        invalid("ws://evil-ts.net:17862")
        invalid("ws://tail1234.ts.net.evil.com:17862")

        valid("ws://127.0.0.1:17862")
        valid("http://127.0.0.1:17862/audio")
        valid("ws://localhost:17862")
        valid("ws://[::1]:17862")
        invalid("ws://127.0.0.2:17862")
        invalid("ws://0.0.0.0:17862")
    }

    @Test
    fun rejectsTokenSmugglingPathsQueriesFragmentsUserInfo() {
        invalid("ws://100.64.0.1:17862/audio?token=mlg_secret")
        invalid("ws://100.64.0.1:17862?token=mlg_secret")
        invalid("ws://100.64.0.1:17862#fragment")
        invalid("ws://user:pass@100.64.0.1:17862")
        invalid("ws://100.64.0.1:17862/other")
        invalid("ws://100.64.0.1:17862/audio/extra")
        invalid("ws://100.64.0.1:17862/audio/")
        invalid("wss://example.com/other")
        valid("wss://example.com/audio")
        valid("https://example.com/")
    }

    @Test
    fun rejectsInvalidOrUnsupportedInput() {
        invalid("")
        invalid("   ")
        invalid("ftp://100.64.0.1:17862")
        invalid("ws://")
        invalid("ws:// 100.64.0.1:17862")
        invalid("ws://100.64.0.1:17862 /audio")
        invalid("ws://100.64.0.1:99999")
        invalid("ws://100.64.0.1:0")
        invalid("ws://100.64.0.1:abc")
        invalid("ws://[fd7a:115c:a1e0::1")
        invalid("ws://100.64.0.1:17862/a\nudio")
        invalid("ws://100.64.0.1:17862/audio?")
    }

    @Test
    fun tokenRulesRejectEmptyWhitespaceAndControlCharacters() {
        val good = "mlg_" + "A".repeat(43)
        assertNull(TokenRules.validate(good))
        assertTrue(TokenRules.looksLikeHostToken(good))
        assertTrue(TokenRules.looksLikeHostToken("mlg_" + "a-_9".repeat(10) + "abc"))
        assertFalse(TokenRules.looksLikeHostToken("mlg_short"))
        assertFalse(TokenRules.looksLikeHostToken("other_" + "A".repeat(42)))
        assertTrue(TokenRules.validate("").isNullOrEmpty().not())
        assertTrue(TokenRules.validate("bad token").isNullOrEmpty().not())
        assertTrue(TokenRules.validate("bad\ntoken").isNullOrEmpty().not())
        assertTrue(TokenRules.validate("bad\ttoken").isNullOrEmpty().not())
        assertTrue(TokenRules.validate("x".repeat(513)).isNullOrEmpty().not())
        // A non-mlg token is not rejected by validate(): the Host decides validity.
        assertNull(TokenRules.validate("test-token-123"))
    }
}
