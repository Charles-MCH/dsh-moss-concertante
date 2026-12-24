package com.mossconcertante.audio

/**
 * Pure-Kotlin policies for the Android capture pipeline (no android.* imports, JVM-tested).
 * The Android glue (AudioCapture / AndroidCaptureUnit / CallSession / MicRouteManager) maps
 * framework callbacks onto these decisions.
 */

/** AudioRecord.read() negative error codes that need different recovery. */
enum class ReadErrorKind(val code: Int) {
    /** -6 ERROR_DEAD_OBJECT: the AudioRecord object died (route switch / device removal). */
    DEAD_OBJECT(-6),

    /** -3 ERROR_INVALID_OPERATION: record not properly initialized / no longer recording. */
    INVALID_OPERATION(-3),

    /** -2 ERROR_BAD_VALUE: the requested parameters are not valid for this record. */
    BAD_VALUE(-2),

    /** Any other negative value (including -1 ERROR from a Java exception path). */
    OTHER(-1),
}

/** What the read loop should do after a failed AudioRecord.read(). */
sealed class ReadFailureDecision {
    /** Transient generic error: keep the same AudioRecord, sleep [delayMs], read again. */
    data class RetrySameRecord(val delayMs: Long) : ReadFailureDecision()

    /** Rebuild the AudioRecord after sleeping [delayMs]; [advanceParams] = try different parameters. */
    data class RebuildRecord(
        val delayMs: Long,
        val advanceParams: Boolean,
        val reason: String,
    ) : ReadFailureDecision()

    /** Retry budget exhausted: stop this unit; the capture engine rebuilds / falls back. */
    data class GiveUp(val reason: String) : ReadFailureDecision()
}

/**
 * Classifies read errors and bounds retries with exponential backoff.
 *
 *  - -6 / -3 (dead object / invalid operation): rebuild the AudioRecord ("路由切换/对象失效")
 *    immediately (no sleep): the old object is already dead, sleeping only lengthens the hole.
 *  - -2 (bad value): rebuild immediately with the NEXT parameter candidate (different source/rate).
 *  - other negative: retry the same record after a short backoff (<= [MAX_SAME_RECORD_RETRY_MS]);
 *    after [otherErrorRebuildAfter] consecutive failures rebuild immediately instead.
 *  - give up only after more than [maxConsecutiveErrors] consecutive failures so the capture
 *    engine can switch to a fresh unit / fall back to the system-default input.
 *  - n == 0 is not an error: sleep [zeroSleepMs] and count; persistent zero reads
 *    ([zerosBeforeStallRebuild]) are treated as a stalled record -> rebuild (bounded).
 */
