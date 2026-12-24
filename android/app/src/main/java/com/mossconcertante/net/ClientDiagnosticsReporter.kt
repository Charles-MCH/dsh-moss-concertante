package com.mossconcertante.net

import com.mossconcertante.audio.CaptureDiagnostics
import com.mossconcertante.audio.DiagnosticsTokens
import com.mossconcertante.audio.RebuildReasonSummary
import com.mossconcertante.protocol.ClientCaptureCounters
import com.mossconcertante.protocol.ClientDiagnosticsReport
import com.mossconcertante.protocol.ClientUplinkCounters

/**
 * Latest capture-pipeline diagnostics snapshot for the current call session.
 *
 * `CallSession` pushes capture snapshots into `CallRuntime.onCaptureDiagnostics`; `CallRuntime`
 * mirrors them here so the WebSocket reporting path (which has no reference to the capture
 * pipeline) can include `CaptureDiagnostics` counters in every `client-diagnostics` frame
 * without threading a new constructor parameter through `CallSession`.
 */
object ClientDiagnosticsRegistry {
    private val lock = Any()
    /**
     * L6: session token that owns [capture]. Reset at every new session; updates carrying an
     * older token are ignored so a late final snapshot from the previous capture thread can
     * never overwrite the new call's registry entry.
     */
    private var token: Long = 0L
    @Volatile
    var capture: CaptureDiagnostics = CaptureDiagnostics()
        private set

    fun update(d: CaptureDiagnostics) = synchronized(lock) { capture = d }

    /** L6: session-scoped update; ignored when [token] is not the current session's. */
    fun update(token: Long, d: CaptureDiagnostics) = synchronized(lock) {
        if (token == this.token) capture = d
    }

    fun reset() = synchronized(lock) {
        token = 0L
        capture = CaptureDiagnostics()
    }

    fun reset(token: Long) = synchronized(lock) {
        this.token = token
        capture = CaptureDiagnostics()
    }
}

/** Maps pipeline snapshots to the compact wire counter shapes (counts only). */
object ClientDiagnosticsMapper {

    fun uplink(stats: UplinkStats, prerollCapacityMs: Int): ClientUplinkCounters = ClientUplinkCounters(
        capturedFrames = stats.capturedFrames,
        sentOk = stats.sentOk,
        sentBytes = stats.sentBytesTotal,
        queueFrames = stats.queueFrames.toLong(),
        queueMs = stats.queueMs,
        maxQueueBytes = stats.maxQueueBytes,
        queueAtDrop = stats.queueAtDrop,
        dropNotReady = stats.dropNotReady,
        dropMuted = stats.dropMuted,
        dropNoSocket = stats.dropNoSocket,
        dropBackpressure = stats.dropBackpressure,
        dropEncodeError = stats.dropEncodeError,
        dropSendFalse = stats.dropSendFalse,
        dropQueueOverflow = stats.dropQueueOverflow,
        droppedOverflowMs = stats.droppedOverflowMs,
        droppedBackpressureMs = stats.droppedBackpressureMs,
        droppedNotReadyMs = stats.droppedNotReadyMs,
        prerollFrames = stats.prerollFrames.toLong(),
        prerollBytes = stats.prerollBytes,
        prerollFlushedFrames = stats.prerollFlushedFrames,
        prerollDroppedFrames = stats.prerollDroppedFrames,
        prerollCapacityMs = prerollCapacityMs.toLong(),
        seqGapCount = stats.seqGapCount,
        seqSkippedTotal = stats.seqSkippedTotal,
        lastSeq = stats.lastSeq,
        allocatedSeq = stats.allocatedSeq,
        reconnectCount = stats.reconnectCount,
        connectionCount = stats.connectionCount,
        notReadyTotalMs = stats.notReadyTotalMs,
        maxNotReadyMs = stats.maxNotReadyMs,
    )

