package com.mossconcertante.protocol

import java.util.EnumMap

/**
 * Outgoing playback lifecycle receipts (§4.3, §8). These are NOT authorization: they never
 * answer interactions or approve tools.
 */
sealed interface Receipt {
    data class Played(val runId: String, val turnId: String, val chunkId: String) : Receipt
    data class PlayedRun(val runId: String, val turnId: String?) : Receipt
    data class Interrupt(val playedMs: Double, val runId: String?, val turnId: String?) : Receipt
}

/** Maps a [Receipt] to the exact wire frame (§4.3). */
fun Receipt.toWireFrame(): String = when (this) {
    is Receipt.Played -> Wire.encodePlayed(runId, turnId, chunkId)
    is Receipt.PlayedRun -> Wire.encodePlayedRun(runId, turnId)
    is Receipt.Interrupt -> Wire.encodeInterrupt(playedMs.toLong().coerceAtLeast(0L), runId, turnId)
}

/** Lifecycle of one runId inside a single connection (used for reuse/late-frame detection). */
enum class RunStatus {
    /** Never seen on this connection (or forgotten after the bounded memory was exhausted). */
    UNKNOWN,

    /** Accepted chunks pending playback and/or waiting for audioEnd. */
    OPEN,

    /** Truly played to the end and `playedRun` was emitted. */
    FINISHED_CLEAN,

    /** Settled without `playedRun`: tainted by malformed/dropped/stalled audio and all accepted chunks are accounted for. */
    FINISHED_TAINTED,

    /** Interrupted / permanently lost focus: every open run was abandoned. */
    ABANDONED,
}

/** Why [RunLedger.acceptChunk] refused a downlink audio chunk. */
enum class ChunkRejectReason {
    /** runId or chunkId was empty. */
    INVALID_IDS,

    /** The run was abandoned by an interrupt / permanent focus loss. */
    ABANDONED,

    /** The runId was already settled (playedRun emitted, or tainted-settled) on this connection: duplicate/late frame or runId reuse. */
    ALREADY_FINISHED,

    /** The run is tainted and can no longer accept chunks. */
    TAINTED,

    /** The chunk arrived after the run's audioEnd. */
    AFTER_AUDIO_END,
}

/** Result of [RunLedger.acceptChunk]: accepted, or refused with a classified [reason]. */
data class ChunkAcceptOutcome(val accepted: Boolean, val reason: ChunkRejectReason? = null)

/**
 * Pure, single-connection ledger of assistant runs and exactly-once completion receipts.
 *
 * Thread-safety: NOT thread-safe by itself. [com.mossconcertante.audio.PlaybackEngine] calls
 * every method under its own lock. All connection-scoped state is discarded by [reset]
 * on disconnect/reconnect.
 *
 * Semantics implemented (docs/client-protocol.md §8):
 *  - `Played` is returned only from [onChunkFullyPlayed] — i.e. after the AudioTrack
 *    playback head crossed the chunk's last frame. Receiving, decoding, enqueueing or
 *    write() returning never produce a receipt.
 *  - A run may span several audio segments: every accepted chunk increments the run's
 *    pending count, and `PlayedRun` is emitted only when the run's single terminal
 *    `audioEnd` has been received AND every accepted chunk has been truly played AND the
 *    run was neither interrupted nor tainted.
 *  - H-1 scope completion: an audio chunk carrying `scopeEnd=true` means every frame of the
 *    current playback scope has been delivered. [onAllAudioSent] records that; once every
 *    accepted chunk of the scope has truly played `PlayedRun` is emitted immediately
 *    (even though `last=false` and the terminal `audioEnd` has not arrived yet). The run
 *    stays open as drained: a later continuation chunk for the same runId starts a fresh
 *    scope (resetting `allAudioSent`/`drained`), and the terminal `audioEnd` that arrives
 *    afterwards only closes the run silently (no duplicate `PlayedRun`, no reuse warning).
 *    Taint semantics are unchanged: a tainted run never emits `PlayedRun` and settles as
 *    tainted at `audioEnd` (or when its last accounted chunk is skipped/played).
 *  - `audioEnd` for a run with zero accepted chunks completes immediately (`turnId`
 *    omitted because it was never observed).
 *  - After `interrupt` every open run is abandoned; late audio/audioEnd for those runIds
 *    are ignored and no `PlayedRun` is ever emitted for them. A brand-new runId still
 *    plays normally.
 *  - A malformed/unplayable/dropped chunk taints its run: that run never emits `PlayedRun`
 *    (completion cannot be truthfully claimed), while other runs are unaffected.
 *  - Per-chunk truth is kept separate from whole-run completion: a chunk that was really
 *    rendered to the end still emits `Played` and still adds to `playedMs` even when its
 *    run has been tainted, and `audioEnd` for a tainted run never emits `PlayedRun`.
 *  - Runs settled cleanly ([RunStatus.FINISHED_CLEAN]) are kept apart from runs settled
 *    without completion ([RunStatus.FINISHED_TAINTED]); chunks/audioEnd for either kind
 *    of settled runId (or an abandoned one) are rejected and counted so callers can warn
 *    about same-connection runId reuse. All counters are exposed through [stats].
 */
