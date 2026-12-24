package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Static source guard for the Android-framework parts of microphone selection that cannot
 * run in a local JVM unit test (AudioRecord.setPreferredDevice, Bluetooth SCO routing,
 * AudioManager.setCommunicationDevice, AudioDeviceCallback / SCO broadcast, Compose picker
 * wiring and manifest permissions). The behavioural logic is covered by
 * MicDeviceCatalogTest / MicSelectionPolicyTest; the actual routing is verified on a real
 * device (see the microphone acceptance checklist in the report).
 */
class MicRoutingStaticTest {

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
    fun audioCaptureSetsPreferredDeviceBeforeStartRecordingAndReportsTheRoutedDevice() {
        val capture = source("audio/AudioCapture.kt")
        val tryCreate = section(capture, "private fun tryStartConfig(", "private fun releaseQuietly(")
        // The preferred device is applied while building the AudioRecord candidate and only
        // then is startRecording() called.
        val prefIdx = tryCreate.indexOf("rec.setPreferredDevice(preferredDevice)")
        val startIdx = tryCreate.indexOf("rec.startRecording()")
        assertTrue("setPreferredDevice must run before startRecording()", prefIdx in 0 until startIdx)
        assertTrue(tryCreate.contains("CaptureBufferPolicy.bufferBytes(minBuffer, config.requestedRate)"))
        assertTrue(capture.contains("preferredDeviceAccepted = accepted"))
        assertTrue(capture.contains("fun currentRoutedDevice(): AudioDeviceInfo?"))
        assertTrue(capture.contains("rec.routedDevice"))
        assertTrue(capture.contains("addOnRoutingChangedListener"))
        // Bluetooth SCO capture puts the telephony source first.
        assertTrue(capture.contains("preferCommunicationSource"))
        assertTrue(capture.contains("CaptureConfigPlanner.plan(preferCommunicationSource, aecRequired)"))
        val planner = source("audio/CallAudioPathPolicy.kt")
        assertTrue(planner.contains("SOURCE_VOICE_COMMUNICATION"))
        assertTrue(planner.contains("CaptureConfigPlanner"))
        // Capture-thread decoupling: urgent-audio priority is set before the first read, the
        // read loop only feeds a non-blocking sink and never encodes/sends itself.
        val readLoop = section(capture, "private fun readLoop(", "private fun sleepQuietly(")
        val priorityIdx = readLoop.indexOf("Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)")
        val loopIdx = readLoop.indexOf("rec.read(shortBuffer, 0, readSamples)")
        assertTrue("priority must be set before the first read", priorityIdx in 0 until loopIdx)
        assertFalse("capture must not encode/send on the read thread", capture.contains("JSONObject"))
        assertFalse("capture must not encode/send on the read thread", capture.contains("Base64"))
        assertFalse("capture must not call the synchronous send", capture.contains("sendAudioFrame"))
        // No per-read copyOf: resampler writes into a reusable output buffer.
        assertFalse("no per-read shortBuffer.copyOf(n)", capture.contains("copyOf(n)"))
        assertTrue(capture.contains("r.process(buf, n, outBuffer)"))
        // Read errors rebuild in-thread with backoff; only the exhausted budget escalates.
        assertTrue(readLoop.contains("ReadFailureDecision.RebuildRecord"))
        assertTrue(readLoop.contains("ReadFailureDecision.RetrySameRecord"))
        assertTrue(readLoop.contains("ReadErrorPolicy()"))
        assertTrue(readLoop.contains("recording-state-lost"))
        // Overrun evidence: framework counter when exposed + own guaranteed-wrap heuristic.
        assertTrue(capture.contains("readOverrunCount("))
        assertTrue(capture.contains("val bundle = rec.metrics"))
        assertTrue(capture.contains("\"overrun\""))
        // Stop drains the ring buffer and flushes the short tail through the chunker.
        assertTrue(readLoop.contains("AudioRecord.READ_NON_BLOCKING"))
        assertTrue(readLoop.contains("val flush = chunker.flush()"))
        assertTrue(capture.contains("fun flush(): FlushResult"))
    }

