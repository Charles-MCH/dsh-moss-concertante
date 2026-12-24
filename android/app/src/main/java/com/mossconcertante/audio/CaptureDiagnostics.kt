package com.mossconcertante.audio

/**
 * Pure-Kotlin capture-pipeline diagnostics (counts, durations, device labels only).
 *
 * Nothing here contains audio samples, spoken content, credentials or tokens. All times are
 * monotonic milliseconds from the caller supplied clock (`SystemClock.elapsedRealtime()` on
 * Android). The recorder is thread-safe because the capture read thread writes the low-level
 * read counters while the capture-control thread writes frames/rebuilds.
 */

/**
 * One capture rebuild: either a microphone switch (make-before-break with a new AudioRecord)
 * or an in-thread AudioRecord rebuild after a read error.
 *
 * @property t monotonic ms when the rebuild was committed (old stopped / new accepted).
 * @property reason short machine-readable cause, e.g. `route:...`, `initial-route`, `retry:...`,
 *   `read-error -6`.
 * @property gapMs `newFirstFrameAt - oldLastFrameAt` (negative means the new stream started
 *   before the old stream's tail ended = overlap; -1 = unknown/not applicable). The cumulative
 *   counter only sums positive gaps.
 * @property attemptStartAtMs monotonic ms when the successful replacement attempt started
 *   (-1 unknown). Together with [recoveredAtMs] this bounds a whole-unit retry window.
 * @property recoveredAtMs monotonic ms when the replacement produced its first usable frame
 *   (-1 unknown when the unit never recovered).
 * @property prevSource / prevRate actual MediaRecorder source + rate of the outgoing record
 *   (0/0 = no record had successfully started on that side, e.g. the very first chain; the
 *   wire summary renders that side as `unstarted`); [nextSource] / [nextRate] of the incoming record.
 * @property routedDeviceType / routedDeviceId AudioRecord.getRoutedDevice() of the rebuilt
 *   record's own capture unit, captured at start/validation (L2a: never read from a global
 *   snapshot that another overlapping unit can overwrite; -1 unknown).
 */
data class CaptureRebuildRecord(
    val t: Long,
    val reason: String,
    val prevDevice: String,
    val nextDevice: String,
    val prevRoute: String,
    val nextRoute: String,
    val stopOldDurationMs: Long,
    val startNewDurationMs: Long,
    val timeToFirstFrameMs: Long,
    val gapMs: Long,
    val attemptStartAtMs: Long = -1L,
    val recoveredAtMs: Long = -1L,
    val prevSource: Int = 0,
    val prevRate: Int = 0,
    val nextSource: Int = 0,
    val nextRate: Int = 0,
    val routedDeviceType: Int = -1,
    val routedDeviceId: Int = -1,
)

/**
 * L6: identity fields of ONE AudioRecord — the producer attribution of the wire snapshot
 * (`source` / `actualRate` / `routedDevice*` / `aec*` / `preferredDeviceAccepted` /
 * `bufferBytes` / `startToFirstFrameMs`).
 *
 * A make-before-break candidate is a second AudioRecord running concurrently with the live
 * producer. It must NOT overwrite the shared recorder's identity fields just because it
 * started: only the engine's current producer owns them. AudioCapture keeps this snapshot
 * per unit and publishes it to the shared recorder only while the unit is the active
 * producer; [CaptureEngine] activates the candidate's snapshot at the moment it actually
 * becomes the producer (finishDrain), so a cancelled/rolled-back candidate never leaks its
 * source / routed / AEC values into the wire diagnostics of the still-running old unit.
 */
data class CaptureProducerIdentity(
    val actualRate: Int,
    val source: Int,
    val bufferBytes: Int,
    val preferredAccepted: Boolean,
    val routedType: Int,
    val routedId: Int,
    val aecAvailable: Boolean = false,
    val aecRequested: Boolean = false,
    val aecEnabled: Boolean = false,
    val aecSessionId: Int = -1,
    /** startRecording -> first frame of THIS record (-1 until its first frame was emitted). */
    val startToFirstFrameMs: Long = -1L,
)

/**
 * Immutable snapshot of the Android capture pipeline for the diagnostics card.
 *
 * `actualRate/source/preferredDeviceAccepted/routedDeviceType/routedDeviceId/bufferBytes` describe the current
 * (or most recent) AudioRecord. `overrunCount` is the snapshot of the current/most recent
 * AudioRecord: it is reset to 0 at every `startRecording()` and refreshed while reading and
 * once more right before release from the framework overrun counter when the build exposes
 * one (`AudioRecord.getMetrics()` bundle key containing "overrun", else a reflective
 * `getOverrunCount()` if present). Public SDKs (checked on API 35 stubs) expose neither, so
 * `overrunCount == -1` means "not reported by this build". `overrunSuspected` is our own
 * lower-bound evidence that does not depend on hidden APIs: the number of read-loop gaps
 * that were at least as long as the AudioRecord buffer duration, i.e. the ring buffer
 * necessarily wrapped (a >= 300 ms capture-thread stall on the 300 ms buffer).
 */
