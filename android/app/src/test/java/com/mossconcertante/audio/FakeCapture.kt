package com.mossconcertante.audio


/**
 * JVM fakes for the pure-Kotlin capture engine tests: a manual monotonic clock, a FIFO task
 * queue used as the engine's `post` (stands in for the "moss-capture-ctl" executor), and a
 * fake [CaptureUnitFactory] producing controllable fake AudioRecord units.
 */
class TestCaptureClock(var now: Long = 0L) {
    fun advance(ms: Long) {
        now += ms
    }
}

class TaskQueue {
    private val tasks = ArrayDeque<() -> Unit>()

    val size: Int get() = tasks.size

    fun post(task: () -> Unit) {
        tasks.addLast(task)
    }

    /** Runs queued tasks FIFO until empty (bounded to avoid runaway tests). */
    fun drain(limit: Int = 10_000) {
        var n = 0
        while (tasks.isNotEmpty()) {
            if (n++ > limit) throw AssertionError("task queue did not settle")
            tasks.removeFirst().invoke()
        }
    }
}

class FakeCaptureUnit(
    override val target: CaptureTarget,
    val name: String,
    private val clock: TestCaptureClock,
    private val callbacks: CaptureUnitCallbacks,
    val log: MutableList<String>,
) : CaptureUnit {
    var started = false
    var stopped = false
    var stopCalls = 0
    var emittedFrames = 0
    var stopDurationMs: Long = 0L
    var tailFramesOnStop: Int = 0
    var frameBytes: Int = 640

    /** When set, start() throws IllegalStateException(message). */
    var failStartWith: String? = null

    /** When set, returned by [routedDeviceId] (simulates framework-reported routing). */
    var routedDeviceIdOverride: Int? = null

    /** L2a: routed device TYPE reported by this unit (defaults to its preferred target type). */
    var routedTypeOverride: Int? = null

    /** L2a: full routed snapshot when set (otherwise derived from the overrides/target). */
    var routedDeviceOverride: RoutedDevice? = null

    /** L2b: actual source/rate of this unit's live record (null = unknown). */
    var actualConfigOverride: CaptureRecordConfig? = null

    /** L6: identity snapshot this unit reports to the engine (null = unit cannot report it). */
    var producerIdentityOverride: CaptureProducerIdentity? = null

    /** L6: engine-assigned producer role (candidates start inactive). */
    var producerDiagnosticsActive: Boolean = true
        private set

    /**
     * L6: invoked from start() ONLY while this unit is the active producer, standing in for
     * AudioCapture publishing its record identity to the shared CaptureDiagnosticsRecorder.
     */
    var onProducerStart: ((FakeCaptureUnit) -> Unit)? = null

    /** Invoked synchronously inside stop() (simulates callbacks posted while the old unit drains). */
    var duringStop: (() -> Unit)? = null

    private var tailDelivered = 0
    private val unitIndex: Int = name.removePrefix("u").toIntOrNull() ?: 0

    override fun start() {
        log += "start:$name@${clock.now}"
        val failure = failStartWith
        if (failure != null) throw IllegalStateException(failure)
        started = true
        if (producerDiagnosticsActive) onProducerStart?.invoke(this)
    }

    override fun stop() {
        if (stopped) {
            log += "stop-again:$name@${clock.now}"
            stopCalls++
            return
        }
        stopped = true
        stopCalls++
        log += "stop:$name@${clock.now}"
        clock.advance(stopDurationMs)
        // Simulates AudioCapture's stop path: drain + chunker.flush() posting the short tail
        // frame through the unit callbacks while stop() is still running.
        while (tailDelivered < tailFramesOnStop) {
            tailDelivered++
            val pcm = ByteArray(frameBytes) { (0x40 + unitIndex * 8 + tailDelivered).toByte() }
            log += "tail:$name#$tailDelivered@${clock.now}"
            callbacks.onFrame(this, pcm, clock.now)
        }
        duringStop?.invoke()
    }

    /**
     * Simulated OS routing: preferred targets report the target id by default; null (unknown)
     * for system-default targets. Tests override [routedDeviceIdOverride] to simulate a HAL that
     * silently routes a candidate somewhere else.
     */
    override fun routedDeviceId(): Int? =
        routedDeviceIdOverride ?: target.preferredDeviceId.takeIf { it != 0 }

    override fun routedDevice(): RoutedDevice? =
        routedDeviceOverride ?: routedDeviceId()?.let {
            RoutedDevice(routedTypeOverride ?: target.preferredDeviceType, it)
        }

    override fun actualConfig(): CaptureRecordConfig? = actualConfigOverride

    override fun setProducerActive(active: Boolean) {
        producerDiagnosticsActive = active
    }

    override fun diagnosticsIdentity(): CaptureProducerIdentity? = producerIdentityOverride

    /**
     * L2b: simulates AudioCapture's in-thread AudioRecord rebuild (read error / stall fallback)
     * which changes the ACTUAL source/rate without the engine starting a new unit.
     */
    fun simulateInThreadConfigChange(source: Int, rate: Int) {
        actualConfigOverride = CaptureRecordConfig(rate, source)
        callbacks.onConfigChanged(this, source, rate)
    }

    /** Emits one 640-byte frame from the read thread at the current fake clock time. */
    fun emitFrame(payload: Int = 0x11, bytes: Int = frameBytes): Long {
        check(!stopped) { "unit $name already stopped" }
        emittedFrames++
        val pcm = ByteArray(bytes) { payload.toByte() }
        log += "frame:$name#$emittedFrames@${clock.now}"
        callbacks.onFrame(this, pcm, clock.now)
        return clock.now
    }

    /** Simulates the read-error retry budget being exhausted (onUnrecoverable). */
    fun fail(message: String) {
        log += "fail:$name:$message@${clock.now}"
        callbacks.onFailed(this, message)
    }
}