class RunLedger(private val maxRememberedRuns: Int = 256) {

    private class Run(
        var turnId: String?,
        var pendingChunks: Int = 0,
        var playedMs: Double = 0.0,
        var audioEnded: Boolean = false,
        var tainted: Boolean = false,
        /** H-1: `scopeEnd` was received for the current scope (all audio of it delivered). */
        var allAudioSent: Boolean = false,
        /** Clean `PlayedRun` was already emitted for the current scope before terminal audioEnd. */
        var drained: Boolean = false,
    )

    /** Diagnostic counters (connection scoped, reset by [reset]). */
    data class Stats(
        val acceptedChunks: Long = 0,
        val rejectedChunks: Long = 0,
        val rejectedByReason: Map<ChunkRejectReason, Long> = emptyMap(),
        val playedChunks: Long = 0,
        val skippedChunks: Long = 0,
        val cleanFinishedRuns: Long = 0,
        val taintedSettledRuns: Long = 0,
        val lateAudioEndsIgnored: Long = 0,
        val interrupts: Long = 0,
    )

    private val runs = LinkedHashMap<String, Run>()
    private val abandoned = LinkedHashSet<String>()
    private val finishedClean = LinkedHashSet<String>()
    private val finishedTainted = LinkedHashSet<String>()

    private var acceptedChunkCount = 0L
    private var rejectedChunkCount = 0L
    private val rejectedByReason = EnumMap<ChunkRejectReason, Long>(ChunkRejectReason::class.java)
    private var playedChunkCount = 0L
    private var skippedChunkCount = 0L
    private var cleanFinishedRunCount = 0L
    private var taintedSettledRunCount = 0L
    private var lateAudioEndCount = 0L
    private var interruptCount = 0L

    fun reset() {
        runs.clear()
        abandoned.clear()
        finishedClean.clear()
        finishedTainted.clear()
        acceptedChunkCount = 0L
        rejectedChunkCount = 0L
        rejectedByReason.clear()
        playedChunkCount = 0L
        skippedChunkCount = 0L
        cleanFinishedRunCount = 0L
        taintedSettledRunCount = 0L
        lateAudioEndCount = 0L
        interruptCount = 0L
    }

    private fun isFinished(runId: String): Boolean =
        runId in finishedClean || runId in finishedTainted

    /**
     * Lifecycle status of [runId] on this connection. Lets callers distinguish a run that
     * truly finished (`playedRun` sent) from one settled without completion because it
     * was tainted/skipped, and detect same-connection runId reuse.
     */
    fun status(runId: String): RunStatus = when {
        runId.isEmpty() -> RunStatus.UNKNOWN
        runId in abandoned -> RunStatus.ABANDONED
        runs.containsKey(runId) -> RunStatus.OPEN
        runId in finishedClean -> RunStatus.FINISHED_CLEAN
        runId in finishedTainted -> RunStatus.FINISHED_TAINTED
        else -> RunStatus.UNKNOWN
    }

