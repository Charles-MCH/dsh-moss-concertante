package com.mossconcertante.net

import com.mossconcertante.protocol.Protocol
import java.util.ArrayDeque
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Pure-Kotlin uplink pipeline core (no Android framework types, no logging of audio content).
 *
 * Why this exists (Android call truncation): the capture thread used to encode Base64 + JSON and
 * call `ws.send` synchronously, dropping the *newest* frame whenever OkHttp's outbound queue was
 * above 256 KiB. Under a slow link that kept seconds-old audio and threw away the newest speech
 * (the second half of a user sentence), silently, without consuming `seq` — so neither the Host
 * nor the gateway could see a gap.
 *
 * The pipeline replaces that with:
 *  - [enqueue] is O(1) and never blocks the capture thread. Encoding + `ws.send` happen on a
 *    dedicated sender thread ("moss-uplink-sender").
 *  - A live FIFO bounded by a **time budget** ([UplinkConfig.liveBudgetMs], 700 ms of PCM). When
 *    it is full the **oldest** frame is evicted (`dropQueueOverflow`) and the newest kept.
 *  - While the transport is not ready (connecting / reconnecting / heartbeat timeout / network
 *    switch) real captured audio is kept in a **preroll ring** ([UplinkConfig.prerollMs],
 *    3000 ms). The hold window covers the measured "link lost -> ready" window of the first
 *    retry: `Backoff.delayMs(1)` is 1000–1200 ms plus the TLS/WebSocket handshake (typically
 *    100–400 ms, budget 1800 ms). On reconnect the buffered frames are flushed first (oldest
 *    first) into a dedicated **replay queue**, then the live stream continues. No synthetic
 *    silence is ever produced.
 *  - Frames still queued (unsent) on a lost connection are NOT destroyed: they are retained in
 *    the preroll ring (ahead of audio captured while not ready) and replayed on the next ready
 *    connection. Only when the ring capacity is exceeded (a long outage) is the OLDEST frame
 *    evicted (`dropNotReady`).
 *  - `seq` is allocated at capture time for every frame captured while a connection is ready
 *    and the local mute switch is OFF, so dropped frames (queue overflow, encode error, send
 *    false, no socket, stale) consume a seq and the Host sees a gap. Frames captured while
 *    muted are neither sent nor allocated a seq: normal mute periods must not pollute the
 *    gateway's seq-gap evidence. Frames buffered in the preroll ring get their seq when they
 *    are flushed onto the new connection, which restarts at seq 0 (`allocatedSeq = lastSeq = -1`).
 *  - Replayed frames live in a separate queue so the live queue budget ([UplinkConfig.liveBudgetMs])
 *    only ever evicts live frames; a recovered backlog is never evicted by newly captured audio.
 *  - All drop reasons are counted separately and exposed as an immutable [UplinkStats] snapshot.
 *  - Queue depth / drop rate / stale frames / send failures feed [healthTick], which the socket
 *    layer uses as an additional link-health signal to proactively reconnect. A transient burst
 *    of queue overflow drops that has already drained is NOT treated as congestion: the drop
 *    rate only counts when the live queue is STILL at/above the high-water mark. The socket
 *    layer recycles such a healthy connection after a short (<=200 ms) delay.
 *
 * Threading: all mutable state is guarded by [lock]. User callbacks ([onStats], [PcmTap]) are
 * invoked outside that lock. The default entry points use [clock] (wall-clock milliseconds).
 */
data class UplinkConfig(
    /** Live queue time budget. Allowed tuning range for this fix: 400–800 ms. */
    val liveBudgetMs: Int = 700,
    /**
     * Preroll ring for not-ready/reconnect windows. Must cover the worst first reconnect window:
     * Backoff.delayMs(1) = 1000–1200 ms + handshake budget 1800 ms = 3000 ms. Real-clock probe
     * measurements live in UplinkReconnectRealClockTest. Tuning range: >= 2000 ms.
     */
    val prerollMs: Int = 3_000,
    /** A live frame older than this at dequeue time is stale and is dropped without sending. */
    val staleFrameMs: Long = 900,
    /** Sliding window used for the congestion drop-rate signal. */
    val congestionWindowMs: Long = 2_000,
    /**
     * Number of live-queue drops within [congestionWindowMs] that marks the link unhealthy
     * ONLY WHILE the live queue is still at/above [queueHighWaterPercent].
     */
    val congestionMinDrops: Int = 5,
    /** Live queue fill percentage that starts the sustained-high-water timer. */
    val queueHighWaterPercent: Int = 80,
    /** How long the live queue must stay at/above the high-water mark before reconnecting. */
    val queueHighWaterHoldMs: Long = 2_500,
    /** OkHttp outbound backlog (`ws.queueSize()`) above which the socket is considered stalled. */
    val socketBacklogBytes: Long = 64L * 1024L,
    /** How long `ws.queueSize()` must stay above [socketBacklogBytes] before reconnecting. */
    val socketBacklogHoldMs: Long = 4_000L,
    /** Consecutive `ws.send == false` / throwing sends that marks the link unhealthy. */
    val sendFailureBurst: Int = 3,
    /** Minimum interval between stat snapshots pushed to [UplinkPipeline.onStats]. */
    val statsIntervalMs: Long = 200,
    /** How many reconnect timestamps / per-connection records are retained in the snapshot. */
    val reconnectTimesSize: Int = 16,
    val connectionHistorySize: Int = 8,
    /** PCM byte rate: 16 kHz × 16-bit mono = 32 bytes per millisecond. */
    val bytesPerMs: Long = (Protocol.UPLINK_SAMPLE_RATE * 2 / 1000).toLong(),
) {
    val liveBudgetBytes: Long get() = liveBudgetMs.toLong() * bytesPerMs
    val prerollCapacityBytes: Long get() = prerollMs.toLong() * bytesPerMs
    /** Total real captured audio that survives a disconnect (retained live queue + preroll). */
    val reconnectCoverageMs: Long get() = prerollMs.toLong() + liveBudgetMs.toLong()
}

