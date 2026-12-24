package com.mossconcertante.protocol

import org.json.JSONObject

/**
 * Android -> Host uplink diagnostics report (H7).
 *
 * Why this exists: `calls.json` counters on the Host/gateway side only prove that whole frames
 * never arrived. An **in-stream silence hole** (capture overrun / zero-filled samples) produces
 * a contiguous `seq` and is invisible to the gateway, so it can only be told apart from a MOSS
 * server-side problem with the phone's own counters. Those counters used to live only in the
 * UI state and were reset when the call ended. This report carries the compact counts over the
 * existing WebSocket periodically (every [DEFAULT_INTERVAL_MS]) and once at call end
 * (`final: true`), so the Host can persist them into its per-call diagnostics file
 * (`clientDiagnostics` section; docs/client-protocol.md §13.4).
 *
 * Wire shape `moss-concertante/client-diagnostics/v1` (text frame, UTF-8 JSON, ~1 KB):
 * ```
 * {
 *   "type": "client-diagnostics",
 *   "schema": "moss-concertante/client-diagnostics/v1",
 *   "v": 1,
 *   "final": false,
 *   "at": <client wall-clock epoch ms>,
 *   "uptimeMs": <ms since this session's diagnostics baseline>,
 *   "uplink": { ...counters... },
 *   "capture": { ...counters... }
 * }
 * ```
 *
 * Counts, 0/1 flags and short ASCII machine labels only: never audio samples, transcripts,
 * credentials, tokens or device names. Every counter is a non-negative integer unless noted
 * (`lastSeq`/`allocatedSeq` start at -1, `overrunCount` is -1 when the platform does not
 * expose it, `startToFirstFrameMs` and `lastRebuildGapMs` are -1 until known; the audio-route
 * fields `routedDeviceType`/`routedDeviceId`/`audioMode`/`aecSessionId`/`scoBandwidth` may
 * also be -1 when unknown or not applicable). `lastRebuildGapMs` only carries a real positive
 * capture hole; overlaps are reported separately as a non-negative `lastRebuildOverlapMs`
 * (0 when none). Values are cumulative for the call session, not deltas: the receiver
 * replaces its stored snapshot with the newest frame. `lastRebuildReason` is a bounded
 * printable-ASCII summary (reason category + source/rate transition), empty before any rebuild.
 */
data class ClientDiagnosticsReport(
    val final: Boolean = false,
    val atMs: Long = 0L,
    val uptimeMs: Long = 0L,
    val uplink: ClientUplinkCounters = ClientUplinkCounters(),
    val capture: ClientCaptureCounters = ClientCaptureCounters(),
) {
    fun toJson(): JSONObject = JSONObject()
        .put("type", Protocol.TYPE_CLIENT_DIAGNOSTICS)
        .put("schema", SCHEMA)
        .put("v", VERSION)
        .put("final", final)
        .put("at", atMs)
        .put("uptimeMs", uptimeMs)
        .put("uplink", uplink.toJson())
        .put("capture", capture.toJson())

    /** Single-line compact JSON text frame. */
    fun encode(): String = toJson().toString()

    /** Indented JSON for the user-facing "copy / export diagnostics" action. */
    fun encodePretty(): String = toJson().toString(2)

    companion object {
        const val SCHEMA = "moss-concertante/client-diagnostics/v1"
        const val VERSION = 1
        /** Periodic report cadence while the socket is ready. */
        const val DEFAULT_INTERVAL_MS = 2_000L
    }
}