data class CaptureDiagnostics(
    /** IDLE / STARTING / LIVE / SWITCHING_WAIT_FIRST / SWITCHING_DRAIN / AWAITING_FIRST_FRAME / RETRY_WAIT / STOPPED / FAILED. */
    val phase: String = "IDLE",
    /** True while a capture unit is current (including waiting for its first frame). */
    val active: Boolean = false,
    /**
     * Framework overrun counter snapshot of the current/most recent record (reset to 0 at each
     * start; -1 when this Android build does not expose a counter).
     */
    val overrunCount: Long = 0,
    /** Read-loop gaps >= AudioRecord buffer duration: guaranteed ring-buffer wrap, own counter. */
    val overrunSuspected: Long = 0,
    val readCalls: Long = 0,
    val readZero: Long = 0,
    val readErrorsDeadObject: Long = 0,
    val readErrorsInvalidOperation: Long = 0,
    val readErrorsBadValue: Long = 0,
    val readErrorsOther: Long = 0,
    /** Max interval between consecutive 20 ms read loop iterations. */
    val readDtMaxMs: Long = 0,
    val readDtOver40: Long = 0,
    val readDtOver60: Long = 0,
    val readDtOver100: Long = 0,
    val readDtOver150: Long = 0,
    /** Max interval between consecutive frames delivered to the uplink sink (production timestamps). */
    val frameIntervalMaxMs: Long = 0,
    /** startRecording -> first frame of the current/most recent AudioRecord (-1 until known). */
    val startToFirstFrameMs: Long = -1,
    /** 640 B (or flushed short tail) frames handed to the non-blocking uplink sink. */
    val framesProduced: Long = 0,
    val samplesProduced: Long = 0,
    /** Bytes emitted by chunker.flush() at stop (short even frame <= 640 B). */
    val chunkerTailFlushedBytes: Long = 0,
    /** Bytes that could not be emitted at stop (normally 0; e.g. a lone odd byte). */
    val chunkerDiscardedBytes: Long = 0,
    /** Actual AudioRecord capture rate in use (16000 or fallback rate before resampling). */
    val actualRate: Int = 0,
    /** MediaRecorder.AudioSource.* in use. */
    val source: Int = 0,
    /** AcousticEchoCanceler.isAvailable() for the platform (effect API). */
    val aecAvailable: Boolean = false,
    /** True when an explicit AcousticEchoCanceler was created for the current record. */
    val aecRequested: Boolean = false,
    /** getEnabled() read back true after setEnabled(true) (again after startRecording()). */
    val aecEnabled: Boolean = false,
    /** AudioRecord.audioSessionId the explicit effect was bound to (-1 = no record). */
    val aecSessionId: Int = -1,
    /**
     * AudioManager.mode of this call: the live read when it is not MODE_NORMAL, otherwise the
     * last non-normal mode observed during the call (teardown restores MODE_NORMAL before the
     * final snapshot). -1 = never read / unknown. See [audioModeRetained].
     */
    val audioMode: Int = -1,
    /** 1 = [audioMode] is the retained last in-call value (current live read was NORMAL/unknown); 0 = fresh. */
    val audioModeRetained: Int = 0,
    /** AudioAttributes.USAGE_* of the playback AudioTrack / audio focus request (0 unknown). */
    val playbackUsage: Int = 0,
    /** AudioAttributes.CONTENT_TYPE_* of the playback AudioTrack (0 unknown). */
    val playbackContentType: Int = 0,
    // ---- Route-dependent playback usage + application gain safety cap (numbers only) ----
    /** AudioTrack track gain of the current track, permille (1000 = default unity, not applied; -1 = no track). */
    val playbackTrackGainPermille: Int = -1,
    /**
     * Single applied APP-SIDE gain layer, permille -1..1000 (-1 = no track). Excludes the
     * platform stream volume and NEVER scales with a stream index/max: MEDIA = constant 1000;
     * VC = constant 250 (-12 dB cap). The platform owns the volume keys and applies the stream
     * itself (STREAM_VOICE_CALL built-in, STREAM_BLUETOOTH_SCO on Bluetooth SCO).
     */
    val playbackPcmGainPermille: Int = -1,
    /** Cap on app-side gain for the track usage: 1000 media / 250 voice; -1 = no track. */
    val playbackGainCapPermille: Int = -1,
    /** STREAM_VOICE_CALL index/max at the latest sample (-1 unknown). */
    val playbackVoiceCallVolume: Int = -1,
    val playbackVoiceCallVolumeMax: Int = -1,
    /** STREAM_MUSIC index/max at the latest sample (-1 unknown). */
    val playbackMusicVolume: Int = -1,
    val playbackMusicVolumeMax: Int = -1,
    /** STREAM_BLUETOOTH_SCO index/max at the latest sample (-1 unknown). */
    val playbackScoVolume: Int = -1,
    val playbackScoVolumeMax: Int = -1,
    /** Source PCM16 statistics of the most recent accepted chunk (peak/RMS in 0..32768). */
    val playbackPcmPeakLast: Int = 0,
    val playbackPcmRmsLast: Int = 0,
    /** Hard-clipping ratio of the most recent accepted chunk, permille 0..1000. */
    val playbackPcmClipPermilleLast: Int = 0,
    /** Max peak / max clipping ratio over all accepted chunks (0..32768 / 0..1000). */
    val playbackPcmPeakMax: Int = 0,
    val playbackPcmClipPermilleMax: Int = 0,
    /**
     * Number of times a newly BUILT track's usage differs from the previous built track's
     * usage in this call (counted at successful creation, never at close; M-3).
     */
    val playbackUsageSwitches: Long = 0L,
    /** Expected (route/experiment-selected) USAGE_* for the next track (0 unknown, 1 media, 2 voice). */
    val playbackExpectedUsage: Int = 0,
    /** Expected headset usage per the persisted experiment: 1 = MEDIA (variant A), 2 = VOICE_COMMUNICATION (variant B). */
    val playbackHeadsetExpectedUsage: Int = 0,
    /** Bitmask of usages ever built in this call: bit0(1)=MEDIA, bit1(2)=VOICE_COMMUNICATION; 0..3. */
    val playbackUsageBuiltMask: Int = 0,
    /** Persisted experiment effective value: 0 = variant A, 1 = variant B. */
    val playbackHeadsetExperiment: Int = 0,
    /** Experiment status bitmask: bit0(1)=read failed -> fallback A, bit1(2)=last commit failed; 0..3. */
    val playbackHeadsetExperimentStatus: Int = 0,
    /** Successful tracks with >=1 real-output sample contradicting their usage class (>=0). */
    val playbackUsageOutputMismatchCount: Long = 0L,
    /** Usage of the last mismatching track (0 none, 1 media, 2 voice). */
    val playbackUsageOutputMismatchUsage: Int = 0,
    /** AudioDeviceInfo.TYPE_* of the real output at the last mismatch (-1 none yet). */
    val playbackUsageOutputMismatchOutputType: Int = -1,
    /** AudioManager.getProperty(PROPERTY_OUTPUT_SAMPLE_RATE) (0 unknown; NOT the SCO rate). */
    val outputSampleRate: Int = 0,
    /** SCO bandwidth estimate: -1 unknown / not SCO, 0 narrowband (8k), 1 wideband (16k). */
    val scoBandwidth: Int = -1,
    /** AudioRecord.setPreferredDevice(requested) returned true for the current record. */
    val preferredDeviceAccepted: Boolean = false,
    /** AudioRecord.getRoutedDevice()?.type (-1 unknown). */
    val routedDeviceType: Int = -1,
    /** AudioRecord.getRoutedDevice()?.id (-1 unknown). */
    val routedDeviceId: Int = -1,
    /** AudioRecord buffer size requested from the framework, in bytes. */
    val bufferBytes: Int = 0,
    /** Total rebuilds recorded in this session. */
    val rebuildCount: Int = 0,
    /** Most recent rebuild records (bounded to the last 32). */
    val rebuilds: List<CaptureRebuildRecord> = emptyList(),
    /** Sum of positive gapMs over all rebuilds. */
    val cumulativeGapMs: Long = 0,
    /** Consecutive capture start/retry attempts currently scheduled (0 when healthy). */
    val retryCount: Int = 0,
    /** Last capture error/retry reason (counts and messages only, never audio). */
    val lastError: String? = null,
    /** New-unit frames dropped because the overlap buffer hit its bound (should stay 0). */
    val bufferedNewDroppedFrames: Long = 0,
    /** Overlapping new-unit frames discarded at switch-over (produced <= old unit's last tail). */
    val duplicateDroppedFrames: Long = 0,
    /** Milliseconds of overlapping PCM discarded at switch-over (frames x frame duration). */
    val duplicateDroppedMs: Long = 0,
    /** Candidate new units cancelled after producing no usable first frame before the timeout. */
    val newCandidateTimeouts: Long = 0,
    /** Candidate frames rejected before readiness (all-zero while old had energy / wrong route). */
    val unusableCandidateFrames: Long = 0,
    // ---- Capture-while-muted evidence (fix-mute-ux; diagnostic only, never gates capture) ----
    /**
     * True when the uplink gate (explicit local mute or Host effective mute) was muted at the
     * latest successful AudioRecord read. AudioRecord keeps running while muted: the read loop
     * never branches on mute, frames are still resampled/chunked and dropped in
     * UplinkPipeline.enqueue before queueing, seq allocation, encoding or sending.
     */
    val mutedWhileCapturing: Boolean = false,
    /** Read buffers returned by AudioRecord while the uplink gate was muted. */
    val mutedReadBuffers: Long = 0,
    /** PCM samples read from AudioRecord while muted (at [actualRate], before resampling). */
    val mutedSamplesDiscarded: Long = 0,
    /** Audio duration in ms read from AudioRecord while muted (dropped at uplink enqueue). */
    val mutedCapturingMs: Long = 0,
    /** Sanitized ASCII mic-route notice code (e.g. bt-sco-route-failed); empty when healthy. */
    val micNotice: String = "",
    /**
     * Sanitized ASCII current Bluetooth route failure token (e.g. sco-timeout-1-of-3,
     * exhausted = `sco-timeout-3-exhausted`). Cleared when the SCO route becomes ready (L1);
     * empty while no failure is outstanding.
     */
    val routeFailReason: String = "",
    /**
     * A: per-call failure HISTORY. Most recent Bluetooth route failure token of this call in
     * the same ASCII format as [routeFailReason] (e.g. `sco-timeout-1-of-3`). Unlike
     * [routeFailReason] it is KEPT after the SCO route becomes ready, so a later successful
     * retry cannot erase the evidence that an earlier attempt failed / why. Reset when a new
     * call attaches. Empty when no route failure happened in this call.
     */
    val lastRouteFailure: String = "",
    /**
     * A: wall-clock epoch ms when [lastRouteFailure] was recorded (0 = no route failure in
     * this call). Kept across a later ready transition together with [lastRouteFailure].
     */
    val lastRouteFailureAt: Long = 0L,
    // ---- Output-route / SCO platform evidence (fix-output-route-diagnostics; numbers only) ----
    /** Android Build.VERSION.SDK_INT (>= 0). */
    val sdkInt: Int = 0,
    /** App versionName, printable ASCII <= 96 chars (e.g. `0.0.1`); empty when unreadable. */
    val appVersion: String = "",
    /** 0/1 whether a Bluetooth candidate existed in the inventory at attach; -1 unknown. */
    val btCandidateAtAttach: Int = -1,
    /**
     * ASCII enum of the branch attach took: pending / connected / builtin / other / none
     * (empty before attach / unknown). `pending` = Bluetooth SCO is only a candidate / still
     * connecting; `connected` = the SCO/communication route was actually established
     * (CONNECTED broadcast or routed-device match), never mere SCO-input inventory presence.
     */
    val attachBranch: String = "",
    /** Measured AudioManager.isSpeakerphoneOn: 1 on, 0 off, -1 unknown/read error. */
    val speakerphoneOn: Int = -1,
    /** Measured AudioManager.communicationDevice?.type (API 31+), -1 none/unsupported/unknown. */
    val commDeviceType: Int = -1,
    /** Measured AudioManager.isBluetoothScoOn: 1 on, 0 off, -1 unknown/read error. */
    val isBluetoothScoOn: Int = -1,
    /**
     * Last REAL playback-track routed output type (AudioDeviceInfo.TYPE_*) of this call: the
     * live sample when a live real track exists, otherwise the most recent successful sample
     * retained across teardown. -1 = never sampled / read failure. Never a probe track. See
     * [outputRoutedRetained] to tell a fresh value from a retained one.
     */
    val outputRoutedDeviceType: Int = -1,
    /**
     * Measured AudioTrack.getRoutedDevice()?.id of the REAL playback track (same source as
     * [outputRoutedDeviceType]) at the sampling moment. -1 = unknown (no playback track yet /
     * read error); never a probe track.
     */
    val outputRoutedDeviceId: Int = -1,
    /**
     * 1 = [outputRoutedDeviceType]/[outputRoutedDeviceId] are the retained last real sample
     * (no live real playback track sample at snapshot time); 0 = fresh live sample or never sampled.
     */
    val outputRoutedRetained: Int = 0,
    /** SCO_AUDIO_STATE_* last broadcast: 0 none, 1 ERROR, 2 DISCONNECTED, 3 CONNECTING, 4 CONNECTED. */
    val scoLastState: Int = 0,
    /** Epoch ms of the last SCO broadcast (0 = never). */
    val scoLastStateAt: Long = 0L,
    /** Epoch ms of the last CONNECTING broadcast (0 = never). */
    val scoConnectingAt: Long = 0L,
    /** Epoch ms of the last CONNECTED broadcast (0 = never). */
    val scoConnectedAt: Long = 0L,
    /** Epoch ms of the last DISCONNECTED broadcast (0 = never). */
    val scoDisconnectedAt: Long = 0L,
    /** Epoch ms of the last ERROR broadcast (0 = never). */
    val scoErrorAt: Long = 0L,
    val scoConnectingCount: Long = 0L,
    val scoConnectedCount: Long = 0L,
    val scoDisconnectedCount: Long = 0L,
    val scoErrorCount: Long = 0L,
    /** Latest 16 route events, oldest -> newest, ASCII <= 96 each (see OutputRouteDiagnosticsRecorder). */
    val routeEvents: List<String> = emptyList(),
    // ---- D: bounded first-playback start gate for a Bluetooth-target call (numbers/enum) ----
    /**
     * Actual time in ms playback was held before the first utterance could start.
     * 0 = the gate never held playback (non-Bluetooth target, or the Bluetooth route / real
     * output route was already effective when the call pipeline started).
     */
    val playbackGateWaitedMs: Long = 0L,
    /**
     * ASCII enum of the gate outcome: "" (never held), `bt-route-pending` (waiting),
     * `bt-route-settling` (READY observed, waiting for the stable window),
     * `bt-retry-wait` (temporary non-Bluetooth fallback while a budgeted Bluetooth retry is
     * scheduled), `bt-route-ready` (SCO CONNECTED / routed-input ground truth stayed stable),
     * `bt-output-routed` (real playback track routed to Bluetooth), `bt-route-fallback` (target
     * fell back to a non-Bluetooth route with no retry left), `timeout` (bounded wait elapsed;
     * playback started anyway).
     */
    val playbackGateReason: String = "",
    /** 1 = the bounded wait timed out and playback was released by the timeout; 0 otherwise. */
    val playbackGateTimedOut: Int = 0,
)

