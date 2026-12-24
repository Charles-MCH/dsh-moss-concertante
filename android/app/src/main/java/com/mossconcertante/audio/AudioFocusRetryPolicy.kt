package com.mossconcertante.audio

/** Decision returned by [AudioFocusRetryPolicy.onRequestFailed]. */
sealed interface AudioFocusRetryDecision {
    /** Schedule retry number [retryNumber] (1-based) after [delayMs]. */
    data class Retry(val retryNumber: Int, val delayMs: Long) : AudioFocusRetryDecision

    /** The bounded automatic retry budget is used up; wait for a foreground/user resume. */
    data class Exhausted(val retries: Int) : AudioFocusRetryDecision
}

/**
 * Pure bounded-retry bookkeeping for failed `AudioManager.requestAudioFocus(...)` calls.
 *
 * The first failure is no longer terminal: the session schedules up to [maxRetries]
 * automatic retries spaced [delayMs] apart. A grant (or a delayed grant followed by the
 * system GAIN) resets the budget; an explicit user / foreground "resume playback" starts a
 * fresh budget. No Android classes are used here, so the timing policy is JVM-testable.
 */
class AudioFocusRetryPolicy(
    val maxRetries: Int = DEFAULT_MAX_RETRIES,
    val delayMs: Long = DEFAULT_RETRY_DELAY_MS,
) {
    init {
        require(maxRetries >= 0) { "maxRetries must be >= 0" }
        require(delayMs >= 0) { "delayMs must be >= 0" }
    }

    /** Number of automatic retries already scheduled since the last grant/reset. */
    var retries: Int = 0
        private set

    fun onRequestFailed(): AudioFocusRetryDecision {
        if (retries >= maxRetries) return AudioFocusRetryDecision.Exhausted(retries)
        retries += 1
        return AudioFocusRetryDecision.Retry(retryNumber = retries, delayMs = delayMs)
    }

    /** Focus was granted (or the system sent GAIN after a delayed request). */
    fun onGranted() {
        retries = 0
    }

    /** Explicit user action or returning to the foreground: allow a fresh retry budget. */
    fun onUserResume() {
        retries = 0
    }

    fun reset() {
        retries = 0
    }

    companion object {
        const val DEFAULT_MAX_RETRIES = 10
        const val DEFAULT_RETRY_DELAY_MS = 1_000L
    }
}