class FakeCaptureFactory(
    private val clock: TestCaptureClock,
    val log: MutableList<String>,
) : CaptureUnitFactory {
    val units = ArrayList<FakeCaptureUnit>()
    val createdTargets = ArrayList<CaptureTarget>()

    /** Configures a freshly created unit before the engine calls start() on it. */
    var configure: (FakeCaptureUnit) -> Unit = {}

    override fun create(target: CaptureTarget, callbacks: CaptureUnitCallbacks): CaptureUnit {
        val unit = FakeCaptureUnit(target, "u${units.size}", clock, callbacks, log)
        units += unit
        createdTargets += target
        configure(unit)
        return unit
    }

    fun unit(index: Int): FakeCaptureUnit = units[index]

    fun last(): FakeCaptureUnit = units.last()
}

/** Test harness bundling engine + fakes. */
class CaptureHarness(
    firstFrameTimeoutMs: Long = 800L,
    debounceMs: Long = 300L,
    maxRebuildsPerWindow: Int = 3,
    rebuildWindowMs: Long = 10_000L,
    retryBaseMs: Long = 150L,
    retryMaxMs: Long = 2_000L,
    fallbackAfterAttempts: Int = 3,
    maxInitialAttempts: Int = 6,
    maxBufferedNewFrames: Int = CaptureEngine.DEFAULT_MAX_BUFFERED_NEW_FRAMES,
    statsIntervalMs: Long = 250L,
) {
    val clock = TestCaptureClock()
    val tasks = TaskQueue()
    val log = ArrayList<String>()
    val sink = ArrayList<ByteArray>()
    val sinkLog = ArrayList<String>()
    val factory = FakeCaptureFactory(clock, log)
    val diagnostics = CaptureDiagnosticsRecorder()
    val stats = ArrayList<CaptureDiagnostics>()
    val warnings = ArrayList<String>()
    val initialFailures = ArrayList<String>()
    val reverts = ArrayList<Triple<CaptureTarget, CaptureTarget, String>>()
    /** M1: optional immediate reaction to a revert (tests emulate CallSession's re-issue here). */
    var onRevert: (CaptureTarget, CaptureTarget, String) -> Unit = { _, _, _ -> }
    var switched = 0

    val engine = CaptureEngine(
        factory = factory,
        clock = { clock.now },
        post = { task -> tasks.post(task) },
        sink = { pcm ->
            sink += pcm
            sinkLog += "sink:${pcm[0].toInt() and 0xFF}@${clock.now}"
            true
        },
        diagnostics = diagnostics,
        firstFrameTimeoutMs = firstFrameTimeoutMs,
        debounceMs = debounceMs,
        maxRebuildsPerWindow = maxRebuildsPerWindow,
        rebuildWindowMs = rebuildWindowMs,
        retryBackoff = RetryBackoff(retryBaseMs, retryMaxMs),
        fallbackAfterAttempts = fallbackAfterAttempts,
        maxInitialAttempts = maxInitialAttempts,
        maxBufferedNewFrames = maxBufferedNewFrames,
        statsIntervalMs = statsIntervalMs,
        onStats = { stats += it },
        onWarning = { warnings += it },
        onInitialFailure = { initialFailures += it },
        onSwitched = { switched++ },
        onTargetReverted = { requested, actual, reason ->
            reverts += Triple(requested, actual, reason)
            onRevert(requested, actual, reason)
        },
    )

    fun drain() = tasks.drain()

    /** Advance to the engine's next deadline (if any), fire onTick, drain posted tasks. */
    fun tick(): Long {
        val deadline = engine.nextDeadlineMs() ?: throw AssertionError("engine has no pending deadline")
        if (deadline < clock.now) {
            throw AssertionError("deadline $deadline must not be in the past (now=${clock.now})")
        }
        clock.now = deadline
        engine.onTick()
        drain()
        return deadline
    }

    /** Advance to an arbitrary time, firing ticks for every deadline crossed on the way. */
    fun advanceTo(targetMs: Long) {
        var guard = 0
        while (guard++ < 10_000) {
            val deadline = engine.nextDeadlineMs() ?: break
            if (deadline > targetMs) break
            tick()
        }
        if (clock.now < targetMs) clock.now = targetMs
        drain()
    }

    fun startInitial(target: CaptureTarget, reason: String = "initial-route"): FakeCaptureUnit {
        engine.onTarget(target, reason, immediate = true)
        drain()
        return factory.last()
    }

    fun emit(unit: FakeCaptureUnit, payload: Int = 0x11): Long {
        val at = unit.emitFrame(payload)
        drain()
        return at
    }

    fun snapshot(): CaptureDiagnostics = diagnostics.snapshot()
}