/** Wire-safe diagnostics tokens: printable ASCII only, bounded length, no device names. */
object DiagnosticsTokens {
    const val MAX_CHARS = 96

    fun clean(raw: String?): String =
        (raw ?: "").filter { it.code in 0x20..0x7E }.take(MAX_CHARS)
}

/** Thread-safe accumulator producing [CaptureDiagnostics] snapshots. Pure Kotlin/JVM. */
class CaptureDiagnosticsRecorder {
    private val lock = Any()
    private var state = CaptureDiagnostics()

    fun reset() {
        synchronized(lock) { state = CaptureDiagnostics() }
    }

    fun snapshot(): CaptureDiagnostics = synchronized(lock) {
        state.copy(rebuilds = state.rebuilds.toList())
    }

    private fun update(block: (CaptureDiagnostics) -> CaptureDiagnostics) {
        synchronized(lock) { state = block(state) }
    }

    fun setPhase(phase: String, active: Boolean) = update { it.copy(phase = phase, active = active) }

    fun setRetry(count: Int) = update { it.copy(retryCount = count) }

    fun setLastError(message: String?) = update { it.copy(lastError = message) }

    /** Mic-route notice code (already a stable ASCII token; re-sanitized defensively). */
    fun setMicNotice(code: String) = update { it.copy(micNotice = DiagnosticsTokens.clean(code)) }