/** Kind of link-health problem reported by [UplinkPipeline.healthTick]. */
enum class UplinkHealthKind {
    /** Drops accumulated while the live queue is still at/above its high-water mark. */
    CONGESTION,
    /** Live queue stayed at/above the high-water mark for the whole hold window. */
    QUEUE_BACKLOG,
    /** OkHttp outbound backlog stayed above the byte threshold for the whole hold window. */
    SOCKET_BACKLOG,
    /** Consecutive `ws.send == false` / throwing sends: the socket no longer accepts data. */
    SEND_FAILURE,
}

/** Non-null verdict returned by [UplinkPipeline.healthTick] when the link is unhealthy. */
data class UplinkHealth(val kind: UplinkHealthKind, val note: String)

/** Outcome of one hand-off attempt to the socket. */
enum class SendResult {
    /** Handed to OkHttp (`ws.send` returned true). */
    SENT,
    /** No socket/generation available (socket gone, stale generation, transport not ready). */
    NO_SOCKET,
    /** `ws.send` returned false (socket closing/closed/queue rejected). */
    REJECTED,
    /** `ws.send` threw. */
    FAILED,
}

/** Abstraction over codec + OkHttp socket so the pipeline can be exercised with fakes on the JVM. */
interface UplinkTransport {
    /** Build the wire text for one audio frame. May throw when the frame/seq cannot be encoded. */
    fun encodeAudio(seq: Long, pcm: ByteArray): String

    /** Hand [text] to the currently open socket of [generation]. Must not block on the capture path. */
    fun sendAudioText(generation: Long, text: String): SendResult
}

/** Counters for one WebSocket connection generation (no audio content). */
data class UplinkConnectionStats(
    val generation: Long,
    val openedAtMs: Long,
    val closedAtMs: Long = 0L,
    val firstSendTsMs: Long = 0L,
    val lastSendTsMs: Long = 0L,
    val framesSent: Long = 0L,
    val bytesSent: Long = 0L,
    val framesDropped: Long = 0L,
    val lastSeqSent: Long = -1L,
)

/**
 * Immutable uplink diagnostics snapshot. Counts only — never audio, tokens or payloads.
 *
 * Classification of every captured frame: each call to [UplinkPipeline.enqueue] increments
 * `capturedFrames` and ends in exactly one of `sentOk` or one of the seven `drop*` counters
 * (frames still sitting in the queue / preroll at snapshot time are the only ones not yet
 * accounted for; after close or drain, `capturedFrames == sentOk + dropTotal`).
 */
data class UplinkStats(
    // ---- lifetime counters ----
    val capturedFrames: Long = 0L,
    val sentOk: Long = 0L,
    /** Total PCM bytes successfully handed to the socket across the whole pipeline lifetime. */
    val sentBytesTotal: Long = 0L,
    /** Dropped while the transport was not ready (preroll/replay ring evicted or discarded at close). */
    val dropNotReady: Long = 0L,
    /** Dropped because the local mute switch was on. Does NOT consume seq. */
    val dropMuted: Long = 0L,
    /** No usable socket: ws.send reported no socket, or the pipeline was closed. Consumes seq. */
    val dropNoSocket: Long = 0L,
    /**
     * Stale live-queue frames (ageing out at dequeue), stale-generation frames and frames
     * purged at close. Frames still unsent when a connection is lost are NOT counted here:
     * they are retained and replayed on the next connection.
     */
    val dropBackpressure: Long = 0L,
    /** Base64/JSON encoding threw (or PCM was structurally invalid). Consumes seq. */
    val dropEncodeError: Long = 0L,
    /** `ws.send` returned false or threw. Consumes seq. */
    val dropSendFalse: Long = 0L,
    /** Live queue was full: the OLDEST queued frame was evicted to admit the new frame. */
    val dropQueueOverflow: Long = 0L,
    /** High-water mark of queued live PCM bytes (includes the newly arrived frame at overflow). */
    val maxQueueBytes: Long = 0L,
    /** Queued live PCM bytes at the most recent queue drop (overflow peak or purge depth). */
    val queueAtDrop: Long = 0L,
    /** Preroll frames replayed onto a recovered connection (captured while not ready). */
    val prerollFlushedFrames: Long = 0L,
    /** Preroll frames discarded (ring eviction / too old / closed) and counted in dropNotReady. */
    val prerollDroppedFrames: Long = 0L,
    /** Audio duration represented by dropped frames, per drop category (milliseconds). */
    val droppedOverflowMs: Long = 0L,
    val droppedBackpressureMs: Long = 0L,
    val droppedNotReadyMs: Long = 0L,
    /** Transport-not-ready time: finalized windows + the currently open window (if any). */
    val notReadyTotalMs: Long = 0L,
    val maxNotReadyMs: Long = 0L,
    // ---- reconnects / connections ----
    val reconnectCount: Long = 0L,
    val lastReconnectAtMs: Long = 0L,
    val reconnectTimesMs: List<Long> = emptyList(),
    val connectionCount: Long = 0L,
    val connections: List<UplinkConnectionStats> = emptyList(),
    /** Generation currently ready (0 when not ready). */
    val activeGeneration: Long = 0L,
    // ---- current / most recent connection ----
    val firstSendTsMs: Long = 0L,
    val lastSendTsMs: Long = 0L,
    val framesSent: Long = 0L,
    val bytesSent: Long = 0L,
    /** Last seq actually handed to OkHttp on the current/last connection (-1 before first send). */
    val lastSeq: Long = -1L,
    /** Last seq allocated for the current connection (-1 right after open / when not ready). */
    val allocatedSeq: Long = -1L,
    /** Number of sends whose seq jumped over one or more consumed-but-unsent seq values. */
    val seqGapCount: Long = 0L,
    /** Total seq values skipped on the wire (sum of gaps observed at send time). */
    val seqSkippedTotal: Long = 0L,
    // ---- live queue / preroll state at snapshot time ----
    val queueFrames: Int = 0,
    val queueBytes: Long = 0L,
    val queueMs: Long = 0L,
    /** Frames flushed from the preroll ring onto the current connection, waiting to be sent. */
    val replayFrames: Int = 0,
    val replayBytes: Long = 0L,
    val prerollFrames: Int = 0,
    val prerollBytes: Long = 0L,
    val notReady: Boolean = false,
) {
    val dropTotal: Long
        get() = dropNotReady + dropMuted + dropNoSocket + dropBackpressure +
            dropEncodeError + dropSendFalse + dropQueueOverflow

    /** Captured frames already accounted for as sent or dropped. */
    val accountedFrames: Long get() = sentOk + dropTotal
}