    fun capture(d: CaptureDiagnostics): ClientCaptureCounters {
        // N1: split the raw rebuild gap (`newFirstFrameAt - oldLastFrameAt`) into two wire
        // fields. `lastRebuildGapMs` only ever carries a REAL positive hole (otherwise -1);
        // overlap (raw gap < -1) is reported as a non-negative duration in
        // `lastRebuildOverlapMs` (0 when there is none / unknown -1 sentinel). The internal
        // CaptureRebuildRecord keeps its raw (possibly negative) gap for diagnostics.
        val rawGap = d.rebuilds.lastOrNull()?.gapMs
        val overlapMs = if (rawGap != null && rawGap < -1L) -rawGap else 0L
        val events = d.routeEvents.map { DiagnosticsTokens.clean(it) }.take(16)
        return ClientCaptureCounters(
        phase = d.phase,
        active = d.active,
        framesProduced = d.framesProduced,
        samplesProduced = d.samplesProduced,
        actualRate = d.actualRate.toLong(),
        overrunCount = d.overrunCount,
        overrunSuspected = d.overrunSuspected,
        readCalls = d.readCalls,
        readZero = d.readZero,
        readErrorsDeadObject = d.readErrorsDeadObject,
        readErrorsInvalidOperation = d.readErrorsInvalidOperation,
        readErrorsBadValue = d.readErrorsBadValue,
        readErrorsOther = d.readErrorsOther,
        readDtMaxMs = d.readDtMaxMs,
        readDtOver40 = d.readDtOver40,
        readDtOver60 = d.readDtOver60,
        readDtOver100 = d.readDtOver100,
        readDtOver150 = d.readDtOver150,
        frameIntervalMaxMs = d.frameIntervalMaxMs,
        startToFirstFrameMs = d.startToFirstFrameMs,
        source = d.source.toLong(),
        routedDeviceType = d.routedDeviceType.toLong(),
        routedDeviceId = d.routedDeviceId.toLong(),
        audioMode = d.audioMode.toLong(),
        aecAvailable = if (d.aecAvailable) 1L else 0L,
        aecRequested = if (d.aecRequested) 1L else 0L,
        aecEnabled = if (d.aecEnabled) 1L else 0L,
        aecSessionId = d.aecSessionId.toLong(),
        playbackUsage = d.playbackUsage.toLong(),
        playbackContentType = d.playbackContentType.toLong(),
        playbackTrackGainPermille = d.playbackTrackGainPermille.coerceIn(-1, 1000).toLong(),
        playbackPcmGainPermille = d.playbackPcmGainPermille.coerceIn(-1, 1000).toLong(),
        playbackGainCapPermille = d.playbackGainCapPermille.coerceIn(-1, 1000).toLong(),
        playbackVoiceCallVolume = d.playbackVoiceCallVolume.coerceAtLeast(-1).toLong(),
        playbackVoiceCallVolumeMax = d.playbackVoiceCallVolumeMax.coerceAtLeast(-1).toLong(),
        playbackMusicVolume = d.playbackMusicVolume.coerceAtLeast(-1).toLong(),
        playbackMusicVolumeMax = d.playbackMusicVolumeMax.coerceAtLeast(-1).toLong(),
        playbackScoVolume = d.playbackScoVolume.coerceAtLeast(-1).toLong(),
        playbackScoVolumeMax = d.playbackScoVolumeMax.coerceAtLeast(-1).toLong(),
        playbackPcmPeakLast = d.playbackPcmPeakLast.coerceIn(0, 32768).toLong(),
        playbackPcmRmsLast = d.playbackPcmRmsLast.coerceIn(0, 32768).toLong(),
        playbackPcmClipPermilleLast = d.playbackPcmClipPermilleLast.coerceIn(0, 1000).toLong(),
        playbackPcmPeakMax = d.playbackPcmPeakMax.coerceIn(0, 32768).toLong(),
        playbackPcmClipPermilleMax = d.playbackPcmClipPermilleMax.coerceIn(0, 1000).toLong(),
        playbackUsageSwitches = d.playbackUsageSwitches.coerceAtLeast(0L),
        playbackExpectedUsage = d.playbackExpectedUsage.coerceIn(0, 2).toLong(),
        playbackHeadsetExpectedUsage = d.playbackHeadsetExpectedUsage.coerceIn(0, 2).toLong(),
        playbackUsageBuiltMask = d.playbackUsageBuiltMask.coerceIn(0, 3).toLong(),
        playbackHeadsetExperiment = d.playbackHeadsetExperiment.coerceIn(0, 1).toLong(),
        playbackHeadsetExperimentStatus = d.playbackHeadsetExperimentStatus.coerceIn(0, 3).toLong(),
        playbackUsageOutputMismatchCount = d.playbackUsageOutputMismatchCount.coerceAtLeast(0L),
        playbackUsageOutputMismatchUsage = d.playbackUsageOutputMismatchUsage.coerceIn(0, 2).toLong(),
        playbackUsageOutputMismatchOutputType = d.playbackUsageOutputMismatchOutputType.coerceAtLeast(-1).toLong(),
        outputSampleRate = d.outputSampleRate.toLong(),
        scoBandwidth = d.scoBandwidth.toLong(),
        lastRebuildReason = RebuildReasonSummary.of(d.rebuilds.lastOrNull()),
        rebuildCount = d.rebuildCount.toLong(),
        retryCount = d.retryCount.toLong(),
        lastRebuildGapMs = if (rawGap != null && rawGap > 0L) rawGap else -1L,
        lastRebuildOverlapMs = overlapMs,
        cumulativeGapMs = d.cumulativeGapMs,
        chunkerTailFlushedBytes = d.chunkerTailFlushedBytes,
        chunkerDiscardedBytes = d.chunkerDiscardedBytes,
        bufferedNewDroppedFrames = d.bufferedNewDroppedFrames,
        duplicateDroppedFrames = d.duplicateDroppedFrames,
        duplicateDroppedMs = d.duplicateDroppedMs,
        newCandidateTimeouts = d.newCandidateTimeouts,
        unusableCandidateFrames = d.unusableCandidateFrames,
        mutedWhileCapturing = d.mutedWhileCapturing,
        mutedReadBuffers = d.mutedReadBuffers,
        mutedSamplesDiscarded = d.mutedSamplesDiscarded,
        mutedCapturingMs = d.mutedCapturingMs,
        micNotice = DiagnosticsTokens.clean(d.micNotice),
        routeFailReason = DiagnosticsTokens.clean(d.routeFailReason),
        lastRouteFailure = DiagnosticsTokens.clean(d.lastRouteFailure),
        lastRouteFailureAt = d.lastRouteFailureAt.coerceAtLeast(0L),
        sdkInt = d.sdkInt.coerceAtLeast(0).toLong(),
        appVersion = DiagnosticsTokens.clean(d.appVersion),
        speakerphoneOn = d.speakerphoneOn.coerceIn(-1, 1).toLong(),
        commDeviceType = d.commDeviceType.coerceAtLeast(-1).toLong(),
        isBluetoothScoOn = d.isBluetoothScoOn.coerceIn(-1, 1).toLong(),
        outputRoutedDeviceType = d.outputRoutedDeviceType.coerceAtLeast(-1).toLong(),
        outputRoutedDeviceId = d.outputRoutedDeviceId.coerceAtLeast(-1).toLong(),
        outputRoutedRetained = if (d.outputRoutedRetained != 0) 1L else 0L,
        audioModeRetained = if (d.audioModeRetained != 0) 1L else 0L,
        btCandidateAtAttach = d.btCandidateAtAttach.coerceIn(-1, 1).toLong(),
        attachBranch = DiagnosticsTokens.clean(d.attachBranch).take(32),
        // D: bounded first-playback gate outcome; numeric/enum only, always written.
        playbackGateWaitedMs = d.playbackGateWaitedMs.coerceAtLeast(0L),
        playbackGateReason = DiagnosticsTokens.clean(d.playbackGateReason).take(32),
        playbackGateTimedOut = if (d.playbackGateTimedOut != 0) 1L else 0L,
        scoLastState = d.scoLastState.coerceIn(0, 4).toLong(),
        scoLastStateAt = d.scoLastStateAt.coerceAtLeast(0L),
        scoConnectingAt = d.scoConnectingAt.coerceAtLeast(0L),
        scoConnectedAt = d.scoConnectedAt.coerceAtLeast(0L),
        scoDisconnectedAt = d.scoDisconnectedAt.coerceAtLeast(0L),
        scoErrorAt = d.scoErrorAt.coerceAtLeast(0L),
        scoConnectingCount = d.scoConnectingCount.coerceAtLeast(0L),
        scoConnectedCount = d.scoConnectedCount.coerceAtLeast(0L),
        scoDisconnectedCount = d.scoDisconnectedCount.coerceAtLeast(0L),
        scoErrorCount = d.scoErrorCount.coerceAtLeast(0L),
        routeEvCount = events.size.toLong(),
        routeEv0 = events.getOrElse(0) { "" },
        routeEv1 = events.getOrElse(1) { "" },
        routeEv2 = events.getOrElse(2) { "" },
        routeEv3 = events.getOrElse(3) { "" },
        routeEv4 = events.getOrElse(4) { "" },
        routeEv5 = events.getOrElse(5) { "" },
        routeEv6 = events.getOrElse(6) { "" },
        routeEv7 = events.getOrElse(7) { "" },
        routeEv8 = events.getOrElse(8) { "" },
        routeEv9 = events.getOrElse(9) { "" },
        routeEv10 = events.getOrElse(10) { "" },
        routeEv11 = events.getOrElse(11) { "" },
        routeEv12 = events.getOrElse(12) { "" },
        routeEv13 = events.getOrElse(13) { "" },
        routeEv14 = events.getOrElse(14) { "" },
        routeEv15 = events.getOrElse(15) { "" },
        )
    }