/** Uplink pipeline counters (`UplinkPipeline` / `MossWebSocket.uplinkStats()`). */
data class ClientUplinkCounters(
    val capturedFrames: Long = 0L,
    val sentOk: Long = 0L,
    val sentBytes: Long = 0L,
    val queueFrames: Long = 0L,
    val queueMs: Long = 0L,
    val maxQueueBytes: Long = 0L,
    val queueAtDrop: Long = 0L,
    val dropNotReady: Long = 0L,
    val dropMuted: Long = 0L,
    val dropNoSocket: Long = 0L,
    val dropBackpressure: Long = 0L,
    val dropEncodeError: Long = 0L,
    val dropSendFalse: Long = 0L,
    val dropQueueOverflow: Long = 0L,
    val droppedOverflowMs: Long = 0L,
    val droppedBackpressureMs: Long = 0L,
    val droppedNotReadyMs: Long = 0L,
    val prerollFrames: Long = 0L,
    val prerollBytes: Long = 0L,
    val prerollFlushedFrames: Long = 0L,
    val prerollDroppedFrames: Long = 0L,
    val prerollCapacityMs: Long = 0L,
    val seqGapCount: Long = 0L,
    val seqSkippedTotal: Long = 0L,
    val lastSeq: Long = -1L,
    val allocatedSeq: Long = -1L,
    val reconnectCount: Long = 0L,
    val connectionCount: Long = 0L,
    val notReadyTotalMs: Long = 0L,
    val maxNotReadyMs: Long = 0L,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("capturedFrames", capturedFrames)
        .put("sentOk", sentOk)
        .put("sentBytes", sentBytes)
        .put("queueFrames", queueFrames)
        .put("queueMs", queueMs)
        .put("maxQueueBytes", maxQueueBytes)
        .put("queueAtDrop", queueAtDrop)
        .put("dropNotReady", dropNotReady)
        .put("dropMuted", dropMuted)
        .put("dropNoSocket", dropNoSocket)
        .put("dropBackpressure", dropBackpressure)
        .put("dropEncodeError", dropEncodeError)
        .put("dropSendFalse", dropSendFalse)
        .put("dropQueueOverflow", dropQueueOverflow)
        .put("droppedOverflowMs", droppedOverflowMs)
        .put("droppedBackpressureMs", droppedBackpressureMs)
        .put("droppedNotReadyMs", droppedNotReadyMs)
        .put("prerollFrames", prerollFrames)
        .put("prerollBytes", prerollBytes)
        .put("prerollFlushedFrames", prerollFlushedFrames)
        .put("prerollDroppedFrames", prerollDroppedFrames)
        .put("prerollCapacityMs", prerollCapacityMs)
        .put("seqGapCount", seqGapCount)
        .put("seqSkippedTotal", seqSkippedTotal)
        .put("lastSeq", lastSeq)
        .put("allocatedSeq", allocatedSeq)
        .put("reconnectCount", reconnectCount)
        .put("connectionCount", connectionCount)
        .put("notReadyTotalMs", notReadyTotalMs)
        .put("maxNotReadyMs", maxNotReadyMs)
}

