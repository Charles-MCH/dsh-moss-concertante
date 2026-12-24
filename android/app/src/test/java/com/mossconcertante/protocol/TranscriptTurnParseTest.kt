package com.mossconcertante.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Optional Host `turn` on `transcript` frames. Wire contract: `turn?: string` (raw MOSS turn
 * id, e.g. "1"/"11"); parsing is lenient and converts JSON numbers to strings.
 */
class TranscriptTurnParseTest {

    @Test
    fun transcriptParsesStringTurnVerbatim() {
        val frame = ServerFrames.parse(
            """{"type":"transcript","role":"assistant","text":"你好","at":1730000000123,"turn":"11"}""",
        )
        assertEquals(ServerFrame.Transcript("assistant", "你好", 1730000000123L, "11"), frame)
        val zero = ServerFrames.parse(
            """{"type":"transcript","role":"user","text":"第一回合","at":5,"turn":"0"}""",
        )
        assertEquals(ServerFrame.Transcript("user", "第一回合", 5L, "0"), zero)
    }

    @Test
    fun numericTurnIsConvertedToStringLeniently() {
        val intTurn = ServerFrames.parse("""{"type":"transcript","role":"assistant","text":"x","at":10,"turn":7}""")
        assertEquals("7", (intTurn as ServerFrame.Transcript).turn)
        val integralDouble = ServerFrames.parse("""{"type":"transcript","role":"assistant","text":"x","at":10,"turn":7.0}""")
        assertEquals("7", (integralDouble as ServerFrame.Transcript).turn)
        val zero = ServerFrames.parse("""{"type":"transcript","role":"user","text":"x","at":10,"turn":0}""")
        assertEquals("0", (zero as ServerFrame.Transcript).turn)
    }

    @Test
    fun legacyTranscriptWithoutTurnKeepsNullAndHistoricalEquality() {
        val frame = ServerFrames.parse("""{"type":"transcript","role":"assistant","text":"你好","at":1730000000123}""")
        assertTrue(frame is ServerFrame.Transcript)
        frame as ServerFrame.Transcript
        assertNull(frame.turn)
        assertEquals(ServerFrame.Transcript("assistant", "你好", 1730000000123L), frame)
    }

    @Test
    fun invalidTurnValuesAreIgnoredLenientlyAndNeverMakeTheFrameMalformed() {
        val badTurns = listOf("\"\"", "null", "true", "{}", "[]")
        for (raw in badTurns) {
            val json = """{"type":"transcript","role":"assistant","text":"x","at":10,"turn":$raw}"""
            val frame = ServerFrames.parse(json)
            assertTrue("turn=$raw must stay a valid transcript: $frame", frame is ServerFrame.Transcript)
            assertNull("turn=$raw must be ignored", (frame as ServerFrame.Transcript).turn)
            assertEquals("x", frame.text)
        }
        // Missing turn (old Host / line without a turn) is also valid.
        val noTurn = ServerFrames.parse("""{"type":"transcript","role":"user","text":"x","at":10}""")
        assertNull((noTurn as ServerFrame.Transcript).turn)
    }
}