class ReadErrorPolicy(
    private val maxConsecutiveErrors: Int = MAX_CONSECUTIVE_ERRORS,
    val zeroSleepMs: Long = ZERO_SLEEP_MS,
    private val zerosBeforeStallRebuild: Int = ZEROS_BEFORE_STALL_REBUILD,
    private val baseBackoffMs: Long = BASE_BACKOFF_MS,
    private val maxBackoffMs: Long = MAX_BACKOFF_MS,
    private val otherErrorRebuildAfter: Int = OTHER_ERROR_REBUILD_AFTER,
    private val maxZeroStallRebuilds: Int = MAX_ZERO_STALL_REBUILDS,
) {
    var consecutiveErrors: Int = 0
        private set
    var consecutiveZeros: Int = 0
        private set
    var zeroStallRebuilds: Int = 0
        private set

    fun onSuccess() {
        consecutiveErrors = 0
        consecutiveZeros = 0
        zeroStallRebuilds = 0
    }

    fun onReadError(errorCode: Int, hasNextParams: Boolean): ReadFailureDecision {
        consecutiveErrors += 1
        if (consecutiveErrors > maxConsecutiveErrors) {
            return ReadFailureDecision.GiveUp("read-error $errorCode x$consecutiveErrors")
        }
        val delay = backoffMs(consecutiveErrors)
        return when (ReadErrorPolicy.classify(errorCode)) {
            ReadErrorKind.DEAD_OBJECT, ReadErrorKind.INVALID_OPERATION ->
                ReadFailureDecision.RebuildRecord(0L, advanceParams = false, reason = "read-error $errorCode")
            ReadErrorKind.BAD_VALUE ->
                ReadFailureDecision.RebuildRecord(
                    0L,
                    advanceParams = hasNextParams,
                    reason = if (hasNextParams) "read-error -2 (next params)" else "read-error -2",
                )
            ReadErrorKind.OTHER ->
                if (consecutiveErrors >= otherErrorRebuildAfter) {
                    ReadFailureDecision.RebuildRecord(0L, advanceParams = false, reason = "read-error $errorCode")
                } else {
                    ReadFailureDecision.RetrySameRecord(minOf(delay, MAX_SAME_RECORD_RETRY_MS))
                }
        }
    }

    /** n == 0: count it. Returns true when zero reads persisted long enough to rebuild. */
    fun onZeroRead(): Boolean {
        consecutiveZeros += 1
        return consecutiveZeros >= zerosBeforeStallRebuild
    }

    /** True when zero-read stall rebuilds have been exhausted (caller should give up the unit). */
    fun zeroStallBudgetExhausted(): Boolean = zeroStallRebuilds >= maxZeroStallRebuilds

    fun onZeroStallRebuild() {
        zeroStallRebuilds += 1
        consecutiveZeros = 0
    }

    /** After a fresh AudioRecord replaced the old one: reset per-record counters. */
    fun onRecordRebuilt() {
        consecutiveErrors = 0
        consecutiveZeros = 0
    }

    fun backoffMs(attempt: Int): Long {
        val shift = (attempt - 1).coerceIn(0, 16)
        val grown = baseBackoffMs shl shift
        return minOf(maxBackoffMs, maxOf(baseBackoffMs, grown))
    }

    companion object {
        const val MAX_CONSECUTIVE_ERRORS = 8
        const val ZERO_SLEEP_MS = 5L
        /** 20 zero reads x 5 ms = 100 ms of no data before the record is considered stalled. */
        const val ZEROS_BEFORE_STALL_REBUILD = 20
        const val BASE_BACKOFF_MS = 20L
        const val MAX_BACKOFF_MS = 80L
        const val OTHER_ERROR_REBUILD_AFTER = 2
        /** Never sleep longer than this while retrying the same record (VAD endpoint ~0.5 s). */
        const val MAX_SAME_RECORD_RETRY_MS = 40L
        const val MAX_ZERO_STALL_REBUILDS = 3

        fun classify(errorCode: Int): ReadErrorKind = when (errorCode) {
            ReadErrorKind.DEAD_OBJECT.code -> ReadErrorKind.DEAD_OBJECT
            ReadErrorKind.INVALID_OPERATION.code -> ReadErrorKind.INVALID_OPERATION
            ReadErrorKind.BAD_VALUE.code -> ReadErrorKind.BAD_VALUE
            else -> ReadErrorKind.OTHER
        }
    }
}

/**
 * AudioRecord buffer sizing: ~300 ms of PCM16 mono at the capture rate (250-400 ms target),
 * never smaller than twice getMinBufferSize() nor 4096 B. At 16 kHz this is 9600 B
 * (= 300 ms = 15 read cycles of 20 ms instead of the old 4096 B = 128 ms = 6 cycles).
 */
object CaptureBufferPolicy {
    const val TARGET_BUFFER_MS = 300
    const val MIN_BUFFER_BYTES = 4096

    fun bufferBytes(
        minBufferBytes: Int,
        sampleRateHz: Int,
        targetBufferMs: Int = TARGET_BUFFER_MS,
    ): Int {
        val min = if (minBufferBytes > 0) minBufferBytes.coerceAtMost(1 shl 28) else 0
        val targetBytes = if (sampleRateHz > 0 && targetBufferMs > 0) {
            val bytes = (sampleRateHz.toLong() * 2L * targetBufferMs) / 1000L
            bytes.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        } else {
            0
        }
        return maxOf(min * 2, targetBytes, MIN_BUFFER_BYTES)
    }