    /** Last Bluetooth route failure token (already ASCII; re-sanitized defensively). */
    fun setRouteFailReason(reason: String) = update {
        it.copy(routeFailReason = DiagnosticsTokens.clean(reason))
    }

    /**
     * A: per-call failure history (ASCII token + wall-clock epoch ms). Kept independently of
     * [CaptureDiagnostics.routeFailReason] so a ready transition cannot erase it.
     */
    fun setRouteFailureHistory(reason: String, atMs: Long) = update {
        it.copy(
            lastRouteFailure = DiagnosticsTokens.clean(reason),
            lastRouteFailureAt = atMs.coerceAtLeast(0L),
        )
    }

    /**
     * D: bounded first-playback gate outcome (ASCII reason enum, actual waited ms, timeout
     * flag). Numbers/enum only; never audio or device names.
     */
    fun setPlaybackGate(reason: String, waitedMs: Long, timedOut: Boolean) = update {
        it.copy(
            playbackGateReason = DiagnosticsTokens.clean(reason).take(32),
            playbackGateWaitedMs = waitedMs.coerceAtLeast(0L),
            playbackGateTimedOut = if (timedOut) 1 else 0,
        )
    }

    /** A new AudioRecord (re)started: overrun baseline resets to 0, device fields refreshed. */
    fun onRecordStarted(
        actualRate: Int,
        source: Int,
        bufferBytes: Int,
        preferredAccepted: Boolean,
        routedType: Int,
        routedId: Int,
        aecAvailable: Boolean = false,
        aecRequested: Boolean = false,
        aecEnabled: Boolean = false,
        aecSessionId: Int = -1,
        outputSampleRate: Int = 0,
    ) = update {
        it.copy(
            overrunCount = 0,
            actualRate = actualRate,
            source = source,
            aecAvailable = aecAvailable,
            aecRequested = aecRequested,
            aecEnabled = aecEnabled,
            aecSessionId = aecSessionId,
            outputSampleRate = outputSampleRate,
            scoBandwidth = -1,
            bufferBytes = bufferBytes,
            preferredDeviceAccepted = preferredAccepted,
            routedDeviceType = routedType,
            routedDeviceId = routedId,
            startToFirstFrameMs = -1,
        )
    }

