package com.mossconcertante.audio

import android.os.SystemClock
import android.util.Log
import com.mossconcertante.protocol.ChunkRejectReason
import com.mossconcertante.protocol.Receipt
import com.mossconcertante.protocol.RunLedger
import com.mossconcertante.protocol.RunStatus
import com.mossconcertante.protocol.ServerFrame
import com.mossconcertante.protocol.ServerFrames
import java.util.ArrayDeque
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Receives playback receipts. [onReceipt] is invoked while the engine lock is held and MUST
 * NOT block or call back into the engine. Other callbacks are invoked without the engine
 * lock (except [onPlaybackActive], which may be called from the playback thread).
 */
interface PlaybackListener {
    fun onReceipt(gen: Long, receipt: Receipt)
    fun onPlaybackActive(active: Boolean)
    fun onPlaybackProblem(message: String)
    /** Diagnostic only: a new PCM sink (AudioTrack) was created successfully for [sampleRate]. */
    fun onAudioTrackCreated(sampleRate: Int) {}
    /** Diagnostic only: creating/starting a PCM sink for [sampleRate] failed. */
    fun onAudioTrackCreateFailed(sampleRate: Int) {}
    /** Diagnostic snapshot (counts / device state only; never audio content, credentials or tokens). */
    fun onPlaybackDiagnostics(diag: PlaybackDiagnostics) {}
}

/**
 * Downlink playback with truthful playback receipts (docs/client-protocol.md §4.3, §8, §10.3).
 *
 * Root cause fixed here (Android 12+ / API 31 AudioTrack streaming):
 *  - A streaming AudioTrack created for a buffer of N frames uses N as its default start
 *    threshold. Calling `play()` on an empty buffer and then writing chunks smaller than N
 *    leaves the playback head at 0 forever (no underrun is even reported).
 *  - Waiting for the head to cross one chunk's last frame before writing the next one also
 *    guarantees an underrun at every chunk boundary.
 *
 * Design:
 *  1. [createTrack] only builds an INITIALIZED sink (never calls play()). On API 31+ it
 *     calls `setStartThresholdInFrames(1)` (best effort) and then queries the ACTUAL start
 *     threshold with `getStartThresholdInFrames()` (capacity when lowering failed).
 *  2. Prime-before-play: the writer keeps feeding same-rate chunks BEFORE calling `play()`
 *     until `framesWritten >= actualStartThreshold`. When lowering succeeded (threshold 1)
 *     the first write slice is enough; when the device rejected it the default threshold is
 *     the buffer capacity, so several chunks (typically 2..6) are buffered first. If the
 *     buffer fills before the reported threshold is reached, or the queue stays empty for
 *     [PRIME_WAIT_TIMEOUT_MS] while waiting for more frames, playback starts anyway (never a
 *     permanent pre-play deadlock). After play() non-blocking `write()` slices are fed
 *     continuously — it never waits for the playhead at a chunk boundary.
 *  3. The writer records each chunk's frame range `[chunkStartFrame, chunkEndFrame)` on the
 *     track. A single poll loop reads the playback head (extended to 64 bits) and, whenever
 *     `chunkEndFrame <= head`, emits that chunk's `played` receipt in order. `playedRun`
 *     comes from [RunLedger] once `audioEnd` and every chunk receipt are in.
 *  4. Rate switch: the first chunk of a different sample rate is NOT fed to the old track.
 *     The engine lets every already-written chunk of the old track render and be
 *     acknowledged, then closes the old track and creates/primes/plays the new-rate track.
 *  5. Idle: after the last acknowledgement the track is kept for [IDLE_GRACE_MS] so a quick
 *     follow-up utterance reuses it (re-issuing play() when the sink is not PLAYING); after
 *     the grace period it is released.
 *  6. True stall: if a written-but-unacknowledged chunk makes no progress (neither head
 *     advance nor accepted write) for [STALL_TIMEOUT_MS], or `write()` returns 0 for
 *     [WRITE_ZERO_TIMEOUT_MS], the engine reports a diagnostic banner (head/chunk range/
 *     framesWritten/elapsed), taints the affected runs (never a false `playedRun`), skips
 *     their chunks and releases the track. A negative `write()` is a write failure.
 *  7. Focus: transient pause pauses the sink and keeps its buffered data; resume re-issues
 *     `play()` without clearing the queue. Permanent loss / interrupt / generation change
 *     close the track and abandon its unacknowledged chunks.
 *
 * Threading model:
 *  - WS reader thread: [onConnected], [onAudioFrame], [onAudioEnd], [onDisconnected].
 *  - UI/service thread: [requestInterrupt], [setFocusPaused], [onFocusLostPermanently],
 *    [onFocusRegained], [release].
 *  - Playback thread: sink I/O, playhead polling, receipt emission.
 * All ledger/queue mutations happen under [lock]; listener.onReceipt is called under the
 * same lock so `played` can never be sent after `playedRun`/`interrupt` for the same event.
 */
