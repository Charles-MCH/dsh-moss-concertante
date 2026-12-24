package com.mossconcertante.audio

import java.io.ByteArrayOutputStream
import java.util.concurrent.CopyOnWriteArrayList

/** Thread-safe virtual clock advanced only by the playback thread's injected sleeper (or tests). */
class VirtualClock(initial: Long = 0L) {
    private var now: Long = initial

    @Synchronized
    fun nowMs(): Long = now

    @Synchronized
    fun advance(ms: Long) {
        if (ms > 0) now += ms
    }
}

/**
 * Fake PCM sink reproducing Android S (API 31) streaming AudioTrack start-threshold semantics:
 *
 *  - The playback head only advances while the sink is PLAYING AND the buffered level has
 *    reached the start threshold ("water level >= startThreshold").
 *  - play() on an empty buffer does NOT start rendering. Writing fewer frames than the
 *    threshold after play() leaves head at 0 forever (the R1 root cause).
 *  - Once playback has drained (head == frames written), the next write must reach the
 *    start threshold AGAIN before the head resumes (the R1/R2 trap).
 *  - setStartThresholdInFrames changes the threshold on API 31+; it is rejected on older SDKs
 *    or when [thresholdSupported] is false (simulating a platform failure).
 *  - getStartThresholdInFrames() reports the threshold that will actually be used on API 31+
 *    (the rejected default stays at [capacityFrames]); on API < 31 it reports [chunkFrames].
 *  - [capacityFrames] defaults to requestedBytes / 2 but can be overridden by the factory to
 *    emulate a device rounding the buffer capacity up (e.g. 10374 frames for a 1920-frame chunk).
 *  - Time advances through [VirtualClock]; the head advances by elapsedMs * rate / 1000
 *    frames on each poll/operation, capped at framesWritten.
 */