    /**
     * L6: the producer switched to the unit whose record identity is [identity]. Refreshes
     * every identity field from that producer (never from a still-running candidate), resets
     * the framework overrun baseline for the new record and drops the previous record's SCO
     * bandwidth verdict. Counters (readCalls/readDt/frames/rebuilds) stay cumulative.
     */
    fun activateProducer(identity: CaptureProducerIdentity) = update {
        it.copy(
            overrunCount = 0,
            actualRate = identity.actualRate,
            source = identity.source,
            bufferBytes = identity.bufferBytes,
            preferredDeviceAccepted = identity.preferredAccepted,
            routedDeviceType = identity.routedType,
            routedDeviceId = identity.routedId,
            aecAvailable = identity.aecAvailable,
            aecRequested = identity.aecRequested,
            aecEnabled = identity.aecEnabled,
            aecSessionId = identity.aecSessionId,
            startToFirstFrameMs = identity.startToFirstFrameMs,
            scoBandwidth = -1,
        )
    }

    /** SCO bandwidth estimate update (-1 unknown, 0 narrowband, 1 wideband); ignores other values. */
    fun onScoBandwidth(verdict: Int) = update {
        if (verdict !in -1..1) it else it.copy(scoBandwidth = verdict)
    }

    fun onRoutedDevice(type: Int, id: Int) = update {
        it.copy(routedDeviceType = type, routedDeviceId = id)
    }

    /** Latest getOverrunCount() sample of the current record (already counts from its start). */
    fun onOverrunSample(sample: Long) = update {
        if (sample < 0) it else it.copy(overrunCount = sample)
    }

    /** The platform did not expose a framework overrun counter (keep -1 = unknown). */
    fun onOverrunUnavailable() = update {
        if (it.overrunCount <= 0) it.copy(overrunCount = -1) else it
    }

    /** Final getOverrunCount() snapshot taken right before the record is released. */
    fun onRecordStopped(overrunAtStop: Long) = onOverrunSample(overrunAtStop)