    @Test
    fun callSessionAttachesRoutingBeforeCaptureRebuildsOnChangeAndDetachesOnCleanup() {
        val session = source("call/CallSession.kt")
        val pipeline = section(session, "private fun startAudioPipeline()", "fun setMuted(")
        val attachIdx = pipeline.indexOf("micRoutes.attach(micListener)")
        val captureIdx = pipeline.indexOf("applyCaptureTarget(initialRoute")
        assertTrue("mic route must be attached before the first capture", attachIdx in 0 until captureIdx)
        assertTrue(pipeline.contains("runtime.onMicRoute(initialRoute)"))
        assertTrue(pipeline.contains("ensureCaptureEngine()"))

        // Capture frames go to the non-blocking uplink enqueue (never the old synchronous send).
        assertTrue(session.contains("sink = { pcm -> connection.enqueueAudioFrame(pcm) }"))
        assertFalse("CallSession must not call the synchronous sendAudioFrame", session.contains("connection.sendAudioFrame("))
        // Uplink stats / turn plumbing requested by fix-uplink.
        assertTrue(session.contains("onUplinkStats = { runtime.onUplinkStats(it) }"))
        assertTrue(session.contains("runtime.onTranscript(frame.role, frame.text, frame.at, frame.turn)"))
        // Every published capture snapshot is augmented with the live AudioManager.mode and
        // the playback attributes before it is mirrored into ClientDiagnosticsRegistry.
        assertTrue(session.contains("onStats = { d -> runtime.onCaptureDiagnostics(sessionToken, withPlatformAudio(d)) }"))
        assertTrue(session.contains("val modeSample = audioModeDiag.observe(readAudioMode())"))
        assertTrue(session.contains("audioMode = modeSample.audioMode"))
        assertTrue(session.contains("playbackUsage = pd?.playbackUsage ?: 0"))
        assertTrue(session.contains("playbackContentType = pd?.playbackContentType ?: 0"))

        // The engine (CaptureRebuildGate 300 ms debounce + 3/10 s cap) decides rebuilds from
        // the pure target identity only; restartRevision/label/flags are not restart inputs.
        val apply = section(session, "private fun applyMicRoute(", "private fun reportActualMic()")
        assertTrue(apply.contains("applyCaptureTarget(update"))
        assertFalse(apply.contains("restartRevision"))
        val engine = source("audio/CaptureEngine.kt")
        assertTrue(engine.contains("CaptureRebuildGate(debounceMs, maxRebuildsPerWindow, rebuildWindowMs)"))
        assertTrue(engine.contains("if (isAlreadyTargeting(decision.target))"))
        assertTrue(engine.contains("startNewDurationMs"))
        assertTrue(engine.contains("drainingOld"))
        assertTrue(engine.contains("finishDrain"))
        val target = section(session, "private fun captureTargetOf(", "private fun resolvePreferredDevice(")
        // L4: CallSession must delegate to the pure, JVM-tested mapper (which carries
        // preferCommunicationSource, aecRequired, preferredDevice and scoReady).
        assertTrue(target.contains("captureTargetOfRoute(route)"))
        assertTrue(session.contains("CaptureTarget = captureTargetOfRoute(route)"))

        val report = section(session, "private fun reportActualMic()", "private companion object")
        assertTrue(report.contains("captureEngine?.currentUnit as? AndroidCaptureUnit"))
        assertTrue(report.contains("unit.currentRoutedDevice()"))
        assertTrue(report.contains("MicDeviceCatalog.describe(raw, micRoute?.devices.orEmpty())"))
        assertTrue(report.contains("runtime.onMicActual("))
        assertTrue(report.contains("micRoutes.onCaptureRoutedDevice(option.key)"))

        val cleanup = section(session, "private fun cleanupResources()", "/** A fatal error ends this call session")
        assertTrue("cleanup must restore the SCO / audio mode route", cleanup.contains("micRoutes.detach()"))
        assertTrue(cleanup.contains("stopCapturePipeline()"))
        val stopPipeline = section(session, "private fun stopCapturePipeline()", "private fun reportActualMic()")
        assertTrue(stopPipeline.contains("engine.shutdown()"))
        // M1: teardown must not block the main thread on capture stop-drain / join.
        assertFalse("stopCapturePipeline must not wait on the control future", stopPipeline.contains(".get(CAPTURE_STOP_TIMEOUT_MS"))
        assertFalse("stopCapturePipeline must not block/abort the control thread", stopPipeline.contains("shutdownNow()"))
        assertTrue(stopPipeline.contains("control.execute"))
        assertTrue(stopPipeline.contains("captureControlStopped = true"))
        assertTrue(stopPipeline.contains("control.shutdown()"))
        // Rebuild failures must not terminate the call: handleTerminal is only reached via
        // the engine's onInitialFailure (retries exhausted before capture ever worked).
        val captureCode = section(session, "private fun ensureCaptureEngine()", "private companion object")
        val terminalCalls = Regex("handleTerminal\\(").findAll(captureCode).count()
        assertTrue("only onInitialFailure may call handleTerminal in capture code (was $terminalCalls)", terminalCalls <= 1)
        assertTrue(captureCode.contains("onInitialFailure = {"))
    }