    /**
     * True when queued chunks of [runId] must not be played (abandoned, tainted or already
     * finished). Skipping them must be reported with [onChunkSkipped] so a tainted run can
     * settle without losing the receipts of chunks that already finished truthfully.
     *
     * Note: a tainted run's *queued* (not yet written) chunks are all skipped, including
     * chunks that were accepted before the taint but had not started rendering. Chunks
     * that already truly rendered still produce their `Played` receipt via
     * [onChunkFullyPlayed] before any later skip.
     */
    fun shouldSkip(runId: String): Boolean =
        runId in abandoned || isFinished(runId) || runs[runId]?.tainted == true

    /** True when a `played`/`playedRun`/`interrupt` candidate still belongs to an open run. */
    fun isOpen(runId: String): Boolean = runs.containsKey(runId) && runId !in abandoned

    /**
     * Registers an accepted, decodable, playable chunk. Returns a refusal [ChunkAcceptOutcome]
     * when it must be ignored: empty ids, abandoned/finished/tainted run, or audio arriving
     * after audioEnd. Every refusal is counted and classified in [Stats].
     */
    fun acceptChunk(runId: String, turnId: String, chunkId: String): ChunkAcceptOutcome {
        val reason: ChunkRejectReason? = when {
            runId.isEmpty() || chunkId.isEmpty() -> ChunkRejectReason.INVALID_IDS
            runId in abandoned -> ChunkRejectReason.ABANDONED
            isFinished(runId) -> ChunkRejectReason.ALREADY_FINISHED
            else -> null
        }
        if (reason != null) {
            recordReject(reason)
            return ChunkAcceptOutcome(false, reason)
        }
        val existing = runs[runId]
        if (existing != null) {
            if (existing.tainted) {
                recordReject(ChunkRejectReason.TAINTED)
                return ChunkAcceptOutcome(false, ChunkRejectReason.TAINTED)
            }
            if (existing.audioEnded) {
                recordReject(ChunkRejectReason.AFTER_AUDIO_END)
                return ChunkAcceptOutcome(false, ChunkRejectReason.AFTER_AUDIO_END)
            }
            if (existing.allAudioSent || existing.drained) {
                // H-1 continuation: a new segment of the same run arrives after the previous
                // scope was fully sent (and possibly already drained to a PlayedRun). Start a
                // fresh scope: allAudioSent/drained reset so the new chunks are played and the
                // next scope completion emits its own PlayedRun.
                existing.allAudioSent = false
                existing.drained = false
            }
            if (existing.turnId.isNullOrEmpty()) existing.turnId = turnId
            existing.pendingChunks++
        } else {
            runs[runId] = Run(turnId).also { it.pendingChunks = 1 }
        }
        acceptedChunkCount++
        return ChunkAcceptOutcome(true, null)
    }

    /** Boolean convenience wrapper around [acceptChunk]. */
    fun onChunkAccepted(runId: String, turnId: String, chunkId: String): Boolean =
        acceptChunk(runId, turnId, chunkId).accepted

    private fun recordReject(reason: ChunkRejectReason) {
        rejectedChunkCount++
        rejectedByReason[reason] = (rejectedByReason[reason] ?: 0L) + 1L
    }

    /**
     * Marks a run as tainted after a malformed chunk (bad base64, odd length, invalid
     * sampleRate), an AudioTrack failure/stall or a gateway `audioEnd.dropped > 0`. The run
     * will never emit `PlayedRun`.
     */
    fun onInvalidChunk(runId: String?) {
        if (runId.isNullOrEmpty() || runId in abandoned || isFinished(runId)) return
        val run = runs.getOrPut(runId) { Run(null) }
        run.tainted = true
    }

