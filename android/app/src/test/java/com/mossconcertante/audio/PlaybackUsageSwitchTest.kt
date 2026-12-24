package com.mossconcertante.audio

import com.mossconcertante.protocol.Receipt
import com.mossconcertante.protocol.ServerFrame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Route-dependent playback usage (loud-volume regression fix):
 *  - headset routes switch the AudioTrack to USAGE_MEDIA / STREAM_MUSIC while built-in routes
 *    keep USAGE_VOICE_COMMUNICATION;
 *  - a mid-call usage change never drops frames or receipts: the old track drains first, then
 *    a new track is built with the new usage;
 *  - the application gain is a CONSTANT per-route cap (1.0 for USAGE_MEDIA, 0.25 for
 *    USAGE_VOICE_COMMUNICATION) and never scales with any stream index; the platform owns the
 *    volume keys. Diagnostics/logs reflect the actual track and still report all three stream
 *    volume snapshots as evidence.
 */
class PlaybackUsageSwitchTest {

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

        fun playedChunkIds(): List<String> = receipts.filterIsInstance<Receipt.Played>().map { it.chunkId }
    }

    private class Harness(volumes: () -> PlaybackStreamVolumes = { PlaybackStreamVolumes() }) {
        val clock = VirtualClock(1_000L)
        val listener = RecordingListener()
        val logs = CopyOnWriteArrayList<String>()
        var onLog: ((String) -> Unit)? = null
        val factory = FakeAudioTrackFactory(clock = clock, sdkInt = 31)
        val engine = PlaybackEngine(
            listener = listener,
            trackFactory = factory,
            clock = { clock.nowMs() },
            sleeper = { ms ->
                clock.advance(ms)
                // Keep real time loosely coupled to virtual time so the test thread can switch
                // usage while an idle track is still inside its 1.5 s idle grace.
                try {
                    Thread.sleep(1)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            },
            logger = { line ->
                logs.add(line)
                onLog?.invoke(line)
            },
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

    private fun pcm16(vararg samples: Int): ByteArray {
        val out = ByteArray(samples.size * 2)
        for ((i, s) in samples.withIndex()) {
            out[i * 2] = (s and 0xFF).toByte()
            out[i * 2 + 1] = ((s shr 8) and 0xFF).toByte()
        }
        return out
    }

    /** Non-zero, deterministic PCM pattern (frames samples). */
    private fun patternPcm(frames: Int, amplitude: Int = 8_000): ByteArray {
        val out = ByteArray(frames * 2)
        for (i in 0 until frames) {
            val v = if (i % 2 == 0) amplitude else -amplitude
            out[i * 2] = (v and 0xFF).toByte()
            out[i * 2 + 1] = ((v shr 8) and 0xFF).toByte()
        }
        return out
    }

    /** PCM with hard-clipped samples: 10 of 1000 samples are full-scale/clipped. */
    private fun clippedPcm(frames: Int = 1_000): ByteArray {
        val out = ByteArray(frames * 2)
        for (i in 0 until frames) {
            val v = when {
                i < 5 -> 32767
                i < 10 -> -32768
                i % 2 == 0 -> 1_000
                else -> -1_000
            }
            out[i * 2] = (v and 0xFF).toByte()
            out[i * 2 + 1] = ((v shr 8) and 0xFF).toByte()
        }
        return out
    }

    private fun frameFor(
        chunkId: String,
        pcm: ByteArray,
        runId: String = "r1",
        rate: Int = 24_000,
    ): ServerFrame.Audio = ServerFrame.Audio(
        data = Base64.getEncoder().encodeToString(pcm),
        sampleRate = rate,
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

    private fun stored(list: List<FakePcmSink>): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        for (sink in list) out.write(sink.writtenBytes)
        return out.toByteArray()
    }

    @Test
    fun usageSwitchDrainsOldTrackAndRebuildsWithoutDroppingFramesOrReceipts() {
        val h = Harness()
        try {
            val pcm1 = patternPcm(frames = 24_000, amplitude = 12_000)
            val pcm2 = patternPcm(frames = 2_400, amplitude = 6_000)
            h.engine.onConnected(1)
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION)
            // Switch to media usage while chunk c1 is still being written to track#1. c1 must
            // finish on track#1; c2 must be created with the new usage on a new track.
            h.onLog = { line ->
                if (line.contains("sample first-write track#1")) {
                    h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_MEDIA)
                }
            }
            h.engine.onAudioFrame(1, frameFor("c1", pcm1))
            h.engine.onAudioFrame(1, frameFor("c2", pcm2))
            h.engine.onAudioEnd(1, "r1")
            h.engine.start()

            waitUntil("c1, c2 and playedRun after the usage switch") {
                h.listener.receipts.any { it is Receipt.PlayedRun }
            }
            assertEquals(
                listOf<Receipt>(
                    Receipt.Played("r1", "t1", "c1"),
                    Receipt.Played("r1", "t1", "c2"),
                    Receipt.PlayedRun("r1", "t1"),
                ),
                h.listener.receipts.toList(),
            )
            val sinks = h.factory.created.toList()
            assertEquals("one rebuild for the usage switch", 2, sinks.size)
            assertEquals(
                listOf(
                    CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
                    CallAudioPathPolicy.USAGE_MEDIA,
                ),
                h.factory.createCalls.map { it.usage }.toList(),
            )
            assertEquals("old track rendered exactly chunk c1", pcm1.toList(), sinks[0].writtenBytes.toList())
            assertEquals("new track rendered exactly chunk c2", pcm2.toList(), sinks[1].writtenBytes.toList())
            assertTrue(sinks[0].isReleased)
            assertEquals("no frames dropped", (pcm1 + pcm2).toList(), stored(sinks).toList())
            assertFalse("no playback problem: ${h.listener.problems}", h.listener.problems.any { it.contains("停止推进") || it.contains("无法以") })

            waitUntil("diagnostics report the media-usage track") {
                val d = h.listener.diagnostics.lastOrNull()
                d != null && d.playbackUsage == CallAudioPathPolicy.USAGE_MEDIA && d.playbackUsageSwitches >= 1L
            }
            val d = h.listener.diagnostics.last()!!
            assertEquals(CallAudioPathPolicy.USAGE_MEDIA, d.playbackUsage)
            assertEquals(CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE, d.playbackContentType)
            assertEquals(1L, d.playbackUsageSwitches)
            assertEquals(CallAudioPathPolicy.MAX_PLAYBACK_GAIN_HEADSET_PERMILLE, d.playbackGainCapPermille)
            assertEquals("unknown media volume maps to unity (cap 1.0)", 1000, d.playbackPcmGainPermille)
            assertEquals("track gain is never applied (default unity)", 1000, d.playbackTrackGainPermille)
            assertTrue("PCM stats observed", d.playbackPcmPeakMax >= 12_000)
            assertTrue("usage switches logged",
                h.logs.any { it.startsWith("usage-switch:") } &&
                    h.logs.any { it.startsWith("play-issued track#2") && it.contains("usage=1") } &&
                    h.logs.any { it.startsWith("track#2 created") && it.contains("usage=1") },
            )
        } finally {
            h.close()
        }
    }

    @Test
    fun idleTrackIsRebuiltPerRouteUsageWithConstantPerUsageAppGain() {
        val volumes = PlaybackStreamVolumes(
            voiceCallVolume = 6, voiceCallVolumeMax = 15,
            musicVolume = 9, musicVolumeMax = 15,
            scoVolume = 3, scoVolumeMax = 15,
        )
        val h = Harness { volumes }
        try {
            val pcm1 = patternPcm(frames = 1_200, amplitude = 6_000)
            val pcm2 = clippedPcm(frames = 1_000)
            val pcm3 = patternPcm(frames = 800, amplitude = 4_000)
            h.engine.onConnected(1)
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION)
            h.engine.onAudioFrame(1, frameFor("c1", pcm1))
            h.engine.start()
            waitUntil("c1 played on the built-in usage track") {
                h.listener.playedChunkIds() == listOf("c1")
            }
            // Built-in route: USAGE_VOICE_COMMUNICATION. App-side gain is the constant cap
            // 0.25 regardless of the voice-call index 6/15 (the platform applies
            // STREAM_VOICE_CALL itself; no double attenuation).
            val first = h.factory.createCalls.first()
            assertEquals(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, first.usage)
            val vcGain = CallAudioPathPolicy.playbackGainForUsage(
                CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
                6,
                15,
            )
            assertEquals(0.25f, vcGain, 1e-6f)
            assertEquals(vcGain, first.pcmGain, 1e-6f)
            waitUntil("diagnostics show the voice-communication track") {
                val d = h.listener.diagnostics.lastOrNull()
                d != null && d.playbackUsage == CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION &&
                    d.playbackPcmPeakMax == 6_000
            }
            val d1 = h.listener.diagnostics.last()!!
            assertEquals("track-level gain is not applied", 1000, d1.playbackTrackGainPermille)
            assertEquals("voice-path app gain is constant 250‰ at vc=6/15", 250, d1.playbackPcmGainPermille)
            assertEquals(250, d1.playbackGainCapPermille)
            assertEquals(6, d1.playbackVoiceCallVolume)
            assertEquals(15, d1.playbackVoiceCallVolumeMax)
            assertEquals(9, d1.playbackMusicVolume)
            assertEquals(15, d1.playbackMusicVolumeMax)
            assertEquals(3, d1.playbackScoVolume)
            assertEquals(15, d1.playbackScoVolumeMax)

            // Headset connects mid-call: switch to media usage while track#1 is idle (kept for
            // the 1.5 s idle grace). The idle track must be closed and the next chunk created
            // with USAGE_MEDIA. H-1: its APP-SIDE gain is the constant cap 1.0 regardless of
            // the media index 9/15 (the platform applies STREAM_MUSIC once on top).
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_MEDIA)
            h.engine.onAudioFrame(1, frameFor("c2", pcm2))
            waitUntil("c2 played on the media-usage track") {
                h.listener.playedChunkIds() == listOf("c1", "c2")
            }
            val calls = h.factory.createCalls.toList()
            assertEquals(2, calls.size)
            assertEquals(CallAudioPathPolicy.USAGE_MEDIA, calls[1].usage)
            val mediaGain = CallAudioPathPolicy.playbackGainForUsage(CallAudioPathPolicy.USAGE_MEDIA, 9, 15)
            assertEquals("USAGE_MEDIA app-side gain is constant 1.0", 1.0f, mediaGain, 1e-6f)
            assertEquals(mediaGain, calls[1].pcmGain, 1e-6f)
            val sinks = h.factory.created.toList()
            assertTrue(sinks[0].isReleased)
            assertEquals(pcm1.toList(), sinks[0].writtenBytes.toList())
            assertEquals(pcm2.toList(), sinks[1].writtenBytes.toList())
            waitUntil("diagnostics follow the media track and its PCM stats") {
                val d = h.listener.diagnostics.lastOrNull()
                d != null && d.playbackUsage == CallAudioPathPolicy.USAGE_MEDIA && d.playbackPcmPeakLast == 32768
            }
            val d2 = h.listener.diagnostics.last()!!
            assertEquals(CallAudioPathPolicy.USAGE_MEDIA, d2.playbackUsage)
            assertEquals("track-level gain is not applied", 1000, d2.playbackTrackGainPermille)
            assertEquals("H-1: headset app-side gain = constant cap 1.0 (not 9/15)", 1000, d2.playbackPcmGainPermille)
            assertEquals(1000, d2.playbackGainCapPermille)
            assertEquals("clipped samples of the last chunk", 10, d2.playbackPcmClipPermilleLast)
            assertEquals("max peak across chunks", 32768, d2.playbackPcmPeakMax)
            assertEquals("max clipping ratio across chunks", 10, d2.playbackPcmClipPermilleMax)
            assertEquals(PcmSignalStats.of(pcm2).rms, d2.playbackPcmRmsLast)
            assertTrue("chunk PCM stats logged", h.logs.any {
                it.startsWith("chunk-pcm") && it.contains("chunk=c2") && it.contains("peak=32768") && it.contains("clipPermille=10")
            })
            assertTrue("play-issued logs actual usage/gain/volumes", h.logs.any {
                it.startsWith("play-issued track#2") &&
                    it.contains("usage=1") &&
                    it.contains("contentType=1") &&
                    it.contains("trackGainPermille=1000") &&
                        it.contains("pcmGainPermille=1000") &&
                    it.contains("gainCapPermille=1000") &&
                    it.contains("vols=[vc=6/15 mu=9/15 sco=3/15]")
            })

            // Headset disconnects: back to the built-in voice-communication usage for c3.
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION)
            h.engine.onAudioFrame(1, frameFor("c3", pcm3))
            h.engine.onAudioEnd(1, "r1")
            waitUntil("c3 + playedRun after switching back") {
                h.listener.receipts.any { it is Receipt.PlayedRun }
            }
            assertEquals(listOf("c1", "c2", "c3"), h.listener.playedChunkIds())
            assertEquals(
                listOf(
                    CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
                    CallAudioPathPolicy.USAGE_MEDIA,
                    CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
                ),
                h.factory.createCalls.map { it.usage }.toList(),
            )
            assertEquals("no frames lost across two rebuilds", (pcm1 + pcm2 + pcm3).toList(), stored(h.factory.created.toList()).toList())
            waitUntil("diagnostics back on voice communication") {
                val d = h.listener.diagnostics.lastOrNull()
                d != null && d.playbackUsage == CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION && d.playbackUsageSwitches >= 2L
            }
            val d3 = h.listener.diagnostics.last()!!
            assertEquals(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, d3.playbackUsage)
            assertEquals(1000, d3.playbackTrackGainPermille)
            assertEquals("voice-path app gain stays constant 250‰ at vc=6/15", 250, d3.playbackPcmGainPermille)
            assertEquals(250, d3.playbackGainCapPermille)
            assertEquals(2L, d3.playbackUsageSwitches)
            assertTrue(h.listener.problems.none { it.contains("停止推进") || it.contains("无法以") })
        } finally {
            h.close()
        }
    }

    /**
     * Gain is applied exactly once, and the app-side gain excludes the platform stream volume.
     * App-side gain is CONSTANT per usage for every stream index: USAGE_MEDIA (headset) = 1.0
     * (platform media volume is the only attenuation; never 0.6 at mu=9/15, never g^1.5);
     * USAGE_VOICE_COMMUNICATION (built-in or variant B) = 0.25 (250‰), never 0.25 × 9/15 = 0.15
     * and never 0 at index 0 — the platform applies STREAM_VOICE_CALL / STREAM_BLUETOOTH_SCO.
     */
    @Test
    fun gainIsAppliedExactlyOnceForHeadsetAndBuiltIn() {
        val volumes = PlaybackStreamVolumes(
            voiceCallVolume = 9, voiceCallVolumeMax = 15,
            musicVolume = 9, musicVolumeMax = 15,
            scoVolume = 3, scoVolumeMax = 15,
        )
        val h = Harness { volumes }
        try {
            val pcm = patternPcm(frames = 1_200, amplitude = 8_000)
            h.engine.onConnected(1)
            // Headset / media route: mu=9/15, app-side cap=1.0 -> constant 1.0 (1000‰).
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_MEDIA)
            h.engine.onAudioFrame(1, frameFor("h1", pcm))
            h.engine.start()
            waitUntil("headset chunk played") {
                h.listener.playedChunkIds() == listOf("h1")
            }
            waitUntil("media diagnostics carry the single-layer gain") {
                val d = h.listener.diagnostics.lastOrNull()
                d != null &&
                    d.playbackUsage == CallAudioPathPolicy.USAGE_MEDIA &&
                    d.playbackPcmGainPermille == 1000 &&
                    d.playbackPcmPeakMax == 8_000
            }
            val headsetCall = h.factory.createCalls.first()
            assertEquals(CallAudioPathPolicy.USAGE_MEDIA, headsetCall.usage)
            assertEquals("H-1: headset PCM gain = constant cap 1.0 (not 9/15)", 1.0f, headsetCall.pcmGain, 1e-6f)
            val hd = h.listener.diagnostics.last()!!
            assertEquals("track-level gain not applied", 1000, hd.playbackTrackGainPermille)
            assertEquals(1000, hd.playbackPcmGainPermille)
            assertEquals(1000, hd.playbackGainCapPermille)
            val headsetTotal = hd.playbackTrackGainPermille / 1000.0 * hd.playbackPcmGainPermille / 1000.0
            assertEquals("app-side total is 1.0; platform media volume is NOT included", 1.0, headsetTotal, 1e-6)
            assertTrue(
                "headset app gain must not follow the media index or g^1.5",
                kotlin.math.abs(headsetTotal - Math.pow(0.6, 1.5)) > 0.1,
            )

            // Built-in route: voice-call stream 9/15 evidence is reported, but app-side gain is
            // the constant 0.25 (250‰) — the platform applies the call-volume index itself.
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION)
            h.engine.onAudioFrame(1, frameFor("h2", pcm))
            waitUntil("built-in chunk played after the usage switch") {
                h.listener.playedChunkIds() == listOf("h1", "h2")
            }
            waitUntil("voice diagnostics carry the single-layer gain") {
                val d = h.listener.diagnostics.lastOrNull()
                d != null &&
                    d.playbackUsage == CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION &&
                    d.playbackPcmGainPermille == 250 &&
                    d.playbackUsageSwitches >= 1L
            }
            val builtinCall = h.factory.createCalls.last()
            assertEquals(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, builtinCall.usage)
            assertEquals("built-in PCM gain = constant cap 0.25 (not 0.25 * 9/15)", 0.25f, builtinCall.pcmGain, 1e-6f)
            val vd = h.listener.diagnostics.last()!!
            assertEquals("track-level gain not applied", 1000, vd.playbackTrackGainPermille)
            assertEquals(250, vd.playbackPcmGainPermille)
            assertEquals(250, vd.playbackGainCapPermille)
            val builtinTotal = vd.playbackTrackGainPermille / 1000.0 * vd.playbackPcmGainPermille / 1000.0
            assertEquals(0.25, builtinTotal, 1e-6)
            assertTrue(
                "built-in total gain must not follow the voice-call index (0.15) or g^1.5",
                kotlin.math.abs(builtinTotal - 0.15) > 0.05 &&
                    kotlin.math.abs(builtinTotal - Math.pow(0.25, 1.5)) > 0.05,
            )
        } finally {
            h.close()
        }
    }

    /**
     * Variant B (headset USAGE_VOICE_COMMUNICATION): the app-side gain is the CONSTANT 0.25 cap
     * through the single PCM layer, regardless of the stream indices. On Bluetooth SCO the
     * platform actually applies STREAM_BLUETOOTH_SCO (not STREAM_VOICE_CALL); the three stream
     * volume snapshots stay reported as evidence only. Variant A (default, USAGE_MEDIA) has the
     * constant app-side cap 1.0 regardless of music 9/15 (H-1).
     */
    @Test
    fun headsetVoiceCommunicationVariantUsesConstantBuiltInCapRegardlessOfStreamVolume() {
        val volumes = PlaybackStreamVolumes(
            voiceCallVolume = 4, voiceCallVolumeMax = 6,
            musicVolume = 9, musicVolumeMax = 15,
            scoVolume = 3, scoVolumeMax = 15,
        )
        val h = Harness { volumes }
        try {
            val pcm = patternPcm(frames = 1_200, amplitude = 8_000)
            h.engine.onConnected(1)
            // Variant A default: media usage, music 9/15 -> constant app-side 1.0 (1000‰).
            h.engine.setPlaybackUsage(CallAudioPathPolicy.USAGE_MEDIA)
            h.engine.onAudioFrame(1, frameFor("a1", pcm))
            h.engine.start()
            waitUntil("variant A chunk played") {
                h.listener.playedChunkIds() == listOf("a1")
            }
            waitUntil("variant A diagnostics") {
                val d = h.listener.diagnostics.lastOrNull()
                d != null &&
                    d.playbackUsage == CallAudioPathPolicy.USAGE_MEDIA &&
                    d.playbackPcmGainPermille == 1000 &&
                    d.playbackPcmPeakMax == 8_000
            }
            val aCall = h.factory.createCalls.first()
            assertEquals(CallAudioPathPolicy.USAGE_MEDIA, aCall.usage)
            assertEquals(1.0f, aCall.pcmGain, 1e-6f)
            val aDiag = h.listener.diagnostics.last()!!
            assertEquals(1000, aDiag.playbackTrackGainPermille)
            assertEquals(1000, aDiag.playbackPcmGainPermille)
            assertEquals(1000, aDiag.playbackGainCapPermille)

            // Flip the experiment ON: a ready Bluetooth headset resolves to variant B usage.
            val usageB = CallAudioPathPolicy.playbackUsageForRoute(
                deviceType = MicDeviceTypes.BLUETOOTH_SCO,
                bluetoothRoute = true,
                bluetoothPending = false,
                headsetUsesMedia = false,
            )
            assertEquals(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, usageB)
            h.engine.setPlaybackUsage(usageB)
            h.engine.onAudioFrame(1, frameFor("b1", pcm))
            waitUntil("variant B chunk played after the usage switch") {
                h.listener.playedChunkIds() == listOf("a1", "b1")
            }
            waitUntil("variant B diagnostics") {
                val d = h.listener.diagnostics.lastOrNull()
                d != null &&
                    d.playbackUsage == CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION &&
                    d.playbackPcmGainPermille == 250 &&
                    d.playbackUsageSwitches >= 1L
            }
            val bCall = h.factory.createCalls.last()
            assertEquals(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, bCall.usage)
            // Actual float gain = constant cap 0.25 (NOT 0.25 * vc 4/6 = 1/6, NOT music 0.6).
            assertEquals(0.25f, bCall.pcmGain, 1e-6f)
            assertTrue("must not follow the voice-call index (1/6) or the media index (0.6)", bCall.pcmGain > 0.24f)
            val bDiag = h.listener.diagnostics.last()!!
            assertEquals("track-level gain not applied", 1000, bDiag.playbackTrackGainPermille)
            assertEquals("constant built-in cap in permille", 250, bDiag.playbackPcmGainPermille)
            assertEquals(250, bDiag.playbackGainCapPermille)
            val bTotal = bDiag.playbackTrackGainPermille / 1000.0 * bCall.pcmGain
            assertEquals(0.25, bTotal, 1e-6)
            assertTrue(
                "variant B total gain must not follow the stream index (1/6) or g^1.5",
                kotlin.math.abs(bTotal - 1.0 / 6.0) > 0.05 &&
                    kotlin.math.abs(bTotal - Math.pow(0.25, 1.5)) > 0.09,
            )
            assertTrue(
                "variant B log reports usage=2 / track 1000 / pcm 250 / cap 250",
                h.logs.any {
                    it.startsWith("play-issued track#2") &&
                        it.contains("usage=2") &&
                        it.contains("trackGainPermille=1000") &&
                        it.contains("pcmGainPermille=250") &&
                        it.contains("gainCapPermille=250")
                },
            )
        } finally {
            h.close()
        }
    }
}