    @Test
    fun audioCapturePublishesTheInitialRecordStateBeforeTheReadThreadStarts() {
        val capture = source("audio/AudioCapture.kt")
        val start = section(capture, "fun start()", "fun stop()")
        val assignIdx = start.indexOf("recordState = first")
        val runningIdx = start.indexOf("running = true")
        val threadIdx = start.indexOf("Thread({ readLoop(first) }")
        assertTrue("start() must assign recordState = first (H1)", assignIdx >= 0)
        assertTrue("recordState must be assigned before running = true", assignIdx < runningIdx)
        assertTrue("recordState must be visible before the read thread starts", runningIdx in 0 until threadIdx)
        // stop() self-rescue still depends on recordState for the initial record too.
        val stop = section(capture, "fun stop()", "fun currentRoutedDevice()")
        assertTrue(stop.contains("recordState?.record?.stop()"))
        // L5: release is owned exclusively by the read thread; stop() never releases the live
        // record concurrently with a read thread still blocked in read()/draining.
        assertFalse("stop() must not call releaseState concurrently with the read thread", stop.contains("releaseState("))
        assertTrue(stop.contains("capture-stop-timeout"))
        // currentRoutedDevice() (used by CallSession.reportActualMicLocked) reads the initial state.
        val routed = section(capture, "fun currentRoutedDevice()", "private fun startFirstConfig(")
        assertTrue(routed.contains("recordState?.record"))
        assertTrue(routed.contains("rec.routedDevice"))
        // H4: read-thread rebuild tries the replacement before releasing the old record, and
        // keeps any remaining backoff bounded far below the VAD window.
        val rebuild = section(capture, "val rebuilder = InternalCaptureRebuilder", "loop@ while (running)")
        val firstTry = rebuild.indexOf("tryCandidate(idx)")
        val releaseOld = rebuild.indexOf("releaseState(old)")
        assertTrue("candidate must be tried before releasing the old record", firstTry in 0 until releaseOld)
        assertFalse("no unbounded pre-rebuild sleep", rebuild.contains("sleepQuietly(delayMs)"))
        assertTrue(rebuild.contains("MAX_SAME_RECORD_RETRY_MS"))
        assertTrue(rebuild.contains("recordState = newState"))
        // H4: the platform-refusal fallback timeline lives in the pure-Kotlin, clock-injectable
        // InternalCaptureRebuilder (behaviour covered by InternalRebuildTest): make-before-break
        // attempts are immediate; the fallback after releasing the old record is compressed.
        val coordinator = source("audio/InternalRebuild.kt")
        assertTrue(coordinator.contains("class InternalCaptureRebuilder<T>("))
        assertTrue(coordinator.contains("private val clock: () -> Long"))
        assertTrue(coordinator.contains("val stopBegin = clock()"))
        assertTrue(coordinator.contains("oldReleasedBeforeCandidate = false"))
        assertTrue(coordinator.contains("oldReleasedBeforeCandidate = true"))
        assertTrue(coordinator.contains("FALLBACK_BACKOFF_BASE_MS = 10L"))
        assertTrue(coordinator.contains("FALLBACK_BACKOFF_MAX_MS = 20L"))
        assertTrue(coordinator.contains("FALLBACK_WORST_SLEEP_MS = 30L"))
        assertFalse("phase 1 no longer sleeps between concurrent attempts", coordinator.contains("ReadErrorPolicy.MAX_BACKOFF_MS"))
        // Unresolved internal rebuilds are recorded with a lower-bound gap at teardown.
        val readLoop = section(capture, "private fun readLoop(", "private fun sleepQuietly(")
        assertTrue(readLoop.contains("(nowAtStop - pending.lastFrameAtMs)"))
        assertTrue(readLoop.contains("attemptStartAtMs = pending.startAtMs"))
    }

