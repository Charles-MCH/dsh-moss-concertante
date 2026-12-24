package com.mossconcertante.audio

/**
 * Pure-Kotlin orchestration of the in-thread AudioRecord rebuild inside `AudioCapture`'s read
 * loop (H4). Extracted so the platform-refusal fallback timeline is covered by deterministic
 * JVM tests with an injected clock and injected sleep/start/release hooks.
 *
 * Timeline:
 *  - **Phase 1 (make-before-break):** try up to [maxConcurrentAttempts] distinct configurations
 *    immediately — NO sleep between them — while the old record is still held. Each failed
 *    attempt costs only its own build time. If a candidate starts, it is published
 *    (`onCandidateRunning`, so `stop()` can still release something) and the old record is
 *    released only afterwards: no read-loop hole beyond the actual swap.
 *  - **Phase 2 (platform refused concurrent records):** every phase-1 configuration failed.
 *    The dead old record is released, then the replacement is retried immediately (no sleep
 *    before the first fallback attempt), with a compressed backoff of
 *    [fallbackBackoffBaseMs] (10 ms) and [fallbackBackoffMaxMs] (20 ms) for up to
 *    [maxFallbackAttempts] attempts. Previously this path slept 20+40+80 ms and rebuilt 4
 *    more records after already trying 4, which pushed the hole to 400–800 ms — past the MOSS
 *    VAD endpoint (~0.47–0.55 s), truncating the sentence. The compressed worst-case sleep
 *    here is 10+20 = 30 ms; the attempt/build costs and the release time are still measured
 *    and carried into the rebuild record by the caller, so the whole hole is accounted for
 *    (`gapMs = firstReplacementFrameAt - lastDeliveredFrameAt`, or a lower-bound unresolved
 *    gap at stop when the replacement never delivers a frame).
 *
 * @param T the platform record-state type (Android: `AudioCapture.RecordState`).
 */
internal class InternalCaptureRebuilder<T>(
    private val clock: () -> Long,
    private val sleep: (Long) -> Boolean,
    private val running: () -> Boolean,
    private val maxConcurrentAttempts: Int = MAX_CONCURRENT_ATTEMPTS,
    private val maxFallbackAttempts: Int = MAX_FALLBACK_ATTEMPTS,
    private val fallbackBackoffBaseMs: Long = FALLBACK_BACKOFF_BASE_MS,
    private val fallbackBackoffMaxMs: Long = FALLBACK_BACKOFF_MAX_MS,
) {
    class Result<T>(
        val newState: T,
        val stopDurationMs: Long,
        val startDurationMs: Long,
        /** Monotonic start of the successful candidate's build/start (for timeToFirstFrameMs). */
        val candidateStartAtMs: Long,
        /** Total candidate build/start attempts (phase 1 + phase 2). */
        val attempts: Int,
        /** True when the old record was released before the successful candidate started. */
        val oldReleasedBeforeCandidate: Boolean,
        /** Total sleep spent in the compressed fallback backoff. */
        val fallbackDelayTotalMs: Long,
    )

    /**
     * Runs the rebuild. [tryStart] builds + starts config [index] (null on failure);
     * [onCandidateRunning] is invoked as soon as a phase-1 candidate is recording and BEFORE
     * [releaseOld] (so `recordState` points at a live record while the old one is released);
     * [releaseOld] samples the overrun counter and releases the old record.
     * Returns null when every attempt failed, the caller stopped (`running` false) or an
     * injected sleep was interrupted; the old record is then still owned by the caller unless
     * it already returned from [releaseOld].
     */
    fun rebuild(
        firstIndex: Int,
        configCount: Int,
        tryStart: (Int) -> T?,
        onCandidateRunning: (T) -> Unit,
        releaseOld: () -> Unit,
    ): Result<T>? {
        if (!running() || configCount <= 0) return null
        var attempts = 0
        var candidateStartAtMs = clock()
        var startDurationMs = 0L
        var fallbackDelayTotalMs = 0L

        // ---- Phase 1: make-before-break, immediate attempts, never stop old first ----------
        var concurrentTried = 0
        while (concurrentTried < maxConcurrentAttempts) {
            if (!running()) return null
            val index = Math.floorMod(firstIndex + concurrentTried, configCount)
            val t0 = clock()
            candidateStartAtMs = t0
            val candidate = tryStart(index)
            attempts++
            concurrentTried++
            if (candidate != null) {
                startDurationMs = (clock() - t0).coerceAtLeast(0L)
                // Publish the candidate before releasing the old record (stop() self-rescue).
                onCandidateRunning(candidate)
                val stopBegin = clock()
                releaseOld()
                val stopDurationMs = (clock() - stopBegin).coerceAtLeast(0L)
                return Result(
                    newState = candidate,
                    stopDurationMs = stopDurationMs,
                    startDurationMs = startDurationMs,
                    candidateStartAtMs = candidateStartAtMs,
                    attempts = attempts,
                    oldReleasedBeforeCandidate = false,
                    fallbackDelayTotalMs = 0L,
                )
            }
        }
        if (!running()) return null

        // ---- Phase 2: platform refused concurrency: release old, retry with compressed backoff
        val stopBegin = clock()
        releaseOld()
        val stopDurationMs = (clock() - stopBegin).coerceAtLeast(0L)
        if (!running()) return null
        var fallbackTried = 0
        while (fallbackTried < maxFallbackAttempts) {
            if (fallbackTried > 0) {
                val backoff = fallbackBackoffFor(fallbackTried)
                if (backoff > 0) {
                    if (!sleep(backoff)) break
                    fallbackDelayTotalMs += backoff
                }
            }
            if (!running()) break
            val index = Math.floorMod(firstIndex + concurrentTried + fallbackTried, configCount)
            val t1 = clock()
            candidateStartAtMs = t1
            val candidate = tryStart(index)
            attempts++
            fallbackTried++
            if (candidate != null) {
                startDurationMs = (clock() - t1).coerceAtLeast(0L)
                return Result(
                    newState = candidate,
                    stopDurationMs = stopDurationMs,
                    startDurationMs = startDurationMs,
                    candidateStartAtMs = candidateStartAtMs,
                    attempts = attempts,
                    oldReleasedBeforeCandidate = true,
                    fallbackDelayTotalMs = fallbackDelayTotalMs,
                )
            }
        }
        return null
    }

    /** Compressed fallback backoff for retry # [retry] (1-based): 10 ms, 20 ms, 20 ms, ... */
    fun fallbackBackoffFor(retry: Int): Long {
        var delay = fallbackBackoffBaseMs.coerceAtLeast(1L)
        repeat((retry - 1).coerceIn(0, 8)) {
            delay = if (delay >= fallbackBackoffMaxMs) fallbackBackoffMaxMs else minOf(fallbackBackoffMaxMs, delay * 2)
        }
        return delay.coerceAtMost(fallbackBackoffMaxMs)
    }

    companion object {
        /** Immediate make-before-break configurations tried before touching the old record. */
        const val MAX_CONCURRENT_ATTEMPTS = 3
        /** Attempts after the old record had to be released (first one is immediate). */
        const val MAX_FALLBACK_ATTEMPTS = 3
        const val FALLBACK_BACKOFF_BASE_MS = 10L
        const val FALLBACK_BACKOFF_MAX_MS = 20L
        /** Worst-case sleep total of the fallback path: 10 + 20 ms. */
        const val FALLBACK_WORST_SLEEP_MS = 30L
    }
}
