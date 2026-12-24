package com.mossconcertante.audio

import java.util.ArrayDeque

/** Callbacks a capture unit uses to report frames / unrecoverable read failures. */
class CaptureUnitCallbacks(
    val onFrame: (CaptureUnit, ByteArray, Long) -> Unit,
    val onFailed: (CaptureUnit, String) -> Unit,
    /**
     * L2b: the unit's current AudioRecord changed its ACTUAL source/rate (initial start or an
     * in-thread rebuild after a read error). The engine keeps its own current/new record
     * bookkeeping in sync so later switch records report the real previous source/rate.
     */
    val onConfigChanged: (CaptureUnit, Int, Int) -> Unit = { _, _, _ -> },
)

/** OS-reported input device snapshot (AudioDeviceInfo.type / id) of one record. */
data class RoutedDevice(val type: Int, val id: Int)

/**
 * One capture unit = one AudioRecord + its read thread (Android: `AndroidCaptureUnit`).
 * [start]/[stop] are blocking and are only called on the capture-control thread.
 */
interface CaptureUnit {
    val target: CaptureTarget

    /** L2b: actual MediaRecorder source + capture rate of this unit's live record (null unknown). */
    fun actualConfig(): CaptureRecordConfig? = null

    /**
     * L2a: OS-reported routed input of THIS unit's live record (type + id), or null when the
     * unit/platform cannot report it. Per-unit snapshots keep a rebuild record truthful even
     * while an old unit's routing callback or another unit's in-thread rebuild races.
     */
    fun routedDevice(): RoutedDevice? = null

    /** Build + startRecording + launch the read thread. Throws on failure. */
    fun start()

    /** Stop reading, drain the remainder, flush the chunker tail, release the AudioRecord. Idempotent. */
    fun stop()

    /**
     * OS-reported input device id of the live record (`AudioRecord.routedDevice.id` on
     * Android), or null when the unit/platform cannot report it. A make-before-break candidate
     * for a preferred target is only considered ready when this matches the target id; null
     * never proves readiness for a preferred target.
     */
    fun routedDeviceId(): Int? = routedDevice()?.id

    /**
     * L6: whether this unit is the engine's CURRENT producer (owner of the shared wire
     * diagnostics identity fields). A make-before-break candidate is started inactive so its
     * AudioRecord start/routing callbacks never overwrite the live producer's
     * source/routed/AEC snapshot; the engine activates it only when it becomes the producer.
     */
    fun setProducerActive(active: Boolean) {}

    /**
     * L6: identity of this unit's latest AudioRecord (producer attribution), or null when the
     * unit/platform cannot report it (JVM fakes). Read by the engine when activating a producer.
     */
    fun diagnosticsIdentity(): CaptureProducerIdentity? = null
}

/** Builds capture units. Injected with a fake factory in JVM tests. */
interface CaptureUnitFactory {
    fun create(target: CaptureTarget, callbacks: CaptureUnitCallbacks): CaptureUnit
}

/**
 * Pure-Kotlin capture lifecycle engine: initial start, make-before-break microphone switch,
 * retry with exponential backoff and fallback to the system-default input.
 *
 * Threading contract: every public method runs on ONE capture-control thread. Capture units
 * report frames/failures through [CaptureUnitCallbacks]; the engine wraps them with [post]
 * (FIFO executor on Android) so frame routing, stopping the old record and flushing its tail
 * are strictly ordered:
 *
 *   old frames ... -> new's first USABLE frame (route + energy validated, buffered) ->
 *   old.stop() drains/flushed tail (queued ahead of the continuation) -> finishDrain(): switch
 *   producer, drop duplicate overlap, release remaining buffered new frames. A candidate that
 *   never produces a usable frame is cancelled/retried while the old producer keeps running.
 *
 * Timers (debounce / first-frame timeout / retry) are driven by the host calling [onTick]
 * when the monotonic clock reaches [nextDeadlineMs]. No threads, no android.* imports here.
 */