    @Test
    fun captureEngineNeverRetiresTheOldSourceOnCandidateTimeoutOrUnusableCandidateFrames() {
        val engine = source("audio/CaptureEngine.kt")
        val tick = section(engine, "fun onTick()", "private fun cancelTimedOutCandidate(")
        assertTrue("timeout must cancel only the candidate", tick.contains("cancelTimedOutCandidate(now, pn)"))
        assertFalse("timeout tick must never stop the old source", tick.contains("stopUnit(old)"))
        assertFalse("timeout tick must no longer finishDrain/retire old", tick.contains("finishDrain(old, pn)"))
        val cancel = section(engine, "private fun cancelTimedOutCandidate(", "fun shutdown()")
        assertTrue(cancel.contains("stopUnit(candidate)"))
        assertFalse("candidate cancellation must not stop the old source", cancel.contains("stopUnit(old)"))
        assertTrue("candidate needs route + energy validation",
            engine.contains("unit.routedDeviceId() == new.target.preferredDeviceId"))
        assertTrue(engine.contains("val candidateHasEnergy = pcmHasEnergy(pcm)"))
        assertTrue(engine.contains("diagnostics.onUnusableCandidateFrame()"))
        // H5: energy is required unconditionally (no oldHasEnergy gate) and a permanent
        // zero-fill candidate is cancelled + rolled back to the old source/target.
        assertFalse("old source energy must not gate candidate validation", engine.contains("oldHasEnergy"))
        assertTrue(engine.contains("rollbackUnusableCandidate(clock(), unit, \"candidate-zero-stall\")"))
        assertTrue(engine.contains("DEFAULT_CANDIDATE_ZERO_STALL_FRAMES = 10"))
        assertTrue(engine.contains("candidateHasEnergy"))
        assertTrue(engine.contains("diagnostics.onDuplicateDropped("))
        assertTrue(engine.contains("diagnostics.onBufferedNewDropped("))
        assertTrue(engine.contains("diagnostics.onNewCandidateTimeout()"))
        // N4: returning to the old source's target during a pending (non-draining) switch is
        // already-targeting and cancels the candidate instead of building a redundant one.
        assertTrue(engine.contains("if (!drainingOld && current?.target == target) return true"))
        assertTrue(engine.contains("pendingNew?.target != decision.target && current?.target == decision.target"))
        // H6: gate is rebased on fallback and on candidate rollback.
        assertTrue(engine.contains("gate.markApplied(nextTarget)"))
        assertTrue(engine.contains("gate.markApplied(old.target)"))
        // H3: a pendingNew failure during drain clears the already-stopped old current.
        val failed = section(engine, "private fun onUnitFailed(", "private fun scheduleRetry(")
        assertTrue(failed.contains("val wasDraining = drainingOld"))
        assertTrue(failed.contains("phase = Phase.BACKOFF"))
        assertTrue(failed.contains("current = null"))
        assertTrue(engine.contains("attemptStartAtMs = pr.startAtMs"))
        // Larger overlap buffer (600 frames ~ 12 s) with a drop counter instead of silent loss.
        assertTrue(engine.contains("DEFAULT_MAX_BUFFERED_NEW_FRAMES = 600"))
    }