    fun bufferDurationMs(bufferBytes: Int, sampleRateHz: Int): Int =
        if (sampleRateHz <= 0 || bufferBytes <= 0) 0
        else ((bufferBytes.toLong() * 1000L) / (sampleRateHz.toLong() * 2L)).toInt()
}

/**
 * Identity of "what the AudioRecord should capture": preferred input device (session scoped
 * AudioDeviceInfo identity, 0 = system default) plus source preference (VOICE_COMMUNICATION
 * first for SCO). Only a change of this target justifies rebuilding capture; labels, forced
 * flags, bluetoothRoute/bluetoothPending or restart counters alone never do.
 */
data class CaptureTarget(
    val preferredDeviceId: Int = 0,
    val preferredDeviceType: Int = 0,
    val preferredDeviceAddress: String = "",
    val preferredDeviceProductName: String = "",
    val preferCommunicationSource: Boolean = false,
    /**
     * True when this route can pick up this phone's own loudspeaker playback and therefore
     * requires verified echo cancellation (built-in / system-default / bare-USB input).
     * Headset routes keep VOICE_RECOGNITION without requiring the explicit AEC to verify.
     */
    val aecRequired: Boolean = false,
    /**
     * True once the Bluetooth SCO route is actually READY (not merely pending). This is part
     * of the capture target identity so a pending→ready transition still rebuilds capture
     * when [preferredDeviceId] is 0 (SCO CONNECTED broadcast arrived before the SCO input
     * was enumerated, so preferred stays null).
     */
    val scoReady: Boolean = false,
) {
    val hasPreferredDevice: Boolean get() = preferredDeviceId != 0

    /**
     * N1: enable the SCO bandwidth probe in [AudioCapture] for a REALLY READY Bluetooth SCO
     * route. M3 normalized [preferCommunicationSource] to false for every AEC-required route
     * (all Bluetooth routes are AEC-required), so the raw flag alone can no longer enable the
     * probe on a real SCO call. [scoReady] is true only for a ready Bluetooth route; built-in /
     * wired AEC routes stay false and pay no extra per-frame `getRoutedDevice()` call. The
     * probe itself still requires the live record to be 16 kHz and actually routed to a
     * Bluetooth SCO input. Not part of the data-class identity: it is derived from fields that
     * already are, so M3 pending/fallback equality is unchanged.
     */
    val scoBandwidthProbeEnabled: Boolean get() = preferCommunicationSource || scoReady

    /** Stable human/machine readable identity used for change detection and diagnostics. */
    val identity: String
        get() = buildString {
            if (hasPreferredDevice) {
                append("dev:").append(preferredDeviceId).append('/').append(preferredDeviceType)
                if (preferredDeviceAddress.isNotEmpty()) append('/').append(preferredDeviceAddress)
                if (preferredDeviceProductName.isNotEmpty()) append('/').append(preferredDeviceProductName)
            } else {
                append("system-default")
            }
            // Only the EFFECTIVE preference is part of the identity: an AEC-required route
            // already plans VOICE_COMMUNICATION first (M3), so preferCommunicationSource alone
            // must not produce a different target identity there.
            append("|commSource=").append(CaptureConfigPlanner.effectivePreferCommunicationSource(preferCommunicationSource, aecRequired))
            if (aecRequired) append("|aecReq=true")
            if (scoReady) append("|sco=ready")
        }

    companion object {
        val SYSTEM_DEFAULT = CaptureTarget()
    }
}

