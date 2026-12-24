package com.mossconcertante.audio

import com.mossconcertante.net.ClientDiagnosticsMapper
import com.mossconcertante.protocol.ClientDiagnosticsReport
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * D: bounded first-playback gate diagnostics. Numbers / ASCII enum only, always written on
 * the wire (with 0/"" sentinels when the gate never held playback), sanitized defensively.
 */
class PlaybackGateDiagnosticsTest {

    @Test
    fun recorderStoresActualWaitReasonAndTimeoutFlag() {
        val recorder = CaptureDiagnosticsRecorder()
        var snap = recorder.snapshot()
        assertEquals(0L, snap.playbackGateWaitedMs)
        assertEquals("", snap.playbackGateReason)
        assertEquals(0, snap.playbackGateTimedOut)

        recorder.setPlaybackGate(reason = "bt-route-ready", waitedMs = 650L, timedOut = false)
        snap = recorder.snapshot()
        assertEquals(650L, snap.playbackGateWaitedMs)
        assertEquals("bt-route-ready", snap.playbackGateReason)
        assertEquals(0, snap.playbackGateTimedOut)

        recorder.setPlaybackGate(reason = "timeout", waitedMs = 2_000L, timedOut = true)
        snap = recorder.snapshot()
        assertEquals(2_000L, snap.playbackGateWaitedMs)
        assertEquals("timeout", snap.playbackGateReason)
        assertEquals(1, snap.playbackGateTimedOut)
    }

    @Test
    fun recorderSanitizesReasonAndNeverStoresNegativeWait() {
        val recorder = CaptureDiagnosticsRecorder()
        recorder.setPlaybackGate(reason = "bt-route-pending\u0007/蓝牙" + "x".repeat(120), waitedMs = -50L, timedOut = false)
        val snap = recorder.snapshot()
        assertEquals(0L, snap.playbackGateWaitedMs)
        assertTrue(snap.playbackGateReason.all { it.code in 0x20..0x7E })
        assertTrue(snap.playbackGateReason.length <= 32)
        assertFalse(snap.playbackGateReason.contains("蓝"))
        assertTrue(snap.playbackGateReason.startsWith("bt-route-pending"))
        assertEquals(0, snap.playbackGateTimedOut)
    }

    @Test
    fun wireMapperAlwaysWritesGateFieldsWithNumericAndAsciiBounds() {
        val empty = ClientDiagnosticsMapper.capture(CaptureDiagnostics())
        assertEquals(0L, empty.playbackGateWaitedMs)
        assertEquals("", empty.playbackGateReason)
        assertEquals(0L, empty.playbackGateTimedOut)
        val emptyJson = JSONObject(ClientDiagnosticsReport(capture = empty).encode()).getJSONObject("capture")
        for (key in listOf("playbackGateWaitedMs", "playbackGateReason", "playbackGateTimedOut")) {
            assertTrue("$key must always be written (sentinel when no wait)", emptyJson.has(key))
        }
        assertEquals(0L, emptyJson.getLong("playbackGateWaitedMs"))
        assertEquals("", emptyJson.getString("playbackGateReason"))
        assertEquals(0L, emptyJson.getLong("playbackGateTimedOut"))

        val waiting = ClientDiagnosticsMapper.capture(
            CaptureDiagnostics(playbackGateWaitedMs = 650L, playbackGateReason = "bt-route-ready", playbackGateTimedOut = 0),
        )
        assertEquals(650L, waiting.playbackGateWaitedMs)
        assertEquals("bt-route-ready", waiting.playbackGateReason)
        assertEquals(0L, waiting.playbackGateTimedOut)
        val timedOutJson = JSONObject(
            ClientDiagnosticsReport(
                capture = ClientDiagnosticsMapper.capture(
                    CaptureDiagnostics(playbackGateWaitedMs = 2_000L, playbackGateReason = "timeout", playbackGateTimedOut = 1),
                ),
            ).encode(),
        ).getJSONObject("capture")
        assertEquals(2_000L, timedOutJson.getLong("playbackGateWaitedMs"))
        assertEquals("timeout", timedOutJson.getString("playbackGateReason"))
        assertEquals(1L, timedOutJson.getLong("playbackGateTimedOut"))

        val dirty = ClientDiagnosticsMapper.capture(
            CaptureDiagnostics(
                playbackGateWaitedMs = -7L,
                playbackGateReason = "timeout\u0007/蓝牙" + "y".repeat(100),
                playbackGateTimedOut = 9,
            ),
        )
        assertEquals(0L, dirty.playbackGateWaitedMs)
        assertTrue(dirty.playbackGateReason.all { it.code in 0x20..0x7E })
        assertTrue(dirty.playbackGateReason.length <= 32)
        assertFalse(dirty.playbackGateReason.contains("蓝"))
        assertTrue(dirty.playbackGateReason.startsWith("timeout"))
        assertEquals("flag is normalized to 0/1", 1L, dirty.playbackGateTimedOut)
        val wire = JSONObject(ClientDiagnosticsReport(capture = dirty).encode()).toString()
        assertFalse(wire.contains("蓝牙"))
        assertFalse(wire.contains("\\u0007"))
    }
}
