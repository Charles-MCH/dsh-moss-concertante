package com.mossconcertante.protocol

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class ProtocolFramesTest {

    private fun pcm(size: Int = 640, seed: Int = 7): ByteArray {
        var x = seed
        return ByteArray(size) {
            x = x * 1103515245 + 12345
            (x ushr 16).toByte()
        }
    }

    @Test
    fun audioFrameUsesCanonicalPaddedBase64AndSafeSeq() {
        val bytes = pcm(640)
        assertEquals(1, 640 % 3) // 640 bytes -> base64 ends with "==" padding
        val json = JSONObject(Wire.encodeAudio(0, bytes))
        assertEquals("audio", json.getString("type"))
        assertEquals(0L, json.getLong("seq"))
        assertTrue(json.get("seq") is Number)
        val data = json.getString("data")
        assertEquals(Base64.getEncoder().encodeToString(bytes), data)
        assertTrue(data.endsWith("=="))
        assertArrayEquals(bytes, Base64.getDecoder().decode(data))
        assertEquals(2, data.count { it == '=' })
        assertFalse(data.contains('\n'))

        val big = JSONObject(Wire.encodeAudio(Protocol.MAX_SAFE_INTEGER, pcm(1024)))
        assertEquals(Protocol.MAX_SAFE_INTEGER, big.getLong("seq"))
        val small = JSONObject(Wire.encodeAudio(1024, pcm(1024)))
        assertEquals(1024L, small.getLong("seq"))
        // 1024 % 3 == 1 -> padding too; 1024 is the largest allowed frame.
        assertTrue(small.getString("data").endsWith("=="))
    }

    @Test
    fun audioFrameRejectsInvalidPcmAndSeqRanges() {
        for (bad in listOf(ByteArray(0), ByteArray(1), ByteArray(3), ByteArray(1026))) {
            try {
                Wire.encodeAudio(0, bad)
                throw AssertionError("expected rejection for ${bad.size} bytes")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
        for (badSeq in listOf(-1L, Protocol.MAX_SAFE_INTEGER + 1)) {
            try {
                Wire.encodeAudio(badSeq, pcm(640))
                throw AssertionError("expected rejection for seq $badSeq")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
        // 640 and 1024 bytes are accepted; an odd size of 641 is not.
        Wire.encodeAudio(5, pcm(640))
        Wire.encodeAudio(6, pcm(1024))
        try {
            Wire.encodeAudio(7, pcm(641))
            throw AssertionError("odd frame accepted")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun playedFrameEchoesAllThreeOriginalIds() {
        val json = JSONObject(Wire.encodePlayed("r-1", "t-1", "c-17"))
        assertEquals("played", json.getString("type"))
        assertEquals("r-1", json.getString("runId"))
        assertEquals("t-1", json.getString("turnId"))
        assertEquals("c-17", json.getString("chunkId"))
        try {
            Wire.encodePlayed("r", "t", "")
            throw AssertionError("empty chunkId accepted")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun playedRunEchoesTurnIdOnlyWhenNonEmpty() {
        val withTurn = JSONObject(Wire.encodePlayedRun("r-1", "t-1"))
        assertEquals("playedRun", withTurn.getString("type"))
        assertEquals("r-1", withTurn.getString("runId"))
        assertEquals("t-1", withTurn.getString("turnId"))

        val withoutTurn = JSONObject(Wire.encodePlayedRun("r-2", null))
        assertEquals("r-2", withoutTurn.getString("runId"))
        assertFalse(withoutTurn.has("turnId"))

        val emptyTurn = JSONObject(Wire.encodePlayedRun("r-3", ""))
        assertFalse(emptyTurn.has("turnId"))

        try {
            Wire.encodePlayedRun("", "t")
            throw AssertionError("empty runId accepted")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun interruptFrameCarriesPlayedMsAndOptionalIds() {
        val full = JSONObject(Wire.encodeInterrupt(1240, "r-1", "t-1"))
        assertEquals("interrupt", full.getString("type"))
        assertEquals(1240L, full.getLong("playedMs"))
        assertEquals("r-1", full.getString("runId"))
        assertEquals("t-1", full.getString("turnId"))

        val anonymous = JSONObject(Wire.encodeInterrupt(0, null, null))
        assertEquals(0L, anonymous.getLong("playedMs"))
        assertFalse(anonymous.has("runId"))
        assertFalse(anonymous.has("turnId"))

        val emptyIds = JSONObject(Wire.encodeInterrupt(5, "", ""))
        assertFalse(emptyIds.has("runId"))
        assertFalse(emptyIds.has("turnId"))

        try {
            Wire.encodeInterrupt(-1, "r", "t")
            throw AssertionError("negative playedMs accepted")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun muteAndPingFramesMatchSchema() {
        val mute = JSONObject(Wire.encodeMute(true))
        assertEquals("mute", mute.getString("type"))
        assertTrue(mute.getBoolean("muted"))
        assertFalse(JSONObject(Wire.encodeMute(false)).getBoolean("muted"))

        val ping = JSONObject(Wire.encodePing(1730000000123L))
        assertEquals("ping", ping.getString("type"))
        assertEquals(1730000000123L, ping.getLong("t"))
        assertTrue(ping.get("t") is Number)
    }

    @Test
    fun receiptToWireFrameMapping() {
        assertEquals(
            "played",
            JSONObject(Receipt.Played("r", "t", "c").toWireFrame()).getString("type"),
        )
        val run = JSONObject(Receipt.PlayedRun("r", null).toWireFrame())
        assertEquals("playedRun", run.getString("type"))
        assertFalse(run.has("turnId"))
        // Fractional rendered ms are floored so the client never overstates played time.
        val stop = JSONObject(Receipt.Interrupt(1240.9, "r", "t").toWireFrame())
        assertEquals("interrupt", stop.getString("type"))
        assertEquals(1240L, stop.getLong("playedMs"))
        val negative = JSONObject(Receipt.Interrupt(-5.0, null, null).toWireFrame())
        assertEquals(0L, negative.getLong("playedMs"))
    }

    @Test
    fun parsesEveryDocumentedServerFrame() {
        assertEquals(ServerFrame.State("attached"), ServerFrames.parse("""{"type":"state","state":"attached"}"""))
        assertEquals(
            ServerFrame.Transcript("assistant", "你好", 1730000000123L),
            ServerFrames.parse("""{"type":"transcript","role":"assistant","text":"你好","at":1730000000123}"""),
        )
        assertEquals(
            ServerFrame.Audio("QUJD", 24000, "c-1", "r-1", "t-1", true),
            ServerFrames.parse("""{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c-1","runId":"r-1","turnId":"t-1","last":true}"""),
        )
        assertEquals(
            ServerFrame.Audio("QUJD", 48000, "c-2", "r-1", "t-1", false),
            ServerFrames.parse("""{"type":"audio","data":"QUJD","sampleRate":48000,"chunkId":"c-2","runId":"r-1","turnId":"t-1"}"""),
        )
        assertEquals(ServerFrame.AudioEnd("r-1"), ServerFrames.parse("""{"type":"audioEnd","runId":"r-1"}"""))
        // M-4: optional dropped count on audioEnd (absent => 0, old shape stays identical).
        assertEquals(ServerFrame.AudioEnd("r-1", 0), ServerFrames.parse("""{"type":"audioEnd","runId":"r-1"}"""))
        assertEquals(ServerFrame.AudioEnd("r-1", 0), ServerFrames.parse("""{"type":"audioEnd","runId":"r-1","dropped":0}"""))
        assertEquals(ServerFrame.AudioEnd("r-1", 3), ServerFrames.parse("""{"type":"audioEnd","runId":"r-1","dropped":3}"""))
        assertEquals(
            ServerFrame.InteractionResolved("req-1"),
            ServerFrames.parse("""{"type":"interactionResolved","requestId":"req-1"}"""),
        )
        assertEquals(ServerFrame.Pong(1730000000123.0), ServerFrames.parse("""{"type":"pong","t":1730000000123}"""))
        assertEquals(ServerFrame.Pong(null), ServerFrames.parse("""{"type":"pong"}"""))
        assertEquals(
            ServerFrame.ServerError("audio-seq", "已接受的最大 seq=4"),
            ServerFrames.parse("""{"type":"error","code":"audio-seq","message":"已接受的最大 seq=4"}"""),
        )
        assertEquals(ServerFrame.ServerError("bad-frame", ""), ServerFrames.parse("""{"type":"error","code":"bad-frame"}"""))
        assertEquals(ServerFrame.Unknown("future-type"), ServerFrames.parse("""{"type":"future-type","x":1}"""))
    }

    @Test
    fun parsesInteractionWithRawPayloadObjectAndString() {
        val raw = """{"type":"interaction","req":{"requestId":"q_1","kind":"question","sessionId":"s-1","createdAt":1730000000000,"payload":{"questions":[{"id":"q1","question":"Pick one","options":[{"label":"A"},{"label":"B"}]}]}}}"""
        val frame = ServerFrames.parse(raw)
        assertTrue(frame is ServerFrame.Interaction)
        val req = (frame as ServerFrame.Interaction).request
        assertEquals("q_1", req.requestId)
        assertEquals("question", req.kind)
        assertEquals("s-1", req.sessionId)
        assertNull(req.toolName)
        assertEquals(1730000000000L, req.createdAt)
        assertNotNull(req.payloadJson)
        val payload = JSONObject(req.payloadJson!!)
        assertEquals("Pick one", payload.getJSONArray("questions").getJSONObject(0).getString("question"))

        val approval = ServerFrames.parse(
            """{"type":"interaction","req":{"requestId":"a_1","kind":"approval","sessionId":"s","toolName":"bash","payload":{"toolName":"bash","callId":"c","reason":"r"},"createdAt":1}}""",
        ) as ServerFrame.Interaction
        assertEquals("bash", approval.request.toolName)
        assertEquals("approval", approval.request.kind)
        assertTrue(approval.request.payloadJson!!.contains("\"callId\":\"c\""))

        // Payload sent as a JSON string is kept verbatim.
        val stringPayload = ServerFrames.parse(
            """{"type":"interaction","req":{"requestId":"a_2","kind":"approval","sessionId":"s","payload":"{\"toolName\":\"x\"}"}}""",
        ) as ServerFrame.Interaction
        assertEquals("{\"toolName\":\"x\"}", stringPayload.request.payloadJson)
        assertNull(stringPayload.request.toolName)
    }

    @Test
    fun malformedServerFramesNeverThrow() {
        assertTrue(ServerFrames.parse("not json") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("[]") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("{}") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":5}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"state"}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"transcript","role":"user"}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"audioEnd","runId":""}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"audio","data":"QUJD","sampleRate":0,"chunkId":"c","runId":"r","turnId":"t"}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"audio","data":"QUJD","sampleRate":"16000","chunkId":"c","runId":"r","turnId":"t"}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"","turnId":"t"}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"audio","data":5,"sampleRate":24000,"chunkId":"c","runId":"r","turnId":"t"}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"interaction","req":{"kind":"question"}}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"interactionResolved"}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"error","message":"x"}""") is ServerFrame.Malformed)
        // Missing "last" defaults to false; fractional sampleRate is invalid.
        assertTrue(ServerFrames.parse("""{"type":"audio","data":"QUJD","sampleRate":24000.5,"chunkId":"c","runId":"r","turnId":"t"}""") is ServerFrame.Malformed)
    }

    @Test
    fun downlinkAudioDecodeValidation() {
        val bytes = byteArrayOf(1, 2, 3, 4)
        val encoded = Base64.getEncoder().encodeToString(bytes)
        assertArrayEquals(bytes, ServerFrames.decodeAudio(encoded))
        assertNull(ServerFrames.decodeAudio(""))
        assertNull(ServerFrames.decodeAudio("not base64!!"))
        // Decodes to 3 bytes → odd PCM16 length → rejected.
        assertNull(ServerFrames.decodeAudio(Base64.getEncoder().encodeToString(byteArrayOf(1, 2, 3))))
        assertNull(ServerFrames.decodeAudio("===="))
        // Valid base64 that decodes to zero bytes.
        assertNull(ServerFrames.decodeAudio(""))
    }

    @Test
    fun parsesCredentialRequestAndResolvedFrames() {
        val raw = """{"type":"credential-request","request":{"requestId":" cred_1 ","ref":" MOSS_API_KEY ","reason":"  请录入 MOSS API Key（原因原文保留空白）  ","createdAt":1730000000123,"lastRequestedAt":1730000000456,"notifyCount":2,"caller":{"agentId":"agent-1","sessionId":"sess-1","callId":"call-1","rootCallId":"root-1"}}}"""
        assertEquals(
            ServerFrame.CredentialRequest(
                requestId = "cred_1",
                ref = "MOSS_API_KEY",
                reason = "  请录入 MOSS API Key（原因原文保留空白）  ",
                caller = CredentialCaller("agent-1", "sess-1", "call-1", "root-1"),
                createdAt = 1730000000123L,
                lastRequestedAt = 1730000000456L,
                notifyCount = 2L,
            ),
            ServerFrames.parse(raw),
        )

        // Minimal notice: missing reason -> "", optional metadata omitted.
        assertEquals(
            ServerFrame.CredentialRequest("cred_2", "OPENAI_KEY", ""),
            ServerFrames.parse("""{"type":"credential-request","request":{"requestId":"cred_2","ref":"OPENAI_KEY"}}"""),
        )

        // Wrong-typed optional fields are ignored, not fatal: non-string reason -> "",
        // empty/non-string caller fields dropped, fractional notifyCount floored.
        assertEquals(
            ServerFrame.CredentialRequest(
                requestId = "cred_3",
                ref = "TOKEN_X",
                reason = "",
                caller = CredentialCaller(sessionId = "s-3"),
                createdAt = null,
                lastRequestedAt = null,
                notifyCount = 3L,
            ),
            ServerFrames.parse(
                """{"type":"credential-request","request":{"requestId":"cred_3","ref":"TOKEN_X","reason":42,"createdAt":"yesterday","lastRequestedAt":null,"notifyCount":3.9,"caller":{"agentId":"","sessionId":"s-3","callId":7,"rootCallId":null}}}""",
            ),
        )

        val emptyCaller = ServerFrames.parse(
            """{"type":"credential-request","request":{"requestId":"cred_4","ref":"REF_4","reason":"r","caller":{}}}""",
        ) as ServerFrame.CredentialRequest
        assertNull(emptyCaller.caller)
        val nonObjectCaller = ServerFrames.parse(
            """{"type":"credential-request","request":{"requestId":"cred_4b","ref":"REF_4","reason":"r","caller":"agent-1"}}""",
        ) as ServerFrame.CredentialRequest
        assertNull(nonObjectCaller.caller)
        val negativeCount = ServerFrames.parse(
            """{"type":"credential-request","request":{"requestId":"cred_5","ref":"REF_5","reason":"r","notifyCount":-2}}""",
        ) as ServerFrame.CredentialRequest
        assertNull(negativeCount.notifyCount)

        assertEquals(
            ServerFrame.CredentialRequestResolved("cred_1", "MOSS_API_KEY"),
            ServerFrames.parse("""{"type":"credentialRequestResolved","requestId":" cred_1 ","ref":" MOSS_API_KEY "}"""),
        )
    }

    @Test
    fun credentialRequestFieldsAreClampedToGatewayLimits() {
        val longId = "c".repeat(200)
        val longRef = "R" + "a".repeat(127) // exactly 128 chars, valid ref grammar
        val longReason = "因".repeat(520) // 520 UTF-16 units; gateway slice(0, 500)
        val request = JSONObject()
            .put("requestId", longId)
            .put("ref", longRef)
            .put("reason", longReason)
            .put(
                "caller",
                JSONObject()
                    .put("agentId", "x".repeat(260))
                    .put("sessionId", "s".repeat(200))
                    .put("callId", "c".repeat(201))
                    .put("rootCallId", "r".repeat(199)),
            )
        val frame = ServerFrames.parse(
            JSONObject().put("type", "credential-request").put("request", request).toString(),
        )
        assertTrue(frame is ServerFrame.CredentialRequest)
        val parsed = frame as ServerFrame.CredentialRequest
        assertEquals(longId, parsed.requestId)
        assertEquals(longRef, parsed.ref)
        assertEquals(500, parsed.reason.length)
        assertEquals("因".repeat(500), parsed.reason)
        val caller = parsed.caller!!
        assertEquals("x".repeat(200), caller.agentId)
        assertEquals("s".repeat(200), caller.sessionId)
        assertEquals("c".repeat(200), caller.callId)
        assertEquals("r".repeat(199), caller.rootCallId)

        // A surrogate pair straddling the 500-unit boundary is dropped rather than split.
        val clipped = ServerFrames.parse(
            JSONObject().put("type", "credential-request").put(
                "request",
                JSONObject().put("requestId", "c1").put("ref", "REF").put("reason", "a".repeat(499) + "😀"),
            ).toString(),
        ) as ServerFrame.CredentialRequest
        assertEquals("a".repeat(499), clipped.reason)

        // Exactly 500 UTF-16 units (including a complete surrogate pair) pass unchanged.
        val exact = "a".repeat(498) + "😀"
        assertEquals(500, exact.length)
        val fits = ServerFrames.parse(
            JSONObject().put("type", "credential-request").put(
                "request",
                JSONObject().put("requestId", "c2").put("ref", "REF").put("reason", exact),
            ).toString(),
        ) as ServerFrame.CredentialRequest
        assertEquals(exact, fits.reason)

        // Boundary-length ids are accepted for both frames.
        val resolved = ServerFrames.parse(
            JSONObject().put("type", "credentialRequestResolved").put("requestId", longId).put("ref", longRef).toString(),
        )
        assertEquals(ServerFrame.CredentialRequestResolved(longId, longRef), resolved)
    }

    @Test
    fun malformedCredentialFramesAreDroppedAndUnknownTypesStayIgnored() {
        val bad = listOf(
            """{"type":"credential-request"}""",
            """{"type":"credential-request","request":null}""",
            """{"type":"credential-request","request":"cred_1"}""",
            """{"type":"credential-request","request":[]}""",
            """{"type":"credential-request","request":{"ref":"REF"}}""",
            """{"type":"credential-request","request":{"requestId":"cred_1"}}""",
            """{"type":"credential-request","request":{"requestId":"","ref":"REF"}}""",
            """{"type":"credential-request","request":{"requestId":"   ","ref":"REF"}}""",
            """{"type":"credential-request","request":{"requestId":5,"ref":"REF"}}""",
            """{"type":"credential-request","request":{"requestId":"cred_1","ref":""}}""",
            """{"type":"credential-request","request":{"requestId":"cred_1","ref":"   "}}""",
            """{"type":"credential-request","request":{"requestId":"cred_1","ref":7}}""",
            // Oversized requestId (>200), oversized ref (>128), and refs outside the credential grammar.
            JSONObject().put("type", "credential-request").put("request", JSONObject().put("requestId", "c".repeat(201)).put("ref", "REF")).toString(),
            JSONObject().put("type", "credential-request").put("request", JSONObject().put("requestId", "cred_1").put("ref", "A".repeat(129))).toString(),
            """{"type":"credential-request","request":{"requestId":"cred_1","ref":"bad ref"}}""",
            """{"type":"credential-request","request":{"requestId":"cred_1","ref":"1ABC"}}""",
            """{"type":"credential-request","request":{"requestId":"cred_1","ref":"A.B"}}""",
            """{"type":"credentialRequestResolved"}""",
            """{"type":"credentialRequestResolved","requestId":"cred_1"}""",
            """{"type":"credentialRequestResolved","ref":"REF"}""",
            """{"type":"credentialRequestResolved","requestId":"","ref":"REF"}""",
            """{"type":"credentialRequestResolved","requestId":"cred_1","ref":""}""",
            """{"type":"credentialRequestResolved","requestId":5,"ref":"REF"}""",
            """{"type":"credentialRequestResolved","requestId":"cred_1","ref":"bad ref"}""",
            JSONObject().put("type", "credentialRequestResolved").put("requestId", "c".repeat(201)).put("ref", "REF").toString(),
            JSONObject().put("type", "credentialRequestResolved").put("requestId", "cred_1").put("ref", "A".repeat(129)).toString(),
        )
        for (raw in bad) {
            val frame = ServerFrames.parse(raw)
            assertTrue("expected Malformed for $raw but got $frame", frame is ServerFrame.Malformed)
        }
        // Unknown frame types remain forward-compatible, including lookalike future names.
        assertEquals(
            ServerFrame.Unknown("credential-request-future"),
            ServerFrames.parse("""{"type":"credential-request-future","request":{"requestId":"x","ref":"Y"}}"""),
        )
        assertEquals(
            ServerFrame.Unknown("credentialRequestResolvedV2"),
            ServerFrames.parse("""{"type":"credentialRequestResolvedV2","requestId":"x","ref":"Y"}"""),
        )
        assertEquals(ServerFrame.Unknown("future-type"), ServerFrames.parse("""{"type":"future-type","x":1}"""))
    }

    @Test
    fun malformedAudioFramesPreserveExtractableRunIdForLedgerTaint() {
        val cases = listOf(
            """{"type":"audio","data":5,"sampleRate":24000,"chunkId":"c","runId":"r-bad","turnId":"t"}""" to "bad-audio-data",
            """{"type":"audio","data":"QUJD","sampleRate":24000,"runId":"r-bad","turnId":"t"}""" to "bad-audio-chunk",
            """{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"r-bad"}""" to "bad-audio-turn",
            """{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"","runId":"r-bad","turnId":"t"}""" to "bad-audio-id",
            """{"type":"audio","data":"QUJD","chunkId":"c","runId":"r-bad","turnId":"t"}""" to "bad-audio-rate",
            """{"type":"audio","data":"QUJD","sampleRate":"16000","chunkId":"c","runId":"r-bad","turnId":"t"}""" to "bad-audio-rate",
            """{"type":"audio","data":"QUJD","sampleRate":0,"chunkId":"c","runId":"r-bad","turnId":"t"}""" to "bad-audio-rate",
            """{"type":"audio","data":"QUJD","sampleRate":16000.5,"chunkId":"c","runId":"r-bad","turnId":"t"}""" to "bad-audio-rate",
            """{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"r-bad","turnId":"t","last":"true"}""" to "bad-audio-last",
            """{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"r-bad","turnId":"t","last":1}""" to "bad-audio-last",
            """{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"r-bad","turnId":"t","last":null}""" to "bad-audio-last",
        )
        for ((raw, reason) in cases) {
            val frame = ServerFrames.parse(raw)
            assertTrue("expected Malformed for $raw but got $frame", frame is ServerFrame.Malformed)
            frame as ServerFrame.Malformed
            assertEquals(reason, frame.reason)
            assertEquals("extractable runId must be preserved for $raw", "r-bad", frame.runId)
        }
    }

    @Test
    fun malformedFramesWithoutExtractableRunIdCarryNullAndLastIsStrictlyBoolean() {
        val noRunId = listOf(
            """{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","turnId":"t"}""",
            """{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"","turnId":"t"}""",
            """{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":7,"turnId":"t"}""",
            """not-json""",
            """{"type":"state","state":""}""",
            """{"type":"audioEnd","runId":""}""",
        )
        for (raw in noRunId) {
            val frame = ServerFrames.parse(raw) as ServerFrame.Malformed
            assertNull("no runId should be extracted from $raw", frame.runId)
        }

        // Missing `last` keeps the documented default false, while explicit booleans round-trip.
        val missing = ServerFrames.parse("""{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"r","turnId":"t"}""")
        assertTrue(missing is ServerFrame.Audio)
        assertFalse((missing as ServerFrame.Audio).last)
        assertEquals(false, (ServerFrames.parse("""{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"r","turnId":"t","last":false}""") as ServerFrame.Audio).last)
        assertEquals(true, (ServerFrames.parse("""{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"r","turnId":"t","last":true}""") as ServerFrame.Audio).last)

        // Present but non-boolean `last` is never silently coerced to false.
        for (bad in listOf("\"false\"", "\"true\"", "1", "0", "null", "[]", "{}")) {
            val frame = ServerFrames.parse("""{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"r","turnId":"t","last":$bad}""")
            assertTrue("last=$bad should be Malformed but was $frame", frame is ServerFrame.Malformed)
            assertEquals("bad-audio-last", (frame as ServerFrame.Malformed).reason)
            assertEquals("r", frame.runId)
        }
    }

    @Test
    fun audioScopeEndIsStrictlyBooleanDefaultsFalseAndNeverLeaksIntoLast() {
        val base = """{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"r","turnId":"t""""
        // Missing scopeEnd (old gateway / old shape): defaults to false, last still defaults false.
        val missing = ServerFrames.parse("$base}") as ServerFrame.Audio
        assertFalse("missing scopeEnd must default to false", missing.scopeEnd)
        assertFalse(missing.last)

        val explicitFalse = ServerFrames.parse("$base,\"scopeEnd\":false}") as ServerFrame.Audio
        assertFalse(explicitFalse.scopeEnd)
        assertFalse(explicitFalse.last)

        // Contract: audio.done chunk is delivered with last=false + scopeEnd=true.
        val scopeEndOnly = ServerFrames.parse("$base,\"last\":false,\"scopeEnd\":true}") as ServerFrame.Audio
        assertFalse("scopeEnd must not flip last", scopeEndOnly.last)
        assertTrue(scopeEndOnly.scopeEnd)
        assertEquals(ServerFrame.Audio("QUJD", 24000, "c", "r", "t", last = false, scopeEnd = true), scopeEndOnly)

        // scopeEnd may also accompany last=true; both are independent booleans.
        val both = ServerFrames.parse("$base,\"last\":true,\"scopeEnd\":true}") as ServerFrame.Audio
        assertTrue(both.last)
        assertTrue(both.scopeEnd)
        assertEquals(ServerFrame.Audio("QUJD", 24000, "c", "r", "t", last = true, scopeEnd = true), both)

        // Present but non-boolean scopeEnd is malformed (never coerced to false), and keeps the
        // extractable runId so the playback ledger can taint the run and suppress playedRun.
        for (bad in listOf("\"true\"", "\"false\"", "1", "0", "null", "[]", "{}")) {
            val frame = ServerFrames.parse("$base,\"scopeEnd\":$bad}")
            assertTrue("scopeEnd=$bad should be Malformed but was $frame", frame is ServerFrame.Malformed)
            frame as ServerFrame.Malformed
            assertEquals("bad-audio-scope-end", frame.reason)
            assertEquals("r", frame.runId)
        }
    }

    @Test
    fun audioFrameDroppedIsParsedLenientlyAsDefaultZeroAndIndependentOfScopeEnd() {
        val base = """{"type":"audio","data":"QUJD","sampleRate":24000,"chunkId":"c","runId":"r","turnId":"t""""
        // Missing dropped (old gateway / normal frame): 0.
        val missing = ServerFrames.parse("$base}") as ServerFrame.Audio
        assertEquals(0, missing.dropped)
        assertFalse(missing.scopeEnd)
        assertEquals(0, (ServerFrames.parse("$base,\"dropped\":0}") as ServerFrame.Audio).dropped)

        // Slow-connection M-4 × scopeEnd shape: last=false + scopeEnd=true + dropped>0 must all
        // survive parsing independently.
        val droppedOnScopeEnd = ServerFrames.parse("$base,\"last\":false,\"scopeEnd\":true,\"dropped\":3}") as ServerFrame.Audio
        assertFalse(droppedOnScopeEnd.last)
        assertTrue(droppedOnScopeEnd.scopeEnd)
        assertEquals(3, droppedOnScopeEnd.dropped)
        assertEquals(
            ServerFrame.Audio("QUJD", 24000, "c", "r", "t", last = false, scopeEnd = true, dropped = 3),
            droppedOnScopeEnd,
        )
        // dropped>0 without scopeEnd is parsed too (it must taint the run regardless).
        assertEquals(2, (ServerFrames.parse("$base,\"dropped\":2}") as ServerFrame.Audio).dropped)

        // Lenient parsing (unlike audioEnd.dropped): anything that is not a positive, finite,
        // integer Number is ignored as 0 and never turns the audio frame into Malformed.
        for (bad in listOf("null", "\"3\"", "\"abc\"", "true", "1.5", "-2", "-1", "[]", "{}", "99999999999999999999")) {
            val frame = ServerFrames.parse("$base,\"scopeEnd\":true,\"dropped\":$bad}")
            assertTrue("dropped=$bad must stay a valid Audio frame, got $frame", frame is ServerFrame.Audio)
            frame as ServerFrame.Audio
            assertEquals("dropped=$bad must be ignored as 0", 0, frame.dropped)
            assertTrue("scopeEnd must still parse when dropped=$bad", frame.scopeEnd)
        }
    }

    @Test
    fun interactionFrameParsesOptionalHostIntentAndKeepsOuterApprovalKind() {
        val raw = """
            {"type":"interaction","req":{
              "requestId":"intent_1","kind":"approval","sessionId":"s-1","toolName":"voice_ask",
              "payload":{"questions":[{"id":"q1","question":"Approve?","options":[{"label":"Approve plan"},{"label":"Revise"}]}]},
              "questions":[{"id":"q1","question":"Approve?","intent":{"kind":"plan-review"}}],
              "forwardedToMoss":false,"createdAt":1730000000123,
              "intent":{"kind":"approval","approve":"Approve plan","reject":"Revise",
                        "remember":{"approve":"Always approve plans","reject":"Always revise plans"},
                        "subject":{"name":"Plan A","icon":"doc"},"display":"Review Plan A","valid":true}
            }}
        """.trimIndent()
        val frame = ServerFrames.parse(raw)
        assertTrue(frame is ServerFrame.Interaction)
        val req = (frame as ServerFrame.Interaction).request
        assertEquals("intent_1", req.requestId)
        // Outer kind stays approval even though payload/q retain the original questions shape.
        assertEquals("approval", req.kind)
        assertEquals("voice_ask", req.toolName)
        assertEquals(1730000000123L, req.createdAt)
        assertTrue(req.payloadJson!!.contains("\"questions\""))
        val intent = req.intent!!
        assertEquals("approval", intent.kind)
        assertEquals("Approve plan", intent.approve)
        assertEquals("Revise", intent.reject)
        assertEquals("Always approve plans", intent.remember?.approve)
        assertEquals("Always revise plans", intent.remember?.reject)
        assertEquals("Plan A", intent.subject)
        assertEquals("Review Plan A", intent.display)
        assertEquals(true, intent.valid)
        assertTrue(intent.canRemember)

        // Plan-review intent and absent/invalid intent variants.
        val planFrame = ServerFrames.parse(
            """{"type":"interaction","req":{"requestId":"p1","kind":"approval","sessionId":"s","payload":{},"createdAt":1,"intent":{"kind":"plan-review","approve":"Approve","reject":"Request changes","subject":"Plan B","valid":false}}}""",
        ) as ServerFrame.Interaction
        assertEquals("plan-review", planFrame.request.intent!!.kind)
        assertTrue(planFrame.request.intent!!.isPlanReview)
        assertEquals("Plan B", planFrame.request.intent!!.subject)
        assertEquals(false, planFrame.request.intent!!.valid)
        assertNull(planFrame.request.intent!!.remember)

        val plain = ServerFrames.parse(
            """{"type":"interaction","req":{"requestId":"plain","kind":"approval","sessionId":"s","payload":{"toolName":"bash"},"createdAt":1}}""",
        ) as ServerFrame.Interaction
        assertNull(plain.request.intent)
        val badIntent = ServerFrames.parse(
            """{"type":"interaction","req":{"requestId":"bad","kind":"approval","sessionId":"s","payload":{},"createdAt":1,"intent":{"kind":"unknown","approve":"A"}}}""",
        ) as ServerFrame.Interaction
        assertNull(badIntent.request.intent)
    }

    @Test
    fun audioEndDroppedMustBeANonNegativeIntegerWhenPresent() {
        assertTrue(ServerFrames.parse("""{"type":"audioEnd","runId":"r-1","dropped":-1}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"audioEnd","runId":"r-1","dropped":"2"}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"audioEnd","runId":"r-1","dropped":1.5}""") is ServerFrame.Malformed)
        assertTrue(ServerFrames.parse("""{"type":"audioEnd","runId":"r-1","dropped":true}""") is ServerFrame.Malformed)
        assertEquals(ServerFrame.AudioEnd("r-1", 7), ServerFrames.parse("""{"type":"audioEnd","runId":"r-1","dropped":7.0}"""))
        // dropped alone never rescues a missing runId.
        assertTrue(ServerFrames.parse("""{"type":"audioEnd","dropped":2}""") is ServerFrame.Malformed)
    }

    @Test
    fun stateFrameParsesOptionalCallEpochCallIdAndRecoverableMetadata() {
        // Legacy shape stays identical (all metadata null/false).
        assertEquals(ServerFrame.State("attached"), ServerFrames.parse("""{"type":"state","state":"attached"}"""))
        // M-3 gateway state frame carries monotonic callEpoch + callId.
        assertEquals(
            ServerFrame.State("attached", callEpoch = 12, callId = "call-12"),
            ServerFrames.parse("""{"type":"state","state":"attached","callEpoch":12,"callId":"call-12"}"""),
        )
        // M-2 recoverable backoff state (reconnecting + recoverable:true).
        assertEquals(
            ServerFrame.State("reconnecting", callEpoch = 12, callId = null, recoverable = true),
            ServerFrames.parse("""{"type":"state","state":"reconnecting","callEpoch":12,"callId":null,"recoverable":true}"""),
        )
        // A recoverable `error` state still parses as a normal State frame (not terminal by itself).
        val error = ServerFrames.parse("""{"type":"state","state":"error","recoverable":true}""") as ServerFrame.State
        assertEquals("error", error.state)
        assertTrue(error.recoverable)
        assertNull(error.callEpoch)
        // Invalid optional metadata is ignored leniently; the state itself is never dropped.
        val badMeta = ServerFrames.parse("""{"type":"state","state":"attached","callEpoch":-1,"callId":"","recoverable":"yes"}""")
        assertEquals(ServerFrame.State("attached"), badMeta)
        // Missing state is still malformed regardless of metadata.
        assertTrue(ServerFrames.parse("""{"type":"state","callEpoch":3}""") is ServerFrame.Malformed)
    }

    @Test
    fun stateFrameParsesConnectionScopedMuteOnlyWhenItIsAStrictBoolean() {
        // Per-connection mute shape sent by the Host gateway to each socket.
        val mutedTrue = ServerFrames.parse(
            """{"type":"state","state":"attached","connectionId":4,"muted":true,"explicitMuted":true,"globalMuted":false}""",
        )
        assertEquals(
            ServerFrame.State("attached", muted = true, explicitMuted = true, globalMuted = false, connectionId = 4),
            mutedTrue,
        )
        assertEquals(
            ServerFrame.State("attached", muted = false, connectionId = 4),
            ServerFrames.parse("""{"type":"state","state":"attached","connectionId":4,"muted":false}"""),
        )
        // Combined with M-2/M-3 metadata.
        val combined = ServerFrames.parse(
            """{"type":"state","state":"attached","callEpoch":7,"callId":"c-7","recoverable":false,"connectionId":4,"muted":true}""",
        ) as ServerFrame.State
        assertEquals(7, combined.callEpoch)
        assertEquals("c-7", combined.callId)
        assertEquals(true, combined.muted)
        assertNull(combined.explicitMuted)
        assertNull(combined.globalMuted)
        // Host legacy global layer: effective muted=true, this connection's explicit=false.
        val globalOnly = ServerFrames.parse(
            """{"type":"state","state":"attached","connectionId":4,"muted":true,"explicitMuted":false,"globalMuted":true}""",
        ) as ServerFrame.State
        assertEquals(true, globalOnly.muted)
        assertEquals(false, globalOnly.explicitMuted)
        assertEquals(true, globalOnly.globalMuted)
        // Non-boolean explicit/global values are ignored like an absent field (never coerced).
        val badExplicit = ServerFrames.parse(
            """{"type":"state","state":"attached","muted":true,"explicitMuted":"false","globalMuted":1}""",
        ) as ServerFrame.State
        assertEquals(true, badExplicit.muted)
        assertNull(badExplicit.explicitMuted)
        assertNull(badExplicit.globalMuted)
        // Absent (old Host) or non-boolean stays null: callers must keep the local state.
        for (json in listOf(
            """{"type":"state","state":"attached"}""",
            """{"type":"state","state":"attached","muted":"true"}""",
            """{"type":"state","state":"attached","muted":1}""",
            """{"type":"state","state":"attached","muted":null}""",
            """{"type":"state","state":"attached","muted":{}}""",
        )) {
            val state = ServerFrames.parse(json) as ServerFrame.State
            assertNull("muted must not be coerced for $json", state.muted)
        }
        // Unknown extra fields (e.g. a legacy mutedConnections summary) never substitute for
        // this socket's own muted/explicitMuted fields.
        val otherOnly = ServerFrames.parse(
            """{"type":"state","state":"attached","connectionId":4,"mutedConnections":{"4":false,"5":true}}""",
        ) as ServerFrame.State
        assertNull(otherOnly.muted)
    }

    @Test
    fun stateFrameParsesClientSafeUplinkSummaryOnlyFromValidIdsAndMode() {
        // New Host shape: this connection id + selected uplink source id + mode enum, nothing else.
        val selectedByOther = ServerFrames.parse(
            """{"type":"state","state":"attached","connectionId":4,"muted":true,"explicitMuted":true,"globalMuted":false,"uplink":{"selectedConnectionId":3,"mode":"single"}}""",
        ) as ServerFrame.State
        assertEquals(4, selectedByOther.connectionId)
        assertEquals(UplinkSelection(selectedConnectionId = 3, mode = "single"), selectedByOther.uplink)

        // No source selected yet: explicit null is valid (mode still tells whether anyone is unmuted).
        val noneYet = ServerFrames.parse(
            """{"type":"state","state":"attached","connectionId":4,"uplink":{"selectedConnectionId":null,"mode":"single"}}""",
        ) as ServerFrame.State
        assertEquals(UplinkSelection(selectedConnectionId = null, mode = "single"), noneYet.uplink)
        val modeNone = ServerFrames.parse(
            """{"type":"state","state":"attached","connectionId":4,"uplink":{"selectedConnectionId":null,"mode":"none"}}""",
        ) as ServerFrame.State
        assertEquals("none", modeNone.uplink?.mode)
        val arbitrated = ServerFrames.parse(
            """{"type":"state","state":"attached","connectionId":4,"uplink":{"selectedConnectionId":9,"mode":"arbitrated"}}""",
        ) as ServerFrame.State
        assertEquals(UplinkSelection(9, "arbitrated"), arbitrated.uplink)

        // Old Host / absent uplink: null, never invented or coerced from other fields.
        val oldHost = ServerFrames.parse("""{"type":"state","state":"attached","connectionId":4,"muted":true}""") as ServerFrame.State
        assertNull(oldHost.uplink)
        val extraKeys = ServerFrames.parse(
            """{"type":"state","state":"attached","connectionId":4,"uplink":{"selectedConnectionId":3,"mode":"single","remote":"100.64.0.6","auth":"token"}}""",
        ) as ServerFrame.State
        assertEquals(UplinkSelection(3, "single"), extraKeys.uplink)

        // Malformed uplink (bad mode / bad ids / wrong types) is ignored as a whole (null).
        for (json in listOf(
            """{"type":"state","state":"attached","connectionId":4,"uplink":{"selectedConnectionId":3,"mode":"winner"}}""",
            """{"type":"state","state":"attached","connectionId":4,"uplink":{"selectedConnectionId":3}}""",
            """{"type":"state","state":"attached","connectionId":4,"uplink":{"selectedConnectionId":"3","mode":"single"}}""",
            """{"type":"state","state":"attached","connectionId":4,"uplink":{"selectedConnectionId":0,"mode":"single"}}""",
            """{"type":"state","state":"attached","connectionId":4,"uplink":{"selectedConnectionId":3.5,"mode":"single"}}""",
            """{"type":"state","state":"attached","connectionId":4,"uplink":{"selectedConnectionId":3,"mode":1}}""",
            """{"type":"state","state":"attached","connectionId":4,"uplink":null}""",
            """{"type":"state","state":"attached","connectionId":4,"uplink":"x"}""",
        )) {
            val state = ServerFrames.parse(json) as ServerFrame.State
            assertNull("malformed uplink must not be coerced for $json", state.uplink)
        }
        // Non-numeric / non-positive connectionId is ignored (stays null).
        for (raw in listOf("\"4\"", "0", "-1", "4.5", "true", "null")) {
            val state = ServerFrames.parse("""{"type":"state","state":"attached","connectionId":$raw}""") as ServerFrame.State
            assertNull("connectionId must be a positive integer, got $raw", state.connectionId)
        }
    }
}