    /**
     * Called by the playback thread only after the playback head has crossed the end of
     * the chunk. [durationMs] is frames * 1000 / sampleRate for this chunk. `Played` and
     * `playedMs` are always recorded for a chunk that truly finished, even if the run was
     * tainted meanwhile; `PlayedRun` is only emitted for an untainted, fully ended run.
     */
    fun onChunkFullyPlayed(
        runId: String,
        turnId: String,
        chunkId: String,
        durationMs: Double,
    ): List<Receipt> {
        if (runId in abandoned) return emptyList()
        val run = runs[runId] ?: return emptyList()
        // No accepted chunk is outstanding: this is a duplicate completion report.
        if (run.pendingChunks <= 0) return emptyList()
        run.pendingChunks = (run.pendingChunks - 1).coerceAtLeast(0)
        run.playedMs += durationMs.coerceAtLeast(0.0)
        playedChunkCount++
        val out = ArrayList<Receipt>(2)
        out.add(Receipt.Played(runId, turnId, chunkId))
        // H-1: completion is gated by the terminal audioEnd OR the scopeEnd signal
        // (allAudioSent), and by every accepted chunk having been accounted for.
        if ((run.audioEnded || run.allAudioSent) && run.pendingChunks == 0) {
            if (run.tainted) {
                // Whole-run completion is suppressed, but the truthful `Played` above stays.
                // Taint semantics unchanged: a tainted run still settles at the terminal audioEnd.
                if (run.audioEnded) settleTainted(runId)
            } else if (!run.drained && run.audioEnded) {
                out.add(finish(runId, run))
            } else if (!run.drained) {
                // scopeEnd only: every accepted chunk of this scope has truly played. Emit
                // PlayedRun now and keep the run open (drained) so a later continuation
                // segment or the terminal audioEnd is handled without duplicates or warnings.
                run.drained = true
                cleanFinishedRunCount++
                out.add(Receipt.PlayedRun(runId, run.turnId?.takeIf { it.isNotEmpty() }))
            }
        }
        return out
    }

    /**
     * A queued chunk of [runId] was dropped without being played (for example a tainted
     * run's remaining chunks are skipped, or a written chunk was abandoned after a stall).
     * Frees its pending slot without producing any receipt or adding played time.
     */
    fun onChunkSkipped(runId: String) {
        if (runId in abandoned || isFinished(runId)) return
        val run = runs[runId] ?: return
        if (run.pendingChunks <= 0) return
        run.pendingChunks -= 1
        skippedChunkCount++
        if (run.tainted && run.audioEnded && run.pendingChunks == 0) {
            settleTainted(runId)
        }
    }

    /**
     * Handles a server `audioEnd` frame. May return a `PlayedRun` immediately for an
     * untainted zero-chunk run (all chunks dropped by server backpressure — the gateway
     * then reports `dropped` on the audioEnd, which taints the run before this call). A
     * tainted run never emits `PlayedRun`; it is remembered as tainted-settled once its
     * accepted chunks are fully played or skipped.
     */
    fun onAudioEnd(runId: String): List<Receipt> {
        if (runId.isEmpty()) return emptyList()
        if (runId in abandoned || isFinished(runId)) {
            lateAudioEndCount++
            return emptyList()
        }
        val run = runs.getOrPut(runId) { Run(null) }
        run.audioEnded = true
        if (run.tainted) {
            if (run.pendingChunks == 0) {
                settleTainted(runId)
            }
            return emptyList()
        }
        if (run.drained) {
            // The clean scope drain already emitted PlayedRun for this run. The terminal
            // audioEnd that arrives afterwards only closes the run: no second PlayedRun and
            // no late/reuse accounting (a true duplicate after this point is counted/rejected).
            runs.remove(runId)
            remember(finishedClean, runId)
            return emptyList()
        }
        if (run.pendingChunks == 0) return listOf(finish(runId, run))
        return emptyList()
    }