class FakePcmSink(
    val id: Int,
    private val clock: VirtualClock,
    override val rate: Int,
    private val chunkFrames: Int,
    private val minBufferBytes: Int,
    private val requestedBytes: Int,
    private val sdkInt: Int,
    private val thresholdSupported: Boolean,
    defaultThresholdFrames: Int,
    private val factory: FakeAudioTrackFactory,
    val capacityFrames: Int = requestedBytes / 2,
    val usage: Int = 0,
    private val trackGainPermille: Int = 1000,
    initialPcmGainPermille: Int = 1000,
    /**
     * Optional real-output device reported through [PlaybackOutputSource] so PlaybackEngine's
     * usage-vs-output consistency check can be exercised on the JVM. null = no routed device.
     */
    @Volatile var outputDevice: RouteDeviceRef? = null,
    /** When true, write() really multiplies PCM by the current gain (end-to-end M-1 tests). */
    private val applyGainToWritten: Boolean = false,
) : PcmSink, PlaybackOutputSource {
    private val lock = Any()

    var startThresholdFrames: Int = defaultThresholdFrames.coerceAtLeast(1)
        private set
    private var framesWrittenTotal: Long = 0L
    private var headFrames: Long = 0L
    private var playStateInternal: Int = PcmSink.PLAYSTATE_STOPPED
    private var started: Boolean = false
    private var lastAdvanceAt: Long = 0L
    private var underrunCountInternal: Int = 0
    private var released: Boolean = false

    var playCalls: Int = 0
        private set
    var pauseCalls: Int = 0
        private set

    /** Current single-layer PCM gain (permille) applied by write() when [applyGainToWritten]. */
    @Volatile
    var pcmGainPermille: Int = initialPcmGainPermille
        private set

    /** Ordered list of gain values (permille) installed through [setPcmGain]. */
    val gainChanges = CopyOnWriteArrayList<Int>()
    private var gainScratch = ByteArray(0)

    /** Per-sink ordered events: "write:bytes@t", "play@t", "pause@t", "release@t", "setThreshold:n". */
    val events = CopyOnWriteArrayList<String>()

    data class WriteRecord(
        val offset: Int,
        val bytes: Int,
        val atMs: Long,
        val framesWrittenAfter: Long,
        val headAtWrite: Long,
        val gainPermille: Int = -1,
    )

    val writeLog = CopyOnWriteArrayList<WriteRecord>()

    /** Raw PCM copied by write() (used only to verify byte ordering/prefixes in tests). */
    private val pcmOut = ByteArrayOutputStream()

    val isReleased: Boolean get() = synchronized(lock) { released }
    val currentHead: Long get() = synchronized(lock) { advanceLocked(); headFrames }
    val framesWritten: Long get() = synchronized(lock) { advanceLocked(); framesWrittenTotal }
    val bufferFrames: Long get() = synchronized(lock) { advanceLocked(); framesWrittenTotal - headFrames }
    val underrunCountValue: Int get() = synchronized(lock) { advanceLocked(); underrunCountInternal }
    val startedRendering: Boolean get() = synchronized(lock) { started }
    val writtenBytes: ByteArray get() = synchronized(lock) { pcmOut.toByteArray() }

    private fun advanceLocked() {
        if (released) return
        val now = clock.nowMs()
        if (playStateInternal == PcmSink.PLAYSTATE_PLAYING && started) {
            val dt = now - lastAdvanceAt
            if (dt > 0) {
                val advance = dt * rate / 1000L
                if (advance > 0) {
                    headFrames = minOf(framesWrittenTotal, headFrames + advance)
                    lastAdvanceAt = now
                    if (headFrames >= framesWrittenTotal) {
                        // Drained: rendering stops and the next write must re-reach the threshold.
                        started = false
                        underrunCountInternal++
                        events.add("underrun@$now")
                        factory.globalEvents.add("underrun:$id:$rate@$now")
                    }
                }
            }
        } else {
            lastAdvanceAt = now
        }
    }

    private fun maybeStartLocked() {
        if (released) return
        if (playStateInternal == PcmSink.PLAYSTATE_PLAYING && !started &&
            headFrames < framesWrittenTotal && (framesWrittenTotal - headFrames) >= startThresholdFrames
        ) {
            started = true
            lastAdvanceAt = clock.nowMs()
            events.add("render-start@$lastAdvanceAt")
            factory.globalEvents.add("render-start:$id:$rate@$lastAdvanceAt")
        }
    }

    override val info: PcmSinkInfo
        get() = synchronized(lock) {
            advanceLocked()
            PcmSinkInfo(
                sdkInt = sdkInt,
                rate = rate,
                chunkFrames = chunkFrames,
                minBufferBytes = minBufferBytes,
                requestedBytes = requestedBytes,
                bufferSizeInFrames = capacityFrames,
                bufferCapacityInFrames = capacityFrames,
                // Raw platform-style query: on API 31+ a successful query reports the actual
                // threshold; a rejected/unavailable query reports -1 (matches the real device:
                // "threshold=-1, capacity=10374, thresholdApplied=false").
                startThresholdInFrames = if (sdkInt >= PcmSink.API_S_START_THRESHOLD && thresholdSupported) startThresholdFrames else -1,
                thresholdApplied = false,
                state = if (released) PcmSink.STATE_UNINITIALIZED else PcmSink.STATE_INITIALIZED,
                playState = playStateInternal,
                routedDevice = "fake-speaker",
                playbackUsage = usage,
                playbackContentType = CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE,
                trackGainPermille = trackGainPermille,
                pcmGainPermille = pcmGainPermille,
            )
        }

    override val playState: Int
        get() = synchronized(lock) {
            advanceLocked()
            playStateInternal
        }

    override val playbackHeadPosition: Int
        get() = synchronized(lock) {
            advanceLocked()
            headFrames.toInt()
        }

    override val underrunCount: Int
        get() = synchronized(lock) {
            advanceLocked()
            underrunCountInternal
        }

    override fun setStartThresholdInFrames(frames: Int): Boolean {
        synchronized(lock) {
            if (released || sdkInt < PcmSink.API_S_START_THRESHOLD || !thresholdSupported) {
                events.add("setThreshold-rejected:$frames")
                factory.globalEvents.add("setThreshold-rejected:$id:$rate:$frames")
                return false
            }
            startThresholdFrames = frames.coerceAtLeast(1)
            val now = clock.nowMs()
            events.add("setThreshold:$startThresholdFrames@$now")
            factory.globalEvents.add("setThreshold:$id:$rate:$startThresholdFrames@$now")
            maybeStartLocked()
            return true
        }
    }

    override fun getStartThresholdInFrames(): Int {
        synchronized(lock) {
            if (sdkInt >= PcmSink.API_S_START_THRESHOLD) {
                // API 31+: actual threshold when the platform answers; when the override was
                // rejected and the query is unavailable, estimate the platform default, which
                // is the buffer capacity in frames.
                return if (thresholdSupported) startThresholdFrames else capacityFrames.coerceAtLeast(1)
            }
            // No threshold API before 31: the engine still primes one whole chunk.
            return chunkFrames.coerceAtLeast(1)
        }
    }

    override fun play() {
        synchronized(lock) {
            advanceLocked()
            if (released) throw IllegalStateException("FakePcmSink#$id already released")
            if (factory.throwOnPlay) {
                events.add("play-failed@${clock.nowMs()}")
                factory.globalEvents.add("play-failed:$id:$rate@${clock.nowMs()}")
                throw IllegalStateException("fake play failure")
            }
            playCalls++
            val now = clock.nowMs()
            playStateInternal = PcmSink.PLAYSTATE_PLAYING
            lastAdvanceAt = now
            events.add("play@$now")
            factory.globalEvents.add("play:$id:$rate@$now")
            if (headFrames >= framesWrittenTotal) {
                // Nothing buffered (or already drained): wait for the threshold to be reached.
                started = false
            } else if (!started) {
                maybeStartLocked()
            }
        }
    }

    override fun pause() {
        synchronized(lock) {
            advanceLocked()
            if (released) return
            if (playStateInternal == PcmSink.PLAYSTATE_PLAYING) {
                playStateInternal = PcmSink.PLAYSTATE_PAUSED
                pauseCalls++
                val now = clock.nowMs()
                events.add("pause@$now")
                factory.globalEvents.add("pause:$id:$rate@$now")
            }
        }
    }

    override fun setPcmGain(gain: Float) {
        synchronized(lock) {
            val p = Math.round(gain.coerceIn(0f, 1f) * 1000f).coerceIn(0, 1000)
            if (p != pcmGainPermille) {
                pcmGainPermille = p
                gainChanges.add(p)
            }
        }
    }

    override fun routedOutput(): RouteDeviceRef? = outputDevice

    override fun flush() {
        synchronized(lock) {
            advanceLocked()
            if (released) return
            val now = clock.nowMs()
            headFrames = 0L
            framesWrittenTotal = 0L
            started = false
            playStateInternal = PcmSink.PLAYSTATE_STOPPED
            events.add("flush@$now")
            factory.globalEvents.add("flush:$id@$now")
        }
    }

    override fun write(pcm: ByteArray, offset: Int, size: Int): Int {
        synchronized(lock) {
            advanceLocked()
            val now = clock.nowMs()
            if (released) return PcmSink.ERROR_INVALID_OPERATION
            if (size <= 0) return 0
            val failAfter = factory.failWriteAfterFrames
            val failWith = factory.failWriteWith
            if (failWith != null && (failAfter == null || framesWrittenTotal >= failAfter)) {
                events.add("write-fail:$failWith@$now")
                factory.globalEvents.add("write-fail:$id:$rate:$failWith@$now")
                return failWith
            }
            val zeroAfter = factory.zeroWriteAfterFrames
            if (zeroAfter != null && framesWrittenTotal >= zeroAfter) {
                writeLog.add(WriteRecord(offset, 0, now, framesWrittenTotal, headFrames))
                return 0
            }
            var requested = size
            factory.maxWriteBytesPerCall?.let { requested = minOf(requested, it) }
            val freeFrames = capacityFrames - (framesWrittenTotal - headFrames)
            if (freeFrames <= 0) {
                writeLog.add(WriteRecord(offset, 0, now, framesWrittenTotal, headFrames))
                return 0
            }
            var bytes = minOf(requested, (freeFrames * 2).toInt())
            bytes -= bytes % 2
            if (bytes <= 0) {
                writeLog.add(WriteRecord(offset, 0, now, framesWrittenTotal, headFrames))
                return 0
            }
            val gain = pcmGainPermille
            if (applyGainToWritten && gain < 1000) {
                if (gainScratch.size < bytes) gainScratch = ByteArray(bytes)
                PlaybackGain.applyPcm16(pcm, offset, bytes, gain / 1000f, gainScratch)
                pcmOut.write(gainScratch, 0, bytes)
            } else {
                pcmOut.write(pcm, offset, bytes)
            }
            framesWrittenTotal += (bytes / 2).toLong()
            writeLog.add(WriteRecord(offset, bytes, now, framesWrittenTotal, headFrames, gain))
            events.add("write:$bytes@$now")
            factory.globalEvents.add("write:$id:$rate:$bytes@$now")
            maybeStartLocked()
            return bytes
        }
    }

    override fun release() {
        synchronized(lock) {
            advanceLocked()
            if (released) return
            released = true
            started = false
            playStateInternal = PcmSink.PLAYSTATE_STOPPED
            val now = clock.nowMs()
            events.add("release@$now")
            factory.globalEvents.add("release:$id:$rate@$now")
        }
    }
}