    @Test
    fun routeManagerCoversEnumerationCommunicationDeviceLegacyScoCallbacksAndRestore() {
        val manager = source("audio/MicRouteManager.kt")
        val controller = source("audio/MicRouteController.kt")
        assertTrue(manager.contains("AudioManager.GET_DEVICES_INPUTS"))
        assertTrue(manager.contains("AudioManager.GET_DEVICES_OUTPUTS"))
        // API 31+ communication device route.
        assertTrue(manager.contains("return manager.setCommunicationDevice(info)"))
        assertTrue(manager.contains("manager.clearCommunicationDevice()"))
        assertTrue(manager.contains("Build.VERSION_CODES.S"))
        // Legacy (< 31) SCO: mode + speakerphone off + start/stop + restore.
        assertTrue(controller.contains("audio.setMode(CallAudioPathPolicy.MODE_IN_COMMUNICATION)"))
        assertTrue(manager.contains("ops.setSpeakerphoneOn(false)"))
        assertTrue(manager.contains("manager.startBluetoothSco()"))
        assertTrue(manager.contains("manager.stopBluetoothSco()"))
        assertTrue(controller.contains("audio.setMode(it)"))
        assertTrue(controller.contains("audio.setSpeakerphoneOn(it)"))
        assertTrue(manager.contains("ops.setBluetoothScoOn(false)"))
        // Listeners: device changes + SCO state broadcast.
        assertTrue(manager.contains("registerAudioDeviceCallback(deviceCallback, mainHandler)"))
        assertTrue(manager.contains("override fun onAudioDevicesAdded("))
        assertTrue(manager.contains("override fun onAudioDevicesRemoved("))
        assertTrue(manager.contains("AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED"))
        assertTrue(manager.contains("AudioManager.EXTRA_SCO_AUDIO_STATE"))
        assertTrue(manager.contains("AudioManager.SCO_AUDIO_STATE_CONNECTED"))
        assertTrue(manager.contains("AudioManager.SCO_AUDIO_STATE_DISCONNECTED"))
        // Bounded fallback on SCO failure.
        assertTrue(controller.contains("failBluetoothRoute(\"sco-timeout\")"))
        assertTrue(controller.contains("failedBluetoothKeys +="))
        // Permission gate.
        assertTrue(manager.contains("Manifest.permission.BLUETOOTH_CONNECT"))
        assertTrue(manager.contains("Manifest.permission.BLUETOOTH"))
        // UI state + call update plumbing.
        assertTrue(manager.contains("val snapshot: StateFlow<MicUiSnapshot>"))
        assertTrue(manager.contains("fun attach(listener: MicRouteListener): MicRouteUpdate"))
        assertTrue(manager.contains("fun detach()"))
        assertTrue(manager.contains("fun select(selectionKey: String): Boolean"))
        assertTrue(controller.contains("pending = true"))
        // SCO readiness: setCommunicationDevice() returning true must NOT flip btRouteReady;
        // readiness comes from ScoReadiness.isReady (CONNECTED broadcast / routed match only;
        // SCO input inventory presence is a candidate signal and must not be an input).
        val setComm = section(controller, "private fun trySetCommunicationDevice(", "private fun enterLegacySco(")
        val okIdx = setComm.indexOf("if (ok) {")
        assertTrue("trySetCommunicationDevice must branch on ok", okIdx >= 0)
        assertFalse("setCommunicationDevice() success must not mark the route ready",
            setComm.substring(okIdx).contains("btRouteReady = true"))
        assertTrue(controller.contains("ScoReadiness.isReady("))
        assertTrue(controller.contains("scoRouteReady(targetKey)"))
        assertTrue(controller.contains("scoConnectedBroadcast = scoConnectedKey == key"))
        assertTrue(controller.contains("routedMatchesTarget = lastCaptureRoutedKey == key"))
        assertTrue(manager.contains("fun onCaptureRoutedDevice(deviceKey: String)"))
        // L3: SCO teardown/failure clears the stale ground-truth routed key.
        val deactivate = section(controller, "private fun deactivateBluetoothRoute()", "private fun applyCallAudioPath(")
        assertTrue(deactivate.contains("lastCaptureRoutedKey = null"))
        // Rebuild trigger = preferred device identity, source preference, AEC requirement or
        // SCO readiness. Display-only flags (forced/bluetoothRoute/bluetoothPending) never are.
        val emit = section(controller, "private fun emitLocked(", "private fun sameContent(")
        assertTrue(emit.contains("!samePreferred(previous.preferredDevice, preferred)"))
        // M3: restart compares the EFFECTIVE candidate plan, not the raw flag.
        assertTrue(emit.contains("previous.effectiveCommunicationPreference != candidate.effectiveCommunicationPreference"))
        assertTrue(emit.contains("previous.scoReady != candidate.scoReady"))
        assertFalse("forced/bluetooth flags must not be restart inputs",
            Regex("previous\\.(forced|bluetoothRoute|bluetoothPending)").containsMatchIn(emit))
    }

    @Test
    fun bluetoothReadyPathIsApiAwareAndNeverCallsSpeakerphoneOnForApi31() {
        val manager = source("audio/MicRouteManager.kt")
        val controller = source("audio/MicRouteController.kt")
        // Wiring only (tolerant of formatting/comments): the behaviour of these calls is
        // asserted in BluetoothRouteAudioTest with a fake AudioManager ops sink, and the
        // controller-level speakerphone state transitions in MicRouteControllerTest.
        assertTrue(controller.contains("bluetoothRoute.onBluetoothRouteReady()"))
        assertTrue(controller.contains("bluetoothRoute.onBluetoothPending()"))
        assertTrue(controller.contains("bluetoothRoute.selectCommunicationDevice(device)"))
        assertTrue(controller.contains("bluetoothRoute.deactivate("))
        assertTrue(manager.contains("ops.setSpeakerphoneOn(false)"))
        // The only speakerphone policy call in the controller is the non-Bluetooth fallback.
        assertTrue(controller.contains("CallAudioPathPolicy.speakerphoneOn("))
        assertTrue(controller.contains("applyCallAudioPath("))
    }