class CaptureEngine(
    private val factory: CaptureUnitFactory,
    private val clock: () -> Long,
    private val post: (() -> Unit) -> Unit,
    private val sink: (ByteArray) -> Boolean,
    val diagnostics: CaptureDiagnosticsRecorder = CaptureDiagnosticsRecorder(),
    private val firstFrameTimeoutMs: Long = DEFAULT_FIRST_FRAME_TIMEOUT_MS,
    debounceMs: Long = CaptureRebuildGate.DEFAULT_DEBOUNCE_MS,
    maxRebuildsPerWindow: Int = CaptureRebuildGate.DEFAULT_MAX_REBUILDS,
    rebuildWindowMs: Long = CaptureRebuildGate.DEFAULT_WINDOW_MS,
    private val retryBackoff: RetryBackoff = RetryBackoff(),
    private val fallbackAfterAttempts: Int = DEFAULT_FALLBACK_AFTER_ATTEMPTS,
    private val maxInitialAttempts: Int = DEFAULT_MAX_INITIAL_ATTEMPTS,
    private val maxBufferedNewFrames: Int = DEFAULT_MAX_BUFFERED_NEW_FRAMES,
    private val maxCandidateFailures: Int = DEFAULT_MAX_CANDIDATE_FAILURES,
    private val candidateZeroStallFrames: Int = DEFAULT_CANDIDATE_ZERO_STALL_FRAMES,
    private val statsIntervalMs: Long = STATS_INTERVAL_MS,
    private val onStats: (CaptureDiagnostics) -> Unit = {},
    private val onWarning: (String) -> Unit = {},
    private val onInitialFailure: (String) -> Unit = {},
    private val onSwitched: () -> Unit = {},
    /**
     * M1: the engine abandoned [requested] and now captures [actual] — a failed preferred
     * candidate was rolled back to the surviving old input (`candidate-rollback` /
     * `candidate-zero-stall`), or a preferred input that could not initialize self-degraded
     * to the system default (`start-fallback`). The route controller still believes
     * [requested] is applied (identical refreshes are swallowed), so the session must
     * explicitly re-issue its current route target (bounded) to give the failed target a
     * fresh attempt. The callback runs on the capture-control thread; hosts must not
     * re-enter the engine synchronously from it.
     */
    private val onTargetReverted: (requested: CaptureTarget, actual: CaptureTarget, reason: String) -> Unit = { _, _, _ -> },
) {
    private val gate = CaptureRebuildGate(debounceMs, maxRebuildsPerWindow, rebuildWindowMs)

    private enum class Phase { IDLE, STARTING, LIVE, SWITCHING, AWAITING_FIRST_FRAME, BACKOFF, STOPPED, FAILED }

    private var phase = Phase.IDLE
    private var current: CaptureUnit? = null
    private var pendingNew: CaptureUnit? = null
    private var drainingOld = false
    private var stopped = false
    private var shuttingDown = false

    private var desiredTarget: CaptureTarget? = null
    private var retryTarget: CaptureTarget? = null
    private var retryReason = ""
    private var retryAtMs: Long? = null
    private var retryAttempt = 0
    private var fallbackUsed = false
    private var everLive = false

    // Current producer bookkeeping.
    private var currentStartedAtMs = -1L
    private var currentFirstFrameAtMs = -1L
    private var currentLastFrameAtMs = -1L
    private var currentHasFirstFrame = false
    private var firstFrameWatchdogMs = -1L
    /** Actual MediaRecorder source / rate of the current record (from diagnostics after start). */
    private var currentSource = 0
    private var currentRate = 0
    /** Actual source / rate of the pending make-before-break candidate. */
    private var newSource = 0
    private var newRate = 0
    /**
     * L2a: routed input of the pending candidate, captured from THAT unit at start / validation
     * (never from the global diagnostics snapshot, which another unit can overwrite).
     */
    private var newRoutedType = -1
    private var newRoutedId = -1
    /** L6: diagnostics identity of the current producer / pending candidate. */
    private var currentIdentity: CaptureProducerIdentity? = null
    private var newIdentity: CaptureProducerIdentity? = null

    // Pending-new bookkeeping (SWITCHING).
    private var newStartAtMs = -1L
    private var newStartDurationMs = -1L
    private var newFirstFrameAtMs = -1L
    /** First candidate frame that passed route + energy validation; -1 until proven usable. */
    private var newValidatedAtMs = -1L
    private var newReadyDeadlineMs = -1L
    private var switchReason = ""
    private var stopOldDurationMs = -1L
    /** Consecutive all-zero (n>0) frames produced by the pending candidate (H5). */
    private var newZeroFrames = 0

    private var pendingRebuild: PendingRebuild? = null
    private val bufferedNewFrames = ArrayDeque<BufferedFrame>()
    private var lastPublishedAtMs = -1L

    private class BufferedFrame(val pcm: ByteArray, val atMs: Long)

    private class StartResult(
        val unit: CaptureUnit,
        val startedAtMs: Long,
        val durationMs: Long,
        val source: Int,
        val rate: Int,
        val routed: RoutedDevice?,
        val identity: CaptureProducerIdentity?,
    )

    private class PendingRebuild(
        val reason: String,
        val oldLastFrameAtMs: Long,
        val oldDevice: String,
        var newDevice: String,
        var stopDurationMs: Long,
        var startDurationMs: Long,
        var startAtMs: Long,
        var t: Long,
        val oldSource: Int,
        val oldRate: Int,
        var newSource: Int,
        var newRate: Int,
        var newRoutedType: Int = -1,
        var newRoutedId: Int = -1,
    )

    /** The unit currently owning the uplink stream (set by the engine; read on the control thread). */
    val currentUnit: CaptureUnit? get() = current

    val desired: CaptureTarget? get() = desiredTarget

    fun phaseName(): String = when (phase) {
        Phase.IDLE -> "IDLE"
        Phase.STARTING -> "STARTING"
        Phase.LIVE -> "LIVE"
        Phase.SWITCHING -> if (drainingOld) "SWITCHING_DRAIN" else "SWITCHING_WAIT_FIRST"
        Phase.AWAITING_FIRST_FRAME -> "AWAITING_FIRST_FRAME"
        Phase.BACKOFF -> "RETRY_WAIT"
        Phase.STOPPED -> "STOPPED"
        Phase.FAILED -> "FAILED"
    }

    /** Route update from CallSession (main thread -> posted to the control thread). */
    fun onTarget(target: CaptureTarget, reason: String, immediate: Boolean = false) {
        if (stopped || shuttingDown) return
        val now = clock()
        desiredTarget = target
        val decision = gate.onTarget(now, target, reason, immediate)
        handleGateDecision(decision, now)
        publish(now, force = false)
    }

    private fun handleGateDecision(decision: CaptureGateDecision, now: Long) {
        if (decision !is CaptureGateDecision.Apply) return
        if (isAlreadyTargeting(decision.target)) {
            // pending -> ready with the same input target, or repeated identical route: no rebuild.
            retryAtMs = null
            retryTarget = null
            retryAttempt = 0
            // N4: the route came back to the target the still-live old source already captures
            // while a switch is still in flight (not draining yet). Nothing to switch to:
            // discard the pending candidate and stay LIVE on the old source instead of
            // building a redundant make-before-break candidate for the same old target.
            if (phase == Phase.SWITCHING && !drainingOld && pendingNew != null &&
                pendingNew?.target != decision.target && current?.target == decision.target
            ) {
                cancelPendingNew()
                phase = if (currentHasFirstFrame) Phase.LIVE else Phase.AWAITING_FIRST_FRAME
                diagnostics.setPhase(phaseName(), true)
                diagnostics.setRetry(0)
                publish(now, force = true)
            }
            return
        }
        beginSwitchOrStart(now, decision.target, decision.reason)
    }

    private fun isAlreadyTargeting(target: CaptureTarget): Boolean {
        if (phase == Phase.SWITCHING) {
            if (pendingNew?.target == target) return true
            // N4: while not draining, the old source is still the live producer: an update
            // targeting it again needs no new candidate at all.
            if (!drainingOld && current?.target == target) return true
            return false
        }
        return current?.target == target && (phase == Phase.LIVE || phase == Phase.AWAITING_FIRST_FRAME)
    }

    // ---- start / make-before-break -----------------------------------------------------------

    private fun beginSwitchOrStart(now: Long, target: CaptureTarget, reason: String) {
        if (stopped) return
        // A fresh attempt of a preferred input gets its own fallback budget: after a
        // self-degrade to the system default, a later re-selection / revert re-issue of that
        // preferred target must be able to degrade again instead of retrying a dead device
        // forever.
        if (target.hasPreferredDevice) fallbackUsed = false
        retryAtMs = null
        retryTarget = null
        // A switch still in flight is superseded: the newer target wins and the stale pending
        // unit is discarded. If the old unit was already stopped during its drain, retire it.
        val wasDraining = drainingOld
        if (pendingNew != null) cancelPendingNew()
        if (wasDraining) {
            beginPendingRebuild(
                reason = "switch-superseded-during-drain",
                oldLast = currentLastFrameAtMs,
                oldDevice = current?.target?.identity ?: "none",
                now = clock(),
            )
            current = null
            drainingOld = false
            bufferedNewFrames.clear()
        }
        var old = current
        if (old != null && phase == Phase.AWAITING_FIRST_FRAME && !currentHasFirstFrame) {
            // A freshly started unit that never produced a frame is replaced, not overlapped.
            stopUnit(old)
            current = null
            old = null
            firstFrameWatchdogMs = -1L
        }
        if (old == null) {
            startReplacement(target, reason)
            return
        }
        // Make-before-break: build and start the NEW AudioRecord while the old one is still
        // producing; only a validated first frame from the new unit retires the old one. A
        // timeout cancels the candidate and never stops the old source.
        // L6: the candidate is started INACTIVE: it is a second AudioRecord running beside the
        // live producer and must not overwrite the shared diagnostics identity snapshot until
        // it actually becomes the producer (finishDrain).
        val result = createAndStart(target, activeProducer = false) ?: run {
            scheduleRetry(clock(), target, "start-failed($reason)", oldAlive = true)
            return
        }
        pendingNew = result.unit
        newIdentity = result.identity
        newStartAtMs = result.startedAtMs
        newStartDurationMs = result.durationMs
        newFirstFrameAtMs = -1L
        newValidatedAtMs = -1L
        newSource = result.source
        newRate = result.rate
        newRoutedType = result.routed?.type ?: -1
        newRoutedId = result.routed?.id ?: -1
        newZeroFrames = 0
        drainingOld = false
        bufferedNewFrames.clear()
        switchReason = reason
        newReadyDeadlineMs = clock() + firstFrameTimeoutMs
        phase = Phase.SWITCHING
        diagnostics.setPhase(phaseName(), true)
        publish(clock(), force = true)
    }

    private fun startReplacement(target: CaptureTarget, reason: String) {
        phase = Phase.STARTING
        diagnostics.setPhase(phaseName(), current != null)
        val result = createAndStart(target, activeProducer = true)
        if (result == null) {
            scheduleRetry(clock(), target, "start-failed($reason)", oldAlive = false)
            return
        }
        current = result.unit
        currentIdentity = result.identity
        newIdentity = null
        currentStartedAtMs = result.startedAtMs
        currentFirstFrameAtMs = -1L
        currentLastFrameAtMs = -1L
        currentHasFirstFrame = false
        currentSource = result.source
        currentRate = result.rate
        pendingRebuild?.let { pr ->
            pr.newDevice = target.identity
            pr.newSource = result.source
            pr.newRate = result.rate
            pr.newRoutedType = result.routed?.type ?: -1
            pr.newRoutedId = result.routed?.id ?: -1
            pr.startDurationMs = result.durationMs
            pr.startAtMs = result.startedAtMs
            pr.t = clock()
        }
        retryAttempt = 0
        retryAtMs = null
        retryTarget = null
        firstFrameWatchdogMs = clock() + firstFrameTimeoutMs
        phase = Phase.AWAITING_FIRST_FRAME
        diagnostics.setPhase(phaseName(), true)
        publish(clock(), force = true)
    }

    private fun createAndStart(target: CaptureTarget, activeProducer: Boolean): StartResult? {
        val t0 = clock()
        val callbacks = CaptureUnitCallbacks(
            onFrame = { unit, pcm, atMs -> post { onUnitFrame(unit, pcm, atMs) } },
            onFailed = { unit, message -> post { onUnitFailed(unit, message) } },
            onConfigChanged = { unit, source, rate -> post { onUnitConfigChanged(unit, source, rate) } },
        )
        var unit: CaptureUnit? = null
        try {
            val created = factory.create(target, callbacks)
            unit = created
            // L6: role must be known BEFORE start(): AudioCapture publishes its record
            // identity / routing / read diagnostics only while it is the active producer.
            created.setProducerActive(activeProducer)
            created.start()
            val duration = (clock() - t0).coerceAtLeast(0L)
            // L2a/L2b: read the ACTUAL source / rate and routed input of the unit that was just
            // started. AndroidCaptureUnit reports them from its own live AudioRecord; a unit that
            // cannot report its config falls back to the diagnostics snapshot it just published.
            val cfg = try {
                created.actualConfig()
            } catch (_: Exception) {
                null
            }
            val snap = if (cfg == null) diagnostics.snapshot() else null
            val source = cfg?.source ?: snap?.source ?: 0
            // CaptureRecordConfig.requestedRate carries the ACTUAL record rate here (see
            // AudioCapture.currentRecordConfig / actualConfig()).
            val rate = cfg?.requestedRate ?: snap?.actualRate ?: 0
            val routed = routedSnapshotOf(created)
            val identity = try {
                created.diagnosticsIdentity()
            } catch (_: Exception) {
                null
            }
            return StartResult(created, t0, duration, source, rate, routed, identity)
        } catch (e: Exception) {
            if (unit != null) stopUnit(unit)
            diagnostics.setLastError("start-failed: ${e.message ?: e.javaClass.simpleName}")
            return null
        }
    }

    /** L2a/N2: per-unit routed snapshot (type + id), or null when this unit cannot report it. */
    private fun routedSnapshotOf(unit: CaptureUnit): RoutedDevice? = try {
        unit.routedDevice()
    } catch (_: Exception) {
        null
    }

    private fun cancelPendingNew() {
        val pn = pendingNew ?: return
        pendingNew = null
        drainingOld = false
        newFirstFrameAtMs = -1L
        newValidatedAtMs = -1L
        newReadyDeadlineMs = -1L
        newZeroFrames = 0
        newSource = 0
        newRate = 0
        newRoutedType = -1
        newRoutedId = -1
        newIdentity = null
        bufferedNewFrames.clear()
        newStartAtMs = -1L
        newStartDurationMs = -1L
        stopOldDurationMs = -1L
        stopUnit(pn)
    }

    private fun stopUnit(unit: CaptureUnit) {
        try {
            unit.stop()
        } catch (_: Exception) {
            // best effort; the unit is being discarded
        }
    }

    // ---- frame routing -----------------------------------------------------------------------

    /** Starts (or keeps) the pending-rebuild chain that the next first frame will record. */
    private fun beginPendingRebuild(reason: String, oldLast: Long, oldDevice: String, now: Long) {
        if (pendingRebuild == null && oldLast >= 0) {
            pendingRebuild = PendingRebuild(
                reason = reason,
                oldLastFrameAtMs = oldLast,
                oldDevice = oldDevice,
                newDevice = "pending",
                stopDurationMs = 0L,
                startDurationMs = 0L,
                startAtMs = now,
                t = now,
                oldSource = currentSource,
                oldRate = currentRate,
                newSource = 0,
                newRate = 0,
            )
        }
    }

    private fun pcmHasEnergy(pcm: ByteArray): Boolean {
        for (b in pcm) if (b.toInt() != 0) return true
        return false
    }

    /** Duration of a 16 kHz mono PCM16 frame in ms (640 B = 20 ms). */
    private fun frameDurationMs(pcm: ByteArray): Long =
        pcm.size.toLong() / PCM_BYTES_PER_MS

    private fun onUnitFrame(unit: CaptureUnit, pcm: ByteArray, atMs: Long) {
        if (stopped) return
        if (shuttingDown) {
            // Final teardown: frames already posted ahead of finishShutdown() are the
            // AudioCapture stop-drain / chunker tail flush of the active unit(s).
            if (unit === current || unit === pendingNew || current == null) forwardFrame(pcm, atMs)
            return
        }
        val now = clock()
        val new = pendingNew
        if (new != null && unit === new) {
            if (newFirstFrameAtMs < 0) newFirstFrameAtMs = atMs
            if (newValidatedAtMs < 0) {
                // H5: a candidate is only "ready" when it is (a) actually routed to the
                // requested preferred input and (b) carrying non-zero PCM energy. Energy is
                // required UNCONDITIONALLY, independent of the old source's current state:
                // accepting an all-zero candidate while the old source is silent (a normal
                // pause > 300 ms, or the old source itself is a zero stream) would hand the
                // uplink to a zero-fill OEM/HAL record forever. Those frames keep n>0 and a
                // contiguous seq, so neither AudioRecord counters nor the gateway can see the
                // hole while the MOSS VAD cuts the stream at ~0.5 s.
                val routeOk = !new.target.hasPreferredDevice ||
                    unit.routedDeviceId() == new.target.preferredDeviceId
                val candidateHasEnergy = pcmHasEnergy(pcm)
                if (candidateHasEnergy) {
                    newZeroFrames = 0
                } else {
                    newZeroFrames++
                }
                if (routeOk && candidateHasEnergy) {
                    newValidatedAtMs = atMs
                    // L2a: snapshot the routed input of THIS candidate at validation time.
                    val routed = routedSnapshotOf(unit)
                    if (routed != null) {
                        newRoutedType = routed.type
                        newRoutedId = routed.id
                    }
                } else {
                    // Rejected frames are never buffered/forwarded: they are zero or came from
                    // the wrong route and would only inject silence after the switch.
                    diagnostics.onUnusableCandidateFrame()
                    // H5 self-heal: a candidate that keeps producing n>0 all-zero frames is a
                    // permanent zero-fill stream, not warm-up. Cancel ONLY that candidate and
                    // roll back to the surviving old source/target. The zero counter here is
                    // per-candidate and is never reset by a "successful" n>0 zero read (which
                    // is exactly what made ReadErrorPolicy.onSuccess useless against it).
                    if (!candidateHasEnergy && newZeroFrames >= candidateZeroStallFrames &&
                        !drainingOld && phase == Phase.SWITCHING
                    ) {
                        rollbackUnusableCandidate(clock(), unit, "candidate-zero-stall")
                    }
                    return
                }
            }
            bufferedNewFrames.addLast(BufferedFrame(pcm, atMs))
            while (bufferedNewFrames.size > maxBufferedNewFrames) {
                bufferedNewFrames.removeFirst()
                diagnostics.onBufferedNewDropped(1)
            }
            if (newValidatedAtMs >= 0 && !drainingOld && phase == Phase.SWITCHING) {
                // New capture is proven usable: retire the old one. Its remaining frames and
                // flushed chunker tail are posted ahead of finishDrain and still forwarded.
                drainingOld = true
                val old = current
                val stopBegin = clock()
                if (old != null) stopUnit(old)
                stopOldDurationMs = (clock() - stopBegin).coerceAtLeast(0L)
                newReadyDeadlineMs = -1L
                post { finishDrain(old, unit) }
            }
            return
        }
        if (unit === current && current != null) {
            // Old/current frames are forwarded until finishDrain switches the producer.
            if (!currentHasFirstFrame) {
                currentHasFirstFrame = true
                currentFirstFrameAtMs = atMs
                firstFrameWatchdogMs = -1L
                if (phase == Phase.AWAITING_FIRST_FRAME) {
                    phase = Phase.LIVE
                    diagnostics.setPhase(phaseName(), true)
                }
                val pr = pendingRebuild
                if (pr != null) {
                    pendingRebuild = null
                    // N2: the HAL may report the real routed device only once the fresh record
                    // is live (getRoutedDevice() can be null / still the previous route right
                    // after startRecording()). Refresh the snapshot from THIS unit right before
                    // the rebuild record is written; a null read keeps the start-time snapshot.
                    routedSnapshotOf(unit)?.let { routed ->
                        pr.newRoutedType = routed.type
                        pr.newRoutedId = routed.id
                    }
                    recordRebuild(
                        t = atMs,
                        reason = pr.reason,
                        oldDevice = pr.oldDevice,
                        newDevice = pr.newDevice,
                        stopOldDurationMs = pr.stopDurationMs,
                        startNewDurationMs = pr.startDurationMs,
                        timeToFirstFrameMs = atMs - pr.startAtMs,
                        gapMs = if (pr.oldLastFrameAtMs >= 0) atMs - pr.oldLastFrameAtMs else -1L,
                        attemptStartAtMs = pr.startAtMs,
                        recoveredAtMs = atMs,
                        prevSource = pr.oldSource,
                        prevRate = pr.oldRate,
                        nextSource = pr.newSource,
                        nextRate = pr.newRate,
                        routedDeviceType = pr.newRoutedType,
                        routedDeviceId = pr.newRoutedId,
                    )
                    retryAttempt = 0
                    retryAtMs = null
                    retryTarget = null
                    onSwitched()
                }
            }
            // L6: the producer's first-frame latency is part of its published identity.
            unit.diagnosticsIdentity()?.let { currentIdentity = it }
            forwardFrame(pcm, atMs)
            return
        }
        // Stale/cancelled unit: drop its frames.
    }

    private fun finishDrain(old: CaptureUnit?, new: CaptureUnit) {
        if (stopped) return
        if (pendingNew !== new) return // cancelled or failed while the old unit was draining
        val now = clock()
        val oldLast = currentLastFrameAtMs
        val oldIdentity = old?.target?.identity ?: "none"
        val newHadFirst = newValidatedAtMs >= 0
        val newFirst = newValidatedAtMs
        val reason = switchReason
        val stopDur = stopOldDurationMs.coerceAtLeast(0L)
        val startDur = newStartDurationMs.coerceAtLeast(0L)
        val startAt = newStartAtMs
        val newTarget = new.target
        val oldSource = currentSource
        val oldRate = currentRate
        val incomingSource = newSource
        val incomingRate = newRate
        val incomingRoutedType = newRoutedType
        val incomingRoutedId = newRoutedId

        // Switch the producer, then release buffered new frames in order.
        // L6: this unit is now the producer: publish ITS record identity (source/rate/routed/
        // aec/startToFirstFrame) to the shared wire diagnostics and retire the old unit's role.
        val activatedIdentity = try {
            new.diagnosticsIdentity()
        } catch (_: Exception) {
            null
        } ?: newIdentity
        new.setProducerActive(true)
        old?.setProducerActive(false)
        if (activatedIdentity != null) {
            diagnostics.activateProducer(activatedIdentity)
            currentIdentity = activatedIdentity
        }
        newIdentity = null
        current = new
        currentStartedAtMs = startAt
        currentHasFirstFrame = newHadFirst
        currentFirstFrameAtMs = if (newHadFirst) newFirst else -1L
        currentLastFrameAtMs = -1L
        currentSource = incomingSource
        currentRate = incomingRate
        pendingNew = null
        drainingOld = false
        newReadyDeadlineMs = -1L
        newFirstFrameAtMs = -1L
        newValidatedAtMs = -1L
        newZeroFrames = 0
        newSource = 0
        newRate = 0
        newRoutedType = -1
        newRoutedId = -1
        newStartAtMs = -1L
        newStartDurationMs = -1L
        stopOldDurationMs = -1L
        // The candidate started producing while the old source was still live, so its earliest
        // frames duplicate audio the old source captured at the same wall time (M3). When the
        // production timestamps are reliable (both on the same monotonic clock, old tail
        // known), discard new frames produced at or before the old source's last flushed frame;
        // otherwise forward everything unchanged.
        if (oldLast >= 0 && newHadFirst) {
            var duplicateFrames = 0L
            var duplicateMs = 0L
            while (bufferedNewFrames.isNotEmpty()) {
                val f = bufferedNewFrames.first()
                if (f.atMs < 0 || f.atMs > oldLast) break
                bufferedNewFrames.removeFirst()
                duplicateFrames++
                duplicateMs += frameDurationMs(f.pcm)
            }
            if (duplicateFrames > 0) diagnostics.onDuplicateDropped(duplicateFrames, duplicateMs)
        }
        while (bufferedNewFrames.isNotEmpty()) {
            val f = bufferedNewFrames.removeFirst()
            forwardFrame(f.pcm, f.atMs)
        }
        if (newHadFirst) {
            phase = Phase.LIVE
            diagnostics.setPhase(phaseName(), true)
            recordRebuild(
                t = now,
                reason = reason,
                oldDevice = oldIdentity,
                newDevice = newTarget.identity,
                stopOldDurationMs = stopDur,
                startNewDurationMs = startDur,
                timeToFirstFrameMs = newFirst - startAt,
                gapMs = if (oldLast >= 0) newFirst - oldLast else -1L,
                attemptStartAtMs = startAt,
                recoveredAtMs = now,
                prevSource = oldSource,
                prevRate = oldRate,
                nextSource = incomingSource,
                nextRate = incomingRate,
                routedDeviceType = incomingRoutedType,
                routedDeviceId = incomingRoutedId,
            )
            retryAttempt = 0
            retryAtMs = null
            retryTarget = null
            onSwitched()
            publish(now, force = true)
        } else {
            // Defensive only: finishDrain is reached after a validated frame, so this branch
            // should not run. If it does, keep the sole new unit under the first-frame watchdog.
            phase = Phase.AWAITING_FIRST_FRAME
            diagnostics.setPhase(phaseName(), true)
            firstFrameWatchdogMs = now + firstFrameTimeoutMs
            publish(now, force = true)
        }
    }

    /**
     * L2b: a unit's AudioRecord changed its ACTUAL source/rate in place (AudioCapture in-thread
     * rebuild after a read error / stall). Keep the engine's per-producer bookkeeping in sync so
     * a later make-before-break / retry record reports the real previous source and rate.
     * Posted through [post], so it runs on the capture-control thread in FIFO order with frames.
     */
    private fun onUnitConfigChanged(unit: CaptureUnit, source: Int, rate: Int) {
        if (stopped || shuttingDown) return
        // N2: an in-thread AudioRecord rebuild (read error / stall fallback) can also move the
        // record onto a different input. Refresh the per-unit routed snapshot together with the
        // actual source/rate; a null read keeps the last known snapshot (never overwrites -1).
        val routed = routedSnapshotOf(unit)
        if (unit === current) {
            currentSource = source
            currentRate = rate
            // L6: an in-thread rebuild of the producer refreshes its published identity.
            unit.diagnosticsIdentity()?.let { currentIdentity = it }
            // While a retry chain is open, pendingRebuild.new* describes the CURRENT unit and
            // is what its first frame will record.
            if (routed != null) {
                pendingRebuild?.let { pr ->
                    pr.newRoutedType = routed.type
                    pr.newRoutedId = routed.id
                }
            }
        }
        if (unit === pendingNew) {
            newSource = source
            newRate = rate
            // L6: the candidate is inactive; keep its identity for the later activation.
            unit.diagnosticsIdentity()?.let { newIdentity = it }
            // A validated make-before-break candidate that rebuilds in-thread while the old
            // unit drains posts this ahead of finishDrain, which must record the fresh route.
            if (routed != null) {
                newRoutedType = routed.type
                newRoutedId = routed.id
            }
        }
    }

    private fun forwardFrame(pcm: ByteArray, atMs: Long) {
        val interval = if (currentLastFrameAtMs >= 0) atMs - currentLastFrameAtMs else -1L
        currentLastFrameAtMs = atMs
        everLive = true
        diagnostics.onFrameForwarded(pcm.size / 2, interval)
        // Non-blocking sink: the uplink queue decides accept/drop; capture never waits on it.
        try {
            sink(pcm)
        } catch (_: Exception) {
            // Diagnostics/sink failures must never kill the capture read path.
        }
    }

    // ---- failures / retry / fallback ---------------------------------------------------------

    private fun onUnitFailed(unit: CaptureUnit, message: String) {
        if (stopped || shuttingDown) {
            stopUnit(unit)
            return
        }
        val now = clock()
        if (unit === pendingNew) {
            // The new unit failed before becoming the producer. If it failed before the old
            // source was touched, the old capture is still live and keeps running. If it failed
            // while/after the old source was being drained (drainingOld), the old source is
            // already stopped and must NOT be treated as a live current: clear it, enter an
            // explicit BACKOFF and record the gap chain for the recovery.
            val wasDraining = drainingOld
            val old = current
            val oldLast = currentLastFrameAtMs
            val oldIdentity = old?.target?.identity ?: "none"
            stopUnit(unit)
            pendingNew = null
            drainingOld = false
            newFirstFrameAtMs = -1L
            newValidatedAtMs = -1L
            newReadyDeadlineMs = -1L
            newZeroFrames = 0
            newSource = 0
            newRate = 0
            newRoutedType = -1
            newRoutedId = -1
            newIdentity = null
            bufferedNewFrames.clear()
            if (wasDraining) {
                beginPendingRebuild("switch-failed-during-drain: $message", oldLast, oldIdentity, now)
                current = null
                currentHasFirstFrame = false
                currentFirstFrameAtMs = -1L
                currentLastFrameAtMs = -1L
                firstFrameWatchdogMs = -1L
                phase = Phase.BACKOFF
                scheduleRetry(now, desiredTarget ?: unit.target, "capture-failed-during-drain: $message", oldAlive = false)
            } else if (old != null) {
                phase = if (currentHasFirstFrame) Phase.LIVE else Phase.AWAITING_FIRST_FRAME
                diagnostics.setPhase(phaseName(), true)
                scheduleRetry(now, desiredTarget ?: unit.target, "capture-failed: $message", oldAlive = true)
            } else {
                scheduleRetry(now, desiredTarget ?: unit.target, "capture-failed: $message", oldAlive = false)
            }
            publish(now, force = true)
            return
        }
        if (unit === current) {
            val oldLast = currentLastFrameAtMs
            val oldIdentity = unit.target.identity
            stopUnit(unit)
            unit.setProducerActive(false)
            current = null
            currentIdentity = null
            val pn = pendingNew
            pendingNew = null
            if (pn != null) stopUnit(pn)
            newIdentity = null
            drainingOld = false
            bufferedNewFrames.clear()
            currentHasFirstFrame = false
            currentFirstFrameAtMs = -1L
            currentLastFrameAtMs = -1L
            firstFrameWatchdogMs = -1L
            newReadyDeadlineMs = -1L
            newValidatedAtMs = -1L
            newZeroFrames = 0
            // Keep the rebuild chain anchored at the last audio this unit actually delivered;
            // the next unit's first frame records the full hole (whole-unit retry included).
            beginPendingRebuild("capture-failed: $message", oldLast, oldIdentity, now)
            phase = Phase.IDLE
            scheduleRetry(now, desiredTarget ?: unit.target, "capture-failed: $message", oldAlive = false)
            publish(now, force = true)
        }
    }

    private fun scheduleRetry(now: Long, target: CaptureTarget, reason: String, oldAlive: Boolean) {
        if (stopped || shuttingDown) return
        retryAttempt += 1
        retryReason = reason
        diagnostics.setLastError(reason)
        var nextTarget = target
        var warn: String? = null
        if (!oldAlive && target.hasPreferredDevice && !fallbackUsed && retryAttempt >= fallbackAfterAttempts) {
            // The forced preferred microphone cannot initialize: fall back to the system default
            // input (never end the call) and tell the user.
            fallbackUsed = true
            nextTarget = CaptureTarget.SYSTEM_DEFAULT
            retryAttempt = 1
            warn = "所选麦克风无法初始化采集，已回退到系统默认输入设备。"
            desiredTarget = nextTarget
            // H6: the engine no longer targets the preferred device; keep the gate in sync so
            // a later route update / re-selection of the same preferred device is not ignored
            // as "already applied" for the rest of the call.
            gate.markApplied(nextTarget)
            // M1: self-degraded to the system default input. The route controller still shows
            // the preferred device, so report what is actually captured and let the session
            // re-issue the failed target (bounded) or keep the system default truthfully on wire.
            onTargetReverted(target, nextTarget, "start-fallback")
        }
        if (oldAlive) {
            val old = current
            if (old != null && nextTarget != old.target && retryAttempt >= maxCandidateFailures) {
                // The requested switch could not be completed safely (candidate failed to
                // start / produced no usable first frame). The old source was never stopped;
                // finally abandon the switch, keep the old source and tell the user. A later
                // route update or re-selection can start a fresh switch attempt.
                retryAtMs = null
                retryTarget = null
                retryAttempt = 0
                retryReason = ""
                desiredTarget = old.target
                gate.markApplied(old.target)
                phase = if (currentHasFirstFrame) Phase.LIVE else Phase.AWAITING_FIRST_FRAME
                diagnostics.setLastError("candidate-rollback: $reason")
                diagnostics.setPhase(phaseName(), true)
                diagnostics.setRetry(0)
                onWarning("目标麦克风无法就绪，已保留当前输入设备。")
                // M1: explicit revert report — the controller still believes the failed target
                // is applied and swallows same-content refreshes; the session re-issues it.
                onTargetReverted(nextTarget, old.target, "candidate-rollback")
                publish(now, force = true)
                return
            }
        }
        if (!oldAlive && !everLive && !nextTarget.hasPreferredDevice && retryAttempt > maxInitialAttempts) {
            // Capture never worked in this call: retries are exhausted, report once.
            phase = Phase.FAILED
            retryAtMs = null
            retryTarget = null
            diagnostics.setPhase("FAILED", false)
            publish(now, force = true)
            onInitialFailure("无法初始化麦克风采集：$reason")
            return
        }
        val delay = retryBackoff.delayForAttempt(retryAttempt - 1)
        retryAtMs = now + delay
        retryTarget = nextTarget
        if (current == null && phase != Phase.AWAITING_FIRST_FRAME) phase = Phase.BACKOFF
        diagnostics.setPhase(phaseName(), current != null)
        diagnostics.setRetry(retryAttempt)
        if (warn != null) onWarning(warn)
        publish(now, force = true)
    }

    // ---- timers ------------------------------------------------------------------------------

    fun nextDeadlineMs(): Long? {
        if (stopped || shuttingDown) return null
        var d: Long? = null
        fun consider(t: Long?) {
            if (t != null && t >= 0) d = if (d == null) t else minOf(d!!, t)
        }
        consider(gate.nextDeadlineMs())
        if (phase != Phase.SWITCHING) consider(retryAtMs)
        if (phase == Phase.SWITCHING && !drainingOld && pendingNew != null) consider(newReadyDeadlineMs)
        if (phase == Phase.AWAITING_FIRST_FRAME && current != null && !currentHasFirstFrame) consider(firstFrameWatchdogMs)
        if (current != null && lastPublishedAtMs >= 0) consider(lastPublishedAtMs + statsIntervalMs)
        return d
    }

    fun onTick() {
        if (stopped || shuttingDown) return
        val now = clock()
        // 1) Debounce / rate-limit expiry for route updates.
        val gd = gate.onTick(now)
        if (gd is CaptureGateDecision.Apply) handleGateDecision(gd, now)
        // 2) Retry timer (never while a make-before-break switch is in flight).
        val ra = retryAtMs
        if (ra != null && now >= ra && phase != Phase.SWITCHING && pendingNew == null) {
            val target = retryTarget
            retryAtMs = null
            if (target != null) beginSwitchOrStart(now, target, "retry: $retryReason")
        }
        // 3) New unit produced no USABLE first frame within its lifetime: cancel ONLY the
        // candidate and keep the old source producing. Retiring the old source here would
        // manufacture an unbounded silent hole (new unit still warming up, or dead) that the
        // MOSS VAD cuts at ~0.5 s. The candidate is retried with backoff while old stays live,
        // and eventually rolled back to the old target if it never becomes ready.
        val pn = pendingNew
        if (phase == Phase.SWITCHING && pn != null && !drainingOld && newReadyDeadlineMs in 0..now) {
            cancelTimedOutCandidate(now, pn)
        }
        // 4) Watchdog for the sole current unit that still has not produced a frame.
        if (phase == Phase.AWAITING_FIRST_FRAME && current != null && !currentHasFirstFrame &&
            firstFrameWatchdogMs in 0..now
        ) {
            val u = current
            current = null
            currentFirstFrameAtMs = -1L
            currentLastFrameAtMs = -1L
            firstFrameWatchdogMs = -1L
            if (u != null) stopUnit(u)
            // Keep pendingRebuild: the next replacement's first frame records the complete
            // retry window (measured from the original last delivered frame) as one gap.
            scheduleRetry(now, desiredTarget ?: u?.target ?: CaptureTarget.SYSTEM_DEFAULT, "no-first-frame", oldAlive = false)
        }
        publish(now, force = false)
    }

    private fun cancelTimedOutCandidate(now: Long, candidate: CaptureUnit) {
        val old = current
        pendingNew = null
        drainingOld = false
        newFirstFrameAtMs = -1L
        newValidatedAtMs = -1L
        newReadyDeadlineMs = -1L
        newZeroFrames = 0
        newSource = 0
        newRate = 0
        newRoutedType = -1
        newRoutedId = -1
        newIdentity = null
        newStartAtMs = -1L
        newStartDurationMs = -1L
        stopOldDurationMs = -1L
        bufferedNewFrames.clear()
        stopUnit(candidate)
        diagnostics.onNewCandidateTimeout()
        val oldAlive = old != null
        // M1: the candidate never became the producer; current stays on the surviving old
        // unit. Keep the producer role pinned to that unit (L6: candidate was inactive).
        if (oldAlive) current?.setProducerActive(true)
        phase = when {
            old != null && currentHasFirstFrame -> Phase.LIVE
            old != null -> Phase.AWAITING_FIRST_FRAME
            else -> Phase.BACKOFF
        }
        diagnostics.setPhase(phaseName(), oldAlive)
        val reason = "new-first-frame-timeout(${candidate.target.identity})"
        diagnostics.setLastError(reason)
        scheduleRetry(now, desiredTarget ?: candidate.target, reason, oldAlive = oldAlive)
    }

    /**
     * H5: the pending candidate produced [candidateZeroStallFrames] consecutive n>0 all-zero
     * frames. Treat it as unusable: stop ONLY the candidate, keep the old source producing
     * and roll the target back to the old source. A later route update / re-selection can
     * start a fresh switch (the gate is rebased to the old target).
     */
    private fun rollbackUnusableCandidate(now: Long, candidate: CaptureUnit, reason: String) {
        val old = current
        pendingNew = null
        drainingOld = false
        newFirstFrameAtMs = -1L
        newValidatedAtMs = -1L
        newReadyDeadlineMs = -1L
        newStartAtMs = -1L
        newStartDurationMs = -1L
        stopOldDurationMs = -1L
        newZeroFrames = 0
        newSource = 0
        newRate = 0
        newRoutedType = -1
        newRoutedId = -1
        newIdentity = null
        bufferedNewFrames.clear()
        stopUnit(candidate)
        if (old != null) {
            retryAtMs = null
            retryTarget = null
            retryAttempt = 0
            retryReason = ""
            desiredTarget = old.target
            // H6: rebase the gate so a later route update / re-selection of the unusable
            // target is not ignored as "already applied".
            gate.markApplied(old.target)
            phase = if (currentHasFirstFrame) Phase.LIVE else Phase.AWAITING_FIRST_FRAME
            diagnostics.setLastError("candidate-rollback: $reason")
            diagnostics.setPhase(phaseName(), true)
            diagnostics.setRetry(0)
            onWarning("目标麦克风持续无有效音频，已保留当前输入设备。")
            // M1: explicit revert report (zero-fill candidate rolled back to the live old unit).
            onTargetReverted(candidate.target, old.target, "candidate-zero-stall")
            publish(now, force = true)
        } else {
            scheduleRetry(now, desiredTarget ?: candidate.target, reason, oldAlive = false)
        }
    }

    /**
     * Final teardown. Stops the units and posts [finishShutdown] behind the frames their
     * stop-drain / chunker tail flush posted via [post]; those frames are forwarded to the
     * sink first, then the final snapshot is published. Hosts that need a hard barrier must
     * enqueue a no-op task after [shutdown] returns and wait for it (FIFO executor).
     */
    fun shutdown() {
        if (stopped || shuttingDown) return
        shuttingDown = true
        gate.reset()
        retryAtMs = null
        retryTarget = null
        val pn = pendingNew
        if (pn != null) stopUnit(pn)
        val cur = current
        if (cur != null && cur !== pn) stopUnit(cur)
        post { finishShutdown() }
    }

    private fun finishShutdown() {
        if (stopped) return
        stopped = true
        shuttingDown = false
        pendingNew = null
        current = null
        bufferedNewFrames.clear()
        drainingOld = false
        newZeroFrames = 0
        val now = clock()
        pendingRebuild?.let { pr ->
            // Never recovered before teardown: record the unresolved hole with the lower bound
            // we know (from the original last delivered frame until teardown).
            recordRebuild(
                t = now,
                reason = "${pr.reason} (unresolved)",
                oldDevice = pr.oldDevice,
                newDevice = pr.newDevice,
                stopOldDurationMs = pr.stopDurationMs,
                startNewDurationMs = pr.startDurationMs,
                timeToFirstFrameMs = -1L,
                gapMs = if (pr.oldLastFrameAtMs >= 0) (now - pr.oldLastFrameAtMs).coerceAtLeast(0L) else -1L,
                attemptStartAtMs = pr.startAtMs,
                recoveredAtMs = -1L,
                prevSource = pr.oldSource,
                prevRate = pr.oldRate,
                nextSource = pr.newSource,
                nextRate = pr.newRate,
                routedDeviceType = pr.newRoutedType,
                routedDeviceId = pr.newRoutedId,
            )
        }
        pendingRebuild = null
        firstFrameWatchdogMs = -1L
        newReadyDeadlineMs = -1L
        phase = Phase.STOPPED
        diagnostics.setPhase("STOPPED", false)
        publish(clock(), force = true)
    }

    // ---- diagnostics -------------------------------------------------------------------------

    private fun recordRebuild(
        t: Long,
        reason: String,
        oldDevice: String,
        newDevice: String,
        stopOldDurationMs: Long,
        startNewDurationMs: Long,
        timeToFirstFrameMs: Long,
        gapMs: Long,
        attemptStartAtMs: Long = -1L,
        recoveredAtMs: Long = -1L,
        prevSource: Int = 0,
        prevRate: Int = 0,
        nextSource: Int = 0,
        nextRate: Int = 0,
        // N2: no defaults - every rebuild record must state which unit's routed snapshot it
        // carries, so a future call site cannot silently record -1 (unknown) by omission.
        routedDeviceType: Int,
        routedDeviceId: Int,
    ) {
        diagnostics.addRebuild(
            CaptureRebuildRecord(
                t = t,
                reason = reason,
                prevDevice = oldDevice,
                nextDevice = newDevice,
                prevRoute = if (prevSource > 0 && prevRate > 0) "source=$prevSource,rate=$prevRate" else oldDevice,
                nextRoute = if (nextSource > 0 && nextRate > 0) "source=$nextSource,rate=$nextRate" else newDevice,
                stopOldDurationMs = stopOldDurationMs.coerceAtLeast(0L),
                startNewDurationMs = startNewDurationMs.coerceAtLeast(0L),
                timeToFirstFrameMs = timeToFirstFrameMs,
                gapMs = gapMs,
                attemptStartAtMs = attemptStartAtMs,
                recoveredAtMs = recoveredAtMs,
                prevSource = prevSource,
                prevRate = prevRate,
                nextSource = nextSource,
                nextRate = nextRate,
                // L2a: the routed input of the rebuilt record comes from that unit's own
                // snapshot (captured at start/validation), never from the global diagnostics
                // snapshot which another unit's routing callback or in-thread rebuild can
                // overwrite during make-before-break overlap.
                routedDeviceType = routedDeviceType,
                routedDeviceId = routedDeviceId,
            ),
        )
    }

    private fun publish(now: Long, force: Boolean) {
        if (!force && lastPublishedAtMs >= 0 && now - lastPublishedAtMs < statsIntervalMs) return
        lastPublishedAtMs = now
        diagnostics.setPhase(phaseName(), active = current != null && phase != Phase.STOPPED && phase != Phase.FAILED)
        diagnostics.setRetry(retryAttempt)
        onStats(diagnostics.snapshot())
    }

    companion object {
        const val DEFAULT_FIRST_FRAME_TIMEOUT_MS = 800L
        const val DEFAULT_FALLBACK_AFTER_ATTEMPTS = 3
        const val DEFAULT_MAX_INITIAL_ATTEMPTS = 6
        /** ~12 s of 20 ms frames: the overlap buffer must span a slow old-unit stop. */
        const val DEFAULT_MAX_BUFFERED_NEW_FRAMES = 600
        /** Candidate switch attempts kept live while the old source keeps producing. */
        const val DEFAULT_MAX_CANDIDATE_FAILURES = 3
        /**
         * H5: consecutive n>0 all-zero frames from a pending candidate that mark it as a
         * permanent zero-fill stream (10 x 20 ms = 200 ms). Only the candidate is cancelled;
         * the old source keeps producing throughout.
         */
        const val DEFAULT_CANDIDATE_ZERO_STALL_FRAMES = 10
        /** Bytes per ms of 16 kHz mono PCM16 (16000 samples/s x 2 B). */
        const val PCM_BYTES_PER_MS = 32L
        const val STATS_INTERVAL_MS = 250L
    }
}