    fun report(
        uplink: UplinkStats,
        capture: CaptureDiagnostics,
        final: Boolean,
        nowMs: Long,
        sessionStartedAtMs: Long,
        prerollCapacityMs: Int,
    ): ClientDiagnosticsReport = ClientDiagnosticsReport(
        final = final,
        atMs = nowMs,
        uptimeMs = (nowMs - sessionStartedAtMs).coerceAtLeast(0L),
        uplink = uplink(uplink, prerollCapacityMs),
        capture = capture(capture),
    )
}

/**
 * Builds the periodic / final `client-diagnostics` text frames for one [MossWebSocket] session.
 * Pure Kotlin and clock-injectable, so the cadence and payload are covered by JVM tests.
 */
class ClientDiagnosticsReporter(
    private val uplink: () -> UplinkStats,
    private val capture: () -> CaptureDiagnostics = { ClientDiagnosticsRegistry.capture },
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val intervalMs: Long = ClientDiagnosticsReport.DEFAULT_INTERVAL_MS,
    private val prerollCapacityMs: Int = UplinkConfig().prerollMs,
    sessionStartedAtMs: Long = clock(),
) {
    private val startedAtMs = sessionStartedAtMs
    private var lastSentAtMs = Long.MIN_VALUE

    @Synchronized
    fun report(final: Boolean, nowMs: Long = clock()): ClientDiagnosticsReport = ClientDiagnosticsMapper.report(
        uplink = uplink(),
        capture = capture(),
        final = final,
        nowMs = nowMs,
        sessionStartedAtMs = startedAtMs,
        prerollCapacityMs = prerollCapacityMs,
    )

    /**
     * Returns a compact JSON frame when [intervalMs] elapsed since the previous periodic frame,
     * or always when [final] is true. Null when throttled.
     */
    @Synchronized
    fun poll(final: Boolean = false, nowMs: Long = clock()): String? {
        if (!final && lastSentAtMs != Long.MIN_VALUE && nowMs >= lastSentAtMs && nowMs - lastSentAtMs < intervalMs) {
            return null
        }
        lastSentAtMs = nowMs
        return report(final, nowMs).encode()
    }
}