    @Test
    fun perCallFailureHistoryIsWiredFromControllerThroughSessionAndDiagnosticsToTheWire() {
        val controller = source("audio/MicRouteController.kt")
        val manager = source("audio/MicRouteManager.kt")
        val session = source("call/CallSession.kt")
        val recorder = source("audio/CaptureDiagnostics.kt")
        val protocol = source("protocol/ClientDiagnostics.kt")
        val reporter = source("net/ClientDiagnosticsReporter.kt")
        // Controller emits the history on every MicRouteUpdate (independent of routeFailReason).
        assertTrue(controller.contains("lastRouteFailure = lastRouteFailure"))
        assertTrue(controller.contains("lastRouteFailureAt = lastRouteFailureAt"))
        assertTrue(controller.contains("a.lastRouteFailure == b.lastRouteFailure"))
        assertTrue(manager.contains("val lastRouteFailure: String = \"\""))
        assertTrue(manager.contains("val lastRouteFailureAt: Long = 0L"))
        // CallSession mirrors it into the capture diagnostics once per route update.
        assertTrue(session.contains("setRouteFailureHistory("))
        assertTrue(session.contains("update?.lastRouteFailure.orEmpty()"))
        assertTrue(session.contains("update?.lastRouteFailureAt ?: 0L"))
        // Recorder sanitizes the token; mapper + wire DTO always write both keys.
        assertTrue(recorder.contains("fun setRouteFailureHistory(reason: String, atMs: Long)"))
        assertTrue(reporter.contains("lastRouteFailure = DiagnosticsTokens.clean(d.lastRouteFailure)"))
        assertTrue(reporter.contains("lastRouteFailureAt = d.lastRouteFailureAt.coerceAtLeast(0L)"))
        assertTrue(protocol.contains(".put(\"lastRouteFailure\", lastRouteFailure.take(96))"))
        assertTrue(protocol.contains(".put(\"lastRouteFailureAt\", lastRouteFailureAt)"))
    }

    @Test
    fun secureSettingsPersistsTheMicKeyInTheKeystoreBackedStore() {
        val settings = source("data/SecureSettings.kt")
        assertTrue(settings.contains("MicSelectionStorage"))
        assertTrue(settings.contains("const val KEY_MIC_DEVICE = \"mic_device_key\""))
        assertTrue(settings.contains("opened.getString(KEY_MIC_DEVICE, \"\")"))
        assertTrue(settings.contains("override fun readMicSelection()"))
        assertTrue(settings.contains("override fun writeMicSelection(value: String): Boolean"))
        assertTrue(settings.contains("putString(KEY_MIC_DEVICE, cachedMicSelection).commit()"))
        // Same encrypted prefs file as the pairing configuration; never plaintext SharedPreferences.
        assertTrue(settings.contains("EncryptedSharedPreferences.create("))
        assertFalse(settings.substringAfter("class SecureSettings").contains("getSharedPreferences("))
    }

    @Test
    fun manifestDeclaresAudioRoutingAndBluetoothPermissions() {
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder()
            .parse(moduleFile("src/main/AndroidManifest.xml"))
        val nodes = doc.getElementsByTagName("uses-permission")
        val perms = (0 until nodes.length).map { (nodes.item(it) as Element).getAttribute("android:name") }
        assertTrue(perms.contains("android.permission.RECORD_AUDIO"))
        assertTrue(perms.contains("android.permission.MODIFY_AUDIO_SETTINGS"))
        assertTrue(perms.contains("android.permission.BLUETOOTH_CONNECT"))
        val legacyBluetooth = (0 until nodes.length)
            .map { nodes.item(it) as Element }
            .single { it.getAttribute("android:name") == "android.permission.BLUETOOTH" }
        assertEquals("30", legacyBluetooth.getAttribute("android:maxSdkVersion"))
    }

    @Test
    fun micStringsExistInChineseAndEnglishResources() {
        fun keys(path: String): Map<String, String> {
            val text = moduleFile(path).readText()
            val regex = Regex("<string name=\"(mic_[a-z_]+)\">([^<]*)</string>")
            return regex.findAll(text).associate { it.groupValues[1] to it.groupValues[2] }
        }

        val zh = keys("src/main/res/values/strings.xml")
        val en = keys("src/main/res/values-en/strings.xml")
        assertEquals(zh.keys, en.keys)
        assertTrue(zh.size >= 8)
        assertEquals("麦克风设备", zh["mic_title"])
        assertEquals("Microphone", en["mic_title"])
        assertTrue(en["mic_switch_hint"]!!.contains("seq"))
        assertTrue(zh["mic_bluetooth_permission_missing"]!!.contains("BLUETOOTH_CONNECT"))
        assertTrue(en["mic_bluetooth_permission_missing"]!!.contains("BLUETOOTH_CONNECT"))
        assertTrue(zh["mic_grant_bluetooth"] != en["mic_grant_bluetooth"])
    }