    /**
     * H-1 scope end: the chunk carrying `scopeEnd=true` was accepted, so every audio frame
     * of the current playback scope has been delivered for [runId].
     *
     * Returns a `PlayedRun` immediately when every accepted chunk of the scope has already
     * truly played (clean drain). Otherwise the completion is emitted later, from
     * [onChunkFullyPlayed], once the last pending chunk has rendered. A tainted run never
     * emits `PlayedRun` and its taint settlement is unchanged (it still waits for the
     * terminal `audioEnd`). Late/duplicate `scopeEnd` calls are idempotent and return no
     * receipt; a `scopeEnd` for an abandoned or already settled run is ignored.
     */
    fun onAllAudioSent(runId: String): List<Receipt> {
        if (runId.isEmpty()) return emptyList()
        if (runId in abandoned || isFinished(runId)) return emptyList()
        val run = runs.getOrPut(runId) { Run(null) }
        run.allAudioSent = true
        if (run.tainted) return emptyList()
        if (run.pendingChunks > 0 || run.drained) return emptyList()
        // All accepted chunks of this scope are already acknowledged: drain cleanly now,
        // even though the terminal audioEnd has not arrived (last=false).
        run.drained = true
        cleanFinishedRunCount++
        return listOf(Receipt.PlayedRun(runId, run.turnId?.takeIf { it.isNotEmpty() }))
    }

    /**
     * User interrupt / stop. [partialMs] is the already-rendered part of the chunk that
     * was in flight (or 0 when nothing was rendering). Every open run is abandoned.
     */
    fun onInterrupt(activeRunId: String?, activeTurnId: String?, partialMs: Double): Receipt.Interrupt {
        var runId = activeRunId?.takeIf { it.isNotEmpty() }
        var turnId = activeTurnId?.takeIf { it.isNotEmpty() }
        var totalMs = 0.0
        if (runId == null) {
            // Nothing is rendering or queued, but a run may still be open (all chunks played
            // and audioEnd not yet received). Report that run rather than an anonymous interrupt.
            val lastOpen = runs.keys.lastOrNull()
            if (lastOpen != null) {
                runId = lastOpen
                turnId = runs[lastOpen]?.turnId?.takeIf { it.isNotEmpty() }
            }
        }
        if (runId != null) {
            val run = runs[runId]
            totalMs = (run?.playedMs ?: 0.0) + partialMs.coerceAtLeast(0.0)
            if (turnId == null) turnId = run?.turnId?.takeIf { it.isNotEmpty() }
        } else if (partialMs > 0.0) {
            // Should not happen: a partial chunk always has a runId. Never over-report.
            totalMs = 0.0
        }
        for (id in runs.keys.toList()) remember(abandoned, id)
        if (runId != null) remember(abandoned, runId)
        runs.clear()
        interruptCount++
        return Receipt.Interrupt(totalMs, runId, turnId)
    }

    /** Snapshot of the ledger's diagnostic counters. */
    fun stats(): Stats = Stats(
        acceptedChunks = acceptedChunkCount,
        rejectedChunks = rejectedChunkCount,
        rejectedByReason = rejectedByReason.toMap(),
        playedChunks = playedChunkCount,
        skippedChunks = skippedChunkCount,
        cleanFinishedRuns = cleanFinishedRunCount,
        taintedSettledRuns = taintedSettledRunCount,
        lateAudioEndsIgnored = lateAudioEndCount,
        interrupts = interruptCount,
    )

    private fun finish(runId: String, run: Run): Receipt.PlayedRun {
        runs.remove(runId)
        remember(finishedClean, runId)
        cleanFinishedRunCount++
        return Receipt.PlayedRun(runId, run.turnId?.takeIf { it.isNotEmpty() })
    }

    /** Removes a tainted run whose accepted chunks are all accounted for and counts it once. */
    private fun settleTainted(runId: String) {
        runs.remove(runId)
        remember(finishedTainted, runId)
        taintedSettledRunCount++
    }

    private fun remember(set: LinkedHashSet<String>, id: String) {
        set.add(id)
        while (set.size > maxRememberedRuns) {
            val oldest = set.firstOrNull() ?: break
            set.remove(oldest)
        }
    }
}