/**
 * @param transport codec + socket hand-off (in production backed by [Wire] and OkHttp).
 * @param clock injectable wall clock (ms) for deterministic tests.
 * @param isMuted reads the local mute state; re-checked at dequeue time.
 * @param tap optional local-only PCM tap (default disabled; see [PcmTapWriter]).
 * @param onStats throttled snapshot callback (invoked outside the pipeline lock).
 * @param startThread false = manual-pump mode for deterministic tests ([pumpOne]/[pumpUntilIdle]).
 */
class UplinkPipeline(
    private val transport: UplinkTransport,
    private val config: UplinkConfig = UplinkConfig(),
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val isMuted: () -> Boolean = { false },
    private val tap: PcmTap? = null,
    private val onStats: (UplinkStats) -> Unit = {},
    startThread: Boolean = true,
) : AutoCloseable {

    private class QueuedFrame(
        val pcm: ByteArray,
        val seq: Long,
        val generation: Long,
        val enqueuedAtMs: Long,
        val captureIndex: Long,
        /** Wall-clock capture time; kept when a frame is retained across a reconnect. */
        val capturedAtMs: Long = enqueuedAtMs,
    )

    private class PrerollFrame(
        val pcm: ByteArray,
        val captureIndex: Long,
        val capturedAtMs: Long,
    )

    private class MutableConnection(val generation: Long, val openedAtMs: Long) {
        var closedAtMs = 0L
        var firstSendTsMs = 0L
        var lastSendTsMs = 0L
        var framesSent = 0L
        var bytesSent = 0L
        var framesDropped = 0L
        var lastSeqSent = -1L

        fun freeze(): UplinkConnectionStats = UplinkConnectionStats(
            generation = generation,
            openedAtMs = openedAtMs,
            closedAtMs = closedAtMs,
            firstSendTsMs = firstSendTsMs,
            lastSendTsMs = lastSendTsMs,
            framesSent = framesSent,
            bytesSent = bytesSent,
            framesDropped = framesDropped,
            lastSeqSent = lastSeqSent,
        )
    }

    private class TapEvent(val tsMs: Long, val captureIndex: Long, val seq: Long, val text: String)

    private class TapFrame(val tsMs: Long, val captureIndex: Long, val seq: Long, val pcm: ByteArray)

    /** Collects side effects to run outside [lock]. */
    private class Out {
        var stats: UplinkStats? = null
        var events: MutableList<TapEvent>? = null
        var frame: TapFrame? = null
    }

    private val lock = ReentrantLock()
    private val notEmpty = lock.newCondition()

    // ---- state guarded by lock ----
    private var closed = false
    private var readyGeneration = 0L
    private var allocatedSeq = -1L
    private var lastSentSeq = -1L
    private var gapBaselineSeq = -1L
    private var captureCounter = -1L

    private var capturedFrames = 0L
    private var sentOk = 0L
    private var sentBytesTotal = 0L
    private var dropNotReady = 0L
    private var dropMuted = 0L
    private var dropNoSocket = 0L
    private var dropBackpressure = 0L
    private var dropEncodeError = 0L
    private var dropSendFalse = 0L
    private var dropQueueOverflow = 0L
    private var maxQueueBytes = 0L
    private var queueAtDrop = 0L
    private var prerollFlushedFrames = 0L
    private var prerollDroppedFrames = 0L
    private var droppedOverflowMs = 0L
    private var droppedBackpressureMs = 0L
    private var droppedNotReadyMs = 0L

    private var seqGapCount = 0L
    private var seqSkippedTotal = 0L

    private val queue = ArrayDeque<QueuedFrame>()
    private var queuedBytes = 0L
    /** Frames flushed from the preroll ring onto the ready connection, waiting to be sent. */
    private val replay = ArrayDeque<QueuedFrame>()
    private var replayBytes = 0L
    private val preroll = ArrayDeque<PrerollFrame>()
    private var prerollBytes = 0L

    private var notReadySinceMs: Long? = clock()
    private var notReadyTotalMsFinal = 0L
    private var maxNotReadyMsFinal = 0L

    private var connectionCount = 0L
    private var reconnectCount = 0L
    private var lastReconnectAtMs = 0L
    private val reconnectTimes = ArrayDeque<Long>()
    private val connections = ArrayDeque<MutableConnection>()
    private var currentConnection: MutableConnection? = null

    private val congestionDropTimes = ArrayDeque<Long>()
    private var queueHighSinceMs = 0L
    private var socketBacklogHighSinceMs = 0L
    private var consecutiveSendFailures = 0
    private var lastEmitAtMs = Long.MIN_VALUE

    private val senderThread: Thread? = if (startThread) {
        Thread({ senderLoop() }, "moss-uplink-sender").apply {
            isDaemon = true
            start()
        }
    } else {
        null
    }

    // ------------------------------------------------------------------------------------
    // Capture side (never blocks on encoding, I/O or the socket)
    // ------------------------------------------------------------------------------------

    /**
     * Offers one captured PCM16 frame. O(1) under a short lock; never waits for the sender.
     *
     * @return true when the frame was accepted into the live queue or the preroll ring;
     *         false when it was dropped immediately (muted / invalid / closed / no preroll).
     *         The caller must not mutate [pcm] after this call (the pipeline does not copy it;
     *         the tap writer copies when enabled).
     */
    fun enqueue(pcm: ByteArray, nowMs: Long = clock()): Boolean {
        val out = Out()
        var result = false
        lock.withLock {
            if (closed) {
                capturedFrames++
                captureCounter++
                dropNoSocket++
                if (tap?.enabled == true) out.frame = TapFrame(nowMs, captureCounter, -1L, pcm)
                tapEventLocked(out, nowMs, captureCounter, -1L, "drop:no-socket closed")
                maybeSnapshotLocked(nowMs, force = false, out = out)
                return@withLock
            }
            capturedFrames++
            captureCounter++
            val idx = captureCounter
            val invalid = pcm.isEmpty() || (pcm.size % 2) != 0 || pcm.size > Protocol.MAX_UPLINK_FRAME_BYTES
            val ready = readyGeneration != 0L
            val mutedNow = isMuted()
            // Allocate seq at capture time for unmuted frames so that any later drop consumes it
            // and leaves a gap. Muted frames are neither sent nor allocated a seq: normal mute
            // periods must never look like lost audio in the gateway's gap evidence (M6).
            val seq = if (ready && !mutedNow) ++allocatedSeq else -1L
            // Local-only tap records EVERY captured frame (with its pre-send captureIndex + seq)
            // when the user enabled it; the writer thread copies the PCM outside the lock.
            if (tap?.enabled == true) out.frame = TapFrame(nowMs, idx, seq, pcm)
            if (mutedNow) {
                dropMuted++
                tapEventLocked(out, nowMs, idx, seq, "drop:muted")
                result = false
            } else if (invalid) {
                dropEncodeError++
                tapEventLocked(out, nowMs, idx, seq, "drop:encode invalid-pcm")
                result = false
            } else if (!ready) {
                val cap = config.prerollCapacityBytes
                if (cap <= 0L) {
                    dropNotReady++
                    prerollDroppedFrames++
                    droppedNotReadyMs += msOf(pcm.size)
                    tapEventLocked(out, nowMs, idx, -1L, "drop:not-ready preroll-disabled")
                    result = false
                } else {
                    while (preroll.isNotEmpty() && prerollBytes + pcm.size > cap) {
                        val evicted = preroll.removeFirst()
                        prerollBytes -= evicted.pcm.size
                        dropNotReady++
                        prerollDroppedFrames++
                        droppedNotReadyMs += msOf(evicted.pcm.size)
                        tapEventLocked(out, nowMs, evicted.captureIndex, -1L, "drop:preroll-evict")
                    }
                    if (pcm.size > cap) {
                        dropNotReady++
                        prerollDroppedFrames++
                        droppedNotReadyMs += msOf(pcm.size)
                        tapEventLocked(out, nowMs, idx, -1L, "drop:not-ready frame-exceeds-preroll")
                        result = false
                    } else {
                        preroll.addLast(PrerollFrame(pcm, idx, nowMs))
                        prerollBytes += pcm.size
                        tapEventLocked(out, nowMs, idx, -1L, "buffered:preroll")
                        result = true
                    }
                }
            } else {
                queue.addLast(QueuedFrame(pcm, seq, readyGeneration, nowMs, idx, nowMs))
                queuedBytes += pcm.size
                if (queuedBytes > maxQueueBytes) maxQueueBytes = queuedBytes
                val budget = config.liveBudgetBytes
                // Queue depth at the drop decision (includes the newly arrived frame).
                val peakAtOverflow = queuedBytes
                // Evict the OLDEST frames when over the time budget: newest speech is kept.
                while (queue.isNotEmpty() && queuedBytes > budget) {
                    val evicted = queue.removeFirst()
                    queuedBytes -= evicted.pcm.size
                    dropQueueOverflow++
                    droppedOverflowMs += msOf(evicted.pcm.size)
                    queueAtDrop = peakAtOverflow
                    currentConnection?.framesDropped = (currentConnection?.framesDropped ?: 0L) + 1
                    recordCongestionDropLocked(nowMs)
                    tapEventLocked(out, nowMs, evicted.captureIndex, evicted.seq, "drop:queue-overflow peak=${peakAtOverflow}B")
                }
                tapEventLocked(out, nowMs, idx, seq, "queued:live")
                result = true
                notEmpty.signalAll()
            }
            maybeSnapshotLocked(nowMs, force = false, out = out)
        }
        dispatch(out)
        return result
    }

    // ------------------------------------------------------------------------------------
    // Connection lifecycle (called by MossWebSocket)
    // ------------------------------------------------------------------------------------

    /** Marks [generation] as ready: resets seq to start at 0 and flushes the preroll ring first. */
    fun onTransportReady(generation: Long, nowMs: Long = clock()) {
        if (generation <= 0L) return
        val out = Out()
        lock.withLock {
            if (closed) return@withLock
            if (readyGeneration != 0L && readyGeneration != generation) {
                retireConnectionLocked(nowMs, out)
            }
            closeNotReadyWindowLocked(nowMs)
            readyGeneration = generation
            allocatedSeq = -1L
            lastSentSeq = -1L
            gapBaselineSeq = -1L
            consecutiveSendFailures = 0
            congestionDropTimes.clear()
            queueHighSinceMs = 0L
            socketBacklogHighSinceMs = 0L
            val isReconnect = connectionCount > 0L
            connectionCount++
            if (isReconnect) {
                reconnectCount++
                lastReconnectAtMs = nowMs
                reconnectTimes.addLast(nowMs)
                while (reconnectTimes.size > config.reconnectTimesSize) reconnectTimes.removeFirst()
            }
            val conn = MutableConnection(generation, nowMs)
            currentConnection = conn
            connections.addLast(conn)
            while (connections.size > config.connectionHistorySize) {
                val oldest = connections.peekFirst() ?: break
                if (oldest === conn) break
                connections.removeFirst()
            }
            var flushed = 0
            var mutedPrerollDropped = 0
            if (isMuted()) {
                // L1 privacy: while the uplink gate is muted, pre-mute audio waiting in the
                // ring must NOT be flushed onto the new connection as replay. Drop it as
                // `dropMuted` (no seq allocated): it can never be sent as "new" audio after a
                // later unmute. `onMuteChanged` already purges the ring when mute is entered;
                // this is the reconnect-time belt-and-braces for any path that did not call it.
                while (preroll.isNotEmpty()) {
                    val p = preroll.removeFirst()
                    prerollBytes -= p.pcm.size
                    dropMuted++
                    mutedPrerollDropped++
                    tapEventLocked(out, nowMs, p.captureIndex, -1L, "drop:muted on-reconnect")
                }
                prerollBytes = 0L
            } else {
                while (preroll.isNotEmpty()) {
                    val p = preroll.removeFirst()
                    prerollBytes -= p.pcm.size
                    val seq = ++allocatedSeq
                    // Replayed frames go to their own queue: they were captured before the live
                    // frames and must all be sent in order, unaffected by the live queue budget.
                    replay.addLast(QueuedFrame(p.pcm, seq, generation, nowMs, p.captureIndex, p.capturedAtMs))
                    replayBytes += p.pcm.size
                    prerollFlushedFrames++
                    flushed++
                }
            }
            if (isReconnect) {
                tapEventLocked(out, nowMs, -1L, -1L, "conn:reconnected gen=$generation prerollFlushed=$flushed")
            } else {
                tapEventLocked(out, nowMs, -1L, -1L, "conn:open gen=$generation prerollFlushed=$flushed")
            }
            maybeSnapshotLocked(nowMs, force = true, out = out)
            // L1: the sender thread waits on BOTH queue and replay; a non-empty replay queue
            // after a preroll flush is itself a wake-up reason (no later live frame needed).
            if (flushed > 0 || mutedPrerollDropped > 0 || replay.isNotEmpty() || queue.isNotEmpty()) {
                notEmpty.signalAll()
            }
        }
        dispatch(out)
    }

    /**
     * L1: the mute gate changed (explicit local toggle, Host-reported explicit/global mute, or
     * reconnect with a muted session). Wakes the sender thread on every change.
     *
     * Privacy choice: entering mute IMMEDIATELY discards every frame already queued for this
     * connection — replay (flushed preroll), the live queue and any still-buffered preroll —
     * counted as `dropMuted` (muted at-send semantics; frames that already hold a seq keep
     * that gap, pre-seq preroll frames allocate none). They are never sent later and an
     * unmute can only send audio captured after it: "mute then reconnect then unmute" can
     * never leak pre-mute speech as new audio. Capture itself keeps running (no rebuild hole);
     * frames captured while muted are already dropped at enqueue without a seq.
     */
    fun onMuteChanged(nowMs: Long = clock()) {
        val out = Out()
        lock.withLock {
            if (closed) return@withLock
            if (isMuted()) {
                while (replay.isNotEmpty()) {
                    val f = replay.removeFirst()
                    replayBytes -= f.pcm.size
                    dropMuted++
                    currentConnection?.framesDropped = (currentConnection?.framesDropped ?: 0L) + 1
                    tapEventLocked(out, nowMs, f.captureIndex, f.seq, "drop:muted at-send")
                }
                while (queue.isNotEmpty()) {
                    val f = queue.removeFirst()
                    queuedBytes -= f.pcm.size
                    dropMuted++
                    currentConnection?.framesDropped = (currentConnection?.framesDropped ?: 0L) + 1
                    tapEventLocked(out, nowMs, f.captureIndex, f.seq, "drop:muted at-send")
                }
                while (preroll.isNotEmpty()) {
                    val p = preroll.removeFirst()
                    prerollBytes -= p.pcm.size
                    dropMuted++
                    tapEventLocked(out, nowMs, p.captureIndex, -1L, "drop:muted queued-preroll")
                }
                replayBytes = 0L
                queuedBytes = 0L
                prerollBytes = 0L
                queueHighSinceMs = 0L
            }
            notEmpty.signalAll()
            maybeSnapshotLocked(nowMs, force = true, out = out)
        }
        dispatch(out)
    }

    /**
     * Marks the ready connection as lost. Still-unsent real captured frames (replay + live
     * queue) are RETAINED into the preroll ring, ahead of audio captured while not ready, and
     * replayed oldest-first on the next [onTransportReady]. A new not-ready window opens.
     * Only when the preroll capacity is exceeded (a long outage) is the oldest frame evicted
     * (`dropNotReady`). Nothing is purged here and no synthetic silence is inserted.
     */
    fun onTransportLost(generation: Long, nowMs: Long = clock()) {
        val out = Out()
        lock.withLock {
            if (closed) return@withLock
            if (readyGeneration == 0L) return@withLock
            if (generation != 0L && generation != readyGeneration) return@withLock
            retireConnectionLocked(nowMs, out)
            if (notReadySinceMs == null) notReadySinceMs = nowMs
            maybeSnapshotLocked(nowMs, force = true, out = out)
        }
        dispatch(out)
    }

    private fun retireConnectionLocked(nowMs: Long, out: Out) {
        val gen = readyGeneration
        readyGeneration = 0L
        var retained = 0
        if (replay.isNotEmpty() || queue.isNotEmpty()) {
            // Chronological order: replay (oldest) -> live queue -> already-buffered preroll.
            val ordered = ArrayList<PrerollFrame>(replay.size + queue.size)
            while (replay.isNotEmpty()) {
                val f = replay.removeFirst()
                replayBytes -= f.pcm.size
                ordered.add(PrerollFrame(f.pcm, f.captureIndex, f.capturedAtMs))
            }
            while (queue.isNotEmpty()) {
                val f = queue.removeFirst()
                queuedBytes -= f.pcm.size
                ordered.add(PrerollFrame(f.pcm, f.captureIndex, f.capturedAtMs))
            }
            for (i in ordered.indices.reversed()) preroll.addFirst(ordered[i])
            for (p in ordered) prerollBytes += p.pcm.size
            retained = ordered.size
            evictPrerollOverflowLocked(nowMs, out, "drop:preroll-evict connection-lost")
        }
        replayBytes = 0L
        queuedBytes = 0L
        queueHighSinceMs = 0L
        socketBacklogHighSinceMs = 0L
        currentConnection?.closedAtMs = nowMs
        currentConnection = null
        tapEventLocked(out, nowMs, -1L, -1L, "conn:lost gen=$gen retainedQueue=$retained")
    }

    /** Evicts the OLDEST preroll/replay frames while over capacity (counted as dropNotReady). */
    private fun evictPrerollOverflowLocked(nowMs: Long, out: Out, reason: String) {
        val cap = config.prerollCapacityBytes
        while (preroll.isNotEmpty() && prerollBytes > cap) {
            val evicted = preroll.removeFirst()
            prerollBytes -= evicted.pcm.size
            dropNotReady++
            prerollDroppedFrames++
            droppedNotReadyMs += msOf(evicted.pcm.size)
            tapEventLocked(out, nowMs, evicted.captureIndex, -1L, reason)
        }
        if (prerollBytes < 0L) prerollBytes = 0L
    }

    private fun closeNotReadyWindowLocked(nowMs: Long) {
        val since = notReadySinceMs ?: return
        val duration = (nowMs - since).coerceAtLeast(0L)
        notReadyTotalMsFinal += duration
        if (duration > maxNotReadyMsFinal) maxNotReadyMsFinal = duration
        notReadySinceMs = null
    }

    // ------------------------------------------------------------------------------------
    // Sender side (dedicated thread in production, pumpOne() in tests)
    // ------------------------------------------------------------------------------------

    private fun senderLoop() {
        while (true) {
            val keepRunning = lock.withLock {
                // L1: replay frames (preroll flushed on transport-ready) live outside the live
                // queue; the sender must also wake for them, otherwise a reconnect with only
                // replay data would wait forever for a later live frame.
                while (!closed && queue.isEmpty() && replay.isEmpty()) {
                    try {
                        notEmpty.await()
                    } catch (_: InterruptedException) {
                        return
                    }
                }
                !closed
            }
            if (!keepRunning) return
            try {
                processNext(clock())
            } catch (_: Throwable) {
                // A broken transport must never kill the sender thread.
            }
        }
    }

    /**
     * Processes at most one queued frame (after eagerly discarding stale/muted entries at the
     * head). Returns false when there was nothing processable.
     */
    fun pumpOne(nowMs: Long = clock()): Boolean = processNext(nowMs)

    /** Drains the live queue synchronously at a pinned clock value (manual-pump mode / tests). */
    fun pumpUntilIdle(nowMs: Long = clock()): Int {
        var processed = 0
        while (processNext(nowMs)) {
            processed++
            if (processed > 1_000_000) break
        }
        return processed
    }

    private fun processNext(nowMs: Long): Boolean {
        val out = Out()
        var item: QueuedFrame? = null
        var gen = 0L
        lock.withLock {
            if (closed) return false
            // Queue depth when this dequeue pass started (reported in queueAtDrop for stale purges).
            val queueDepthAtEntry = queuedBytes
            while (true) {
                if (readyGeneration == 0L) return false
                // Replay frames (flushed from the preroll ring onto this connection) precede
                // every live frame. They are intentionally not subject to the live queue
                // budget or the stale-age purge: they are real captured speech from the outage.
                val replayHead = replay.peekFirst()
                if (replayHead != null) {
                    if (replayHead.generation != readyGeneration) {
                        replay.removeFirst()
                        replayBytes -= replayHead.pcm.size
                        dropBackpressure++
                        droppedBackpressureMs += msOf(replayHead.pcm.size)
                        recordCongestionDropLocked(nowMs)
                        tapEventLocked(out, nowMs, replayHead.captureIndex, replayHead.seq, "drop:backpressure stale-generation")
                        continue
                    }
                    replay.removeFirst()
                    replayBytes -= replayHead.pcm.size
                    if (isMuted()) {
                        // Captured before the mute switch was pressed; its seq is already allocated.
                        dropMuted++
                        currentConnection?.framesDropped = (currentConnection?.framesDropped ?: 0L) + 1
                        tapEventLocked(out, nowMs, replayHead.captureIndex, replayHead.seq, "drop:muted at-send")
                        continue
                    }
                    item = replayHead
                    gen = readyGeneration
                    break
                }
                val head = queue.peekFirst() ?: return false
                if (head.generation != readyGeneration) {
                    // Frames of a dead connection must never be sent on a new one.
                    queue.removeFirst()
                    queuedBytes -= head.pcm.size
                    dropBackpressure++
                    droppedBackpressureMs += msOf(head.pcm.size)
                    queueAtDrop = queueDepthAtEntry
                    currentConnection?.framesDropped = (currentConnection?.framesDropped ?: 0L) + 1
                    recordCongestionDropLocked(nowMs)
                    tapEventLocked(out, nowMs, head.captureIndex, head.seq, "drop:backpressure stale-generation")
                    continue
                }
                if (nowMs - head.enqueuedAtMs > config.staleFrameMs) {
                    queue.removeFirst()
                    queuedBytes -= head.pcm.size
                    dropBackpressure++
                    droppedBackpressureMs += msOf(head.pcm.size)
                    queueAtDrop = queueDepthAtEntry
                    currentConnection?.framesDropped = (currentConnection?.framesDropped ?: 0L) + 1
                    recordCongestionDropLocked(nowMs)
                    tapEventLocked(out, nowMs, head.captureIndex, head.seq, "drop:backpressure stale-age=${nowMs - head.enqueuedAtMs}ms")
                    continue
                }
                queue.removeFirst()
                queuedBytes -= head.pcm.size
                if (isMuted()) {
                    // The frame was captured while unmuted; its seq was already allocated.
                    dropMuted++
                    currentConnection?.framesDropped = (currentConnection?.framesDropped ?: 0L) + 1
                    tapEventLocked(out, nowMs, head.captureIndex, head.seq, "drop:muted at-send")
                    continue
                }
                item = head
                gen = readyGeneration
                break
            }
        }
        val frame = item ?: return false
        // Encode + hand-off outside the pipeline lock.
        val text: String = try {
            transport.encodeAudio(frame.seq, frame.pcm)
        } catch (_: Throwable) {
            lock.withLock {
                dropEncodeError++
                currentConnection?.framesDropped = (currentConnection?.framesDropped ?: 0L) + 1
                tapEventLocked(out, nowMs, frame.captureIndex, frame.seq, "drop:encode exception")
                maybeSnapshotLocked(nowMs, force = false, out = out)
            }
            dispatch(out)
            return true
        }
        val result: SendResult = try {
            transport.sendAudioText(gen, text)
        } catch (_: Throwable) {
            SendResult.FAILED
        }
        lock.withLock {
            when (result) {
                SendResult.SENT -> {
                    sentOk++
                    sentBytesTotal += frame.pcm.size
                    lastSentSeq = frame.seq
                    val conn = currentConnection
                    if (conn != null && conn.generation == gen) {
                        if (conn.firstSendTsMs == 0L) conn.firstSendTsMs = nowMs
                        conn.lastSendTsMs = nowMs
                        conn.framesSent++
                        conn.bytesSent += frame.pcm.size
                        conn.lastSeqSent = frame.seq
                    }
                    // A gap is visible on the wire whenever the sent seq skips consumed seqs.
                    if (gapBaselineSeq < 0L) {
                        if (frame.seq > 0L) {
                            seqGapCount++
                            seqSkippedTotal += frame.seq
                        }
                    } else if (frame.seq > gapBaselineSeq + 1L) {
                        seqGapCount++
                        seqSkippedTotal += frame.seq - gapBaselineSeq - 1L
                    }
                    gapBaselineSeq = frame.seq
                    consecutiveSendFailures = 0
                }
                SendResult.NO_SOCKET -> {
                    dropNoSocket++
                    consecutiveSendFailures++
                    currentConnection?.framesDropped = (currentConnection?.framesDropped ?: 0L) + 1
                    congestionDropTimes.addLast(nowMs)
                    tapEventLocked(out, nowMs, frame.captureIndex, frame.seq, "drop:no-socket")
                }
                SendResult.REJECTED, SendResult.FAILED -> {
                    dropSendFalse++
                    consecutiveSendFailures++
                    currentConnection?.framesDropped = (currentConnection?.framesDropped ?: 0L) + 1
                    congestionDropTimes.addLast(nowMs)
                    tapEventLocked(
                        out, nowMs, frame.captureIndex, frame.seq,
                        if (result == SendResult.REJECTED) "drop:send-false rejected" else "drop:send-false exception",
                    )
                }
            }
            maybeSnapshotLocked(nowMs, force = false, out = out)
        }
        dispatch(out)
        return true
    }

    // ------------------------------------------------------------------------------------
    // Link health + stats
    // ------------------------------------------------------------------------------------

    /**
     * Periodic health evaluation (called from the socket heartbeat). Emits a stats snapshot and
     * returns a non-null verdict when the link is unhealthy and should be recycled:
     * sustained queue depth, sustained drop rate (drops while the queue is STILL high), repeated
     * send failures, or a persistently large OkHttp outbound backlog. A burst of overflow drops
     * that has already drained is deliberately NOT reported here.
     */
    fun healthTick(nowMs: Long = clock(), socketBacklogBytes: Long = 0L): UplinkHealth? {
        val out = Out()
        val issue: UplinkHealth?
        lock.withLock {
            if (closed) return null
            issue = computeHealthLocked(nowMs, socketBacklogBytes)
            maybeSnapshotLocked(nowMs, force = true, out = out)
        }
        dispatch(out)
        return issue
    }

    private fun computeHealthLocked(nowMs: Long, socketBacklogBytes: Long): UplinkHealth? {
        if (readyGeneration == 0L) {
            queueHighSinceMs = 0L
            socketBacklogHighSinceMs = 0L
            return null
        }
        if (consecutiveSendFailures >= config.sendFailureBurst) {
            return UplinkHealth(
                UplinkHealthKind.SEND_FAILURE,
                "上行发送连续失败 ${consecutiveSendFailures} 次（ws.send 未接受）",
            )
        }
        val cutoff = nowMs - config.congestionWindowMs
        while (true) {
            val oldest = congestionDropTimes.peekFirst() ?: break
            if (oldest >= cutoff) break
            congestionDropTimes.removeFirst()
        }
        val threshold = config.liveBudgetBytes * config.queueHighWaterPercent / 100L
        val highWater = threshold > 0L && queuedBytes >= threshold
        // Normal jitter causes a short burst of overflow drops that then drains. Only count the
        // drop rate as congestion evidence while the queue is STILL above its high-water mark.
        if (highWater && congestionDropTimes.size >= config.congestionMinDrops) {
            return UplinkHealth(
                UplinkHealthKind.CONGESTION,
                "上行拥塞：最近 ${config.congestionWindowMs}ms 内丢弃 ${congestionDropTimes.size} 帧" +
                    "（队列 ${queue.size} 帧/${queuedBytes / config.bytesPerMs}ms）",
            )
        }
        if (highWater) {
            if (queueHighSinceMs == 0L) queueHighSinceMs = nowMs
            if (nowMs - queueHighSinceMs >= config.queueHighWaterHoldMs) {
                return UplinkHealth(
                    UplinkHealthKind.QUEUE_BACKLOG,
                    "上行队列持续高水位：${queue.size} 帧/${queuedBytes / config.bytesPerMs}ms 已持续 ${nowMs - queueHighSinceMs}ms",
                )
            }
        } else {
            queueHighSinceMs = 0L
        }
        if (socketBacklogBytes > config.socketBacklogBytes) {
            if (socketBacklogHighSinceMs == 0L) socketBacklogHighSinceMs = nowMs
            if (nowMs - socketBacklogHighSinceMs >= config.socketBacklogHoldMs) {
                return UplinkHealth(
                    UplinkHealthKind.SOCKET_BACKLOG,
                    "WebSocket 发送缓冲持续积压：${socketBacklogBytes}B 已持续 ${nowMs - socketBacklogHighSinceMs}ms",
                )
            }
        } else {
            socketBacklogHighSinceMs = 0L
        }
        return null
    }

    private fun recordCongestionDropLocked(nowMs: Long) {
        congestionDropTimes.addLast(nowMs)
        val cutoff = nowMs - config.congestionWindowMs
        while (true) {
            val oldest = congestionDropTimes.peekFirst() ?: break
            if (oldest >= cutoff) break
            congestionDropTimes.removeFirst()
        }
        while (congestionDropTimes.size > 4_096) congestionDropTimes.removeFirst()
    }

    private fun msOf(bytes: Int): Long = (bytes.toLong() / config.bytesPerMs).coerceAtLeast(0L)

    private fun tapEventLocked(out: Out, nowMs: Long, captureIndex: Long, seq: Long, text: String) {
        if (tap?.enabled != true) return
        val list = out.events ?: ArrayList<TapEvent>(2).also { out.events = it }
        list.add(TapEvent(nowMs, captureIndex, seq, text))
    }

    private fun maybeSnapshotLocked(nowMs: Long, force: Boolean, out: Out) {
        if (!force && lastEmitAtMs != Long.MIN_VALUE && nowMs >= lastEmitAtMs &&
            nowMs - lastEmitAtMs < config.statsIntervalMs
        ) {
            return
        }
        lastEmitAtMs = nowMs
        out.stats = snapshotLocked(nowMs)
    }

    /** Latest counters snapshot. Safe from any thread. */
    fun stats(nowMs: Long = clock()): UplinkStats = lock.withLock { snapshotLocked(nowMs) }

    private fun snapshotLocked(nowMs: Long): UplinkStats {
        val since = notReadySinceMs
        val ongoing = if (since != null) (nowMs - since).coerceAtLeast(0L) else 0L
        val total = notReadyTotalMsFinal + ongoing
        val maxMs = maxOf(maxNotReadyMsFinal, ongoing)
        val active = currentConnection?.takeIf { readyGeneration != 0L && it.generation == readyGeneration }
        return UplinkStats(
            capturedFrames = capturedFrames,
            sentOk = sentOk,
            sentBytesTotal = sentBytesTotal,
            dropNotReady = dropNotReady,
            dropMuted = dropMuted,
            dropNoSocket = dropNoSocket,
            dropBackpressure = dropBackpressure,
            dropEncodeError = dropEncodeError,
            dropSendFalse = dropSendFalse,
            dropQueueOverflow = dropQueueOverflow,
            maxQueueBytes = maxQueueBytes,
            queueAtDrop = queueAtDrop,
            prerollFlushedFrames = prerollFlushedFrames,
            prerollDroppedFrames = prerollDroppedFrames,
            droppedOverflowMs = droppedOverflowMs,
            droppedBackpressureMs = droppedBackpressureMs,
            droppedNotReadyMs = droppedNotReadyMs,
            notReadyTotalMs = total,
            maxNotReadyMs = maxMs,
            reconnectCount = reconnectCount,
            lastReconnectAtMs = lastReconnectAtMs,
            reconnectTimesMs = reconnectTimes.toList(),
            connectionCount = connectionCount,
            connections = connections.map { it.freeze() },
            activeGeneration = readyGeneration,
            firstSendTsMs = active?.firstSendTsMs ?: 0L,
            lastSendTsMs = active?.lastSendTsMs ?: 0L,
            framesSent = active?.framesSent ?: 0L,
            bytesSent = active?.bytesSent ?: 0L,
            lastSeq = lastSentSeq,
            allocatedSeq = allocatedSeq,
            seqGapCount = seqGapCount,
            seqSkippedTotal = seqSkippedTotal,
            queueFrames = queue.size,
            queueBytes = queuedBytes,
            queueMs = queuedBytes / config.bytesPerMs,
            replayFrames = replay.size,
            replayBytes = replayBytes,
            prerollFrames = preroll.size,
            prerollBytes = prerollBytes,
            notReady = readyGeneration == 0L,
        )
    }

    private fun dispatch(out: Out) {
        val t = tap
        val frame = out.frame
        if (t != null && frame != null) {
            try {
                t.offerFrame(frame.tsMs, frame.captureIndex, frame.seq, frame.pcm)
            } catch (_: Throwable) {
                // Tap must never affect the uplink.
            }
        }
        val events = out.events
        if (t != null && events != null) {
            for (e in events) {
                try {
                    t.offerEvent(e.tsMs, e.captureIndex, e.seq, e.text)
                } catch (_: Throwable) {
                    // Tap must never affect the uplink.
                }
            }
        }
        out.stats?.let { s ->
            try {
                onStats(s)
            } catch (_: Throwable) {
                // Observability must never affect the uplink.
            }
        }
    }

    // ------------------------------------------------------------------------------------
    // Shutdown
    // ------------------------------------------------------------------------------------

    override fun close() {
        close(clock())
    }

    /** Closes the pipeline: purges queued/preroll audio (counted), finalizes windows, stops thread. */
    fun close(nowMs: Long) {
        val out = Out()
        lock.withLock {
            if (closed) return@withLock
            closed = true
            if (queue.isNotEmpty() || replay.isNotEmpty()) {
                val peak = queuedBytes + replayBytes
                while (queue.isNotEmpty()) {
                    val f = queue.removeFirst()
                    queuedBytes -= f.pcm.size
                    dropBackpressure++
                    droppedBackpressureMs += msOf(f.pcm.size)
                    tapEventLocked(out, nowMs, f.captureIndex, f.seq, "drop:backpressure closed")
                }
                while (replay.isNotEmpty()) {
                    val f = replay.removeFirst()
                    replayBytes -= f.pcm.size
                    dropBackpressure++
                    droppedBackpressureMs += msOf(f.pcm.size)
                    tapEventLocked(out, nowMs, f.captureIndex, f.seq, "drop:backpressure closed-replay")
                }
                queueAtDrop = peak
            }
            while (preroll.isNotEmpty()) {
                val p = preroll.removeFirst()
                prerollBytes -= p.pcm.size
                dropNotReady++
                prerollDroppedFrames++
                droppedNotReadyMs += msOf(p.pcm.size)
                tapEventLocked(out, nowMs, p.captureIndex, -1L, "drop:not-ready closed")
            }
            closeNotReadyWindowLocked(nowMs)
            currentConnection?.closedAtMs = nowMs
            currentConnection = null
            readyGeneration = 0L
            out.stats = snapshotLocked(nowMs)
            notEmpty.signalAll()
        }
        dispatch(out)
        val t = senderThread
        if (t != null && t !== Thread.currentThread()) {
            t.interrupt()
            try {
                t.join(1_500)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
    }
}