    @Test
    fun pickerIsWiredIntoConnectionSettingsAndCallDiagnosticsExposeTheActualDevice() {
        val app = source("ui/MossApp.kt")
        assertTrue(app.contains("MicSelector("))
        assertTrue(app.contains("viewModel.selectMic(key)"))
        assertTrue(app.contains("val micLine ="))
        // The mic diagnostic is in the expanded preview AND the full diagnostics dialog.
        assertTrue(app.split("Text(micLine").size - 1 >= 2)
        assertTrue(app.contains("AudioRecord.getRoutedDevice()"))
        assertTrue(app.contains("state.micActualName"))
        assertTrue(app.contains("state.micExpectedName"))
        assertTrue(app.contains("state.micRoute"))
        assertTrue(app.contains("state.micNotice"))
        assertTrue(app.contains("state.micSwitchCount"))

        val dialogs = source("ui/Dialogs.kt")
        assertTrue("settings dialog must expose the microphone picker", dialogs.contains("MicSelector("))
        assertTrue(dialogs.contains("viewModel.micState.collectAsStateWithLifecycle()"))

        val picker = source("ui/MicSelector.kt")
        assertTrue(picker.contains("rememberLauncherForActivityResult"))
        assertTrue(picker.contains("Manifest.permission.BLUETOOTH_CONNECT"))
        assertTrue(picker.contains("DropdownMenu("))
        assertTrue(picker.contains("mic.devices.forEach"))
        assertTrue(picker.contains("MicSelectionCodec.AUTO"))
        assertTrue(picker.contains("stringResource(R.string.mic_title)"))
        assertTrue(picker.contains("MaterialTheme.colorScheme"))

        val viewModel = source("ui/MossViewModel.kt")
        assertTrue(viewModel.contains("val micState: StateFlow<MicUiSnapshot> = container.micRoutes.snapshot"))
        assertTrue(viewModel.contains("fun selectMic(selectionKey: String): Boolean = container.micRoutes.select(selectionKey)"))
        assertTrue(viewModel.contains("fun onMicPermissionResult() = container.micRoutes.onPermissionsChanged()"))
    }

    @Test
    fun callRuntimeExposesMicDiagnosticsAndResetsThemBetweenSessions() {
        val runtime = source("call/CallRuntime.kt")
        assertTrue(runtime.contains("val micSelection: String = MicSelectionCodec.AUTO"))
        assertTrue(runtime.contains("val micDevices: List<MicDeviceOption> = emptyList()"))
        assertTrue(runtime.contains("val micActualName: String = \"\""))
        assertTrue(runtime.contains("val micActualType: Int = 0"))
        assertTrue(runtime.contains("val micExpectedName: String = \"\""))
        assertTrue(runtime.contains("val micRoute: String = \"\""))
        assertTrue(runtime.contains("val micNotice: String? = null"))
        assertTrue(runtime.contains("val micSwitchCount: Int = 0"))
        assertTrue(runtime.contains("fun onMicRoute(update: MicRouteUpdate?)"))
        assertTrue(runtime.contains("fun onMicActual(key: String, name: String, type: Int)"))
        assertTrue(runtime.contains("fun onMicSwitched()"))

        val service = source("service/CallService.kt")
        assertTrue(service.contains("micRoutes = container.micRoutes"))
        val app = moduleFile("src/main/java/com/mossconcertante/MossApplication.kt").readText()
        assertTrue(app.contains("val micRoutes: MicRouteManager = MicRouteManager(context, settings)"))
    }

    @Test
    fun scoReadinessNeedsLiveLinkGroundTruthAndDroppedLinkNeedsPriorConnected() {
        val policy = source("audio/CapturePolicy.kt")
        val readiness = section(policy, "object ScoReadiness {", "/** Exponential retry delay")
        assertFalse("inventory presence must not be a readiness input", readiness.contains("scoInputPresent"))
        assertTrue(readiness.contains("return scoConnectedBroadcast || routedMatchesTarget"))
        assertFalse(readiness.contains("|| scoInputPresent"))

        val controller = source("audio/MicRouteController.kt")
        assertTrue(controller.contains("&& btRouteReady && scoConnectedKey == btRouteKey"))
        assertTrue(controller.contains("scoConnectedKey = targetKey"))
        assertTrue(controller.contains("scoConnectedKey = null"))
        // Readiness is computed only from the CONNECTED broadcast for this key or a routed match.
        assertTrue(controller.contains("scoConnectedBroadcast = scoConnectedKey == key"))
        assertTrue(controller.contains("routedMatchesTarget = lastCaptureRoutedKey == key"))
        // attachBranch: only an actually established route is `connected`; pending stays pending.
        assertTrue(controller.contains("emitted.bluetoothPending -> \"pending\""))
        assertTrue(controller.contains("emitted.bluetoothRoute -> \"connected\""))
        assertFalse(controller.contains("bluetooth-ready"))
    }