/**
 * Fake [AudioTrackFactory]. By default it mirrors Android S: requestedBytes =
 * max(minBufferBytes, chunkFrames * 4) (room for two chunks) and the default start threshold
 * is the buffer capacity.
 */
class FakeAudioTrackFactory(
    val clock: VirtualClock,
    var sdkInt: Int = 31,
    /** When false, setStartThresholdInFrames() is rejected (default threshold stays active). */
    var thresholdSupported: Boolean = true,
    var minBufferBytes: Int = 4096,
    /**
     * Actual device buffer capacity in frames. When null the capacity is requestedBytes / 2
     * (mirrors a device that honours the request); set it to emulate a device that rounds the
     * capacity up (the real failure case reported capacity 10374 frames for 1920-frame chunks).
     */
    var capacityOverrideFrames: Int? = null,
    /** Cap each write() to force partial/short writes. */
    var maxWriteBytesPerCall: Int? = null,
    /** Once framesWrittenTotal >= this many frames, write() always returns 0. */
    var zeroWriteAfterFrames: Long? = null,
    /** Make write() return this negative error code (after [failWriteAfterFrames] when set). */
    var failWriteWith: Int? = null,
    var failWriteAfterFrames: Long? = null,
    var throwOnPlay: Boolean = false,
    var failCreate: Boolean = false,
    /** Routed device reported by created fake sinks (PlaybackOutputSource); null = unknown. */
    @Volatile var outputDevice: RouteDeviceRef? = null,
    /** Apply [FakePcmSink.pcmGainPermille] to written bytes (end-to-end gain assertions). */
    var applyGainToWritten: Boolean = false,
) : AudioTrackFactory {
    val created = CopyOnWriteArrayList<FakePcmSink>()
    data class CreateCall(
        val rate: Int,
        val chunkFrames: Int,
        val usage: Int,
        val pcmGain: Float,
    )
    val createCalls = CopyOnWriteArrayList<CreateCall>()
    val globalEvents = CopyOnWriteArrayList<String>()
    private var nextId: Int = 1

    override fun create(rate: Int, chunkFrames: Int): PcmSink? =
        create(rate, chunkFrames, 0, 1f)

    override fun create(rate: Int, chunkFrames: Int, usage: Int, pcmGain: Float): PcmSink? {
        synchronized(this) {
            createCalls.add(CreateCall(rate, chunkFrames, usage, pcmGain))
            if (failCreate) {
                globalEvents.add("create-failed:$rate")
                return null
            }
            // Mirrors AndroidAudioTrackFactory: at least minBuffer and room for two whole chunks.
            val requestedBytes = maxOf(minBufferBytes, chunkFrames * 2 * 2)
            val capacityFrames = capacityOverrideFrames ?: (requestedBytes / 2)
            val defaultThreshold = if (sdkInt >= PcmSink.API_S_START_THRESHOLD) capacityFrames else 1
            val sink = FakePcmSink(
                id = nextId++,
                clock = clock,
                rate = rate,
                chunkFrames = chunkFrames,
                minBufferBytes = minBufferBytes,
                requestedBytes = requestedBytes,
                sdkInt = sdkInt,
                thresholdSupported = thresholdSupported,
                defaultThresholdFrames = defaultThreshold,
                factory = this,
                capacityFrames = capacityFrames,
                usage = usage,
                trackGainPermille = 1000,
                initialPcmGainPermille = Math.round(pcmGain.coerceIn(0f, 1f) * 1000f),
                outputDevice = outputDevice,
                applyGainToWritten = applyGainToWritten,
            )
            created.add(sink)
            globalEvents.add("create:${sink.id}:$rate:${sink.capacityFrames}")
            return sink
        }
    }
}
