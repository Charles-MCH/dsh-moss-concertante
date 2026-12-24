package com.mossconcertante.audio

import org.junit.Assert.assertFalse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Static source guards for the Android-framework parts of the AEC / SCO fix that cannot run
 * in a local JVM unit test (AudioRecord / AcousticEchoCanceler / AudioManager / AudioTrack).
 * Behavioural logic is covered by CallAudioPathPolicyTest and ScoBandwidthProbeTest; actual
 * echo cancellation and SCO codec negotiation are verified on a real device only.
 */
class AecWiringStaticTest {

    private fun moduleFile(relative: String): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val candidate = File(dir, relative)
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        throw AssertionError("cannot locate $relative from ${File("").absolutePath}")
    }

    private fun source(relative: String): String =
        moduleFile("src/main/java/com/mossconcertante/$relative").readText()

    private fun section(source: String, startMarker: String, endMarker: String): String {
        val start = source.indexOf(startMarker)
        assertTrue("missing marker: $startMarker", start >= 0)
        val end = source.indexOf(endMarker, start + startMarker.length)
        assertTrue("missing end marker: $endMarker after $startMarker", end > start)
        return source.substring(start, end)
    }

    @Test
    fun explicitAecIsCreatedForTheRecordSessionVerifiedAndAttachedBeforeRecordingStarts() {
        val capture = source("audio/AudioCapture.kt")
        val tryCreate = section(capture, "private fun tryStartConfig(", "private fun releaseQuietly(")
        // Explicit AEC is bound to the AudioRecord session and enabled/verified before the
        // stream starts, so the very first frame is eligible for processing.
        val enableIdx = tryCreate.indexOf("val aec = enableAec(rec)")
        val startIdx = tryCreate.indexOf("rec.startRecording()")
        assertTrue("enableAec(rec) must run before startRecording()", enableIdx in 0 until startIdx)
        assertTrue(tryCreate.contains("val aecVerified = AecPolicy.isExplicitlyVerified(aec.available, aec.requested, aec.enabled)"))
        assertTrue(tryCreate.contains("AecPolicy.shouldFallbackToCommunicationSource("))
        assertTrue(tryCreate.contains("releaseEffect(effect)"))
        // getEnabled() is read again after startRecording (some HALs reset the effect on start).
        assertTrue(tryCreate.contains("val enabledAfterStart = readAecEnabled(effect)"))
        assertTrue(tryCreate.contains("aecEnabled = enabledAfterStart"))
        assertTrue(tryCreate.contains("aecAvailable = aec.available"))
        assertTrue(tryCreate.contains("aecRequested = aec.requested"))
        assertTrue(tryCreate.contains("aecSessionId = aec.sessionId"))
        assertTrue(tryCreate.contains("outputSampleRate = outputSampleRate"))

        val enableAec = section(capture, "private fun enableAec(", "private fun releaseState(")
        assertTrue(enableAec.contains("AcousticEchoCanceler.isAvailable()"))
        assertTrue(enableAec.contains("rec.audioSessionId"))
        assertTrue(enableAec.contains("AcousticEchoCanceler.create(sessionId)"))
        assertTrue("AEC must actually be enabled, not only created", enableAec.contains("effect.enabled = true"))
        // The setter result is verified through getEnabled(); failure is returned as
        // enabled=false (never silently reported as enabled).
        assertTrue(enableAec.contains("readAecEnabled(effect)"))
        assertTrue(enableAec.contains("enabled = enabled"))
        assertTrue(capture.contains("effect?.enabled == true"))
        // The session id is captured from the record and the effect is released with the record.
        assertTrue(capture.contains("state.aec?.release()"))
        assertTrue(tryCreate.contains("RecordState(rec, actualRate, config.source, configIndex, startedAt, bufferBytes, accepted, effect, listener)"))
    }

    @Test
    fun audioCaptureNoLongerBuildsItsOwnFixedSourceOrderAndUsesTheSharedPlanner() {
        val capture = source("audio/AudioCapture.kt")
        assertTrue(capture.contains("CaptureConfigPlanner.plan(preferCommunicationSource, aecRequired)"))
        assertFalse("source order must come from CaptureConfigPlanner", capture.contains("private fun buildConfigs("))
        assertFalse(capture.contains("intArrayOf(MediaRecorder.AudioSource.VOICE_RECOGNITION"))
        assertTrue(capture.contains("private val aecRequired: Boolean = false"))
        assertTrue(capture.contains("private val outputSampleRate: Int = 0"))
        // Internal AudioRecord rebuilds go through tryStartConfig -> a new session -> new AEC.
        val rebuild = section(capture, "fun rebuildRecord(", "loop@ while (running)")
        assertTrue(rebuild.contains("tryCandidate(idx)"))
        val readLoop = section(capture, "private fun readLoop(", "private fun sleepQuietly(")
        assertTrue(readLoop.contains("tryStartConfig(index)"))
    }

    @Test
    fun scoBandwidthProbeIsFedOnlyForBluetoothScoAt16kAndPublishesToDiagnostics() {
        val capture = source("audio/AudioCapture.kt")
        assertTrue(capture.contains("val scoProbe = ScoBandwidthProbe()"))
        val probe = section(capture, "fun probeScoBandwidth(", "fun sampleOverrun(")
        assertTrue(probe.contains("if (!preferCommunicationSource) return"))
        assertTrue(probe.contains("if (st.actualRate != Protocol.UPLINK_SAMPLE_RATE) return"))
        assertTrue(probe.contains("rec.routedDevice?.type"))
        assertTrue(probe.contains("routedType != MicDeviceTypes.BLUETOOTH_SCO"))
        assertTrue(probe.contains("scoProbe.feed(buf, n).wire"))
        assertTrue(probe.contains("diagnostics.onScoBandwidth(verdict)"))
        val readLoop = section(capture, "private fun readLoop(", "private fun sleepQuietly(")
        assertTrue(readLoop.contains("probeScoBandwidth(st, rec, shortBuffer, n)"))
        assertTrue("probe resets with each record", readLoop.contains("scoProbe.reset()"))
        // N1: M3 normalizes CaptureTarget.preferCommunicationSource to false for every
        // AEC-required route (all real SCO routes), so the constructor flag AudioCapture uses
        // as the probe gate must be the effective enablement, not the raw normalized flag.
        val unit = source("audio/AudioCaptureUnit.kt")
        assertTrue(unit.contains("preferCommunicationSource = target.scoBandwidthProbeEnabled"))
        assertFalse(unit.contains("preferCommunicationSource = target.preferCommunicationSource"))
        val policy = source("audio/CapturePolicy.kt")
        assertTrue(policy.contains("val scoBandwidthProbeEnabled: Boolean get() = preferCommunicationSource || scoReady"))
    }

    @Test
    fun captureUnitForwardsAecRequirementAndOutputPropertyToAudioCapture() {
        val unit = source("audio/AudioCaptureUnit.kt")
        assertTrue(unit.contains("aecRequired = target.aecRequired"))
        assertTrue(unit.contains("outputSampleRate = outputSampleRate"))
        val target = source("audio/CapturePolicy.kt")
        assertTrue(target.contains("val aecRequired: Boolean = false"))
        assertTrue(target.contains("if (aecRequired) append(\"|aecReq=true\")"))
    }

    @Test
    fun callSessionUsesVoiceCommunicationPlaybackFocusAndCarriesTheAecTargetFlag() {
        val session = source("call/CallSession.kt")
        val focus = section(session, "private fun buildFocusRequest(", "private fun updateMediaVolume(")
        assertTrue("focus usage follows the route-dependent playback usage", focus.contains(".setUsage(usage)"))
        assertTrue(focus.contains(".setContentType(CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE)"))
        assertTrue(
            "route update keeps route-dependent usage with the persisted experiment value",
            Regex("playbackUsageForUpdate\\(\\s*update,\\s*headsetUsesMedia = headsetPlaybackUsesMedia\\(\\)")
                .containsMatchIn(session),
        )
        assertTrue(
            "initial route keeps route-dependent usage with the persisted experiment value",
            Regex("playbackUsageForUpdate\\(\\s*initialRoute,\\s*headsetUsesMedia = headsetPlaybackUsesMedia\\(\\)")
                .containsMatchIn(session),
        )
        val volume = section(session, "private fun updateMediaVolume(", "private fun requestAudioFocusLocked(")
        assertTrue(volume.contains("val usage = playbackDiagnostics?.playbackUsage?.takeIf { it != 0 } ?: desiredPlaybackUsage"))
        assertTrue(volume.contains("CallAudioPathPolicy.volumeStreamForUsage(usage)"))
        val target = section(session, "private fun captureTargetOf(", "private fun resolvePreferredDevice(")
        // L4: mapping is delegated to the pure mapper, which carries the AEC requirement and
        // scoReady into the CaptureTarget identity (asserted behaviourally in the mapper tests).
        assertTrue(target.contains("captureTargetOfRoute(route)"))
        val policy = source("audio/CapturePolicy.kt")
        assertTrue(policy.contains("fun captureTargetOfRoute("))
        assertTrue(policy.contains("aecRequired = aecRequired"))
        assertTrue(policy.contains("scoReady = scoReady"))
        val audio = section(session, "private fun withPlatformAudio(", "private fun readAudioMode(")
        assertTrue(audio.contains("audioModeDiag.observe(readAudioMode())"))
        assertTrue(audio.contains("audioMode = modeSample.audioMode"))
        assertTrue(audio.contains("playbackUsage = pd?.playbackUsage ?: 0"))
        assertTrue(audio.contains("playbackContentType = pd?.playbackContentType ?: 0"))
        assertTrue(audio.contains("playbackTrackGainPermille = pd?.playbackTrackGainPermille ?: -1"))
        assertTrue(audio.contains("playbackPcmGainPermille = pd?.playbackPcmGainPermille ?: -1"))
        assertTrue(audio.contains("playbackVoiceCallVolume = volumes.voiceCallVolume"))
        assertTrue(audio.contains("playbackPcmPeakLast = pd?.playbackPcmPeakLast ?: 0"))
        assertTrue(session.contains("outputSampleRate = readOutputSampleRate()"))
        assertTrue(session.contains("AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE"))
        val engine = section(session, "private fun ensureCaptureEngine()", "private fun runOnCaptureControl(")
        assertTrue(engine.contains("onStats = { d -> runtime.onCaptureDiagnostics(sessionToken, withPlatformAudio(d)) }"))
    }

    @Test
    fun routeManagerAppliesTheCommunicationPathPerRouteAndRestoresItAtDetach() {
        val manager = source("audio/MicRouteManager.kt")
        val controller = source("audio/MicRouteController.kt")
        // Whole-file structural wiring, tolerant of formatting/comment changes. Behaviour
        // (mode/speaker transitions, restore on detach, per-route policy) is asserted in
        // MicRouteControllerTest and BluetoothRouteAudioTest.
        assertTrue(controller.contains("savedAudioMode: Int? = null"))
        assertTrue(controller.contains("savedSpeakerphone: Boolean? = null"))
        assertTrue(controller.contains("applyCallAudioPath("))
        assertTrue(controller.contains("restoreCallAudioState()"))
        assertTrue(controller.contains("audio.setMode(CallAudioPathPolicy.MODE_IN_COMMUNICATION)"))
        assertTrue(controller.contains("audio.setSpeakerphoneOn(speakerphoneOn)"))
        assertTrue(controller.contains("audio.setMode(it)"))
        assertTrue(controller.contains("audio.setSpeakerphoneOn(it)"))
        assertTrue(controller.contains("savedAudioMode = null"))
        assertTrue(controller.contains("savedSpeakerphone = null"))
        // The Android port is the only place that touches AudioManager mode / speakerphone.
        assertTrue(manager.contains("manager.isSpeakerphoneOn = on"))
        assertTrue(manager.contains("if (manager.mode != mode) manager.mode = mode"))

        // Per-route policy: built-in/headset/BT choose the communication source requirement,
        // AEC requirement and speakerphone state via the pure policy.
        assertTrue(controller.contains("CallAudioPathPolicy.preferCommunicationSource("))
        assertTrue(controller.contains("CallAudioPathPolicy.echoCancellationRequired("))
        assertTrue(controller.contains("previous.aecRequired != candidate.aecRequired"))
        assertTrue(controller.contains("a.aecRequired == b.aecRequired"))
        assertTrue(controller.contains("CallAudioPathPolicy.speakerphoneOn("))
        assertTrue(controller.contains("saveCallAudioStateIfNeeded()"))
        // H1: the automatic retry passes whether the current speakerphone path must be kept.
        assertTrue(controller.contains("bluetoothRoute.enterLegacySco(keepSpeakerphone)"))
        assertTrue(manager.contains("manager.startBluetoothSco()"))
        // Target update carries the requirement to CallSession/AudioCapture.
        val update = manager.substringAfter("data class MicRouteUpdate(").substringBefore("fun interface MicRouteListener")
        assertTrue(update.contains("val aecRequired: Boolean = false"))
    }

    @Test
    fun playbackTrackFactoryUsesTheVoiceCommunicationAttributes() {
        val factory = source("audio/AndroidAudioTrackFactory.kt")
        assertTrue("factory uses the route-dependent usage passed by the engine", factory.contains(".setUsage(usage)"))
        assertTrue(factory.contains(".setContentType(CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE)"))
        assertFalse("track-level gain must not be applied (single PCM gain layer only)", factory.contains("track.setVolume("))
        assertTrue("deterministic PCM16 gain is the only applied layer", factory.contains("PlaybackGain.applyPcm16("))
        assertTrue("track-level gain diagnostics report default unity", factory.contains("trackGainPermille = 1000"))
        val policy = source("audio/CallAudioPathPolicy.kt")
        assertTrue(policy.contains("fun playbackUsageForRoute("))
        assertTrue(policy.contains("const val PLAYBACK_USAGE_HEADSET = USAGE_MEDIA"))
        assertTrue(policy.contains("const val PLAYBACK_USAGE_BUILTIN = USAGE_VOICE_COMMUNICATION"))
        assertTrue(policy.contains("const val HEADSET_PLAYBACK_USES_MEDIA = true"))
        assertTrue(policy.contains("const val MAX_PLAYBACK_GAIN_HEADSET = 1.0f"))
        assertTrue(policy.contains("const val MAX_PLAYBACK_GAIN_BUILTIN = 0.25f"))
        assertFalse("sqrt track gain must stay removed", policy.contains("trackGainFor"))
        val engineSource = source("audio/PlaybackEngine.kt")
        assertTrue(engineSource.contains("playbackGainForUsage("))
        assertFalse("engine must not compute a second gain layer", engineSource.contains("trackGainFor"))
        // PlaybackEngine itself is untouched: its existing tests still guard prime-before-play,
        // playback-head receipts and the start threshold logic.
        val engine = source("audio/PlaybackEngine.kt")
        assertTrue(engine.contains("prime-before-play"))
        assertTrue(engine.contains("setStartThresholdInFrames"))
        assertTrue(engine.contains("fun setPlaybackUsage(usage: Int)"))
    }

    @Test
    fun headsetPlaybackUsageExperimentIsPersistedAndWiredToPlaybackOnly() {
        // Persisted runtime switch: default false = variant A (USAGE_MEDIA / media volume).
        val setting = source("audio/HeadsetPlaybackUsageSetting.kt")
        assertTrue(setting.contains("getSharedPreferences("))
        assertTrue("default must stay on variant A (media)", setting.contains("getBoolean(KEY_VOICE_COMMUNICATION, false)"))
        assertTrue(setting.contains("putBoolean(KEY_VOICE_COMMUNICATION, enabled)"))
        // Policy accepts the runtime override per route update while keeping MEDIA as default.
        val policy = source("audio/CallAudioPathPolicy.kt")
        assertTrue(policy.contains("headsetUsesMedia: Boolean = HEADSET_PLAYBACK_USES_MEDIA"))
        assertTrue(policy.contains("if (!headsetUsesMedia) return PLAYBACK_USAGE_BUILTIN"))
        // UI entry lives in the full diagnostics dialog next to the other diagnostics controls.
        val ui = source("ui/MossApp.kt")
        assertTrue(ui.contains("UplinkTapControls()"))
        assertTrue(ui.contains("HeadsetPlaybackUsageControls()"))
        assertTrue(ui.contains("HeadsetPlaybackUsageSetting.setVoiceCommunication(context, checked)"))
        assertTrue(ui.contains("耳机播放流类型"))
        assertTrue(ui.contains("下一次播放"))
        // CallSession reads the persisted switch for initial route + route updates and listens
        // for changes; it only re-applies playback usage (capture/routing/AEC untouched).
        val session = source("call/CallSession.kt")
        assertTrue(session.contains("HeadsetPlaybackUsageSetting.isVoiceCommunication(appContext)"))
        assertTrue(session.contains("headsetUsesMedia = headsetPlaybackUsesMedia()"))
        assertTrue(session.contains("HeadsetPlaybackUsageSetting.addListener(playbackUsageSettingListener)"))
        assertTrue(session.contains("HeadsetPlaybackUsageSetting.removeListener(playbackUsageSettingListener)"))
    }

    @Test
    fun clientDiagnosticsCarriesEveryAecAndScoFieldOnTheWire() {
        val protocol = source("protocol/ClientDiagnostics.kt")
        for (key in listOf(
            "source", "routedDeviceType", "routedDeviceId", "audioMode", "aecAvailable", "aecRequested",
            "aecEnabled", "aecSessionId", "playbackUsage", "playbackContentType", "outputSampleRate",
            "scoBandwidth", "lastRebuildReason",
            "playbackTrackGainPermille", "playbackPcmGainPermille", "playbackGainCapPermille",
            "playbackVoiceCallVolume", "playbackVoiceCallVolumeMax", "playbackMusicVolume",
            "playbackMusicVolumeMax", "playbackScoVolume", "playbackScoVolumeMax",
            "playbackPcmPeakLast", "playbackPcmRmsLast", "playbackPcmClipPermilleLast",
            "playbackPcmPeakMax", "playbackPcmClipPermilleMax", "playbackUsageSwitches",
            "playbackExpectedUsage", "playbackHeadsetExpectedUsage", "playbackUsageBuiltMask",
            "playbackHeadsetExperiment", "playbackHeadsetExperimentStatus",
            "playbackUsageOutputMismatchCount", "playbackUsageOutputMismatchUsage",
            "playbackUsageOutputMismatchOutputType", "outputRoutedRetained", "audioModeRetained",
        )) {
            assertTrue("capture json must put $key", protocol.contains(".put(\"$key\","))
        }
        assertTrue(protocol.contains("lastRebuildReason.take(96)"))
        val mapper = source("net/ClientDiagnosticsReporter.kt")
        assertTrue(mapper.contains("RebuildReasonSummary.of(d.rebuilds.lastOrNull())"))
        assertTrue(mapper.contains("aecAvailable = if (d.aecAvailable) 1L else 0L"))
        assertTrue(mapper.contains("aecRequested = if (d.aecRequested) 1L else 0L"))
        assertTrue(mapper.contains("aecEnabled = if (d.aecEnabled) 1L else 0L"))
        assertTrue(mapper.contains("source = d.source.toLong()"))
        assertTrue(mapper.contains("routedDeviceType = d.routedDeviceType.toLong()"))
        assertTrue(mapper.contains("audioMode = d.audioMode.toLong()"))
        assertTrue(mapper.contains("playbackUsage = d.playbackUsage.toLong()"))
        assertTrue(mapper.contains("scoBandwidth = d.scoBandwidth.toLong()"))
    }

    @Test
    fun appGainIsConstantCapPerUsageForEveryStreamIndexAndStaysOnePcmLayer() {
        val policy = source("audio/CallAudioPathPolicy.kt")
        // New semantics: BOTH usages use their constant cap; no stream index/max scaling
        // remains in the gain function and the old volume-mapping helper is gone.
        val gainFn = section(
            policy,
            "fun playbackGainForUsage(usage: Int, volumeIndex: Int, volumeMax: Int): Float",
            "// ---- Playback usage vs. REAL routed output consistency",
        )
        assertTrue(gainFn.contains("maxPlaybackGainForUsage(usage)"))
        assertFalse("voice gain must not branch on volumeIndex == 0", gainFn.contains("volumeIndex == 0"))
        assertFalse("voice gain must not scale by volumeIndex", gainFn.contains("volumeIndex.toFloat()"))
        assertFalse("voice gain must not compute an index fraction", gainFn.contains("fraction"))
        assertFalse("old index-mapping helper must be removed", policy.contains("fun playbackGainFor("))
        assertTrue(
            "constant cap helper: MEDIA 1.0 / voice 0.25",
            policy.contains("if (usage == USAGE_MEDIA) MAX_PLAYBACK_GAIN_HEADSET else MAX_PLAYBACK_GAIN_BUILTIN"),
        )
        val engine = source("audio/PlaybackEngine.kt")
        // M-1: the per-chunk refresh hook is kept (now a constant-cap no-op for the gain value;
        // it still refreshes the volume diagnostics snapshot).
        assertTrue(engine.contains("private fun refreshGainForChunk(session: TrackSession): Boolean"))
        val feed = section(engine, "val nf = next ?: break", "session.inFlight.addLast(nf)")
        assertTrue(
            "gain must be refreshed before the next chunk is written to a reused track",
            feed.contains("refreshGainForChunk(session)"),
        )
        assertTrue(engine.contains("session.sink.setPcmGain(totalGain)"))
        // H-1: USAGE_MEDIA branch never calls the index-mapping helper and never reads volumes.
        val mediaBranch = section(
            engine,
            "if (usage == CallAudioPathPolicy.USAGE_MEDIA) {",
            "val volumes = try {",
        )
        assertFalse("MEDIA refresh must not re-sample the volume index", mediaBranch.contains("streamVolumes()"))
        assertFalse(mediaBranch.contains("playbackGainFor("))

        // One gain layer: the real AndroidPcmSink applies PlaybackGain.applyPcm16 exactly once
        // in write(); no AudioTrack.setVolume / track-level gain is applied anywhere.
        val factory = source("audio/AndroidAudioTrackFactory.kt")
        assertFalse(factory.contains("track.setVolume("))
        assertFalse(factory.contains("setVolume("))
        assertEquals(
            "applyPcm16 must have exactly one call site (the single gain layer)",
            1,
            Regex("PlaybackGain\\.applyPcm16\\(").findAll(factory).count(),
        )
        val sinkWrite = section(factory, "override fun write(pcm: ByteArray, offset: Int, size: Int): Int {", "override fun release()")
        assertTrue("write reads the live gain (updated by setPcmGain)", sinkWrite.contains("val gain = pcmGain"))
        assertTrue(sinkWrite.contains("PlaybackGain.applyPcm16(pcm, offset, size, gain, scratch)"))
        assertTrue(sinkWrite.contains("backend.write(scratch, 0, size, AudioTrack.WRITE_NON_BLOCKING)"))
        assertTrue(factory.contains("override fun setPcmGain(gain: Float)"))
        // The gain multiply preserves the byte count and uses the caller's offset.
        assertTrue(factory.contains("if (scratch.size < size) scratch = ByteArray(size)"))
    }

    @Test
    fun h2UsageChangeKeepsHeldFocusAndStartupRequestsFocusWithTheRouteUsage() {
        val session = source("call/CallSession.kt")
        val start = section(session, "private fun startAudioPipeline()", "fun setMuted(")
        val attachIdx = start.indexOf("micRoutes.attach(micListener)")
        val usageIdx = start.indexOf("applyPlaybackUsage(")
        val focusIdx = start.indexOf("requestAudioFocusLocked()")
        val playbackIdx = start.indexOf("playback.start()")
        assertTrue("route attach found", attachIdx >= 0)
        assertTrue("first applyPlaybackUsage found", usageIdx > attachIdx)
        assertTrue("first focus request must come AFTER the route usage is known", focusIdx > usageIdx)
        assertTrue("playback thread still starts after focus", playbackIdx > focusIdx)
        assertEquals(
            "startup must request focus only once (no default-usage request followed by a refresh)",
            1,
            Regex("requestAudioFocusLocked\\(\\)").findAll(start).count(),
        )
        assertTrue("new call resets retained output diagnostics", start.contains("PlaybackOutputRoute.resetRetainedForNewCall()"))

        val refresh = section(
            session,
            "private fun refreshFocusRequestForUsageLocked()",
            "private fun requestAudioFocusLocked()",
        )
        assertTrue("refresh uses the pure non-destructive policy", refresh.contains("AudioFocusUsagePolicy.actionForUsageChange("))
        assertTrue(refresh.contains("AudioFocusUsageChangeAction.KEEP_HELD_REQUEST -> return"))
        assertFalse("usage change must not abandon focus", refresh.contains("discardFocusRequestLocked()"))
        assertFalse("usage change must not call abandonAudioFocusRequest", refresh.contains("abandonAudioFocusRequest"))
        assertFalse("usage change must not re-request focus", refresh.contains("requestAudioFocusLocked()"))
        assertFalse("usage change must not drive the state machine", refresh.contains("applyFocusTransition("))
        assertFalse(refresh.contains("playback.onFocusLostPermanently"))
        assertFalse(refresh.contains("playback.setFocusPaused"))
        // applyPlaybackUsage must not abandon/clear anything itself.
        val applyUsage = section(session, "private fun applyPlaybackUsage(usage: Int)", "private fun headsetPlaybackUsesMedia()")
        assertFalse(applyUsage.contains("discardFocusRequestLocked"))
        assertFalse(applyUsage.contains("abandonAudioFocus"))
        assertFalse(applyUsage.contains("playback.onFocusLostPermanently"))
        assertFalse(applyUsage.contains("clearQueue"))
    }

    @Test
    fun m2UiShowsActualTrackUsageAndRefreshesTheVolumeReadingAfterRebuild() {
        val session = source("call/CallSession.kt")
        val onDiag = section(session, "override fun onPlaybackDiagnostics(diag: PlaybackDiagnostics)", "// ---- MossConnectionListener")
        assertTrue(onDiag.contains("lastActualPlaybackUsage"))
        assertTrue("actual-usage change refreshes the volume read", onDiag.contains("updateMediaVolume()"))
        assertTrue(session.contains("playbackDiagnostics?.playbackUsage?.takeIf { it != 0 } ?: desiredPlaybackUsage"))
        assertTrue("desired usage is reported as EXPECTED only", session.contains("runtime.onPlaybackExpectedUsage(usage)"))
        val runtime = source("call/CallRuntime.kt")
        assertTrue(runtime.contains("val playbackExpectedUsage: Int = 0"))
        assertTrue("actual usage comes from engine diagnostics", runtime.contains("playbackUsage = d.playbackUsage.coerceAtLeast(0)"))
        val ui = source("ui/MossApp.kt")
        assertTrue(ui.contains("val expectedUsageLabel = when (state.playbackExpectedUsage)"))
        assertTrue(ui.contains("val actualUsageLabel = when (state.playbackUsage)"))
        assertTrue(ui.contains("待重建/下一次播放生效"))
        assertTrue(ui.contains("尚未建轨"))
        assertTrue(ui.contains("播放 usage 实际 \${state.playbackUsage}/期望 \${state.playbackExpectedUsage}"))
        assertTrue(ui.contains("已建 usage 位图 \${state.playbackUsageBuiltMask}"))
        assertTrue(ui.contains("· \$volumeLabel \$volumeText"))
    }

    @Test
    fun l2ExperimentSwitchCommitsSynchronouslyAndUiUsesThePersistedValue() {
        val setting = source("audio/HeadsetPlaybackUsageSetting.kt")
        assertTrue("L-2: single-key switch must persist with commit()", setting.contains(".commit()"))
        assertFalse("L-2: async apply() must be gone", setting.contains(".apply()"))
        assertTrue(setting.contains("fun setVoiceCommunication(context: Context, enabled: Boolean): Boolean"))
        assertTrue(setting.contains("fun snapshot(context: Context): HeadsetPlaybackUsageSnapshot"))
        assertTrue(setting.contains("readOk"))
        assertTrue(setting.contains("lastWriteOk"))
        val ui = source("ui/MossApp.kt")
        val controls = section(ui, "private fun HeadsetPlaybackUsageControls()", "private fun DiagnosticsExportControls(")
        assertTrue("UI re-reads the persisted layer after the write", controls.contains("voiceCommunication = HeadsetPlaybackUsageSetting.isVoiceCommunication(context)"))
        assertTrue(controls.contains("persistFailed = !ok || voiceCommunication != checked"))
        assertTrue(controls.contains("已持久化"))
        assertTrue(controls.contains("A · 媒体模式"))
        assertTrue(controls.contains("应用侧恒为上限 1.0"))
        val session = source("call/CallSession.kt")
        assertTrue(session.contains("HeadsetPlaybackUsageSetting.snapshot(appContext)"))
        assertTrue(session.contains("playbackHeadsetExperiment = if (headsetSetting.voiceCommunication) 1 else 0"))
        assertTrue(session.contains("playbackHeadsetExperimentStatus ="))
        assertTrue("listener keeps the closed race guard", session.contains("if (!closed) {"))
        assertTrue(session.contains("HeadsetPlaybackUsageSetting.removeListener(playbackUsageSettingListener)"))
    }

    @Test
    fun outputRouteAndAudioModeDiagnosticsRetainTheirLastRealSample() {
        val route = source("audio/PlaybackOutputRoute.kt")
        assertTrue(route.contains("fun sampleAndRetain("))
        assertTrue(route.contains("fun lastKnown()"))
        assertTrue(route.contains("fun resetRetainedForNewCall()"))
        assertTrue("live sample must remain live-only (no stale route for gating)", route.contains("private var active: PlaybackOutputSource? = null"))
        val session = source("call/CallSession.kt")
        val platform = section(session, "private fun withPlatformAudio(d: CaptureDiagnostics)", "private fun readAppVersion()")
        assertTrue(platform.contains("PlaybackOutputRoute.lastKnown()"))
        assertTrue(platform.contains("outputRoutedRetained = outRetained"))
        assertTrue(platform.contains("audioModeDiag.observe(readAudioMode())"))
        assertTrue(platform.contains("audioModeRetained = if (modeSample.retained) 1 else 0"))
        assertTrue(session.contains("private val audioModeDiag = RetainedAudioModeDiagnostic()"))
        val engine = source("audio/PlaybackEngine.kt")
        assertTrue(engine.contains("PlaybackOutputRoute.sampleAndRetain(t.sink as? PlaybackOutputSource)"))
        assertTrue(engine.contains("private fun checkUsageOutputConsistency("))
        assertTrue(engine.contains("playbackUsageOutputMismatchCount = usageMismatchCount.get()"))
        assertTrue(engine.contains("playbackUsageBuiltMask = usageBuiltMask.get()"))
        assertTrue(engine.contains("playbackExpectedUsage = desiredPlaybackUsage"))
        // L-1: without a track, gain diagnostics are -1.
        assertTrue(engine.contains("playbackTrackGainPermille = if (hasTrack)"))
        assertTrue(engine.contains("playbackGainCapPermille = if (hasTrack)"))
        assertTrue(engine.contains("trackDiag = null"))
    }
}