/**
 * Single source of truth mapping a routing decision ([MicRouteUpdate]) onto the pure
 * [CaptureTarget] handed to [CaptureEngine] by CallSession.
 *
 *  - M3: [CaptureTarget.preferCommunicationSource] is normalized to its EFFECTIVE value
 *    (`route.preferCommunicationSource && !route.aecRequired`). A Bluetooth-pending target and
 *    the built-in fallback both require AEC and therefore have the same candidate plan; a raw
 *    flag flip between them must not rebuild capture. Only the SCO-ready transition (and the
 *    preferred device itself) remain real changes.
 *  - L4: [MicRouteUpdate.scoReady] is carried through explicitly. It is part of the target
 *    identity so pending→ready rebuilds even while preferredDevice is still null.
 *  - L3: preferredDevice is a pure [RouteDeviceRef]; platform getters were already sanitized
 *    into strings by AndroidMicDevices.refOf, so no platform call can throw here.
 */
fun captureTargetOfRoute(route: MicRouteUpdate?): CaptureTarget {
    val aecRequired = route?.aecRequired ?: false
    val communication = CaptureConfigPlanner.effectivePreferCommunicationSource(
        preferCommunicationSource = route?.preferCommunicationSource ?: false,
        aecRequired = aecRequired,
    )
    val scoReady = route?.scoReady ?: false
    val device = route?.preferredDevice
        ?: return CaptureTarget(
            preferCommunicationSource = communication,
            aecRequired = aecRequired,
            scoReady = scoReady,
        )
    return CaptureTarget(
        preferredDeviceId = device.id,
        preferredDeviceType = device.type,
        preferredDeviceAddress = device.address,
        preferredDeviceProductName = device.productName,
        preferCommunicationSource = communication,
        aecRequired = aecRequired,
        scoReady = scoReady,
    )
}

sealed class CaptureGateDecision {
    data class Apply(val target: CaptureTarget, val reason: String) : CaptureGateDecision()
    data class Wait(val untilMs: Long, val target: CaptureTarget, val reason: String) : CaptureGateDecision()
    data object None : CaptureGateDecision()
}

/**
 * Rebuild gate: only a changed [CaptureTarget] can request a rebuild. Updates are coalesced
 * into a [debounceMs] window (the latest target wins; stale intermediates are dropped) and
 * at most [maxRebuilds] rebuilds are committed per sliding [windowMs]. When the budget is
 * exhausted the pending target waits for the oldest commit to leave the window.
 */