    /**
     * Records one read loop iteration: [dtMs] since the previous iteration start (-1 = first).
     * [muted] is the uplink-gate sample taken after a successful read (diagnostics only; null
     * when not sampled, e.g. error/zero reads or legacy callers). While muted the samples are
     * still captured by AudioRecord and counted here as `muted*` evidence.
     */
    fun onRead(dtMs: Long, n: Int, muted: Boolean? = null) = update { s ->
        var next = s.copy(readCalls = s.readCalls + 1)
        if (muted != null && next.mutedWhileCapturing != muted) {
            next = next.copy(mutedWhileCapturing = muted)
        }
        if (dtMs >= 0) {
            next = next.copy(
                readDtMaxMs = maxOf(next.readDtMaxMs, dtMs),
                readDtOver40 = next.readDtOver40 + if (dtMs > 40) 1 else 0,
                readDtOver60 = next.readDtOver60 + if (dtMs > 60) 1 else 0,
                readDtOver100 = next.readDtOver100 + if (dtMs > 100) 1 else 0,
                readDtOver150 = next.readDtOver150 + if (dtMs > 150) 1 else 0,
            )
            // A capture-loop stall at least as long as the whole AudioRecord ring buffer means
            // the producer wrapped and overwrote unread PCM (= a silent hole inside the stream).
            if (next.actualRate > 0 && next.bufferBytes > 0) {
                val bufferDurationMs = next.bufferBytes.toLong() * 1000L / (next.actualRate.toLong() * 2L)
                if (dtMs >= bufferDurationMs) {
                    next = next.copy(overrunSuspected = next.overrunSuspected + 1)
                }
            }
        }
        when {
            n > 0 -> if (muted == true) {
                val rate = next.actualRate.coerceAtLeast(1)
                next.copy(
                    mutedReadBuffers = next.mutedReadBuffers + 1,
                    mutedSamplesDiscarded = next.mutedSamplesDiscarded + n.toLong(),
                    mutedCapturingMs = next.mutedCapturingMs + (n.toLong() * 1000L / rate),
                )
            } else {
                next
            }
            n == 0 -> next.copy(readZero = next.readZero + 1)
            else -> when (ReadErrorPolicy.classify(n)) {
                ReadErrorKind.DEAD_OBJECT -> next.copy(readErrorsDeadObject = next.readErrorsDeadObject + 1)
                ReadErrorKind.INVALID_OPERATION -> next.copy(readErrorsInvalidOperation = next.readErrorsInvalidOperation + 1)
                ReadErrorKind.BAD_VALUE -> next.copy(readErrorsBadValue = next.readErrorsBadValue + 1)
                ReadErrorKind.OTHER -> next.copy(readErrorsOther = next.readErrorsOther + 1)
            }
        }
    }

    fun onFirstFrameLatency(ms: Long) = update {
        if (ms < 0) it else it.copy(startToFirstFrameMs = ms)
    }

    /** One frame handed to the non-blocking uplink sink. [intervalMs] -1 for the first frame. */
    fun onFrameForwarded(samples: Int, intervalMs: Long) = update { s ->
        s.copy(
            framesProduced = s.framesProduced + 1,
            samplesProduced = s.samplesProduced + samples.coerceAtLeast(0),
            frameIntervalMaxMs = if (intervalMs > s.frameIntervalMaxMs) intervalMs else s.frameIntervalMaxMs,
        )
    }

    fun onTailFlushed(bytes: Long) = update {
        if (bytes <= 0) it else it.copy(chunkerTailFlushedBytes = it.chunkerTailFlushedBytes + bytes)
    }

    fun onChunkerDiscarded(bytes: Long) = update {
        if (bytes <= 0) it else it.copy(chunkerDiscardedBytes = it.chunkerDiscardedBytes + bytes)
    }

    fun addRebuild(record: CaptureRebuildRecord) = update { s ->
        val list = if (s.rebuilds.size >= MAX_REBUILDS_KEPT) s.rebuilds.drop(1) + record else s.rebuilds + record
        s.copy(
            rebuildCount = s.rebuildCount + 1,
            rebuilds = list,
            cumulativeGapMs = s.cumulativeGapMs + if (record.gapMs > 0) record.gapMs else 0,
        )
    }

    fun onBufferedNewDropped(frames: Long) = update {
        if (frames <= 0) it else it.copy(bufferedNewDroppedFrames = it.bufferedNewDroppedFrames + frames)
    }

    /** Overlap removed at switch-over: [frames] frames / [ms] of PCM that duplicated old audio. */
    fun onDuplicateDropped(frames: Long, ms: Long) = update {
        if (frames <= 0) it else it.copy(
            duplicateDroppedFrames = it.duplicateDroppedFrames + frames,
            duplicateDroppedMs = it.duplicateDroppedMs + ms.coerceAtLeast(0L),
        )
    }

    fun onNewCandidateTimeout() = update {
        it.copy(newCandidateTimeouts = it.newCandidateTimeouts + 1)
    }

    fun onUnusableCandidateFrame() = update {
        it.copy(unusableCandidateFrames = it.unusableCandidateFrames + 1)
    }

    private companion object {
        const val MAX_REBUILDS_KEPT = 32
    }
}

/**
 * F: one measured snapshot of the OUTPUT side of the call audio path. Plain numbers so the pure
 * controller can forward read-backs without Android framework types:
 *  - [speakerphoneOn] 1 = AudioManager.isSpeakerphoneOn true, 0 = false, -1 = read error/unknown
 *  - [commDeviceType] AudioManager.communicationDevice?.type (API 31+), -1 = none/unsupported
 *  - [scoOn] 1 = AudioManager.isBluetoothScoOn true, 0 = false, -1 = read error/unknown
 *  - [outputRoutedType]/[outputRoutedId] AudioTrack.getRoutedDevice() of the REAL playback
 *    track (PlaybackEngine's live AndroidPcmSink) only. -1 = no real playback track exists at
 *    the sampling moment, no routed device, or a read error (unknown). No probe track is used.
 */
internal data class OutputRouteSample(
    val audioMode: Int = -1,
    val speakerphoneOn: Int = -1,
    val commDeviceType: Int = -1,
    val scoOn: Int = -1,
    val outputRoutedType: Int = -1,
    val outputRoutedId: Int = -1,
)