/**
 * N2: teardown ordering for the final `client-diagnostics` frame.
 *
 * The final frame only has diagnostic value if it carries the counters that are settled at
 * call end:
 *  - [settleCapture] waits for the capture engine's `finishShutdown` FIFO barrier
 *    (`CaptureEngine.shutdown` → stop-drain / chunker tail frames → `finishShutdown` → final
 *    `onStats` snapshot). It is what adds `chunkerTailFlushedBytes`, the unresolved
 *    `pendingRebuild` gap and the `STOPPED` phase. CallSession runs this stage on the
 *    capture-control thread before invoking `MossWebSocket.shutdown()`.
 *  - [settleUplink] closes the uplink pipeline: purges still-queued live/replay frames
 *    (`dropBackpressure` / `droppedBackpressureMs`), purges preroll frames (`dropNotReady` /
 *    `prerollDroppedFrames`), closes the not-ready window (`notReadyTotalMs`) and stops the
 *    sender thread. Only after this are the uplink counters final.
 *  - [encodeFinal] snapshots both finalized sources into the `final = true` report; [send]
 *    hands the encoded frame to the still-open socket (best effort).
 *
 * Both stages are injected so the ordering and the resulting payload are covered by a pure
 * JVM test (CallEndDiagnosticsTest) with a real UplinkPipeline + CaptureDiagnosticsRecorder.
 */
fun finalClientDiagnosticsFrame(
    settleCapture: () -> Unit = {},
    settleUplink: () -> Unit,
    encodeFinal: () -> String?,
): String? {
    try {
        settleCapture()
    } catch (_: Throwable) {
        // Capture teardown diagnostics are best effort; still emit what we have.
    }
    try {
        settleUplink()
    } catch (_: Throwable) {
        // Uplink teardown diagnostics are best effort; still emit what we have.
    }
    return try {
        encodeFinal()
    } catch (_: Throwable) {
        null
    }
}

/**
 * Sends the final diagnostics frame over the captured [ws] reference after the transport was
 * already marked not-ready by `MossWebSocket.shutdown()`. Best effort only: failures never
 * affect hang-up.
 */
fun sendFinalClientDiagnostics(ws: okhttp3.WebSocket?, text: String?, lock: Any) {
    if (ws == null || text == null) return
    synchronized(lock) {
        try {
            ws.send(text)
        } catch (_: Throwable) {
            // Observability must never affect the call.
        }
    }
}