    @Test
    fun outputRouteDiagnosticsUseOnlyTheRealPlaybackTrackNeverAProbe() {
        val manager = source("audio/MicRouteManager.kt")
        val factory = source("audio/AndroidAudioTrackFactory.kt")
        val controller = source("audio/MicRouteController.kt")
        val registry = source("audio/PlaybackOutputRoute.kt")

        // The old silent/zero-volume probe track is gone from the adapter.
        assertFalse("the adapter must not construct or start a probe AudioTrack", manager.contains("OutputRouteProbe"))
        assertFalse("the adapter must not create its own AudioTrack for diagnostics", manager.contains("AudioTrack.Builder"))
        assertFalse(manager.contains("startProbe("))
        assertFalse(manager.contains("stopProbe("))
        // The only source is the real playback track registered by AndroidPcmSink.
        assertTrue(manager.contains("PlaybackOutputRoute.sample()"))
        assertTrue(manager.contains("override fun measure(): OutputRouteSample"))
        assertTrue(factory.contains("class AndroidPcmSink"))
        assertTrue(factory.contains("PlaybackOutputRoute.attach(this)"))
        assertTrue(factory.contains("PlaybackOutputRoute.detach(this)"))
        assertTrue(factory.contains("track.routedDevice"))
        assertFalse("the registry keeps no track of its own", registry.contains("AudioTrack.Builder"))
        assertTrue(registry.contains("internal object PlaybackOutputRoute"))
        // Snapshot fields refresh from the real track at diagnostics time (not a stored probe value).
        assertTrue(controller.contains("diagnostics.updateOutputRoute(sample.outputRoutedType, sample.outputRoutedId)"))
    }

    @Test
    fun bluetoothFirstPlaybackGateIsArmedBeforePlaybackStarts_andBoundedAtTwoSeconds() {
        val session = source("call/CallSession.kt")
        val engine = source("audio/PlaybackEngine.kt")
        val gate = source("audio/PlaybackStartGate.kt")

        val pipeline = section(session, "private fun startAudioPipeline()", "private fun armPlaybackStartGate(")
        val attachIdx = pipeline.indexOf("micRoutes.attach(micListener)")
        val armIdx = pipeline.indexOf("armPlaybackStartGate(initialRoute)")
        val startIdx = pipeline.indexOf("playback.start()")
        assertTrue("route must be attached before arming the gate: $pipeline", attachIdx >= 0 && armIdx > attachIdx)
        assertTrue("gate must be armed BEFORE the playback thread starts", startIdx > armIdx)

        val apply = section(session, "private fun applyMicRoute(update: MicRouteUpdate)", "private fun sampleRealOutputType()")
        val maybeIdx = apply.indexOf("maybeOpenPlaybackStartGate(update)")
        val nullIdx = apply.indexOf("if (captureEngine == null) return")
        assertTrue("every route update checks the waiting gate before any capture-engine early return",
            maybeIdx >= 0 && nullIdx > maybeIdx)

        assertTrue(session.contains("const val BLUETOOTH_PLAYBACK_START_WAIT_MS = 2_000L"))
        assertTrue(session.contains("mainHandler.postDelayed(playbackGateTimeoutRunnable, playbackStartGate.timeoutMs)"))
        assertTrue(session.contains("playback.holdPlaybackStart()"))
        assertTrue(session.contains("playback.releasePlaybackStart()"))
        assertTrue(session.contains("captureDiagnostics.setPlaybackGate("))
        assertTrue(session.contains("mainHandler.removeCallbacks(playbackGateTimeoutRunnable)"))

        assertTrue(gate.contains("const val DEFAULT_TIMEOUT_MS = 2_000L"))
        assertTrue(gate.contains("if (!targetIsBluetooth)"))
        assertTrue(gate.contains("if (routeReady || isBluetoothOutputType(outputRoutedType))"))
        assertTrue(engine.contains("fun holdPlaybackStart()"))
        assertTrue(engine.contains("fun releasePlaybackStart()"))
        assertTrue(engine.contains("val startHeld = synchronized(lock) { playbackStartHeld }"))
        assertTrue("the held gate must not create/dequeue the first track", engine.contains("if (startHeld) {"))
    }
}