/** F: immutable per-call snapshot of the output-route diagnostics (wire-safe numbers/labels only). */
data class OutputRouteSnapshot(
    /** 0/1 whether a Bluetooth candidate existed in the inventory at attach; -1 unknown. */
    val btCandidateAtAttach: Int = -1,
    /**
     * ASCII enum of the branch attach took: pending / connected / builtin / other / none
     * (empty before attach / unknown). pending = Bluetooth SCO candidate / connecting;
     * connected = SCO/communication route actually established (never inventory-only).
     */
    val attachBranch: String = "",
    val speakerphoneOn: Int = -1,
    val commDeviceType: Int = -1,
    val isBluetoothScoOn: Int = -1,
    val outputRoutedDeviceType: Int = -1,
    val outputRoutedDeviceId: Int = -1,
    /** 0 = none, 1 = ERROR, 2 = DISCONNECTED, 3 = CONNECTING, 4 = CONNECTED. */
    val scoLastState: Int = 0,
    val scoLastStateAt: Long = 0L,
    val scoConnectingAt: Long = 0L,
    val scoConnectedAt: Long = 0L,
    val scoDisconnectedAt: Long = 0L,
    val scoErrorAt: Long = 0L,
    val scoConnectingCount: Long = 0L,
    val scoConnectedCount: Long = 0L,
    val scoDisconnectedCount: Long = 0L,
    val scoErrorCount: Long = 0L,
    /** Ring of the latest 16 route events, oldest first; printable ASCII, <= 96 chars each. */
    val routeEvents: List<String> = emptyList(),
)

/**
 * F: thread-safe, side-channel recorder for the measured output route, the SCO broadcast state
 * machine and the last 16 AudioManager route actions. Only numbers and short ASCII action codes
 * are stored (never device names, addresses, Chinese text or audio content). Recording never
 * changes routing decisions, call counts, call order or timing.
 *
 * Route event encoding (oldest -> newest in [OutputRouteSnapshot.routeEvents]):
 * `at=<epochMs>|a=<action>|m=<modeBefore>/<modeAfter>|s=<spkBefore>/<spkAfter>|c=<commBefore>/<commAfter>|o=<outTypeBefore>/<outTypeAfter>`
 * `o=` is the AudioTrack.getRoutedDevice()?.type of the REAL playback track at each sample;
 * `-1` means no real playback track existed at that sampling moment / read error (unknown).
 * A separate silent probe AudioTrack is never created or sampled (it followed a different
 * AudioPolicy path / output device than the real playback track).
 */
internal class OutputRouteDiagnosticsRecorder(
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private var last = OutputRouteSample()
    private var btCandidateAtAttach = -1
    private var attachBranch = ""
    private val events = ArrayList<String>(ROUTE_EVENT_CAPACITY)
    private var scoLastState = SCO_STATE_NONE
    private var scoLastStateAt = 0L
    private var scoConnectingAt = 0L
    private var scoConnectedAt = 0L
    private var scoDisconnectedAt = 0L
    private var scoErrorAt = 0L
    private var scoConnectingCount = 0L
    private var scoConnectedCount = 0L
    private var scoDisconnectedCount = 0L
    private var scoErrorCount = 0L

    /** New call: route event ring, attach evidence and SCO broadcast history are per call. */
    fun resetForCall() = synchronized(lock) {
        last = OutputRouteSample()
        btCandidateAtAttach = -1
        attachBranch = ""
        events.clear()
        scoLastState = SCO_STATE_NONE
        scoLastStateAt = 0L
        scoConnectingAt = 0L
        scoConnectedAt = 0L
        scoDisconnectedAt = 0L
        scoErrorAt = 0L
        scoConnectingCount = 0L
        scoConnectedCount = 0L
        scoDisconnectedCount = 0L
        scoErrorCount = 0L
    }

    /** Attach evidence: BT candidate presence in the inventory + the branch attach took. */
    fun recordAttach(btCandidate: Boolean, branch: String) = synchronized(lock) {
        btCandidateAtAttach = if (btCandidate) 1 else 0
        attachBranch = DiagnosticsTokens.clean(branch).take(32)
    }

    /** One AudioManager action: [before]/[after] were sampled around the actual call. */
    fun recordAction(action: String, before: OutputRouteSample, after: OutputRouteSample, atMs: Long = clock()) =
        synchronized(lock) {
            last = after
            appendLocked(action, before, after, atMs)
        }

    /** A sample observed without an AudioManager action (e.g. SCO broadcast arrival). */
    fun recordObserved(action: String, sample: OutputRouteSample, atMs: Long = clock()) = synchronized(lock) {
        last = sample
        appendLocked(action, sample, sample, atMs)
    }

    /**
     * Refreshes ONLY the output-routed fields of the latest sample from the real playback
     * track at snapshot time. Does not append a route event and does not touch the other
     * measured fields. -1 = no live playback track at this moment / unknown.
     */
    fun updateOutputRoute(type: Int, id: Int) = synchronized(lock) {
        last = last.copy(outputRoutedType = type, outputRoutedId = id)
    }

    /** SCO_AUDIO_STATE_* broadcast arrival (includes CONNECTING). */
    fun recordScoState(state: Int, atMs: Long = clock()) = synchronized(lock) {
        val safeState = state.coerceIn(SCO_STATE_NONE, SCO_STATE_CONNECTED)
        val t = atMs.coerceAtLeast(0L)
        scoLastState = safeState
        scoLastStateAt = t
        when (safeState) {
            SCO_STATE_ERROR -> {
                scoErrorAt = t
                scoErrorCount += 1
            }
            SCO_STATE_DISCONNECTED -> {
                scoDisconnectedAt = t
                scoDisconnectedCount += 1
            }
            SCO_STATE_CONNECTING -> {
                scoConnectingAt = t
                scoConnectingCount += 1
            }
            SCO_STATE_CONNECTED -> {
                scoConnectedAt = t
                scoConnectedCount += 1
            }
        }
    }

    fun snapshot(): OutputRouteSnapshot = synchronized(lock) {
        OutputRouteSnapshot(
            btCandidateAtAttach = btCandidateAtAttach,
            attachBranch = attachBranch,
            speakerphoneOn = last.speakerphoneOn.coerceIn(-1, 1),
            commDeviceType = last.commDeviceType.coerceAtLeast(-1),
            isBluetoothScoOn = last.scoOn.coerceIn(-1, 1),
            outputRoutedDeviceType = last.outputRoutedType.coerceAtLeast(-1),
            outputRoutedDeviceId = last.outputRoutedId.coerceAtLeast(-1),
            scoLastState = scoLastState,
            scoLastStateAt = scoLastStateAt,
            scoConnectingAt = scoConnectingAt,
            scoConnectedAt = scoConnectedAt,
            scoDisconnectedAt = scoDisconnectedAt,
            scoErrorAt = scoErrorAt,
            scoConnectingCount = scoConnectingCount,
            scoConnectedCount = scoConnectedCount,
            scoDisconnectedCount = scoDisconnectedCount,
            scoErrorCount = scoErrorCount,
            routeEvents = events.toList(),
        )
    }

    private fun appendLocked(action: String, before: OutputRouteSample, after: OutputRouteSample, atMs: Long) {
        val token = action.filter { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '-' }.take(12)
            .ifEmpty { "unknown" }
        val line = "at=${atMs.coerceAtLeast(0L)}|a=$token" +
            "|m=${before.audioMode}/${after.audioMode}" +
            "|s=${before.speakerphoneOn}/${after.speakerphoneOn}" +
            "|c=${before.commDeviceType}/${after.commDeviceType}" +
            "|o=${before.outputRoutedType}/${after.outputRoutedType}"
        val clean = DiagnosticsTokens.clean(line)
        if (events.size >= ROUTE_EVENT_CAPACITY) events.removeAt(0)
        events.add(clean)
    }

    companion object {
        const val ROUTE_EVENT_CAPACITY = 16
        const val SCO_STATE_NONE = 0
        const val SCO_STATE_ERROR = 1
        const val SCO_STATE_DISCONNECTED = 2
        const val SCO_STATE_CONNECTING = 3
        const val SCO_STATE_CONNECTED = 4
    }
}