class CaptureRebuildGate(
    private val debounceMs: Long = DEFAULT_DEBOUNCE_MS,
    private val maxRebuilds: Int = DEFAULT_MAX_REBUILDS,
    private val windowMs: Long = DEFAULT_WINDOW_MS,
) {
    private var applied: CaptureTarget? = null
    private val commitTimesMs = ArrayDeque<Long>()
    private var pending: CaptureTarget? = null
    private var pendingReason: String = ""
    private var pendingSinceMs: Long = 0L
    private var wakeAtMs: Long? = null

    val appliedTarget: CaptureTarget? get() = applied
    val pendingTarget: CaptureTarget? get() = pending

    /**
     * Rebases the gate's notion of the currently applied target when the engine changes the
     * effective target without a gate decision (fallback to the system default, or rolling a
     * failed candidate switch back to the surviving old input). Without this the gate keeps
     * treating the aborted target as applied and silently ignores every later route update
     * for the restored/re-selected preferred device.
     */
    fun markApplied(target: CaptureTarget) {
        applied = target
        if (pending == target) {
            pending = null
            pendingReason = ""
            wakeAtMs = null
        }
    }

    fun nextDeadlineMs(): Long? = wakeAtMs

    fun onTarget(
        nowMs: Long,
        target: CaptureTarget,
        reason: String,
        immediate: Boolean = false,
    ): CaptureGateDecision {
        if (pending != null && target == applied) {
            pending = null
            pendingReason = ""
            wakeAtMs = null
            return CaptureGateDecision.None
        }
        if (pending == null && target == applied) return CaptureGateDecision.None
        if (pending == null) {
            pending = target
            pendingReason = reason
            pendingSinceMs = nowMs
        } else {
            // A newer intermediate target replaces the pending one inside the same window.
            pending = target
            if (reason.isNotEmpty()) pendingReason = reason
        }
        val due = pendingSinceMs + debounceMs
        if (immediate || nowMs >= due) {
            wakeAtMs = null
            return tryApply(nowMs)
        }
        wakeAtMs = due
        return CaptureGateDecision.Wait(due, target, pendingReason)
    }

    fun onTick(nowMs: Long): CaptureGateDecision {
        val p = pending ?: run {
            wakeAtMs = null
            return CaptureGateDecision.None
        }
        val due = pendingSinceMs + debounceMs
        if (nowMs < due) {
            wakeAtMs = due
            return CaptureGateDecision.Wait(due, p, pendingReason)
        }
        wakeAtMs = null
        return tryApply(nowMs)
    }

    private fun tryApply(nowMs: Long): CaptureGateDecision {
        val p = pending ?: return CaptureGateDecision.None
        while (commitTimesMs.isNotEmpty() && nowMs - commitTimesMs.first() >= windowMs) {
            commitTimesMs.removeFirst()
        }
        if (commitTimesMs.size >= maxRebuilds) {
            val until = commitTimesMs.first() + windowMs
            wakeAtMs = until
            return CaptureGateDecision.Wait(until, p, pendingReason)
        }
        commitTimesMs.addLast(nowMs)
        applied = p
        pending = null
        wakeAtMs = null
        val reason = pendingReason
        pendingReason = ""
        return CaptureGateDecision.Apply(p, reason)
    }

    fun reset() {
        applied = null
        commitTimesMs.clear()
        pending = null
        pendingReason = ""
        pendingSinceMs = 0L
        wakeAtMs = null
    }

    companion object {
        const val DEFAULT_DEBOUNCE_MS = 300L
        const val DEFAULT_MAX_REBUILDS = 3
        const val DEFAULT_WINDOW_MS = 10_000L
    }
}

/**
 * SCO/Bluetooth route readiness predicate (pure).
 *
 * `AudioManager.setCommunicationDevice()` returning true only means the request was accepted;
 * it is deliberately NOT an input here. The route is ready only when a live-link ground truth
 * signal for the target is present:
 *  - the ACTION_SCO_AUDIO_STATE_UPDATED broadcast reported CONNECTED for this route, or
 *  - the live AudioRecord reports a routed device matching the target.
 *
 * The SCO input merely appearing in the input inventory is a CANDIDATE / pre-warm signal, not
 * readiness. The inventory can list the SCO input while legacy SCO is still connecting (an
 * initial DISCONNECTED broadcast arrives first on API < 31) and can keep listing it for a dead
 * link after a drop. Treating inventory presence as ready made attach announce "Bluetooth
 * ready" before the link existed; the initial DISCONNECTED broadcast was then misread as a
 * dropped READY link, deactivating SCO and starting the call on the built-in earpiece.
 */
object ScoReadiness {
    fun isReady(
        targetKey: String,
        scoConnectedBroadcast: Boolean,
        routedMatchesTarget: Boolean,
    ): Boolean {
        if (targetKey.isEmpty()) return false
        return scoConnectedBroadcast || routedMatchesTarget
    }
}

/** Exponential retry delay: initial, 2x, 4x ... capped at [maxDelayMs]. */
class RetryBackoff(
    private val initialDelayMs: Long = DEFAULT_INITIAL_MS,
    private val maxDelayMs: Long = DEFAULT_MAX_MS,
) {
    fun delayForAttempt(attempt: Int): Long {
        var delay = initialDelayMs.coerceAtLeast(1L)
        repeat(attempt.coerceAtLeast(0).coerceAtMost(16)) {
            delay = if (delay >= maxDelayMs) maxDelayMs else minOf(maxDelayMs, delay * 2)
        }
        return delay.coerceAtMost(maxDelayMs)
    }

    companion object {
        const val DEFAULT_INITIAL_MS = 150L
        const val DEFAULT_MAX_MS = 2000L
    }
}
