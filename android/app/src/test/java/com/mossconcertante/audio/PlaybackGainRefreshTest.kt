package com.mossconcertante.audio

import com.mossconcertante.protocol.Receipt
import com.mossconcertante.protocol.ServerFrame
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Fix-playback-review tests for the JVM-testable playback engine:
 *  - M-1: the per-chunk gain refresh hook is still called for every chunk written to a reused
 *    track, but the app-side gain is now a CONSTANT per usage cap: 0.25 for
 *    USAGE_VOICE_COMMUNICATION and 1.0 for USAGE_MEDIA. Volume-key changes are left entirely
 *    to the platform (STREAM_VOICE_CALL built-in, STREAM_BLUETOOTH_SCO on Bluetooth SCO), so
 *    no app-side index scaling happens; the three stream volumes remain diagnostics evidence.
 *  - M-3: playbackUsageSwitches counts successful builds whose usage differs from the
 *    previous built track (not "usage-switch" closes).
 *  - L-1: with no live track the gain diagnostics are -1 (unknown), and the built-usage mask
 *    / expected usage still describe what this call did.
 *  - New diagnostics: usage vs. real routed output consistency.
 */
class PlaybackGainRefreshTest {

    private class RecordingListener : PlaybackListener {
        val receipts = CopyOnWriteArrayList<Receipt>()
        val problems = CopyOnWriteArrayList<String>()
        val createdRates = CopyOnWriteArrayList<Int>()
        val diagnostics = CopyOnWriteArrayList<PlaybackDiagnostics>()

        override fun onReceipt(gen: Long, receipt: Receipt) {
            receipts.add(receipt)
        }

        override fun onPlaybackActive(active: Boolean) {}

        override fun onPlaybackProblem(message: String) {
            problems.add(message)
        }

        override fun onAudioTrackCreated(sampleRate: Int) {
            createdRates.add(sampleRate)
        }

        override fun onPlaybackDiagnostics(diag: PlaybackDiagnostics) {
            diagnostics.add(diag)
        }

        fun playedChunkIds(): List<String> =
            receipts.filterIsInstance<Receipt.Played>().map { it.chunkId }
    }

    private class Harness(
        private val volumes: () -> PlaybackStreamVolumes = { PlaybackStreamVolumes() },
        applyGain: Boolean = false,
    ) {
        val clock = VirtualClock(1_000L)
        val listener = RecordingListener()
        val logs = CopyOnWriteArrayList<String>()
        val factory = FakeAudioTrackFactory(
            clock = clock,
            sdkInt = 31,
            applyGainToWritten = applyGain,
        )
        val engine = PlaybackEngine(
            listener = listener,
            trackFactory = factory,
            clock = { clock.nowMs() },
            sleeper = { ms ->
                clock.advance(ms)
                try {
                    Thread.sleep(1)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            },
            logger = { line -> logs.add(line) },
            streamVolumes = volumes,
        )

        fun start(gen: Long = 1L) {
            engine.onConnected(gen)
            engine.start()
        }

        fun close() {
            engine.release()
        }
    }

    private fun patternPcm(frames: Int, amplitude: Int = 8_000): ByteArray {
        val out = ByteArray(frames * 2)
        for (i in 0 until frames) {
            val v = if (i % 2 == 0) amplitude else -amplitude
            out[i * 2] = (v and 0xFF).toByte()
            out[i * 2 + 1] = ((v shr 8) and 0xFF).toByte()
        }
        return out
    }

    private fun frameFor(chunkId: String, pcm: ByteArray, runId: String = "r1"): ServerFrame.Audio =
        ServerFrame.Audio(
            data = Base64.getEncoder().encodeToString(pcm),
            sampleRate = 24_000,
            chunkId = chunkId,
            runId = runId,
            turnId = "t1",
            last = false,
            scopeEnd = false,
            dropped = 0,
        )

    private fun waitUntil(what: String, timeoutMs: Long = 10_000L, cond: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (cond()) return
            Thread.sleep(2)
        }
        assertTrue("timed out waiting for: $what", cond())
    }