/**
 * F: pure decorator around the framework [RouteAudioPort]. Every AudioManager/SCO action reads
 * the real output state before and after the call and records one route event; the delegate
 * call itself, its return value, its order and its timing are completely unchanged.
 */
internal class OutputDiagnosticRouteAudioPort(
    private val delegate: RouteAudioPort,
    private val diagnostics: OutputRouteDiagnosticsRecorder,
    private val clock: () -> Long,
) : RouteAudioPort {
    override val audioMode: Int get() = delegate.audioMode
    override val speakerphoneActive: Boolean get() = delegate.speakerphoneActive
    override val speakerphoneOn: Int get() = delegate.speakerphoneOn
    override val scoOn: Int get() = delegate.scoOn
    override val commDeviceType: Int get() = delegate.commDeviceType
    override val outputRoutedType: Int get() = delegate.outputRoutedType
    override val outputRoutedId: Int get() = delegate.outputRoutedId

    override fun inventory(): List<MicRouteEntry> = delegate.inventory()
    override fun outputInventory(): List<RouteDeviceRef> = delegate.outputInventory()
    override fun measure(): OutputRouteSample = delegate.measure()

    private fun safeMeasure(): OutputRouteSample = try {
        delegate.measure()
    } catch (_: Exception) {
        OutputRouteSample()
    }

    private inline fun logged(action: String, block: () -> Unit) {
        val before = safeMeasure()
        try {
            block()
        } finally {
            diagnostics.recordAction(action, before, safeMeasure(), clock())
        }
    }

    override fun setMode(mode: Int) = logged("mode") { delegate.setMode(mode) }

    override fun setSpeakerphoneOn(on: Boolean) =
        logged(if (on) "spk-on" else "spk-off") { delegate.setSpeakerphoneOn(on) }

    override fun setCommunicationDevice(device: RouteDeviceRef): Boolean {
        val before = safeMeasure()
        val result = try {
            delegate.setCommunicationDevice(device)
        } finally {
            diagnostics.recordAction(commAction(device.type), before, safeMeasure(), clock())
        }
        return result
    }

    override fun clearCommunicationDevice() = logged("comm-clr") { delegate.clearCommunicationDevice() }

    override fun startBluetoothSco() = logged("sco-start") { delegate.startBluetoothSco() }

    override fun stopBluetoothSco() = logged("sco-stop") { delegate.stopBluetoothSco() }

    override fun setBluetoothScoOn(on: Boolean) =
        logged(if (on) "sco-on" else "sco-off") { delegate.setBluetoothScoOn(on) }

    private fun commAction(type: Int): String = when (type) {
        MicDeviceTypes.BUILTIN_EARPIECE -> "comm-ear"
        MicDeviceTypes.BUILTIN_SPEAKER, MicDeviceTypes.BUILTIN_SPEAKER_SAFE -> "comm-spk"
        MicDeviceTypes.BLUETOOTH_SCO, MicDeviceTypes.BLE_HEADSET -> "comm-bt"
        MicDeviceTypes.WIRED_HEADSET, MicDeviceTypes.WIRED_HEADPHONES,
        MicDeviceTypes.USB_HEADSET, MicDeviceTypes.USB_DEVICE -> "comm-hs"
        else -> "comm-set"
    }
}