class PlaybackEngine(
    private val listener: PlaybackListener,
    private val trackFactory: AudioTrackFactory = AndroidAudioTrackFactory(),
    private val clock: () -> Long = { SystemClock.elapsedRealtime() },
    private val sleeper: (Long) -> Unit = { SystemClock.sleep(it) },
    private val logger: (String) -> Unit = { line -> Log.i(TAG, line) },
    /**
     * Volume indices/maxima reported in playback diagnostics as platform-volume evidence only;
     * they NEVER scale the app-side gain (the app keeps a constant per-usage cap and leaves
     * the volume keys to the platform). Production passes a reader of AudioManager
     * getStreamVolume/getStreamMaxVolume for STREAM_VOICE_CALL / STREAM_MUSIC /
     * STREAM_BLUETOOTH_SCO; the default reports unknown (-1).
     */
    private val streamVolumes: () -> PlaybackStreamVolumes = { PlaybackStreamVolumes() },
) {
    private class QueuedChunk(val gen: Long, val chunk: PlaybackChunk)

    private data class PlaybackChunk(
        val runId: String,
        val turnId: String,
        val chunkId: String,
        val sampleRate: Int,
        val pcm: ByteArray,
        val frames: Int,
        val last: Boolean,
    )

    /** One chunk handed to the sink: its frame range on the track plus write progress. */
    private class InFlight(
        val gen: Long,
        val chunk: PlaybackChunk,
        val startFrame: Long,
        val endFrame: Long,
    ) {
        var writeOffset: Int = 0
    }

    /** Owned and touched only by the playback thread (sink itself may be synchronised). */
    private inner class TrackSession(
        val id: Long,
        val rate: Int,
        val sink: PcmSink,
        val info: PcmSinkInfo,
        /** Actual start threshold in frames reported by the sink when this track was created. */
        val startThresholdFrames: Int,
        /** Route-dependent AudioAttributes usage this sink was built with. */
        val usage: Int,
        /**
         * Gain diagnostics for this sink, permille. [trackGainPermille] is always 1000 (track
         * gain not applied, default unity); [pcmGainPermille] is the single applied APP-SIDE
         * gain, CONSTANT per usage (MEDIA 1000 / voice 250) and never scaled by any stream
         * index/max. The per-chunk refresh hook is kept but is a no-op for the gain value (M-1).
         */
        val trackGainPermille: Int,
        var pcmGainPermille: Int,
        /** Stream volume evidence sampled at track creation and refreshed per chunk on the voice path. */
        var volumes: PlaybackStreamVolumes,
    ) {
        var framesWritten: Long = 0L
        val inFlight = ArrayDeque<InFlight>()
        var writing: InFlight? = null
        var playIssued: Boolean = false
        var playIssuedAt: Long = -1L
        /** Clock time when the first PCM frame was accepted (start of the prime window). */
        var primeSinceAt: Long = 0L
        var firstWriteLogged: Boolean = false
        var sample100: Boolean = false
        var sample500: Boolean = false
        var lastHarvestHead: Long = 0L
        var lastProgressAt: Long = 0L
        var idleSince: Long = 0L
        var zeroWriteSince: Long = 0L
        /** Last usage-vs-real-output consistency sample time on this track. */
        var lastConsistencyCheckAt: Long = 0L
        /** True once this track has been counted as a usage/output mismatch. */
        var mismatchRecorded: Boolean = false
        private var headInitialized = false
        private var lastRaw: Long = 0L
        private var wrapBase: Long = 0L

        /** Monotonic 64-bit rendered-frame count, extending the 32-bit unsigned hardware head. */
        fun headFrames(): Long {
            val raw = sink.playbackHeadPosition.toLong() and 0xFFFF_FFFFL
            if (!headInitialized) {
                headInitialized = true
                lastRaw = raw
                return raw
            }
            if (raw < lastRaw && lastRaw - raw > 0x4000_0000L) {
                wrapBase += 0x1_0000_0000L
            }
            lastRaw = raw
            return wrapBase + raw
        }
    }

    private val lock = Object()
    private val ledger = RunLedger()
    private val queue = ArrayDeque<QueuedChunk>()
    private var queuedBytes: Long = 0L

    private val generation = PlaybackGeneration()
    private val currentGen: Long get() = generation.current

    @Volatile
    private var running = false

    @Volatile
    private var interruptRequested = false

    @Volatile
    private var focusPaused = false

    /** Permanent focus loss: abandon current playback and wait for an explicit user resume. */
    @Volatile
    private var focusHardPaused = false

    /**
     * D: first-playback start gate. When held, the loop does NOT create/dequeue its first
     * AudioTrack; incoming PCM frames keep accumulating in the existing bounded FIFO queue
     * (never dropped/reordered by the gate) and playback starts as soon as the gate is
     * released (Bluetooth route live or its bounded timeout elapsed). Default open, so
     * non-Bluetooth calls and all existing behaviour are unchanged. Only ever toggled from
     * open -> held -> open by CallSession before/around the first track creation.
     */
    private var playbackStartHeld = false

    /**
     * Route-dependent playback usage requested by CallSession (setPlaybackUsage). The playback
     * thread compares each existing track's usage against this value and drains/rebuilds the
     * track on a change (usage cannot be changed on a live AudioTrack).
     */
    @Volatile
    private var desiredPlaybackUsage: Int = CallAudioPathPolicy.PLAYBACK_USAGE

    /**
     * The sink currently owned by the playback thread, or null. Used only as a teardown
     * fallback to unregister a leftover playback track from [PlaybackOutputRoute] when the
     * playback thread could not finish its own cleanup within the release join timeout.
     */
    @Volatile
    private var activeSink: PcmSink? = null

    private var thread: Thread? = null

    // ---- Diagnostics (counts and device state only; never audio content/tokens) ----------
    private val acceptedChunks = AtomicLong(0L)
    private val ledgerRejectedFrames = AtomicLong(0L)
    private val ledgerRejectedChunks = AtomicLong(0L)
    private val skippedChunks = AtomicLong(0L)
    private val playedChunks = AtomicLong(0L)
    private val runIdReuseWarnings = AtomicLong(0L)
    private val droppedAudioEnds = AtomicLong(0L)
    private val droppedChunksReported = AtomicLong(0L)
    private val writtenFramesDiag = AtomicLong(0L)
    private val lastHeadDiag = AtomicLong(-1L)
    private val underrunDiag = AtomicInteger(-1)
    private val pcmPeakLast = AtomicInteger(0)
    private val pcmRmsLast = AtomicInteger(0)
    private val pcmClipLast = AtomicInteger(0)
    private val pcmPeakMax = AtomicInteger(0)
    private val pcmClipMax = AtomicInteger(0)
    private val usageSwitchCount = AtomicLong(0L)
    /** Bitmask of usages successfully built in this call (bit0 MEDIA, bit1 VC; 0..3). */
    private val usageBuiltMask = AtomicInteger(0)
    /** Number of successful tracks that had >=1 real-output sample contradicting their usage. */
    private val usageMismatchCount = AtomicLong(0L)
    @Volatile
    private var usageMismatchLastUsage: Int = 0
    @Volatile
    private var usageMismatchLastOutputType: Int = -1
    /** Usage of the previous successfully built track in this call (0 = none yet). */
    private var lastBuiltUsage: Int = 0
    /** Stream volumes sampled at the latest track creation / play issue (diagnostics). */
    @Volatile
    private var lastVolumesDiag: PlaybackStreamVolumes = PlaybackStreamVolumes()
    private val rejectedByReason = LinkedHashMap<String, Long>()
    private val warnedKeys = LinkedHashSet<String>()
    private val diagMutex = Any()

    /** Info of the current/most recent sink (volatile snapshot for [emitDiagnostics]). */
    @Volatile
    private var trackDiag: PcmSinkInfo? = null

    private fun log(message: String) {
        try {
            logger(message)
        } catch (_: Throwable) {
            // Logging must never interfere with playback.
        }
    }

    private fun shortId(id: String): String = if (id.length <= 24) id else id.take(24) + "…"

    /** Must be called with [lock] held. Returns false when the key was already warned. */
    private fun markWarnOnceLocked(key: String): Boolean {
        if (!warnedKeys.add(key)) return false
        while (warnedKeys.size > 512) {
            val it = warnedKeys.iterator()
            if (!it.hasNext()) break
            it.next()
            it.remove()
        }
        return true
    }

    private fun emitDiagnostics() {
        synchronized(diagMutex) {
            val stats: RunLedger.Stats
            val queued: Int
            val reasons: Map<String, Long>
            synchronized(lock) {
                stats = ledger.stats()
                queued = queue.size
                reasons = LinkedHashMap(rejectedByReason)
            }
            val info = trackDiag
            val volumes = lastVolumesDiag
            val hasTrack = info != null
            val diag = PlaybackDiagnostics(
                acceptedChunks = acceptedChunks.get(),
                ledgerRejectedFrames = ledgerRejectedFrames.get(),
                ledgerRejectedChunks = ledgerRejectedChunks.get(),
                ledgerRejectedFramesByReason = reasons,
                skippedChunks = skippedChunks.get(),
                queuedChunks = queued,
                playedChunks = playedChunks.get(),
                ledgerCleanFinishedRuns = stats.cleanFinishedRuns,
                ledgerTaintedSettledRuns = stats.taintedSettledRuns,
                lateAudioEndsIgnored = stats.lateAudioEndsIgnored,
                runIdReuseWarnings = runIdReuseWarnings.get(),
                droppedAudioEnds = droppedAudioEnds.get(),
                droppedChunksReported = droppedChunksReported.get(),
                sdkInt = info?.sdkInt ?: 0,
                trackRate = info?.rate ?: 0,
                chunkFrames = info?.chunkFrames ?: 0,
                minBufferBytes = info?.minBufferBytes ?: 0,
                requestedBytes = info?.requestedBytes ?: 0,
                bufferSizeInFrames = info?.bufferSizeInFrames ?: -1,
                bufferCapacityInFrames = info?.bufferCapacityInFrames ?: -1,
                startThresholdInFrames = info?.startThresholdInFrames ?: -1,
                thresholdApplied = info?.thresholdApplied ?: false,
                trackState = info?.state ?: 0,
                trackPlayState = info?.playState ?: 0,
                routedDevice = info?.routedDevice ?: "",
                underrunCount = underrunDiag.get(),
                writtenFrames = writtenFramesDiag.get(),
                lastHead = lastHeadDiag.get(),
                playbackUsage = info?.playbackUsage ?: 0,
                playbackContentType = info?.playbackContentType ?: 0,
                // L-1: with NO track, gain diagnostics are unknown (-1), never a fake 0 or 250.
                playbackTrackGainPermille = if (hasTrack) {
                    info!!.trackGainPermille.coerceIn(-1, 1000)
                } else {
                    -1
                },
                playbackPcmGainPermille = if (hasTrack) {
                    info!!.pcmGainPermille.coerceIn(-1, 1000)
                } else {
                    -1
                },
                playbackGainCapPermille = if (hasTrack) {
                    CallAudioPathPolicy.maxPlaybackGainPermilleForUsage(info!!.playbackUsage)
                } else {
                    -1
                },
                playbackVoiceCallVolume = volumes.voiceCallVolume,
                playbackVoiceCallVolumeMax = volumes.voiceCallVolumeMax,
                playbackMusicVolume = volumes.musicVolume,
                playbackMusicVolumeMax = volumes.musicVolumeMax,
                playbackScoVolume = volumes.scoVolume,
                playbackScoVolumeMax = volumes.scoVolumeMax,
                playbackPcmPeakLast = pcmPeakLast.get(),
                playbackPcmRmsLast = pcmRmsLast.get(),
                playbackPcmClipPermilleLast = pcmClipLast.get(),
                playbackPcmPeakMax = pcmPeakMax.get(),
                playbackPcmClipPermilleMax = pcmClipMax.get(),
                playbackUsageSwitches = usageSwitchCount.get(),
                playbackExpectedUsage = desiredPlaybackUsage,
                playbackUsageBuiltMask = usageBuiltMask.get(),
                playbackUsageOutputMismatchCount = usageMismatchCount.get(),
                playbackUsageOutputMismatchUsage = usageMismatchLastUsage,
                playbackUsageOutputMismatchOutputType = usageMismatchLastOutputType,
            )
            try {
                listener.onPlaybackDiagnostics(diag)
            } catch (_: Exception) {
                // Diagnostics are best-effort and must never break playback.
            }
        }
    }

    private fun refreshTrackDiag(t: TrackSession) {
        val live = try {
            t.sink.info
        } catch (_: Exception) {
            t.info
        }
        trackDiag = normalizeSinkInfo(live, t.usage, t.trackGainPermille, t.pcmGainPermille)
            .copy(thresholdApplied = t.info.thresholdApplied)
        underrunDiag.set(
            try {
                t.sink.underrunCount
            } catch (_: Exception) {
                -1
            },
        )
    }

    /**
     * Fills the route/gain diagnostics of a sink snapshot. Real [AndroidPcmSink] and
     * [FakeAudioTrackFactory] report their actual values; legacy JVM fakes that predate these
     * fields (0 / -1 sentinels) inherit what the engine requested for this track.
     */
    private fun normalizeSinkInfo(
        info: PcmSinkInfo,
        usage: Int,
        trackGainPermille: Int,
        pcmGainPermille: Int,
    ): PcmSinkInfo = info.copy(
        playbackUsage = if (info.playbackUsage != 0) info.playbackUsage else usage,
        playbackContentType = if (info.playbackContentType != 0) {
            info.playbackContentType
        } else {
            CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE
        },
        trackGainPermille = if (info.trackGainPermille >= 0) info.trackGainPermille else trackGainPermille,
        pcmGainPermille = if (info.pcmGainPermille >= 0) info.pcmGainPermille else pcmGainPermille,
    )

    fun start() {
        synchronized(lock) {
            if (running) return
            running = true
            thread = Thread({ playbackLoop() }, "moss-playback").also { it.start() }
        }
    }

    /**
     * D (CallSession, before [start]): hold the FIRST playback track until
     * [releasePlaybackStart]. Audio frames received meanwhile stay queued in order in the
     * bounded FIFO. No other state (ledger, focus, diagnostics) is altered by the gate.
     */
    fun holdPlaybackStart() {
        synchronized(lock) { playbackStartHeld = true }
    }

    /**
     * Releases the first-playback gate (Bluetooth route is live, the target fell back, or the
     * bounded wait timed out). Wakes the playback loop immediately; later calls are no-ops.
     */
    fun releasePlaybackStart() {
        synchronized(lock) {
            playbackStartHeld = false
            lock.notifyAll()
        }
    }

    /**
     * Selects the route-dependent playback usage (AudioAttributes.USAGE_MEDIA for headset
     * routes, USAGE_VOICE_COMMUNICATION for the built-in speaker / earpiece). Takes effect on
     * the next track creation; a live track with a different usage is allowed to render every
     * already-written chunk (played / playedRun receipts intact), then closed and rebuilt with
     * the new usage for the remaining queued chunks. Usage is not hot-swappable on AudioTrack.
     * Audio focus is NOT touched here: a held focus grant is kept (AudioAttributes on a focus
     * request are advisory; routing/AEC follow the AudioTrack attributes), so a usage change
     * can never abandon, pause or clear queued audio through the focus path.
     */
    fun setPlaybackUsage(usage: Int) {
        if (usage != CallAudioPathPolicy.USAGE_MEDIA &&
            usage != CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION
        ) {
            return
        }
        synchronized(lock) {
            if (desiredPlaybackUsage == usage) return
            desiredPlaybackUsage = usage
            lock.notifyAll()
        }
    }

    /** Called on every (re)connect with a fresh connection generation. Clears all old state. */
    fun onConnected(gen: Long) {
        require(gen > 0) { "generation must be positive" }
        synchronized(lock) {
            generation.connect(gen)
            interruptRequested = false
            clearQueueLocked()
            ledger.reset()
            warnedKeys.clear()
            // D: playbackStartHeld is deliberately NOT cleared here. A transport reconnect
            // while the bounded first-playback gate is still waiting must keep holding the
            // first track (and its frames in this fresh queue) until the gate opens; clearing
            // it here would let TTS start on the earpiece during the SCO connect window.
            // releasePlaybackStart() (gate opened) and release() (engine torn down) clear it.
            lock.notifyAll()
        }
        emitDiagnostics()
    }

    /** Called when the socket drops or the session ends. Never emits playedRun for dropped audio. */
    fun onDisconnected() {
        synchronized(lock) {
            generation.disconnect()
            interruptRequested = false
            clearQueueLocked()
            ledger.reset()
            warnedKeys.clear()
            lock.notifyAll()
        }
        emitDiagnostics()
    }

    private fun rejectionMessage(reason: ChunkRejectReason?, frames: Long, runId: String): String {
        val id = shortId(runId)
        return when (reason) {
            ChunkRejectReason.INVALID_IDS ->
                "账本拒绝 ${frames} 帧下行音频：缺少 runId 或 chunkId，已忽略，不播放、不产生回执"
            ChunkRejectReason.ABANDONED ->
                "账本拒绝 ${frames} 帧下行音频（runId=$id）：该段已被打断或音频焦点丢失放弃，迟到帧已忽略，不播放、不产生回执"
            ChunkRejectReason.ALREADY_FINISHED ->
                "账本拒绝 ${frames} 帧下行音频（runId=$id）：该 runId 在本连接内已播完/已结算，疑似 runId 复用或迟到帧，已忽略，不播放、不产生回执"
            ChunkRejectReason.TAINTED ->
                "账本拒绝 ${frames} 帧下行音频（runId=$id）：该段已标记为不可完整播报（tainted），不播放、不产生回执"
            ChunkRejectReason.AFTER_AUDIO_END ->
                "账本拒绝 ${frames} 帧下行音频（runId=$id）：音频晚于该段 audioEnd 到达，已忽略，不产生回执"
            null ->
                "账本拒绝 ${frames} 帧下行音频（runId=$id）：该段当前不接受新的音频块，不播放、不产生回执"
        }
    }

    /**
     * Enqueues one downlink `audio` frame. Base64 decoding happens on the caller (WS) thread;
     * the sink write happens on the playback thread. Malformed or unplayable chunks taint
     * their run so it never produces a false `playedRun`. A frame carrying `dropped > 0`
     * (gateway backpressure, M-4, also on `scopeEnd` frames) taints its run BEFORE the chunk
     * is accepted or any `scopeEnd` completion is evaluated, so a run with dropped audio can
     * never emit `playedRun` either.
     */
    fun onAudioFrame(gen: Long, frame: ServerFrame.Audio) {
        val rateOk = frame.sampleRate in MIN_SAMPLE_RATE..MAX_SAMPLE_RATE
        val pcm: ByteArray? = if (rateOk) ServerFrames.decodeAudio(frame.data) else null
        val stats = if (pcm != null) PcmSignalStats.of(pcm) else PcmSignalStats.ZERO
        var problem: String? = null
        var droppedWarn: String? = null
        var dirty = false
        synchronized(lock) {
            if (!generation.owns(gen)) return
            if (frame.dropped > 0) {
                // M-4 × scopeEnd: the gateway dropped audio chunks of this run (slow
                // connection backpressure) and attached the count to this audio frame. Taint
                // the run FIRST - before the chunk is accepted or a trailing scopeEnd reaches
                // ledger.onAllAudioSent - so a run with dropped audio can never emit a false
                // playedRun (same taint semantics as audioEnd.dropped > 0). Existing taint
                // logic then guarantees: any earlier queued chunks are skipped, an in-flight
                // chunk keeps only its truthful Played, and the tainted run settles without
                // PlayedRun when its terminal audioEnd arrives.
                ledger.onInvalidChunk(frame.runId)
                dirty = true
                log("audio-frame dropped=${frame.dropped} run=${shortId(frame.runId)} chunk=${shortId(frame.chunkId)} scopeEnd=${frame.scopeEnd} -> taint run, no playedRun")
                if (markWarnOnceLocked("droppedframe|${frame.runId}")) {
                    droppedWarn = "网关因背压丢弃了该段（runId=${shortId(frame.runId)}）的 ${frame.dropped} 个音频块（audio.dropped=${frame.dropped}）：已标记为不可完整播报，不发送 playedRun"
                }
            }
            if (!rateOk || pcm == null) {
                ledger.onInvalidChunk(frame.runId)
                dirty = true
                val msg = if (!rateOk) {
                    "下行音频采样率不合法（${frame.sampleRate} Hz），已忽略并放弃该段播完回执"
                } else {
                    "下行音频 data 不是合法 PCM16 base64，已忽略并放弃该段播完回执"
                }
                problem = if (markWarnOnceLocked("invalid|${frame.runId}|${frame.chunkId}|${frame.sampleRate}")) msg else null
            } else if (queue.size >= MAX_QUEUED_CHUNKS || queuedBytes + pcm.size > MAX_QUEUED_BYTES) {
                // Bounded pending queue (matters especially while focus is lost and the
                // playback thread is paused). A dropped chunk taints its run so audioEnd can
                // never claim the whole run was played. Because a tainted run must not be
                // reported as fully played, its chunks still waiting in the queue are later
                // dropped unplayed via ledger.shouldSkip + onChunkSkipped; chunks that had
                // already truly rendered before the taint keep their truthful `played`
                // receipts. `playedRun` is suppressed for the run.
                ledger.onInvalidChunk(frame.runId)
                dirty = true
                val msg =
                    "待播音频队列已达上限（$MAX_QUEUED_CHUNKS 块 / ${MAX_QUEUED_BYTES / 1024} KiB），已丢弃该块并标记该段不可完整播报，不发送 playedRun"
                problem = if (markWarnOnceLocked("queuefull|${frame.runId}")) msg else null
            } else {
                val outcome = ledger.acceptChunk(frame.runId, frame.turnId, frame.chunkId)
                if (outcome.accepted) {
                    queue.addLast(
                        QueuedChunk(
                            gen,
                            PlaybackChunk(
                                runId = frame.runId,
                                turnId = frame.turnId,
                                chunkId = frame.chunkId,
                                sampleRate = frame.sampleRate,
                                pcm = pcm,
                                frames = pcm.size / 2,
                                last = frame.last,
                            ),
                        ),
                    )
                    queuedBytes += pcm.size.toLong()
                    acceptedChunks.incrementAndGet()
                    // Per-chunk source PCM statistics (numbers only; never audio content):
                    // shows whether the TTS itself is already clipped/full-scale before any
                    // gain is applied, independent of the route/stream volume.
                    pcmPeakLast.set(stats.peak)
                    pcmRmsLast.set(stats.rms)
                    pcmClipLast.set(stats.clipPermille)
                    if (stats.peak > pcmPeakMax.get()) pcmPeakMax.set(stats.peak)
                    if (stats.clipPermille > pcmClipMax.get()) pcmClipMax.set(stats.clipPermille)
                    log(
                        "chunk-pcm run=${shortId(frame.runId)} chunk=${shortId(frame.chunkId)} " +
                            "frames=${stats.frames} peak=${stats.peak} rms=${stats.rms} " +
                            "clipPermille=${stats.clipPermille}",
                    )
                    dirty = true
                    if (frame.scopeEnd) {
                        // H-1: this accepted chunk closes a playback scope (`audio.done` on
                        // the Host). Tell the ledger all audio of the scope was delivered;
                        // it emits PlayedRun as soon as every accepted chunk has truly
                        // played (immediately here only if nothing is pending). Receipts are
                        // emitted under the ledger lock so ordering with Played is total.
                        val receipts = ledger.onAllAudioSent(frame.runId)
                        for (receipt in receipts) listener.onReceipt(gen, receipt)
                    }
                    lock.notifyAll()
                } else {
                    // Never silently drop: count + classify every RunLedger refusal and
                    // surface a warning (deduplicated per runId+reason to avoid UI flooding).
                    val frames = (pcm.size / 2).toLong()
                    val reason = outcome.reason
                    val reasonName = reason?.name ?: "UNKNOWN"
                    ledgerRejectedFrames.addAndGet(frames)
                    ledgerRejectedChunks.incrementAndGet()
                    rejectedByReason[reasonName] = (rejectedByReason[reasonName] ?: 0L) + frames
                    dirty = true
                    val msg = rejectionMessage(reason, frames, frame.runId)
                    problem = if (markWarnOnceLocked("reject|${frame.runId}|$reasonName")) msg else null
                    log("ledger-reject run=${shortId(frame.runId)} chunk=${shortId(frame.chunkId)} frames=$frames reason=$reasonName")
                }
            }
        }
        if (dirty) emitDiagnostics()
        droppedWarn?.let { listener.onPlaybackProblem(it) }
        problem?.let { listener.onPlaybackProblem(it) }
    }

    /**
     * A malformed downlink `audio` frame whose runId was still extractable. It never
     * reaches the queue, but its run must be tainted so the later `audioEnd` does not
     * look like a zero-chunk run and emit a false `playedRun`.
     */
    fun onMalformedAudio(gen: Long, runId: String, reason: String) {
        var applied = false
        var warn: String? = null
        synchronized(lock) {
            if (!generation.owns(gen)) return
            ledger.onInvalidChunk(runId)
            applied = true
            if (markWarnOnceLocked("malformed|$runId|$reason")) {
                warn = "下行音频帧格式不合法（$reason），已忽略该帧并标记该段不可完整播报，不发送 playedRun"
            }
        }
        if (applied) {
            emitDiagnostics()
            warn?.let { listener.onPlaybackProblem(it) }
        }
    }

    /**
     * Registers a server `audioEnd`; may immediately complete a zero-chunk run.
     *
     * [dropped] is the gateway's optional `audioEnd.dropped` count (backpressure: how many
     * audio chunks of this run it dropped, M-4). When > 0 the run is tainted first so no
     * `playedRun` is ever emitted for it; per-chunk `played` receipts already earned stay
     * truthful.
     */
    fun onAudioEnd(gen: Long, runId: String, dropped: Int = 0) {
        var warn: String? = null
        var dirty = false
        synchronized(lock) {
            if (!generation.owns(gen)) return
            if (dropped > 0) {
                ledger.onInvalidChunk(runId)
                droppedAudioEnds.incrementAndGet()
                droppedChunksReported.addAndGet(dropped.toLong())
                dirty = true
                log("audioEnd dropped=$dropped run=${shortId(runId)} -> taint run, no playedRun")
                if (markWarnOnceLocked("dropped|$runId")) {
                    warn = "网关因背压丢弃了该段（runId=${shortId(runId)}）的 $dropped 个音频块（audioEnd.dropped=$dropped）：已标记为不可完整播报，逐块 played 仍如实上报，不发送 playedRun"
                }
            }
            // A clean run that was drained early by `scopeEnd` stays OPEN in the ledger until
            // its terminal audioEnd (or a continuation segment) arrives, so this expected
            // audioEnd does NOT count as runId reuse. Only a truly settled/abandoned runId
            // (including a duplicate audioEnd after the terminal one already closed it) warns.
            val prior = ledger.status(runId)
            if (prior == RunStatus.FINISHED_CLEAN || prior == RunStatus.FINISHED_TAINTED || prior == RunStatus.ABANDONED) {
                runIdReuseWarnings.incrementAndGet()
                dirty = true
                log("audioEnd for settled/abandoned run=${shortId(runId)} status=$prior -> ignored (possible runId reuse/late frame)")
                if (warn == null && markWarnOnceLocked("endreuse|$runId")) {
                    warn = when (prior) {
                        RunStatus.FINISHED_CLEAN ->
                            "收到已播完/已结算的 runId 的重复或迟到 audioEnd（runId=${shortId(runId)}，疑似同连接 runId 复用）；已忽略，不会重复发送 playedRun"
                        RunStatus.FINISHED_TAINTED ->
                            "收到已按不可完整播报结算的 runId 的重复或迟到 audioEnd（runId=${shortId(runId)}，疑似同连接 runId 复用）；已忽略"
                        else ->
                            "收到已被打断/放弃的 runId 的迟到 audioEnd（runId=${shortId(runId)}，疑似同连接 runId 复用）；已忽略，不会产生 playedRun"
                    }
                }
            }
            val receipts = ledger.onAudioEnd(runId)
            for (receipt in receipts) listener.onReceipt(gen, receipt)
            // Always refresh diagnostics: a tainted run may settle here without any receipt.
            dirty = true
            lock.notifyAll()
        }
        if (dirty) emitDiagnostics()
        warn?.let { listener.onPlaybackProblem(it) }
    }

    /**
     * User pressed interrupt/stop. The playback thread pauses the sink, measures
     * actually rendered frames, clears the queue and emits the `interrupt` receipt.
     */
    fun requestInterrupt() {
        synchronized(lock) {
            interruptRequested = true
            lock.notifyAll()
        }
    }

    /** Transient audio-focus loss pauses rendering (and receipts) until focus returns. */
    fun setFocusPaused(paused: Boolean) {
        synchronized(lock) {
            focusPaused = paused
            if (!paused && !focusHardPaused) lock.notifyAll()
        }
    }

    /**
     * Permanent audio-focus loss: abandon open runs and queued audio (清账), then pause the
     * current utterance. No interrupt/playedRun receipt is emitted for the abandoned audio.
     * New audio arriving while lost is still accepted into the bounded queue, but old runIds
     * are abandoned and ignored. Playback resumes only after [onFocusRegained].
     */
    fun onFocusLostPermanently() {
        synchronized(lock) {
            focusPaused = true
            focusHardPaused = true
            clearQueueLocked()
            ledger.onInterrupt(null, null, 0.0)
            lock.notifyAll()
        }
        emitDiagnostics()
    }

    /** User resumed playback and audio focus was granted again. */
    fun onFocusRegained() {
        synchronized(lock) {
            focusPaused = false
            focusHardPaused = false
            lock.notifyAll()
        }
    }

    /** Stops the playback thread and releases the sink. No more receipts are emitted. */
    fun release() {
        val t: Thread?
        synchronized(lock) {
            running = false
            // L-1: a stopped engine must never carry a stale first-playback hold into reuse.
            playbackStartHeld = false
            generation.disconnect()
            interruptRequested = false
            clearQueueLocked()
            ledger.reset()
            focusPaused = false
            focusHardPaused = false
            t = thread
            thread = null
            lock.notifyAll()
        }
        if (t != null && t !== Thread.currentThread()) {
            try {
                t.join(1500)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
        // L-1 fallback: normally the exiting playback thread's closeTrack() releases the sink
        // (AndroidPcmSink.release() detaches it from PlaybackOutputRoute). If the thread is still
        // alive after the bounded join, make sure a dead/stuck track is not left registered as
        // the live output-route source.
        val leftover = activeSink
        if (leftover is PlaybackOutputSource) {
            PlaybackOutputRoute.detach(leftover)
        }
    }

    /** Must be called while holding [lock]. */
    private fun clearQueueLocked() {
        queue.clear()
        queuedBytes = 0L
    }

    // ------------------------------------------------------------------------------------

    /**
     * Builds an INITIALIZED-but-not-playing sink for [rate] and lowers the Android 12+ start
     * threshold to 1 frame (best effort). NEVER calls play(): the playback thread primes
     * PCM first (prime-before-play).
     */
    private fun createTrack(rate: Int, chunkFrames: Int, id: Long): TrackSession? {
        // Route-dependent usage + CONSTANT app-side gain. The APP-SIDE gain never includes
        // the platform stream volume and never scales with an index/max: USAGE_MEDIA = 1.0,
        // USAGE_VOICE_COMMUNICATION = 0.25. Volume keys are applied by the platform; the
        // per-chunk refresh hook is kept as a no-op for the gain (see refreshGainForChunk).
        val usage = desiredPlaybackUsage
        val volumes = try {
            streamVolumes()
        } catch (_: Exception) {
            PlaybackStreamVolumes()
        }
        lastVolumesDiag = volumes
        val gainCapPermille = CallAudioPathPolicy.maxPlaybackGainPermilleForUsage(usage)
        // Route-aware single-layer APP gain, CONSTANT per usage: MEDIA = 1.0 (platform media
        // volume is the only attenuation), VC = 0.25 (-12 dB ceiling only, never scaled by a
        // stream index/max). PCM16 is the only layer that applies it (AudioTrack gain is 1.0).
        val totalGain = CallAudioPathPolicy.playbackGainForUsage(
            usage,
            CallAudioPathPolicy.volumeIndexForUsage(volumes, usage),
            CallAudioPathPolicy.volumeMaxForUsage(volumes, usage),
        )
        val trackGain = 1.0f
        val pcmGain = totalGain
        val requestedTrackPermille = Math.round(trackGain * 1000f).coerceIn(0, 1000)
        val requestedPcmPermille = Math.round(pcmGain * 1000f).coerceIn(0, 1000)
        val sink = try {
            trackFactory.create(rate, chunkFrames, usage, pcmGain)
        } catch (_: Exception) {
            null
        } ?: return null
        // L-1: any failure after the factory created (and possibly attached to
        // PlaybackOutputRoute) the sink must release it, otherwise a dead track stays registered.
        var keepSink = false
        try {
            var info = try {
                sink.info
            } catch (_: Exception) {
                null
            } ?: return null
            info = normalizeSinkInfo(info, usage, requestedTrackPermille, requestedPcmPermille)
            if (info.state != PcmSink.STATE_INITIALIZED) {
                log("track#${id} factory sink not initialized rate=$rate state=${info.state}")
                return null
            }
            var applied = false
            if (info.sdkInt >= PcmSink.API_S_START_THRESHOLD) {
                applied = try {
                    sink.setStartThresholdInFrames(1)
                } catch (_: Exception) {
                    false
                }
                info = try {
                    normalizeSinkInfo(sink.info, usage, requestedTrackPermille, requestedPcmPermille)
                } catch (_: Exception) {
                    info
                }
                if (applied) {
                    log("track#${id} setStartThresholdInFrames(1) applied rate=$rate startThreshold=${info.startThresholdInFrames}")
                } else {
                    log("track#${id} setStartThresholdInFrames(1) failed/unavailable rate=$rate sdk=${info.sdkInt} threshold=${info.startThresholdInFrames}; relying on prime-before-play + continuous feeding")
                }
            } else {
                log("track#${id} setStartThresholdInFrames skipped (sdk=${info.sdkInt} < 31) rate=$rate; relying on prime-before-play + continuous feeding")
            }
            // Query the threshold that will REALLY be applied: setStartThresholdInFrames can fail
            // (thresholdApplied=false) and then the platform default is the buffer capacity.
            val queriedThreshold = try {
                sink.getStartThresholdInFrames()
            } catch (_: Exception) {
                -1
            }
            val effectiveThreshold = if (queriedThreshold > 0) {
                queriedThreshold
            } else {
                estimateStartThreshold(info)
            }
            log("track#${id} startThr=${effectiveThreshold} applied=$applied chunkFrames=$chunkFrames usage=$usage contentType=${CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE} trackGain=$requestedTrackPermille pcmGain=$requestedPcmPermille cap=$gainCapPermille vols=[${volumes.logText()}]: prime-before-play waits until framesWritten >= startThr${if (effectiveThreshold > chunkFrames) " (multi-chunk buffering required)" else ""}")
            val session = TrackSession(
                id = id,
                rate = rate,
                sink = sink,
                info = info.copy(thresholdApplied = applied),
                startThresholdFrames = effectiveThreshold,
                usage = usage,
                trackGainPermille = requestedTrackPermille,
                pcmGainPermille = requestedPcmPermille,
                volumes = volumes,
            )
            // M-3: count usage switches at successful track BUILD time by comparing with the
            // previous successfully built track of this call (never when a track is closed).
            if (lastBuiltUsage != 0 && lastBuiltUsage != usage) usageSwitchCount.incrementAndGet()
            lastBuiltUsage = usage
            val bit = if (usage == CallAudioPathPolicy.USAGE_MEDIA) 1 else 2
            usageBuiltMask.set(usageBuiltMask.get() or bit)
            keepSink = true
            return session
        } finally {
            if (!keepSink) {
                try {
                    sink.release()
                } catch (_: Exception) {
                    // ignore: teardown after a failed creation
                }
            }
        }
    }

    /** Last-resort start-threshold estimate from a sink snapshot (platform default = capacity). */
    private fun estimateStartThreshold(info: PcmSinkInfo): Int {
        if (info.bufferCapacityInFrames > 0) return info.bufferCapacityInFrames
        if (info.bufferSizeInFrames > 0) return info.bufferSizeInFrames
        if (info.requestedBytes / 2 > 0) return info.requestedBytes / 2
        return info.chunkFrames.coerceAtLeast(1)
    }

    /**
     * M-1: per-chunk refresh hook kept for the reused-track path. It still reads the stream
     * volume snapshot for diagnostics on the voice path, but the app-side gain is now a CONSTANT
     * per usage (USAGE_MEDIA 1.0, USAGE_VOICE_COMMUNICATION 0.25) and NEVER scales with any
     * stream index/max: the platform owns the volume keys (STREAM_VOICE_CALL built-in,
     * STREAM_BLUETOOTH_SCO on Bluetooth SCO). The gain value is therefore a no-op for every
     * chunk/route; no rebuild, no dropped or repeated samples. Returns true when diagnostics
     * changed.
     */
    private fun refreshGainForChunk(session: TrackSession): Boolean {
        val usage = session.usage
        if (usage == CallAudioPathPolicy.USAGE_MEDIA) {
            val permille = CallAudioPathPolicy.maxPlaybackGainPermilleForUsage(usage)
            if (session.pcmGainPermille == permille) return false
            val gain = CallAudioPathPolicy.maxPlaybackGainForUsage(usage)
            try {
                session.sink.setPcmGain(gain)
            } catch (_: Exception) {
                return false
            }
            session.pcmGainPermille = permille
            refreshTrackDiag(session)
            return true
        }
        val volumes = try {
            streamVolumes()
        } catch (_: Exception) {
            PlaybackStreamVolumes()
        }
        val totalGain = CallAudioPathPolicy.playbackGainForUsage(
            usage,
            CallAudioPathPolicy.volumeIndexForUsage(volumes, usage),
            CallAudioPathPolicy.volumeMaxForUsage(volumes, usage),
        )
        val permille = Math.round(totalGain * 1000f).coerceIn(0, 1000)
        if (permille == session.pcmGainPermille) {
            // Rounded gain unchanged: only refresh the volume diagnostics snapshot.
            session.volumes = volumes
            lastVolumesDiag = volumes
            return false
        }
        try {
            session.sink.setPcmGain(totalGain)
        } catch (_: Exception) {
            return false
        }
        session.pcmGainPermille = permille
        session.volumes = volumes
        lastVolumesDiag = volumes
        refreshTrackDiag(session)
        log("gain-update track#${session.id} usage=$usage pcmGainPermille=$permille cap=${CallAudioPathPolicy.maxPlaybackGainPermilleForUsage(usage)} vols=[${volumes.logText()}]")
        return true
    }

    /**
     * Diagnostics-only consistency check between the track's AudioAttributes usage and the
     * REAL routed output (the very AudioTrack this sink wraps). Throttled per track. Counts at
     * most once per successfully built track; records the last mismatching (usage, outputType).
     * Does not change usage or playback: a bounded automatic usage override is deliberately
     * left to a later round (transient pre-play routing can look mismatched and could lock a
     * headset call into the wrong usage for the rest of the call).
     */
    private fun checkUsageOutputConsistency(t: TrackSession, at: Long, force: Boolean = false) {
        if (!force && at - t.lastConsistencyCheckAt < OUTPUT_CONSISTENCY_CHECK_MS) return
        t.lastConsistencyCheckAt = at
        val source = t.sink as? PlaybackOutputSource ?: return
        val type = try {
            PlaybackOutputRoute.sampleAndRetain(source)?.type ?: -1
        } catch (_: Exception) {
            -1
        }
        if (type < 0) return
        val consistent = CallAudioPathPolicy.playbackUsageConsistentWithOutput(t.usage, type) ?: return
        if (consistent) return
        usageMismatchLastUsage = t.usage
        usageMismatchLastOutputType = type
        if (!t.mismatchRecorded) {
            t.mismatchRecorded = true
            usageMismatchCount.incrementAndGet()
            log("usage-output-mismatch track#${t.id} usage=${t.usage} outputType=$type expectedUsage=${CallAudioPathPolicy.usageForOutputClass(CallAudioPathPolicy.playbackOutputClass(type))} count=${usageMismatchCount.get()}")
        }
    }

    private fun playbackLoop() {
        var track: TrackSession? = null
        var loopGen: Long = NO_GEN
        var focusHold = false
        var lastPlaybackActive = false
        var nextTrackId = 1L

        fun setActiveFlag(flag: Boolean) {
            if (flag != lastPlaybackActive) {
                lastPlaybackActive = flag
                listener.onPlaybackActive(flag)
            }
        }

        fun refreshActive() {
            val t = track
            val pending = synchronized(lock) { queue.isNotEmpty() }
            setActiveFlag(t != null && (t.inFlight.isNotEmpty() || pending))
        }

        fun closeTrack(reason: String) {
            val t = track
            track = null
            focusHold = false
            if (t != null) {
                try {
                    refreshTrackDiag(t)
                } catch (_: Exception) {
                    // ignore
                }
                val head = try {
                    t.headFrames()
                } catch (_: Exception) {
                    -1L
                }
                val underrun = try {
                    t.sink.underrunCount
                } catch (_: Exception) {
                    -1
                }
                log("track#${t.id} close reason=$reason rate=${t.rate} usage=${t.usage} gainTrack=${t.trackGainPermille} gainPcm=${t.pcmGainPermille} framesWritten=${t.framesWritten} head=$head inFlight=${t.inFlight.size} underrun=$underrun")
                // Retain the last REAL routed output before the track disappears (end-of-call
                // diagnostics must not lose the actual output route at teardown).
                try {
                    PlaybackOutputRoute.sampleAndRetain(t.sink as? PlaybackOutputSource)
                } catch (_: Exception) {
                    // diagnostics only
                }
                try {
                    t.sink.pause()
                } catch (_: Exception) {
                    // ignore
                }
                try {
                    t.sink.release()
                } catch (_: Exception) {
                    // ignore
                }
                if (activeSink === t.sink) activeSink = null
                // L-1: no live track -> diagnostics report usage=0 and gain fields -1 (unknown).
                trackDiag = null
                t.inFlight.clear()
                t.writing = null
            }
            setActiveFlag(false)
        }

        /** Drops every written-but-unacknowledged chunk of [t], tainting their runs. */
        fun taintAndSkipInFlight(t: TrackSession, reason: String) {
            while (t.inFlight.isNotEmpty()) {
                val f = t.inFlight.removeFirst()
                skippedChunks.incrementAndGet()
                synchronized(lock) {
                    if (generation.owns(f.gen)) {
                        ledger.onInvalidChunk(f.chunk.runId)
                        ledger.onChunkSkipped(f.chunk.runId)
                    }
                }
                log("drop-unplayed run=${shortId(f.chunk.runId)} chunk=${shortId(f.chunk.chunkId)} frames=${f.chunk.frames} range=[${f.startFrame},${f.endFrame}) reason=$reason")
            }
            t.writing = null
        }

        /**
         * Starts playback after priming; returns false on failure (banner already emitted).
         * [forced] means the configured start threshold was not reached (buffer full below
         * the reported threshold, or no more frames arrived within the prime timeout).
         */
        fun issuePlay(t: TrackSession, at: Long, forced: Boolean = false): Boolean {
            return try {
                t.sink.play()
                t.playIssued = true
                t.playIssuedAt = at
                t.lastProgressAt = at
                t.zeroWriteSince = 0L
                val head = try {
                    t.headFrames()
                } catch (_: Exception) {
                    0L
                }
                t.lastHarvestHead = head
                val ps = try {
                    t.sink.playState
                } catch (_: Exception) {
                    -1
                }
                val info = try {
                    normalizeSinkInfo(t.sink.info, t.usage, t.trackGainPermille, t.pcmGainPermille)
                } catch (_: Exception) {
                    t.info
                }
                val volumes = t.volumes
                log("play-issued track#${t.id} rate=${t.rate} at=${at}ms usage=${info.playbackUsage} contentType=${info.playbackContentType} trackGainPermille=${info.trackGainPermille} pcmGainPermille=${info.pcmGainPermille} gainCapPermille=${CallAudioPathPolicy.maxPlaybackGainPermilleForUsage(t.usage)} vols=[${volumes.logText()}] framesWritten=${t.framesWritten} head=$head startThr=${t.startThresholdFrames} thresholdApplied=${t.info.thresholdApplied} forced=$forced playState=$ps")
                try {
                    checkUsageOutputConsistency(t, at, force = true)
                } catch (_: Exception) {
                    // diagnostics only: never affects playback
                }
                true
            } catch (e: Exception) {
                log("play-failed track#${t.id} rate=${t.rate} error=${e.javaClass.simpleName}")
                listener.onAudioTrackCreateFailed(t.rate)
                listener.onPlaybackProblem("AudioTrack 启动播放失败（${t.rate} Hz，${e.javaClass.simpleName}），该段回复无法播放，不发送播完回执")
                false
            }
        }

        /** Polls the head and emits `played` for every chunk whose last frame has rendered. */
        fun harvest(t: TrackSession, at: Long): Boolean {
            val head = try {
                t.headFrames()
            } catch (_: Exception) {
                t.lastHarvestHead
            }
            lastHeadDiag.set(head)
            writtenFramesDiag.set(t.framesWritten)
            var dirty = false
            if (head > t.lastHarvestHead) {
                t.lastHarvestHead = head
                t.lastProgressAt = at
                dirty = true
            }
            while (t.inFlight.isNotEmpty() && t.inFlight.first().endFrame <= head) {
                val f = t.inFlight.removeFirst()
                if (t.writing === f) t.writing = null
                val durationMs = f.chunk.frames * 1000.0 / t.rate.toDouble()
                synchronized(lock) {
                    if (generation.owns(f.gen)) {
                        val receipts = ledger.onChunkFullyPlayed(f.chunk.runId, f.chunk.turnId, f.chunk.chunkId, durationMs)
                        for (r in receipts) listener.onReceipt(f.gen, r)
                        if (receipts.any { it is Receipt.Played }) playedChunks.incrementAndGet()
                    }
                }
                log("chunk-acked run=${shortId(f.chunk.runId)} chunk=${shortId(f.chunk.chunkId)} range=[${f.startFrame},${f.endFrame}) head=$head durationMs=${durationMs.toLong()}")
                dirty = true
            }
            if (dirty) refreshTrackDiag(t)
            return dirty
        }

        /** Diagnostics samples at +100 ms / +500 ms after play (playState/head/underrunCount). */
        fun sampleTrack(t: TrackSession, at: Long) {
            if (!t.playIssued || t.playIssuedAt < 0L) return
            val ps = try {
                t.sink.playState
            } catch (_: Exception) {
                -1
            }
            val head = try {
                t.headFrames()
            } catch (_: Exception) {
                -1L
            }
            val underrun = try {
                t.sink.underrunCount
            } catch (_: Exception) {
                -1
            }
            val elapsed = at - t.playIssuedAt
            if (!t.sample100 && elapsed >= 100L) {
                t.sample100 = true
                log("sample +100ms track#${t.id} rate=${t.rate} playState=$ps head=$head underrun=$underrun framesWritten=${t.framesWritten} buffered=${t.framesWritten - head} threshold=${t.info.startThresholdInFrames}")
                underrunDiag.set(underrun)
                lastHeadDiag.set(head)
            }
            if (!t.sample500 && elapsed >= 500L) {
                t.sample500 = true
                log("sample +500ms track#${t.id} rate=${t.rate} playState=$ps head=$head underrun=$underrun framesWritten=${t.framesWritten} buffered=${t.framesWritten - head} threshold=${t.info.startThresholdInFrames}")
                underrunDiag.set(underrun)
                lastHeadDiag.set(head)
            }
        }

        while (true) {
            if (!running) {
                closeTrack("shutdown")
                setActiveFlag(false)
                // L-1: publish the no-track snapshot (usage 0, gains -1) so the final
                // diagnostics never describe a track that no longer exists; the expected
                // usage and built-usage mask still carry the call's A/B evidence.
                emitDiagnostics()
                return
            }

            // (A) Generation / shutdown handling.
            val genAtTop = currentGen
            if (genAtTop != loopGen) {
                closeTrack("generation-change")
                setActiveFlag(false)
                loopGen = genAtTop
                if (loopGen == NO_GEN) {
                    synchronized(lock) { interruptRequested = false }
                    continue
                }
            }
            if (loopGen == NO_GEN) {
                synchronized(lock) {
                    if (running && currentGen == NO_GEN) {
                        try {
                            lock.wait(80)
                        } catch (_: InterruptedException) {
                            Thread.currentThread().interrupt()
                        }
                    }
                }
                continue
            }

            // (B) Interrupt: harvest already-rendered chunks, measure the partial in-flight
            // chunk, abandon open runs, close the track and emit the interrupt receipt.
            if (interruptRequested) {
                val gen = loopGen
                var partialMs = 0.0
                var activeRunId: String? = null
                var activeTurnId: String? = null
                val tr = track
                if (tr != null) {
                    // Anything the head already crossed is truly rendered: emit its Played.
                    harvest(tr, clock())
                    if (tr.inFlight.isNotEmpty()) {
                        if (!focusHold) {
                            try {
                                tr.sink.pause()
                            } catch (_: Exception) {
                                // ignore
                            }
                        }
                        val head = try {
                            tr.headFrames()
                        } catch (_: Exception) {
                            tr.lastHarvestHead
                        }
                        val first = tr.inFlight.first()
                        val rendered = (head - first.startFrame).coerceIn(0L, first.chunk.frames.toLong())
                        partialMs = rendered * 1000.0 / tr.rate.toDouble()
                        activeRunId = first.chunk.runId
                        activeTurnId = first.chunk.turnId
                        log("interrupt track#${tr.id} head=$head chunkStart=${first.startFrame} chunkEnd=${first.endFrame} rendered=$rendered frames partialMs=${partialMs.toLong()} framesWritten=${tr.framesWritten}")
                    }
                }
                closeTrack("interrupt")
                setActiveFlag(false)
                synchronized(lock) {
                    // Second check under the lock: a reconnect/new session may have replaced
                    // the generation while the track was being paused/closed. In that case
                    // the interrupt belongs to the old generation and must NOT clear the new
                    // generation's queue, ledger, interrupt flag or emit any receipt.
                    if (running && generation.owns(gen)) {
                        if (activeRunId == null) {
                            val nextQueued = queue.firstOrNull {
                                it.gen == gen && !ledger.shouldSkip(it.chunk.runId)
                            }
                            activeRunId = nextQueued?.chunk?.runId
                            activeTurnId = nextQueued?.chunk?.turnId
                        }
                        val receipt = ledger.onInterrupt(activeRunId, activeTurnId, partialMs)
                        // Emitted under the ledger lock so ordering with other receipts is total.
                        listener.onReceipt(gen, receipt)
                        clearQueueLocked()
                        interruptRequested = false
                    }
                }
                emitDiagnostics()
                refreshActive()
                continue
            }

            // (B2) Permanent focus loss: drop the in-flight chunks and release the track
            // without any receipt, then wait until the user resumes and focus is re-granted.
            if (focusHardPaused) {
                if (track != null) {
                    closeTrack("focus-lost-permanent")
                    emitDiagnostics()
                }
                refreshActive()
                synchronized(lock) {
                    if (running && generation.owns(loopGen) && focusHardPaused) {
                        try {
                            lock.wait(80)
                        } catch (_: InterruptedException) {
                            Thread.currentThread().interrupt()
                        }
                    }
                }
                continue
            }

            // (B3) Transient / delayed focus pause: pause the sink but keep its buffered data
            // and the queue. Never dequeue a chunk or create/start a sink while focus is
            // paused (Android 12+ mutes a track that starts without focus: head stays 0).
            if (focusPaused) {
                val tr = track
                if (tr != null && !focusHold) {
                    try {
                        tr.sink.pause()
                    } catch (_: Exception) {
                        // ignore
                    }
                    focusHold = true
                    val h = try {
                        tr.headFrames()
                    } catch (_: Exception) {
                        -1L
                    }
                    log("focus-pause track#${tr.id} paused head=$h framesWritten=${tr.framesWritten} inFlight=${tr.inFlight.size}")
                }
                synchronized(lock) {
                    if (running && generation.owns(loopGen) && focusPaused && !focusHardPaused) {
                        try {
                            lock.wait(80)
                        } catch (_: InterruptedException) {
                            Thread.currentThread().interrupt()
                        }
                    }
                }
                continue
            }

            // Focus resumed: re-play the same sink; its buffered data is retained.
            if (focusHold) {
                val tr = track
                if (tr != null && tr.playIssued) {
                    try {
                        tr.sink.play()
                        val at = clock()
                        tr.lastProgressAt = at
                        tr.zeroWriteSince = 0L
                        val h = tr.headFrames()
                        tr.lastHarvestHead = h
                        log("focus-resume track#${tr.id} play() head=$h framesWritten=${tr.framesWritten}")
                    } catch (e: Exception) {
                        log("focus-resume play failed track#${tr.id} error=${e.javaClass.simpleName}")
                    }
                }
                focusHold = false
            }

            var at = clock()
            var dirty = false
            var tr = track
            val desiredUsage = desiredPlaybackUsage
            // Route-dependent usage changed while the current track is idle or fully drained:
            // close it now so the next chunk is created on a track with the new usage. Tracks
            // with buffered/in-flight audio are never cut here; they drain first (see D).
            if (tr != null && tr.usage != desiredUsage && tr.writing == null && tr.inFlight.isEmpty()) {
                log("usage-switch: closing track#${tr.id} usage=${tr.usage} desired=$desiredUsage")
                closeTrack("usage-switch")
                tr = null
                dirty = true
            }
            if (tr != null) {
                if (harvest(tr, at)) dirty = true
                sampleTrack(tr, at)
                checkUsageOutputConsistency(tr, at)

                // (B3b) Prime wait timeout: playback has not started yet and the frames
                // written so far are still below the actual start threshold (e.g. the device
                // rejected setStartThresholdInFrames(1) so the threshold is the buffer
                // capacity). Waiting forever would deadlock a short single-chunk greeting:
                // after PRIME_WAIT_TIMEOUT_MS start anyway. If later chunks arrive and cross
                // the threshold the platform begins rendering; the stall watchdog still
                // protects against a track that never starts.
                if (!tr.playIssued && tr.framesWritten > 0L && tr.framesWritten < tr.startThresholdFrames.toLong()) {
                    val waited = at - tr.primeSinceAt
                    if (waited >= PRIME_WAIT_TIMEOUT_MS) {
                        log("prime-timeout track#${tr.id} rate=${tr.rate} waitedMs=$waited framesWritten=${tr.framesWritten} startThr=${tr.startThresholdFrames} chunkFrames=${tr.info.chunkFrames} thresholdApplied=${tr.info.thresholdApplied}; forcing play()")
                        if (!issuePlay(tr, at, forced = true)) {
                            taintAndSkipInFlight(tr, "play-failed")
                            closeTrack("play-failed")
                            emitDiagnostics()
                            refreshActive()
                            continue
                        }
                        dirty = true
                    }
                }

                // (B4) True stall: written-but-unacknowledged chunk(s) and no progress
                // (neither head advance nor accepted write) for STALL_TIMEOUT_MS.
                if (tr.inFlight.isNotEmpty() && tr.playIssued) {
                    val elapsed = at - tr.lastProgressAt
                    if (elapsed > STALL_TIMEOUT_MS) {
                        val oldest = tr.inFlight.first()
                        val head = tr.lastHarvestHead
                        val underrun = try {
                            tr.sink.underrunCount
                        } catch (_: Exception) {
                            -1
                        }
                        val playState = try {
                            tr.sink.playState
                        } catch (_: Exception) {
                            -1
                        }
                        log("STALL track#${tr.id} rate=${tr.rate} elapsedMs=$elapsed head=$head chunkStart=${oldest.startFrame} chunkEnd=${oldest.endFrame} framesWritten=${tr.framesWritten} underrun=$underrun playState=$playState threshold=${tr.info.startThresholdInFrames} capacity=${tr.info.bufferCapacityInFrames}")
                        listener.onPlaybackProblem(
                            "AudioTrack 播放头停止推进：head=$head, chunkStart=${oldest.startFrame}, chunkEnd=${oldest.endFrame}, framesWritten=${tr.framesWritten}, elapsed=${elapsed}ms, playState=$playState, underrun=$underrun, rate=${tr.rate}, threshold=${tr.info.startThresholdInFrames}, capacity=${tr.info.bufferCapacityInFrames}。已放弃当前块并释放音频轨，不发送播完回执",
                        )
                        taintAndSkipInFlight(tr, "stall")
                        closeTrack("stall")
                        emitDiagnostics()
                        refreshActive()
                        continue
                    }
                }
            }

            // (C) Find the next playable chunk (cleans stale / tainted prefix) WITHOUT
            // dequeuing it: it stays queued until the track for its rate is ready.
            var candidate: QueuedChunk? = null
            val skippedRuns = ArrayList<String>()
            synchronized(lock) {
                while (running && currentGen == loopGen && !interruptRequested) {
                    val q = queue.peekFirst() ?: break
                    if (q.gen != loopGen) {
                        queue.removeFirst()
                        queuedBytes -= q.chunk.pcm.size.toLong()
                        continue
                    }
                    if (ledger.shouldSkip(q.chunk.runId)) {
                        queue.removeFirst()
                        queuedBytes -= q.chunk.pcm.size.toLong()
                        ledger.onChunkSkipped(q.chunk.runId)
                        skippedChunks.incrementAndGet()
                        skippedRuns.add(q.chunk.runId)
                        dirty = true
                        continue
                    }
                    candidate = q
                    break
                }
            }
            for (id in skippedRuns) log("skip queued chunk (tainted/settled/abandoned run) run=${shortId(id)}")

            val cand = candidate
            // A partially written chunk on the current track must keep being fed even when
            // the pending queue is empty (e.g. the last chunk was cut short by a full buffer).
            val hasPartialWrite = track?.writing != null
            if (cand == null && !hasPartialWrite) {
                tr = track
                if (tr != null) {
                    if (tr.inFlight.isNotEmpty()) {
                        // All written chunks are complete; wait for the head to drain them.
                        if (dirty) emitDiagnostics()
                        sleeper(4)
                        continue
                    }
                    if (tr.idleSince == 0L) {
                        tr.idleSince = at
                        log("track#${tr.id} idle (kept for ${IDLE_GRACE_MS}ms) head=${tr.lastHarvestHead} framesWritten=${tr.framesWritten}")
                    }
                    if (at - tr.idleSince >= IDLE_GRACE_MS) {
                        closeTrack("idle-grace-expired")
                        refreshActive()
                        emitDiagnostics()
                        continue
                    }
                }
                if (dirty) emitDiagnostics()
                refreshActive()
                // Wait briefly for new chunks; the 40 ms tick also lets idle grace expire.
                synchronized(lock) {
                    if (running && currentGen == loopGen && !interruptRequested && queue.isEmpty() && !focusPaused && !focusHardPaused) {
                        try {
                            lock.wait(40)
                        } catch (_: InterruptedException) {
                            Thread.currentThread().interrupt()
                        }
                    }
                }
                continue
            }

            // (D) Create / switch the sink so its rate matches the candidate chunk.
            tr = track
            if (cand != null) {
                val chunk = cand.chunk
                if (tr != null && tr.usage != desiredUsage) {
                    if (tr.writing != null) {
                        // Finish writing the partially written old-usage chunk first; it was
                        // already admitted to this track and must not lose frames.
                    } else if (tr.inFlight.isNotEmpty()) {
                        // Usage switch: hold the next chunk back until every frame already
                        // written to the old-usage track has rendered and been acknowledged.
                        if (dirty) emitDiagnostics()
                        sleeper(4)
                        continue
                    } else {
                        log("usage-switch: closing track#${tr.id} usage=${tr.usage} desired=$desiredUsage for next chunk")
                        closeTrack("usage-switch")
                        tr = null
                        dirty = true
                    }
                } else if (tr != null && tr.rate != chunk.sampleRate) {
                    if (tr.writing != null) {
                        // Finish writing the partially written old-rate chunk before switching.
                    } else if (tr.inFlight.isNotEmpty()) {
                        // Rate switch: hold the new-rate chunk back until every already-written
                        // old-rate chunk has rendered and been acknowledged.
                        if (dirty) emitDiagnostics()
                        sleeper(4)
                        continue
                    } else {
                        log("rate-switch: closing track#${tr.id} rate=${tr.rate} for next rate=${chunk.sampleRate}")
                        closeTrack("rate-switch")
                        tr = null
                        dirty = true
                    }
                }
            }

            if (cand != null && tr == null) {
                val chunk = cand.chunk
                // D: first-playback Bluetooth start gate. While held, the candidate stays at
                // the head of the bounded FIFO (not dequeued, ledger untouched, no receipts,
                // no AudioTrack created). Frames received during the wait are already in that
                // FIFO in arrival order; nothing is dropped or reordered by this gate. The
                // caller bounds the wait and releases the gate on route truth / timeout.
                val startHeld = synchronized(lock) { playbackStartHeld }
                if (startHeld) {
                    refreshActive()
                    synchronized(lock) {
                        if (running && generation.owns(loopGen) && playbackStartHeld &&
                            !interruptRequested && !focusHardPaused && !focusPaused
                        ) {
                            try {
                                lock.wait(40)
                            } catch (_: InterruptedException) {
                                Thread.currentThread().interrupt()
                            }
                        }
                    }
                    continue
                }
                // Build the sink under the engine lock: every focus transition takes the same
                // lock, so a sink can never be created after a focus pause/loss was recorded.
                val created = synchronized(lock) {
                    if (!running || !generation.owns(loopGen) || interruptRequested || focusHardPaused || focusPaused) {
                        null
                    } else {
                        createTrack(chunk.sampleRate, chunk.frames, nextTrackId)
                    }
                }
                if (created == null) {
                    val transientFocusPause = synchronized(lock) {
                        running && generation.owns(loopGen) && !interruptRequested && !focusHardPaused && focusPaused
                    }
                    if (transientFocusPause) {
                        // Focus paused between the top gate and here: the candidate is still at
                        // the head of the queue (ledger untouched); wait for focus at the top.
                        continue
                    }
                    if (!running || !generation.owns(loopGen) || interruptRequested || focusHardPaused) {
                        // Interrupt / generation change / hard loss cleanup runs at the top.
                        continue
                    }
                    // Real creation failure: remove the candidate and taint its run so audioEnd
                    // can never claim the run was played, and never retry it in a loop.
                    listener.onAudioTrackCreateFailed(chunk.sampleRate)
                    listener.onPlaybackProblem("无法以 ${chunk.sampleRate} Hz 创建 AudioTrack，该段回复无法播放，不发送播完回执")
                    var removed = false
                    synchronized(lock) {
                        if (queue.peekFirst() === cand) {
                            queue.removeFirst()
                            queuedBytes -= chunk.pcm.size.toLong()
                            removed = true
                        }
                        if (currentGen == loopGen) {
                            ledger.onInvalidChunk(chunk.runId)
                            ledger.onChunkSkipped(chunk.runId)
                        }
                    }
                    if (removed) skippedChunks.incrementAndGet()
                    log("track-create-failed rate=${chunk.sampleRate} chunk=${shortId(chunk.chunkId)} removed=$removed")
                    emitDiagnostics()
                    refreshActive()
                    continue
                }
                nextTrackId++
                track = created
                activeSink = created.sink
                tr = created
                trackDiag = created.info
                underrunDiag.set(
                    try {
                        created.sink.underrunCount
                    } catch (_: Exception) {
                        -1
                    },
                )
                writtenFramesDiag.set(0L)
                lastHeadDiag.set(0L)
                listener.onAudioTrackCreated(chunk.sampleRate)
                log("track#${created.id} created sdk=${created.info.sdkInt} rate=${created.info.rate} chunkFrames=${created.info.chunkFrames} minBuffer=${created.info.minBufferBytes} requested=${created.info.requestedBytes} bufferSizeFrames=${created.info.bufferSizeInFrames} capacityFrames=${created.info.bufferCapacityInFrames} startThreshold=${created.info.startThresholdInFrames} thresholdApplied=${created.info.thresholdApplied} state=${created.info.state} playState=${created.info.playState} usage=${created.info.playbackUsage} contentType=${created.info.playbackContentType} trackGainPermille=${created.info.trackGainPermille} pcmGainPermille=${created.info.pcmGainPermille} gainCapPermille=${CallAudioPathPolicy.maxPlaybackGainPermilleForUsage(created.usage)} vols=[${created.volumes.logText()}] routed=${created.info.routedDevice}")
                checkUsageOutputConsistency(created, clock(), force = true)
                if (!created.info.thresholdApplied &&
                    created.info.sdkInt >= PcmSink.API_S_START_THRESHOLD &&
                    created.startThresholdFrames > created.info.chunkFrames
                ) {
                    // Informational banner: the device rejected the threshold override, so the
                    // first audible start needs more than one chunk (default threshold =
                    // buffer capacity). Not an error: prime-before-play buffers them first.
                    listener.onPlaybackProblem(
                        "设备不支持降低启动阈值（实际启动阈值 ${created.startThresholdFrames} 帧 > 单块 ${created.info.chunkFrames} 帧）：正在连续缓冲多块至达到阈值后再播放",
                    )
                }
                emitDiagnostics()
            }
            val session = track ?: continue

            // (D2) Reusing a retained (idle) sink: ensure it is PLAYING before feeding; its
            // buffer is retained. If it drained, the platform restarts once the start
            // threshold is met again by the new writes (threshold is 1 when lowered).
            if (session.playIssued && session.inFlight.isEmpty() && session.writing == null) {
                if (session.idleSince != 0L) {
                    session.idleSince = 0L
                    log("track#${session.id} reuse within grace rate=${session.rate} head=${session.lastHarvestHead} framesWritten=${session.framesWritten}")
                }
                val ps = try {
                    session.sink.playState
                } catch (_: Exception) {
                    -1
                }
                if (ps != PcmSink.PLAYSTATE_PLAYING) {
                    try {
                        session.sink.play()
                        session.lastProgressAt = clock()
                        session.zeroWriteSince = 0L
                        session.lastHarvestHead = session.headFrames()
                        log("track#${session.id} re-play on reuse (previous playState=$ps) head=${session.lastHarvestHead} framesWritten=${session.framesWritten}")
                        dirty = true
                    } catch (e: Exception) {
                        listener.onAudioTrackCreateFailed(session.rate)
                        listener.onPlaybackProblem("AudioTrack 无法重新启动播放（${session.rate} Hz，${e.javaClass.simpleName}），该段回复无法播放，不发送播完回执")
                        log("re-play-failed track#${session.id} rate=${session.rate} error=${e.javaClass.simpleName}")
                        taintAndSkipInFlight(session, "replay-failed")
                        closeTrack("replay-failed")
                        emitDiagnostics()
                        continue
                    }
                } else {
                    session.lastProgressAt = clock()
                    session.zeroWriteSince = 0L
                }
            }

            // (E) Continuous non-blocking feeding: up to WRITE_SLICES_PER_PASS write slices
            // across as many same-rate queued chunks as the sink accepts. NEVER waits for the
            // playhead at a chunk boundary; the top of the loop polls the head between passes.
            var wroteBytes = 0
            var slices = 0
            var trackFailed = false
            while (slices < WRITE_SLICES_PER_PASS) {
                if (!running || !generation.owns(loopGen) || interruptRequested || focusHardPaused) break
                if (focusPaused) {
                    if (!focusHold) {
                        try {
                            session.sink.pause()
                        } catch (_: Exception) {
                            // ignore
                        }
                        focusHold = true
                        log("focus-pause(mid-write) track#${session.id} head=${session.lastHarvestHead} framesWritten=${session.framesWritten}")
                    }
                    break
                }
                var cur = session.writing
                if (cur == null) {
                    // A route-dependent usage change arrived while this pass was feeding: do
                    // not admit a new chunk to the old-usage track. Return to the top, let the
                    // already-written chunks drain, then rebuild with the new usage.
                    if (session.usage != desiredPlaybackUsage) break
                    var next: InFlight? = null
                    val pumpSkipped = ArrayList<String>()
                    synchronized(lock) {
                        while (running && currentGen == loopGen && !interruptRequested) {
                            val q = queue.peekFirst() ?: break
                            if (q.gen != loopGen) {
                                queue.removeFirst()
                                queuedBytes -= q.chunk.pcm.size.toLong()
                                continue
                            }
                            if (ledger.shouldSkip(q.chunk.runId)) {
                                queue.removeFirst()
                                queuedBytes -= q.chunk.pcm.size.toLong()
                                ledger.onChunkSkipped(q.chunk.runId)
                                skippedChunks.incrementAndGet()
                                pumpSkipped.add(q.chunk.runId)
                                continue
                            }
                            if (q.chunk.sampleRate != session.rate) break // rate switch: hold it back
                            queue.removeFirst()
                            queuedBytes -= q.chunk.pcm.size.toLong()
                            val c = q.chunk
                            val start = session.framesWritten
                            next = InFlight(q.gen, c, start, start + c.frames.toLong())
                            break
                        }
                    }
                    for (id in pumpSkipped) log("skip queued chunk (tainted/settled/abandoned run) run=${shortId(id)}")
                    val nf = next ?: break
                    // M-1: keep the per-chunk refresh hook before admitting the chunk (refresh
                    // of the diagnostics volume snapshot only; the app-side gain is a constant
                    // per usage and the platform applies the volume keys).
                    if (refreshGainForChunk(session)) dirty = true
                    session.inFlight.addLast(nf)
                    session.writing = nf
                    session.idleSince = 0L
                    val nowAdd = clock()
                    if (session.lastProgressAt < nowAdd) session.lastProgressAt = nowAdd
                    cur = nf
                    dirty = true
                    refreshActive()
                }
                val f: InFlight = cur ?: break
                val pcm = f.chunk.pcm
                val want = minOf(WRITE_SLICE_BYTES, pcm.size - f.writeOffset)
                val n = try {
                    session.sink.write(pcm, f.writeOffset, want)
                } catch (_: Exception) {
                    PcmSink.ERROR_INVALID_OPERATION
                }
                slices++
                if (n > 0) {
                    f.writeOffset += n
                    session.framesWritten += (n / 2).toLong()
                    wroteBytes += n
                    val now = clock()
                    if (session.primeSinceAt == 0L) session.primeSinceAt = now
                    session.lastProgressAt = now
                    session.zeroWriteSince = 0L
                    writtenFramesDiag.set(session.framesWritten)
                    lastHeadDiag.set(session.lastHarvestHead)
                    if (!session.firstWriteLogged) {
                        session.firstWriteLogged = true
                        val ps = try {
                            session.sink.playState
                        } catch (_: Exception) {
                            -1
                        }
                        val head = try {
                            session.headFrames()
                        } catch (_: Exception) {
                            -1L
                        }
                        val ur = try {
                            session.sink.underrunCount
                        } catch (_: Exception) {
                            -1
                        }
                        session.lastHarvestHead = head
                        underrunDiag.set(ur)
                        log("sample first-write track#${session.id} rate=${session.rate} playState=$ps head=$head underrun=$ur framesWritten=${session.framesWritten} playIssued=${session.playIssued} threshold=${session.info.startThresholdInFrames}")
                    }
                    dirty = true
                    val chunkDone = f.writeOffset >= pcm.size
                    val thresholdReached = session.framesWritten >= session.startThresholdFrames.toLong()
                    if (chunkDone) {
                        // Chunk fully written. Prime-before-play: only start playback once the
                        // ACTUAL start threshold is buffered; otherwise keep feeding the next
                        // same-rate chunk(s) right away (threshold lowering failed -> default
                        // threshold = buffer capacity -> several chunks are needed).
                        session.writing = null
                        if (!session.playIssued && thresholdReached) {
                            if (!issuePlay(session, now)) {
                                taintAndSkipInFlight(session, "play-failed")
                                closeTrack("play-failed")
                                emitDiagnostics()
                                trackFailed = true
                                break
                            }
                        }
                        // continue the pass: next same-rate chunk (if any) is written right away
                    } else if (n < want) {
                        // Short write: either the buffer is (nearly) full or the device capped
                        // this write. If the start threshold is already buffered, start
                        // playback; otherwise return to poll/retry (a following write() == 0
                        // means the buffer is full and forces playback below).
                        if (!session.playIssued) {
                            if (thresholdReached && !issuePlay(session, now)) {
                                taintAndSkipInFlight(session, "play-failed")
                                closeTrack("play-failed")
                                emitDiagnostics()
                                trackFailed = true
                                break
                            }
                        }
                        break
                    }
                } else if (n == 0) {
                    if (!session.playIssued) {
                        // The buffer is full but framesWritten is still below the reported
                        // threshold (capacity < threshold estimate): waiting cannot add more
                        // frames, so start playback now.
                        val zeroAt = clock()
                        log("prime-buffer-full track#${session.id} rate=${session.rate} framesWritten=${session.framesWritten} startThr=${session.startThresholdFrames} chunkFrames=${session.info.chunkFrames}; starting playback below reported threshold")
                        if (!issuePlay(session, zeroAt, forced = true)) {
                            taintAndSkipInFlight(session, "play-failed")
                            closeTrack("play-failed")
                            emitDiagnostics()
                            trackFailed = true
                            break
                        }
                    }
                    val now = clock()
                    if (session.zeroWriteSince == 0L) session.zeroWriteSince = now
                    val zeroElapsed = now - session.zeroWriteSince
                    if (zeroElapsed >= WRITE_ZERO_TIMEOUT_MS) {
                        val oldest = if (session.inFlight.isNotEmpty()) session.inFlight.first() else f
                        val ps = try {
                            session.sink.playState
                        } catch (_: Exception) {
                            -1
                        }
                        val ur = try {
                            session.sink.underrunCount
                        } catch (_: Exception) {
                            -1
                        }
                        log("WRITE-ZERO-TIMEOUT track#${session.id} rate=${session.rate} elapsedMs=$zeroElapsed head=${session.lastHarvestHead} chunkStart=${oldest.startFrame} chunkEnd=${oldest.endFrame} framesWritten=${session.framesWritten} playState=$ps underrun=$ur threshold=${session.info.startThresholdInFrames}")
                        listener.onPlaybackProblem(
                            "AudioTrack write() 连续返回 0 超过 ${zeroElapsed}ms：缓冲无法腾出空间（head=${session.lastHarvestHead}, chunkStart=${oldest.startFrame}, chunkEnd=${oldest.endFrame}, framesWritten=${session.framesWritten}, elapsed=${zeroElapsed}ms, playState=$ps, underrun=$ur, rate=${session.rate}, threshold=${session.info.startThresholdInFrames}）。已放弃当前块并释放音频轨，不发送播完回执",
                        )
                        taintAndSkipInFlight(session, "write-zero-timeout")
                        closeTrack("write-zero-timeout")
                        emitDiagnostics()
                        trackFailed = true
                        break
                    }
                    break // go poll the head / sleep at the end of this pass
                } else {
                    listener.onPlaybackProblem("音频写入 AudioTrack 失败（错误码 $n），放弃该段播完回执")
                    log("WRITE-ERROR track#${session.id} rate=${session.rate} code=$n offset=${f.writeOffset}/${pcm.size} run=${shortId(f.chunk.runId)} chunk=${shortId(f.chunk.chunkId)} framesWritten=${session.framesWritten}")
                    taintAndSkipInFlight(session, "write-error")
                    closeTrack("write-error")
                    emitDiagnostics()
                    trackFailed = true
                    break
                }
            }
            if (trackFailed) {
                refreshActive()
                continue
            }
            refreshActive()
            if (dirty || wroteBytes > 0) emitDiagnostics()
            if (wroteBytes == 0) sleeper(4)
        }
    }

    companion object {
        private const val TAG = "MossPlayback"
        private const val NO_GEN = -1L
        private const val MIN_SAMPLE_RATE = 4_000
        private const val MAX_SAMPLE_RATE = 192_000
        private const val WRITE_SLICE_BYTES = 4096
        /** Max non-blocking write slices per loop pass before polling the head again. */
        private const val WRITE_SLICES_PER_PASS = 8
        /** Head/write progress watchdog: written chunks with no progress this long are a stall. */
        private const val STALL_TIMEOUT_MS = 5_000L
        /** `write()` returning 0 for this long (buffer never frees space) aborts the track. */
        private const val WRITE_ZERO_TIMEOUT_MS = 4_000L
        /** Keep an idle sink this long so a quick same-rate follow-up reuses it. */
        private const val IDLE_GRACE_MS = 1_500L
        /** Min interval between usage-vs-real-output consistency samples on one track. */
        private const val OUTPUT_CONSISTENCY_CHECK_MS = 250L
        /**
         * While priming below the actual start threshold, wait at most this long for more
         * same-rate chunks before starting playback anyway (avoids a permanent pre-play stall
         * for short single-chunk utterances when the device rejected threshold lowering).
         */
        private const val PRIME_WAIT_TIMEOUT_MS = 2_000L
        private const val MAX_QUEUED_CHUNKS = 256
        private const val MAX_QUEUED_BYTES = 2L * 1024L * 1024L
    }
}