    private fun samplesOf(pcm: ByteArray, offset: Int = 0): List<Int> =
        (offset until pcm.size - 1 step 2).map { i ->
            ((pcm[i].toInt() and 0xFF) or (pcm[i + 1].toInt() shl 8)).toShort().toInt()
        }

    private fun maxAbs(list: List<Int>): Int = list.maxOfOrNull { kotlin.math.abs(it) } ?: 0

    @Test
    fun voiceCommunicationGainStaysAtConstantCapAcrossVolumeChangesOnReusedTrack() {
        var vc = 0
        val h = Harness(
            volumes = {
                PlaybackStreamVolumes(
                    voiceCallVolume = vc, voiceCallVolumeMax = 15,
                    musicVolume = 0, musicVolumeMax = 15,
                    scoVolume = -1, scoVolumeMax = -1,
                )
            },
            applyGain = true,
        )
        try {
            val pcm = patternPcm(frames = 1_200, amplitude = 8_000)
            h.engine.onConnected(1)
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION)
            h.engine.onAudioFrame(1, frameFor("c1", pcm))
            h.engine.start()
            waitUntil("c1 written while the voice-call volume is 0") {
                h.listener.playedChunkIds() == listOf("c1")
            }
            assertEquals("one track created", 1, h.factory.created.size)
            val sink = h.factory.created[0]
            val created = h.factory.createCalls[0]
            assertEquals(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, created.usage)
            // App-side gain is the constant 0.25 cap even at STREAM_VOICE_CALL index 0: the
            // app must NOT multiply by 0 (the platform mutes its own stream at index 0).
            assertEquals(0.25f, created.pcmGain, 1e-6f)
            assertEquals(250, sink.pcmGainPermille)
            val firstChunk = sink.writtenBytes.copyOfRange(0, pcm.size)
            assertEquals("index=0 on VC: app gain stays 0.25 (8000 * 0.25 = 2000)", 2_000, maxAbs(samplesOf(firstChunk)))
            waitUntil("diagnostics show the constant 250 permille gain and vc=0 evidence") {
                h.listener.diagnostics.lastOrNull()?.let {
                    it.playbackUsage == CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION &&
                        it.playbackPcmGainPermille == 250 && it.playbackGainCapPermille == 250 &&
                        it.playbackVoiceCallVolume == 0
                } == true
            }

            // User turns the call volume up to 6/15. The app-side gain must stay 0.25; the
            // platform applies the call-volume step itself. c2 arrives inside the idle grace
            // -> the SAME track is reused (no rebuild) and the volume evidence is refreshed.
            vc = 6
            val pcm2 = patternPcm(frames = 1_200, amplitude = 8_000)
            h.engine.onAudioFrame(1, frameFor("c2", pcm2))
            waitUntil("c2 played after the volume increase") {
                h.listener.playedChunkIds() == listOf("c1", "c2")
            }
            assertEquals("M-1: reused track, no rebuild for a volume change", 1, h.factory.created.size)
            assertEquals("app gain does not follow STREAM_VOICE_CALL", 250, sink.pcmGainPermille)
            assertTrue("no app-side gain change is recorded for a volume key", sink.gainChanges.isEmpty())
            val written = sink.writtenBytes
            assertEquals("c1+c2 written on the same sink", pcm.size + pcm2.size, written.size)
            val secondChunk = samplesOf(written, offset = pcm.size)
            assertEquals("c2 scaled by 0.25 exactly once", 2_000, maxAbs(secondChunk))
            // 8000 * 0.25 = 2000; double application would be 500, index-mapped 0.1 would be 800.
            assertFalse(secondChunk.any { kotlin.math.abs(it) == 500 })
            assertFalse(secondChunk.any { kotlin.math.abs(it) == 800 })
            waitUntil("diagnostics keep the constant gain while vc evidence refreshes to 6") {
                h.listener.diagnostics.lastOrNull()?.let {
                    it.playbackUsage == CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION &&
                        it.playbackPcmGainPermille == 250 &&
                        it.playbackVoiceCallVolume == 6
                } == true
            }
            assertTrue(
                "no gain-update log for a volume key (app gain is constant)",
                h.logs.none { it.startsWith("gain-update track#1") },
            )

            // Raise to max (15/15): app-side gain is STILL constant 250 permille on the same
            // reused track; the volume evidence refreshes again.
            vc = 15
            val pcm3 = patternPcm(frames = 1_200, amplitude = 8_000)
            h.engine.onAudioFrame(1, frameFor("c3", pcm3))
            h.engine.onAudioEnd(1, "r1")
            waitUntil("c3 and playedRun after the second volume increase") {
                h.listener.receipts.any { it is Receipt.PlayedRun }
            }
            assertEquals(listOf("c1", "c2", "c3"), h.listener.playedChunkIds())
            assertEquals("still one track (no rebuild jitter)", 1, h.factory.created.size)
            assertEquals(250, sink.pcmGainPermille)
            val thirdChunk = samplesOf(sink.writtenBytes, offset = pcm.size + pcm2.size)
            assertEquals("c3 scaled by 0.25 exactly once", 2_000, maxAbs(thirdChunk))
            waitUntil("final diagnostics show constant gain and vc=15 evidence") {
                h.listener.diagnostics.lastOrNull()?.let {
                    it.playbackPcmGainPermille == 250 && it.playedChunks == 3L &&
                        it.playbackVoiceCallVolume == 15
                } == true
            }
            assertTrue("no frames lost", sink.writtenBytes.size == pcm.size * 3)
            assertTrue("no playback problem", h.listener.problems.none { it.contains("停止推进") || it.contains("无法以") })
        } finally {
            h.close()
        }
    }

    @Test
    fun mediaVariantAppGainIsConstantCapAtEveryMediaVolumeIncludingZeroAndReadFailure() {
        val cases = listOf(
            "muted index=0" to PlaybackStreamVolumes(musicVolume = 0, musicVolumeMax = 15),
            "minimum index=1" to PlaybackStreamVolumes(musicVolume = 1, musicVolumeMax = 15),
            "index=3" to PlaybackStreamVolumes(musicVolume = 3, musicVolumeMax = 15),
            "index=9" to PlaybackStreamVolumes(musicVolume = 9, musicVolumeMax = 15),
            "max index=15" to PlaybackStreamVolumes(musicVolume = 15, musicVolumeMax = 15),
            "max=0 unknown" to PlaybackStreamVolumes(musicVolume = 7, musicVolumeMax = 0),
            "read failure (-1/-1)" to PlaybackStreamVolumes(musicVolume = -1, musicVolumeMax = -1),
        )
        for ((label, volumes) in cases) {
            val h = Harness(volumes = { volumes }, applyGain = true)
            try {
                val pcm = patternPcm(frames = 1_200, amplitude = 8_000)
                h.engine.onConnected(1)
                h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_MEDIA)
                h.engine.onAudioFrame(1, frameFor("m1", pcm))
                h.engine.start()
                waitUntil("$label: chunk played") {
                    h.listener.playedChunkIds() == listOf("m1")
                }
                val call = h.factory.createCalls.single()
                assertEquals("$label: usage", CallAudioPathPolicy.USAGE_MEDIA, call.usage)
                assertEquals("$label: H-1 app-side gain is the constant cap 1.0", 1.0f, call.pcmGain, 1e-6f)
                val sink = h.factory.created.single()
                assertEquals("$label: sink gain permille", 1000, sink.pcmGainPermille)
                assertTrue(
                    "$label: app never attenuates MEDIA, even at index=0 or read failure",
                    samplesOf(sink.writtenBytes).all { it == 8000 || it == -8000 },
                )
                waitUntil("$label: diagnostics") {
                    h.listener.diagnostics.lastOrNull()?.let {
                        it.playbackUsage == CallAudioPathPolicy.USAGE_MEDIA &&
                            it.playbackPcmGainPermille == 1000 &&
                            it.playbackGainCapPermille == 1000 &&
                            it.playbackTrackGainPermille == 1000 &&
                            it.playbackExpectedUsage == CallAudioPathPolicy.USAGE_MEDIA &&
                            it.playbackUsageBuiltMask == 1
                    } == true
                }
            } finally {
                h.close()
            }
        }
    }

    @Test
    fun noTrackGainDiagnosticsAreUnknownAndBuiltUsageHistorySurvivesTrackClose() {
        val volumes = PlaybackStreamVolumes(
            voiceCallVolume = 6, voiceCallVolumeMax = 15,
            musicVolume = 9, musicVolumeMax = 15,
            scoVolume = 3, scoVolumeMax = 15,
        )
        val h = Harness(volumes = { volumes })
        try {
            h.engine.onConnected(1)
            waitUntil("no-track diagnostics emitted on connect") {
                h.listener.diagnostics.lastOrNull()?.playbackUsageBuiltMask == 0
            }
            val none = h.listener.diagnostics.last()!!
            assertEquals("no track -> usage 0", 0, none.playbackUsage)
            assertEquals("L-1: no track -> track gain unknown", -1, none.playbackTrackGainPermille)
            assertEquals("L-1: no track -> PCM gain unknown", -1, none.playbackPcmGainPermille)
            assertEquals("L-1: no track -> cap unknown (-1, not 250)", -1, none.playbackGainCapPermille)
            assertEquals("expected usage is the engine's current selection", CallAudioPathPolicy.PLAYBACK_USAGE, none.playbackExpectedUsage)
            assertEquals(0, none.playbackUsageBuiltMask)

            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_MEDIA)
            val pcm = patternPcm(frames = 1_200, amplitude = 8_000)
            h.engine.onAudioFrame(1, frameFor("h1", pcm))
            h.engine.start()
            waitUntil("headset track built and played") {
                h.listener.playedChunkIds() == listOf("h1")
            }
            waitUntil("live track diagnostics") {
                h.listener.diagnostics.lastOrNull()?.let {
                    it.playbackUsage == CallAudioPathPolicy.USAGE_MEDIA &&
                        it.playbackPcmGainPermille == 1000 &&
                        it.playbackGainCapPermille == 1000 &&
                        it.playbackTrackGainPermille == 1000 &&
                        it.playbackUsageBuiltMask == 1 &&
                        it.playbackExpectedUsage == CallAudioPathPolicy.USAGE_MEDIA
                } == true
            }
            // Force the 1.5 s idle grace to elapse in virtual time: the track is closed.
            h.clock.advance(2_000L)
            waitUntil("track closed -> no-track diagnostics") {
                h.listener.diagnostics.lastOrNull()?.let {
                    it.playbackUsage == 0 && it.playbackPcmGainPermille == -1
                } == true
            }
            val closed = h.listener.diagnostics.last()!!
            assertEquals(0, closed.playbackUsage)
            assertEquals(-1, closed.playbackTrackGainPermille)
            assertEquals(-1, closed.playbackPcmGainPermille)
            assertEquals(-1, closed.playbackGainCapPermille)
            assertEquals("built-usage history keeps the MEDIA evidence", 1, closed.playbackUsageBuiltMask)
            assertEquals("expected usage survives", CallAudioPathPolicy.USAGE_MEDIA, closed.playbackExpectedUsage)
            assertEquals("no close-only usage switch counted", 0L, closed.playbackUsageSwitches)
        } finally {
            h.close()
        }
    }

    @Test
    fun usageSwitchIsCountedOnlyWhenANewUsageTrackIsBuilt() {
        // (a) "只关不建" used to over-count at close(reason=usage-switch).
        val volumes = PlaybackStreamVolumes(
            voiceCallVolume = 6, voiceCallVolumeMax = 15,
            musicVolume = 9, musicVolumeMax = 15, scoVolume = 3, scoVolumeMax = 15,
        )
        val h = Harness(volumes = { volumes })
        try {
            val pcm = patternPcm(frames = 1_200, amplitude = 8_000)
            h.engine.onConnected(1)
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_MEDIA)
            h.engine.onAudioFrame(1, frameFor("c1", pcm))
            h.engine.start()
            waitUntil("media track played") { h.listener.playedChunkIds() == listOf("c1") }
            waitUntil("media usage observed") {
                h.listener.diagnostics.lastOrNull()?.playbackUsageBuiltMask == 1
            }
            // Switch while idle: the old track is closed immediately, but no new track is built yet.
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION)
            waitUntil("old track closed without building a new one") {
                h.listener.diagnostics.lastOrNull()?.let {
                    it.playbackUsage == 0 && it.playbackPcmGainPermille == -1
                } == true
            }
            assertEquals("closing a track is NOT a usage switch", 0L, h.listener.diagnostics.last()!!.playbackUsageSwitches)
            assertEquals("only MEDIA was ever built", 1, h.listener.diagnostics.last()!!.playbackUsageBuiltMask)
            assertTrue(h.logs.any { it.contains("usage-switch: closing") })
            Thread.sleep(60)
            assertEquals("still 0 without a new track", 0L, h.listener.diagnostics.last()!!.playbackUsageSwitches)

            // Now the next chunk really builds a VC track -> exactly one switch, history mask 3.
            h.engine.onAudioFrame(1, frameFor("c2", pcm))
            waitUntil("new VC track played") { h.listener.playedChunkIds() == listOf("c1", "c2") }
            waitUntil("build-time switch counted") {
                h.listener.diagnostics.lastOrNull()?.let {
                    it.playbackUsage == CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION &&
                        it.playbackUsageSwitches == 1L &&
                        it.playbackUsageBuiltMask == 3
                } == true
            }
            assertEquals(
                listOf(CallAudioPathPolicy.USAGE_MEDIA, CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION),
                h.factory.createCalls.map { it.usage }.toList(),
            )
        } finally {
            h.close()
        }
    }

    @Test
    fun usageSwitchIsNotMissedWhenTheOldTrackClosedForIdleGraceOrRate() {
        // (b) "漏计": old track closed by idle-grace-expired (not reason=usage-switch), then a
        // new track with a different usage is built -> must count 1.
        val volumes = PlaybackStreamVolumes(
            voiceCallVolume = 6, voiceCallVolumeMax = 15,
            musicVolume = 9, musicVolumeMax = 15, scoVolume = 3, scoVolumeMax = 15,
        )
        val h = Harness(volumes = { volumes })
        try {
            val pcm = patternPcm(frames = 1_200, amplitude = 8_000)
            h.engine.onConnected(1)
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_MEDIA)
            h.engine.onAudioFrame(1, frameFor("c1", pcm))
            h.engine.start()
            waitUntil("media track played") { h.listener.playedChunkIds() == listOf("c1") }
            h.clock.advance(2_000L)
            waitUntil("track closed by idle grace") {
                h.listener.diagnostics.lastOrNull()?.let {
                    it.playbackUsage == 0 && it.playbackUsageBuiltMask == 1
                } == true
            }
            assertTrue("closed for idle grace, not usage-switch", h.logs.any { it.contains("close reason=idle-grace-expired") })
            assertEquals(0L, h.listener.diagnostics.last()!!.playbackUsageSwitches)

            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION)
            h.engine.onAudioFrame(1, frameFor("c2", pcm))
            waitUntil("new usage track built after idle close") {
                h.listener.diagnostics.lastOrNull()?.let {
                    it.playbackUsage == CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION &&
                        it.playbackUsageSwitches == 1L &&
                        it.playbackUsageBuiltMask == 3
                } == true
            }
            waitUntil("c2 played") { h.listener.playedChunkIds() == listOf("c1", "c2") }
            assertEquals(1L, h.listener.diagnostics.last()!!.playbackUsageSwitches)
        } finally {
            h.close()
        }
    }

    @Test
    fun usageOutputMismatchIsDiagnosedOncePerTrackWithoutChangingUsageOrFrames() {
        val h = Harness(
            volumes = {
                PlaybackStreamVolumes(voiceCallVolume = 6, voiceCallVolumeMax = 15, musicVolume = 9, musicVolumeMax = 15)
            },
        )
        try {
            // Route decision says headset (USAGE_MEDIA) but the REAL playback track is routed to
            // the built-in earpiece -> mismatch must be detected and reported, never silently OK.
            h.factory.outputDevice = RouteDeviceRef(id = 37, type = MicDeviceTypes.BUILTIN_EARPIECE)
            val pcm = patternPcm(frames = 1_200, amplitude = 8_000)
            h.engine.onConnected(1)
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_MEDIA)
            h.engine.onAudioFrame(1, frameFor("m1", pcm))
            h.engine.onAudioFrame(1, frameFor("m2", pcm))
            h.engine.start()
            waitUntil("mismatch diagnosed") {
                h.listener.diagnostics.lastOrNull()?.let {
                    it.playbackUsageOutputMismatchCount == 1L &&
                        it.playbackUsageOutputMismatchUsage == CallAudioPathPolicy.USAGE_MEDIA &&
                        it.playbackUsageOutputMismatchOutputType == MicDeviceTypes.BUILTIN_EARPIECE
                } == true
            }
            waitUntil("both chunks played on the same media-usage track") {
                h.listener.playedChunkIds() == listOf("m1", "m2")
            }
            // No automatic correction this round: usage stays as decided, one track, frames intact.
            assertEquals(1, h.factory.created.size)
            assertTrue(h.factory.createCalls.all { it.usage == CallAudioPathPolicy.USAGE_MEDIA })
            val d = h.listener.diagnostics.last { it.playbackUsageOutputMismatchCount == 1L }
            assertEquals(1L, d.playbackUsageOutputMismatchCount)
            assertEquals(CallAudioPathPolicy.USAGE_MEDIA, d.playbackUsage)
            assertEquals(1, d.playbackUsageBuiltMask)
            assertEquals("one track counted once even across repeated samples and chunks", 1L, d.playbackUsageOutputMismatchCount)
            assertTrue(h.logs.any { it.startsWith("usage-output-mismatch track#1") && it.contains("outputType=1") })
            // A later route change (same track now on SCO) must not re-count this track.
            h.factory.created[0].outputDevice = RouteDeviceRef(id = 977, type = MicDeviceTypes.BLUETOOTH_SCO)
            Thread.sleep(60)
            assertEquals(1L, h.listener.diagnostics.last()!!.playbackUsageOutputMismatchCount)
        } finally {
            h.close()
            PlaybackOutputRoute.resetForTest()
        }
    }

    @Test
    fun consistentOrUnknownRealOutputNeverCountsAsMismatch() {
        // usage to output type -> expected mismatch count
        val cases = listOf(
            Triple(CallAudioPathPolicy.USAGE_MEDIA, MicDeviceTypes.BLUETOOTH_SCO, 0L),
            Triple(CallAudioPathPolicy.USAGE_MEDIA, MicDeviceTypes.BLUETOOTH_A2DP, 0L),
            Triple(CallAudioPathPolicy.USAGE_MEDIA, MicDeviceTypes.USB_HEADSET, 0L),
            Triple(CallAudioPathPolicy.USAGE_MEDIA, MicDeviceTypes.WIRED_HEADSET, 0L),
            Triple(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, MicDeviceTypes.BUILTIN_SPEAKER, 0L),
            Triple(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, MicDeviceTypes.BUILTIN_EARPIECE, 0L),
            Triple(CallAudioPathPolicy.USAGE_MEDIA, MicDeviceTypes.BUILTIN_SPEAKER, 1L),
            Triple(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, MicDeviceTypes.BLUETOOTH_A2DP, 1L),
            Triple(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, MicDeviceTypes.BLUETOOTH_SCO, 1L),
            Triple(CallAudioPathPolicy.USAGE_MEDIA, MicDeviceTypes.HDMI, 0L),
            Triple(CallAudioPathPolicy.USAGE_MEDIA, -1, 0L),
        )
        for ((usage, type, expected) in cases) {
            val h = Harness()
            try {
                if (type >= 0) h.factory.outputDevice = RouteDeviceRef(id = 77, type = type)
                val pcm = patternPcm(frames = 600, amplitude = 4_000)
                h.engine.onConnected(1)
                h.engine.setPlaybackUsage(usage)
                h.engine.onAudioFrame(1, frameFor("x1", pcm))
                h.engine.start()
                if (expected > 0L) {
                    waitUntil("mismatch usage=$usage type=$type") {
                        h.listener.diagnostics.lastOrNull()?.let {
                            it.playbackUsageOutputMismatchCount == expected &&
                                it.playbackUsageOutputMismatchUsage == usage &&
                                it.playbackUsageOutputMismatchOutputType == type
                        } == true
                    }
                } else {
                    waitUntil("track played usage=$usage type=$type") {
                        h.listener.playedChunkIds() == listOf("x1")
                    }
                    val d = h.listener.diagnostics.lastOrNull { it.playbackUsage == usage }
                    assertTrue("diagnostics for usage=$usage type=$type", d != null)
                    assertEquals("usage=$usage type=$type must not report a mismatch", 0L, d!!.playbackUsageOutputMismatchCount)
                    assertEquals(-1, d.playbackUsageOutputMismatchOutputType)
                    assertEquals(0, d.playbackUsageOutputMismatchUsage)
                }
            } finally {
                h.close()
                PlaybackOutputRoute.resetForTest()
            }
        }
    }

    @Test
    fun pureOutputClassificationMatchesTheDocumentedRouteClasses() {
        assertEquals(
            CallAudioPathPolicy.PLAYBACK_OUTPUT_CLASS_BUILTIN,
            CallAudioPathPolicy.playbackOutputClass(MicDeviceTypes.BUILTIN_SPEAKER),
        )
        assertEquals(
            CallAudioPathPolicy.PLAYBACK_OUTPUT_CLASS_BUILTIN,
            CallAudioPathPolicy.playbackOutputClass(MicDeviceTypes.BUILTIN_EARPIECE),
        )
        assertEquals(
            CallAudioPathPolicy.PLAYBACK_OUTPUT_CLASS_HEADSET,
            CallAudioPathPolicy.playbackOutputClass(MicDeviceTypes.BLUETOOTH_A2DP),
        )
        assertEquals(
            CallAudioPathPolicy.PLAYBACK_OUTPUT_CLASS_HEADSET,
            CallAudioPathPolicy.playbackOutputClass(MicDeviceTypes.BLUETOOTH_SCO),
        )
        assertEquals(
            CallAudioPathPolicy.PLAYBACK_OUTPUT_CLASS_UNKNOWN,
            CallAudioPathPolicy.playbackOutputClass(MicDeviceTypes.HDMI),
        )
        assertEquals(
            CallAudioPathPolicy.PLAYBACK_OUTPUT_CLASS_UNKNOWN,
            CallAudioPathPolicy.playbackOutputClass(-1),
        )
        assertEquals(true, CallAudioPathPolicy.playbackUsageConsistentWithOutput(CallAudioPathPolicy.USAGE_MEDIA, MicDeviceTypes.BLUETOOTH_A2DP))
        assertEquals(false, CallAudioPathPolicy.playbackUsageConsistentWithOutput(CallAudioPathPolicy.USAGE_MEDIA, MicDeviceTypes.BUILTIN_SPEAKER))
        assertEquals(true, CallAudioPathPolicy.playbackUsageConsistentWithOutput(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, MicDeviceTypes.BUILTIN_EARPIECE))
        assertEquals(false, CallAudioPathPolicy.playbackUsageConsistentWithOutput(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, MicDeviceTypes.BLUETOOTH_SCO))
        assertEquals(null, CallAudioPathPolicy.playbackUsageConsistentWithOutput(CallAudioPathPolicy.USAGE_MEDIA, -1))
        assertEquals(null, CallAudioPathPolicy.playbackUsageConsistentWithOutput(CallAudioPathPolicy.USAGE_MEDIA, MicDeviceTypes.HDMI))
        assertEquals(CallAudioPathPolicy.USAGE_MEDIA, CallAudioPathPolicy.usageForOutputClass(CallAudioPathPolicy.PLAYBACK_OUTPUT_CLASS_HEADSET))
        assertEquals(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, CallAudioPathPolicy.usageForOutputClass(CallAudioPathPolicy.PLAYBACK_OUTPUT_CLASS_BUILTIN))
        assertEquals(CallAudioPathPolicy.USAGE_UNKNOWN, CallAudioPathPolicy.usageForOutputClass(CallAudioPathPolicy.PLAYBACK_OUTPUT_CLASS_UNKNOWN))
    }
}