/** Capture-pipeline counters (`CaptureEngine` / `CaptureDiagnostics`). */
data class ClientCaptureCounters(
    val phase: String = "IDLE",
    val active: Boolean = false,
    val framesProduced: Long = 0L,
    val samplesProduced: Long = 0L,
    val actualRate: Long = 0L,
    val overrunCount: Long = 0L,
    val overrunSuspected: Long = 0L,
    val readCalls: Long = 0L,
    val readZero: Long = 0L,
    val readErrorsDeadObject: Long = 0L,
    val readErrorsInvalidOperation: Long = 0L,
    val readErrorsBadValue: Long = 0L,
    val readErrorsOther: Long = 0L,
    val readDtMaxMs: Long = 0L,
    val readDtOver40: Long = 0L,
    val readDtOver60: Long = 0L,
    val readDtOver100: Long = 0L,
    val readDtOver150: Long = 0L,
    val frameIntervalMaxMs: Long = 0L,
    val startToFirstFrameMs: Long = 0L,
    /** MediaRecorder.AudioSource.* of the current/most recent AudioRecord (0 = none yet). */
    val source: Long = 0L,
    /** AudioDeviceInfo.TYPE_* the record is really routed to (-1 unknown). */
    val routedDeviceType: Long = -1L,
    val routedDeviceId: Long = -1L,
    /** AudioManager.MODE_* while the call is live (-1 unknown). */
    val audioMode: Long = -1L,
    /** AcousticEchoCanceler.isAvailable() (0/1). */
    val aecAvailable: Long = 0L,
    /** Explicit AcousticEchoCanceler was created for the record (0/1). */
    val aecRequested: Long = 0L,
    /** getEnabled() read back true after setEnabled(true) and after startRecording() (0/1). */
    val aecEnabled: Long = 0L,
    /** AudioRecord.audioSessionId the explicit effect is bound to (-1 = no record). */
    val aecSessionId: Long = -1L,
    /** AudioAttributes.USAGE_* of the playback AudioTrack / focus request. */
    val playbackUsage: Long = 0L,
    /** AudioAttributes.CONTENT_TYPE_* of the playback AudioTrack. */
    val playbackContentType: Long = 0L,
    // ---- Route-dependent playback usage + application gain safety cap (always written) ----
    /** AudioTrack track gain of the current track, permille: 1000 while a track exists, -1 when no track. */
    val playbackTrackGainPermille: Long = -1L,
    /**
     * Single applied APP-SIDE gain layer (PCM16 multiply), permille -1..1000: -1 = no track;
     * constant per usage and NEVER scaled by a stream index/max: USAGE_MEDIA = 1000;
     * USAGE_VOICE_COMMUNICATION = 250 (the -12 dB safety ceiling). Excludes platform volume:
     * the platform owns the volume keys and applies the stream itself (STREAM_VOICE_CALL on the
     * built-in path, STREAM_BLUETOOTH_SCO on Bluetooth SCO), so the app must not double-attenuate.
     */
    val playbackPcmGainPermille: Long = -1L,
    /** Cap on app-side gain for the track usage: 1000 media / 250 voice, -1 when no track. */
    val playbackGainCapPermille: Long = -1L,
    /** STREAM_VOICE_CALL index / max index (-1 = unknown/read failure). */
    val playbackVoiceCallVolume: Long = -1L,
    val playbackVoiceCallVolumeMax: Long = -1L,
    /** STREAM_MUSIC index / max index (-1 = unknown/read failure). */
    val playbackMusicVolume: Long = -1L,
    val playbackMusicVolumeMax: Long = -1L,
    /** STREAM_BLUETOOTH_SCO index / max index (-1 = unknown/read failure). */
    val playbackScoVolume: Long = -1L,
    val playbackScoVolumeMax: Long = -1L,
    /** PCM16 peak absolute sample of the most recent accepted chunk (0..32768). */
    val playbackPcmPeakLast: Long = 0L,
    /** PCM16 RMS sample level of the most recent accepted chunk (0..32768). */
    val playbackPcmRmsLast: Long = 0L,
    /** Hard-clipped sample ratio of the most recent accepted chunk, permille 0..1000. */
    val playbackPcmClipPermilleLast: Long = 0L,
    /** Max PCM peak over all accepted chunks in this call (0..32768). */
    val playbackPcmPeakMax: Long = 0L,
    /** Max hard-clipping ratio over all accepted chunks in this call, permille 0..1000. */
    val playbackPcmClipPermilleMax: Long = 0L,
    /** Count of newly built tracks whose usage differs from the previous built track in this call (>= 0). */
    val playbackUsageSwitches: Long = 0L,
    /** Expected (route/experiment) USAGE_* for the next track: 0 unknown, 1 media, 2 voice. */
    val playbackExpectedUsage: Long = 0L,
    /** Expected headset usage per persisted experiment: 1 = MEDIA (A), 2 = VOICE_COMMUNICATION (B). */
    val playbackHeadsetExpectedUsage: Long = 0L,
    /** Bitmask of usages ever built this call: bit0(1)=MEDIA, bit1(2)=VOICE_COMMUNICATION; 0..3. */
    val playbackUsageBuiltMask: Long = 0L,
    /** Persisted experiment value: 0 = variant A, 1 = variant B. */
    val playbackHeadsetExperiment: Long = 0L,
    /** Experiment status bits: 1 = read failed (fallback A), 2 = last commit failed; 0..3. */
    val playbackHeadsetExperimentStatus: Long = 0L,
    /** Successful tracks with >=1 real-output sample contradicting their usage class (>=0). */
    val playbackUsageOutputMismatchCount: Long = 0L,
    /** Usage of the last mismatching track: 0 none, 1 media, 2 voice. */
    val playbackUsageOutputMismatchUsage: Long = 0L,
    /** AudioDeviceInfo.TYPE_* of the real output at the last mismatch (-1 none yet). */
    val playbackUsageOutputMismatchOutputType: Long = -1L,
    /** AudioManager PROPERTY_OUTPUT_SAMPLE_RATE (0 unknown; not the SCO link rate). */
    val outputSampleRate: Long = 0L,
    /** SCO bandwidth estimate: -1 unknown / not SCO, 0 narrowband (8k), 1 wideband (16k). */
    val scoBandwidth: Long = -1L,
    /**
     * Compact ASCII (<= 96 chars) summary of the most recent rebuild: reason category +
     * source/rate transition. Empty when no rebuild happened yet. Contains no device names.
     */
    val lastRebuildReason: String = "",
    val rebuildCount: Long = 0L,
    val retryCount: Long = 0L,
    /**
     * Real capture hole of the most recent rebuild in milliseconds. ONLY a positive raw gap
     * (`newFirstFrameAt - oldLastFrameAt > 0`) is reported here; overlaps and "no gap / unknown"
     * are all normalized to -1 by the mapper (N1). Overlap is reported separately in
     * [lastRebuildOverlapMs], so a normal make-before-break overlap can never put a negative
     * value on the wire (the gateway used to reject the whole frame on `< -1`).
     */
    val lastRebuildGapMs: Long = -1L,
    /**
     * Overlap of the most recent rebuild in milliseconds: non-negative integer, 0 when the
     * rebuild had no overlap (or there is no rebuild yet). Derived from a raw negative gap
     * `< -1` as `-rawGapMs`; the legacy -1 sentinel means "unknown" and maps to 0 here.
     */
    val lastRebuildOverlapMs: Long = 0L,
    val cumulativeGapMs: Long = 0L,
    val chunkerTailFlushedBytes: Long = 0L,
    val chunkerDiscardedBytes: Long = 0L,
    /** New-source frames dropped because the overlap buffer hit its bound (should stay 0). */
    val bufferedNewDroppedFrames: Long = 0L,
    /** Overlapping duplicate frames discarded at switch-over. */
    val duplicateDroppedFrames: Long = 0L,
    /** Milliseconds of overlapping PCM discarded at switch-over. */
    val duplicateDroppedMs: Long = 0L,
    /** Candidate new capture units cancelled after no usable first frame before timeout. */
    val newCandidateTimeouts: Long = 0L,
    /** Candidate frames rejected before readiness (all-zero while old had energy / wrong route). */
    val unusableCandidateFrames: Long = 0L,
    // ---- Capture-while-muted evidence (fix-mute-ux; diagnostics only) ----
    /** Uplink gate muted at the latest successful AudioRecord read (capture still running). */
    val mutedWhileCapturing: Boolean = false,
    /** Read buffers returned by AudioRecord while muted. */
    val mutedReadBuffers: Long = 0L,
    /** Samples read from AudioRecord while muted (still resampled/chunked, dropped at enqueue). */
    val mutedSamplesDiscarded: Long = 0L,
    /** Milliseconds of audio read from AudioRecord while muted. */
    val mutedCapturingMs: Long = 0L,
    /**
     * Sanitized ASCII mic-route notice code (e.g. bt-sco-route-failed, bt-permission-missing,
     * saved-device-unavailable); empty when healthy. Never device names or Chinese text.
     */
    val micNotice: String = "",
    /**
     * Current Bluetooth route failure token (`<reason>-<attempt>-of-<max>` while retries remain,
     * `<reason>-<attempt>-exhausted` when the per-call budget is used up at attempt == max, e.g.
     * `sco-timeout-1-of-3`, `sco-error-1-of-3`, `sco-dropped-3-exhausted`). Empty before any
     * failure and again once the SCO route becomes ready (L1). ASCII, <= 96 chars, no device names.
     */
    val routeFailReason: String = "",
    /**
     * fix-bt-first-attempt A: per-call failure HISTORY. Most recent Bluetooth route failure
     * token of this call in the same ASCII format as [routeFailReason] (e.g.
     * `sco-timeout-1-of-3`). Unlike [routeFailReason] (cleared when SCO becomes ready, L1) it
     * is KEPT after a later ready, so a successful retry does not erase the evidence that the
     * first attempt failed and why. Reset when a new call attaches. Always written on the
     * wire (empty string when no failure). ASCII, <= 96 chars, no device names.
     */
    val lastRouteFailure: String = "",
    /**
     * fix-bt-first-attempt A: wall-clock epoch milliseconds when [lastRouteFailure] was
     * recorded (same clock base as the report `at`); 0 when no route failure happened in this
     * call. Always written on the wire; non-negative integer.
     */
    val lastRouteFailureAt: Long = 0L,
    // ---- Output-route / SCO platform evidence (fix-output-route-diagnostics) ----
    /** Android SDK_INT (>= 0). */
    val sdkInt: Long = 0L,
    /** App versionName, ASCII <= 96 chars; always written (empty when unreadable). */
    val appVersion: String = "",
    /** Measured AudioManager.isSpeakerphoneOn: 1 on, 0 off, -1 unknown/read error. */
    val speakerphoneOn: Long = -1L,
    /** Measured AudioManager.communicationDevice?.type (API 31+), -1 none/unsupported/unknown. */
    val commDeviceType: Long = -1L,
    /** Measured AudioManager.isBluetoothScoOn: 1 on, 0 off, -1 unknown/read error. */
    val isBluetoothScoOn: Long = -1L,
    /**
     * Measured AudioTrack.getRoutedDevice()?.type of the REAL call playback track (the
     * AudioTrack MossPlayback / PlaybackEngine uses for TTS) at the sampling moment;
     * -1 = no real playback track existed then / read failure (unknown). Never a probe track.
     */
    val outputRoutedDeviceType: Long = -1L,
    /**
     * Measured AudioTrack.getRoutedDevice()?.id of the REAL call playback track (same source
     * as [outputRoutedDeviceType]); -1 = unknown / no live real playback track at sampling.
     */
    val outputRoutedDeviceId: Long = -1L,
    /** 1 = outputRoutedDeviceType/Id are the retained last real sample of this call; 0 = fresh or never sampled. */
    val outputRoutedRetained: Long = 0L,
    /** 1 = audioMode is the retained last in-call mode (current live read was NORMAL/unknown); 0 = fresh. */
    val audioModeRetained: Long = 0L,
    /** 0/1 whether a Bluetooth candidate existed in the inventory at attach; -1 unknown. */
    val btCandidateAtAttach: Long = -1L,
    /**
     * ASCII enum of the branch attach took: pending / connected / builtin / other / none
     * (empty before attach / unknown). pending = Bluetooth SCO candidate / connecting;
     * connected = SCO/communication route actually established, never inventory-only.
     */
    val attachBranch: String = "",
    /** SCO_AUDIO_STATE_* last broadcast: 0 none, 1 ERROR, 2 DISCONNECTED, 3 CONNECTING, 4 CONNECTED. */
    val scoLastState: Long = 0L,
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
    /** 0..16: number of valid routeEvN entries (oldest -> newest). */
    val routeEvCount: Long = 0L,
    val routeEv0: String = "",
    val routeEv1: String = "",
    val routeEv2: String = "",
    val routeEv3: String = "",
    val routeEv4: String = "",
    val routeEv5: String = "",
    val routeEv6: String = "",
    val routeEv7: String = "",
    val routeEv8: String = "",
    val routeEv9: String = "",
    val routeEv10: String = "",
    val routeEv11: String = "",
    val routeEv12: String = "",
    val routeEv13: String = "",
    val routeEv14: String = "",
    val routeEv15: String = "",
    // ---- D: bounded first-playback start gate (all always written) ----
    /**
     * Actual ms the first playback was held for a Bluetooth route: the final wait once
     * released, the elapsed wait at this snapshot while still held; 0 = no wait (non-Bluetooth
     * target or the route was already effective). Non-negative safe integer.
     */
    val playbackGateWaitedMs: Long = 0L,
    /**
     * ASCII enum of the gate outcome (<= 32 chars): "" (never held), `bt-route-pending`
     * (waiting), `bt-route-settling` (real route READY; waiting for the 250 ms stable window),
     * `bt-retry-wait` (temporary non-Bluetooth fallback while a budgeted Bluetooth retry is
     * still scheduled), `bt-route-ready` (real SCO/communication route stayed ready for the
     * stable window), `bt-output-routed` (REAL playback track routed to Bluetooth),
     * `bt-route-fallback` (target fell back to a non-Bluetooth route with no retry budget left),
     * `timeout` (bounded wait elapsed; playback started anyway).
     */
    val playbackGateReason: String = "",
    /** 0/1: 1 = the bounded wait timed out and playback was released by the timeout. */
    val playbackGateTimedOut: Long = 0L,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("phase", phase.take(32))
        .put("active", active)
        .put("framesProduced", framesProduced)
        .put("samplesProduced", samplesProduced)
        .put("actualRate", actualRate)
        .put("overrunCount", overrunCount)
        .put("overrunSuspected", overrunSuspected)
        .put("readCalls", readCalls)
        .put("readZero", readZero)
        .put("readErrorsDeadObject", readErrorsDeadObject)
        .put("readErrorsInvalidOperation", readErrorsInvalidOperation)
        .put("readErrorsBadValue", readErrorsBadValue)
        .put("readErrorsOther", readErrorsOther)
        .put("readDtMaxMs", readDtMaxMs)
        .put("readDtOver40", readDtOver40)
        .put("readDtOver60", readDtOver60)
        .put("readDtOver100", readDtOver100)
        .put("readDtOver150", readDtOver150)
        .put("frameIntervalMaxMs", frameIntervalMaxMs)
        .put("startToFirstFrameMs", startToFirstFrameMs)
        .put("source", source)
        .put("routedDeviceType", routedDeviceType)
        .put("routedDeviceId", routedDeviceId)
        .put("audioMode", audioMode)
        .put("aecAvailable", aecAvailable)
        .put("aecRequested", aecRequested)
        .put("aecEnabled", aecEnabled)
        .put("aecSessionId", aecSessionId)
        .put("playbackUsage", playbackUsage)
        .put("playbackContentType", playbackContentType)
        .put("playbackTrackGainPermille", playbackTrackGainPermille)
        .put("playbackPcmGainPermille", playbackPcmGainPermille)
        .put("playbackGainCapPermille", playbackGainCapPermille)
        .put("playbackVoiceCallVolume", playbackVoiceCallVolume)
        .put("playbackVoiceCallVolumeMax", playbackVoiceCallVolumeMax)
        .put("playbackMusicVolume", playbackMusicVolume)
        .put("playbackMusicVolumeMax", playbackMusicVolumeMax)
        .put("playbackScoVolume", playbackScoVolume)
        .put("playbackScoVolumeMax", playbackScoVolumeMax)
        .put("playbackPcmPeakLast", playbackPcmPeakLast)
        .put("playbackPcmRmsLast", playbackPcmRmsLast)
        .put("playbackPcmClipPermilleLast", playbackPcmClipPermilleLast)
        .put("playbackPcmPeakMax", playbackPcmPeakMax)
        .put("playbackPcmClipPermilleMax", playbackPcmClipPermilleMax)
        .put("playbackUsageSwitches", playbackUsageSwitches)
        .put("playbackExpectedUsage", playbackExpectedUsage)
        .put("playbackHeadsetExpectedUsage", playbackHeadsetExpectedUsage)
        .put("playbackUsageBuiltMask", playbackUsageBuiltMask)
        .put("playbackHeadsetExperiment", playbackHeadsetExperiment)
        .put("playbackHeadsetExperimentStatus", playbackHeadsetExperimentStatus)
        .put("playbackUsageOutputMismatchCount", playbackUsageOutputMismatchCount)
        .put("playbackUsageOutputMismatchUsage", playbackUsageOutputMismatchUsage)
        .put("playbackUsageOutputMismatchOutputType", playbackUsageOutputMismatchOutputType)
        .put("outputSampleRate", outputSampleRate)
        .put("scoBandwidth", scoBandwidth)
        .put("lastRebuildReason", lastRebuildReason.take(96))
        .put("rebuildCount", rebuildCount)
        .put("retryCount", retryCount)
        .put("lastRebuildGapMs", lastRebuildGapMs)
        .put("lastRebuildOverlapMs", lastRebuildOverlapMs)
        .put("cumulativeGapMs", cumulativeGapMs)
        .put("chunkerTailFlushedBytes", chunkerTailFlushedBytes)
        .put("chunkerDiscardedBytes", chunkerDiscardedBytes)
        .put("bufferedNewDroppedFrames", bufferedNewDroppedFrames)
        .put("duplicateDroppedFrames", duplicateDroppedFrames)
        .put("duplicateDroppedMs", duplicateDroppedMs)
        .put("newCandidateTimeouts", newCandidateTimeouts)
        .put("unusableCandidateFrames", unusableCandidateFrames)
        .put("mutedWhileCapturing", mutedWhileCapturing)
        .put("mutedReadBuffers", mutedReadBuffers)
        .put("mutedSamplesDiscarded", mutedSamplesDiscarded)
        .put("mutedCapturingMs", mutedCapturingMs)
        .put("micNotice", micNotice.take(96))
        .put("routeFailReason", routeFailReason.take(96))
        .put("lastRouteFailure", lastRouteFailure.take(96))
        .put("lastRouteFailureAt", lastRouteFailureAt)
        .put("sdkInt", sdkInt)
        .put("appVersion", appVersion.take(96))
        .put("speakerphoneOn", speakerphoneOn)
        .put("commDeviceType", commDeviceType)
        .put("isBluetoothScoOn", isBluetoothScoOn)
        .put("outputRoutedDeviceType", outputRoutedDeviceType)
        .put("outputRoutedDeviceId", outputRoutedDeviceId)
        .put("outputRoutedRetained", outputRoutedRetained)
        .put("audioModeRetained", audioModeRetained)
        .put("btCandidateAtAttach", btCandidateAtAttach)
        .put("attachBranch", attachBranch.take(32))
        .put("playbackGateWaitedMs", playbackGateWaitedMs)
        .put("playbackGateReason", playbackGateReason.take(32))
        .put("playbackGateTimedOut", playbackGateTimedOut)
        .put("scoLastState", scoLastState)
        .put("scoLastStateAt", scoLastStateAt)
        .put("scoConnectingAt", scoConnectingAt)
        .put("scoConnectedAt", scoConnectedAt)
        .put("scoDisconnectedAt", scoDisconnectedAt)
        .put("scoErrorAt", scoErrorAt)
        .put("scoConnectingCount", scoConnectingCount)
        .put("scoConnectedCount", scoConnectedCount)
        .put("scoDisconnectedCount", scoDisconnectedCount)
        .put("scoErrorCount", scoErrorCount)
        .put("routeEvCount", routeEvCount)
        .put("routeEv0", routeEv0.take(96))
        .put("routeEv1", routeEv1.take(96))
        .put("routeEv2", routeEv2.take(96))
        .put("routeEv3", routeEv3.take(96))
        .put("routeEv4", routeEv4.take(96))
        .put("routeEv5", routeEv5.take(96))
        .put("routeEv6", routeEv6.take(96))
        .put("routeEv7", routeEv7.take(96))
        .put("routeEv8", routeEv8.take(96))
        .put("routeEv9", routeEv9.take(96))
        .put("routeEv10", routeEv10.take(96))
        .put("routeEv11", routeEv11.take(96))
        .put("routeEv12", routeEv12.take(96))
        .put("routeEv13", routeEv13.take(96))
        .put("routeEv14", routeEv14.take(96))
        .put("routeEv15", routeEv15.take(96))
}
