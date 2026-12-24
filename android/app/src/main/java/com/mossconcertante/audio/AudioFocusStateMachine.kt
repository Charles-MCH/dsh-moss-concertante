package com.mossconcertante.audio

/**
 * Inputs of the audio-focus state machine. CallSession maps the Android
 * `AudioManager.AUDIOFOCUS_*` constants to these events, which keeps the decision logic
 * pure Kotlin/JVM and unit-testable without a device.
 */
enum class AudioFocusEvent {
    /** `AUDIOFOCUS_LOSS`: permanent loss, the system will not send a matching GAIN. */
    LOSS_PERMANENT,
    /** `AUDIOFOCUS_LOSS_TRANSIENT`: temporary loss, GAIN will arrive later. */
    LOSS_TRANSIENT,
    /** `AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK`: treated like a recoverable pause. */
    LOSS_TRANSIENT_CAN_DUCK,
    GAIN,
    GAIN_TRANSIENT,
    GAIN_TRANSIENT_MAY_DUCK,
    /** Explicit user action ("恢复播放") after a permanent loss. */
    USER_RESUME,
    /** Result of AudioManager.requestAudioFocus(...). */
    REQUEST_GRANTED,
    /**
     * Result of AudioManager.requestAudioFocus(...) when the system accepted the request
     * as a *delayed* focus gain (requires setAcceptsDelayedFocusGain(true)): playback is
     * paused but the queue/ledger are kept and a later AUDIOFOCUS_GAIN resumes it.
     */
    REQUEST_DELAYED,
    REQUEST_FAILED,
    /** Call session teardown / hang-up. */
    SESSION_END,
}

enum class AudioFocusState {
    /** No focus requested yet. */
    NONE,
    ACTIVE,
    /** Transient loss (or can-duck): playback paused, automatically resumes on GAIN. */
    PAUSED_TRANSIENT,
    /** Permanent loss (or a failed request): focus abandoned, playback abandoned until user resumes. */
    LOST_PERMANENT,
    RELEASED,
}

enum class AudioFocusNotice {
    PERMANENT_LOSS,
    TRANSIENT_PAUSE,
    /** A delayed focus request was accepted; playback waits for the system GAIN callback. */
    DELAYED,
    REQUEST_FAILED,
}

/**
 * The outcome of one AudioManager.requestAudioFocus(...) call, kept as a typed diagnostic
 * on CallUiState (never audio content). [UNAVAILABLE] means the AudioManager or the
 * AudioFocusRequest could not be built at all.
 */
enum class AudioFocusRequestOutcome {
    GRANTED,
    DELAYED,
    FAILED,
    UNAVAILABLE,
}

/**
 * Side-effect description returned by [AudioFocusStateMachine.onEvent]. CallSession
 * applies these to AudioManager / PlaybackEngine / CallRuntime.
 */
data class AudioFocusTransition(
    val state: AudioFocusState,
    val requestFocus: Boolean = false,
    val abandonFocus: Boolean = false,
    val pausePlayback: Boolean = false,
    val resumePlayback: Boolean = false,
    /** Abandon open runs, flush the queue and pause: no playedRun for abandoned audio. */
    val abandonPlayback: Boolean = false,
    val notice: AudioFocusNotice? = null,
)

/**
 * Audio-focus policy (docs/client-protocol.md §8/§10; Android audio focus guidance):
 *
 *  - `AUDIOFOCUS_LOSS_TRANSIENT` / `AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK`: pause rendering
 *    (no receipts while paused), keep the focus request and the ledger. A later
 *    GAIN/GAIN_TRANSIENT/GAIN_TRANSIENT_MAY_DUCK resumes the same playback.
 *  - `AUDIOFOCUS_LOSS` (permanent): abandon the focus request, abandon open runs and
 *    clear queued audio (so no stale run can ever emit `playedRun`), pause this
 *    playback, and notify the user. A late GAIN does NOT auto-resume because the focus
 *    was released; only [AudioFocusEvent.USER_RESUME] re-requests focus, and playback
 *    resumes only when the new request is granted.
 *  - A delayed focus grant (`REQUEST_DELAYED`): pause playback but keep the ledger and
 *    the queued audio; the system's later AUDIOFOCUS_GAIN callback auto-resumes.
 *  - A failed focus request behaves like a permanent loss waiting for user resume; the
 *    session schedules bounded automatic retries that re-issue REQUEST_GRANTED/FAILED.
 *  - A transient pause escalated to a permanent loss is handled as a permanent loss.
 */
class AudioFocusStateMachine {
    var state: AudioFocusState = AudioFocusState.NONE
        private set

    fun onEvent(event: AudioFocusEvent): AudioFocusTransition {
        val prev = state
        if (prev == AudioFocusState.RELEASED) return AudioFocusTransition(prev)
        return when (event) {
            AudioFocusEvent.LOSS_PERMANENT -> when (prev) {
                AudioFocusState.NONE, AudioFocusState.ACTIVE, AudioFocusState.PAUSED_TRANSIENT -> {
                    state = AudioFocusState.LOST_PERMANENT
                    AudioFocusTransition(
                        state = state,
                        abandonFocus = prev != AudioFocusState.NONE,
                        pausePlayback = true,
                        abandonPlayback = true,
                        notice = AudioFocusNotice.PERMANENT_LOSS,
                    )
                }
                else -> AudioFocusTransition(prev)
            }

            AudioFocusEvent.LOSS_TRANSIENT, AudioFocusEvent.LOSS_TRANSIENT_CAN_DUCK -> when (prev) {
                AudioFocusState.ACTIVE -> {
                    state = AudioFocusState.PAUSED_TRANSIENT
                    AudioFocusTransition(
                        state = state,
                        pausePlayback = true,
                        notice = AudioFocusNotice.TRANSIENT_PAUSE,
                    )
                }
                AudioFocusState.PAUSED_TRANSIENT -> AudioFocusTransition(state, pausePlayback = true)
                // A permanent loss is never downgraded to a recoverable pause; NONE has nothing to pause.
                else -> AudioFocusTransition(prev)
            }

            AudioFocusEvent.GAIN,
            AudioFocusEvent.GAIN_TRANSIENT,
            AudioFocusEvent.GAIN_TRANSIENT_MAY_DUCK,
            -> when (prev) {
                AudioFocusState.PAUSED_TRANSIENT -> {
                    state = AudioFocusState.ACTIVE
                    AudioFocusTransition(state, resumePlayback = true)
                }
                // ACTIVE: nothing to do. LOST_PERMANENT: focus was abandoned; require USER_RESUME.
                else -> AudioFocusTransition(prev)
            }

            AudioFocusEvent.REQUEST_GRANTED -> when (prev) {
                AudioFocusState.NONE -> {
                    state = AudioFocusState.ACTIVE
                    AudioFocusTransition(state)
                }
                AudioFocusState.LOST_PERMANENT, AudioFocusState.PAUSED_TRANSIENT -> {
                    state = AudioFocusState.ACTIVE
                    AudioFocusTransition(state, resumePlayback = true)
                }
                else -> AudioFocusTransition(prev)
            }

            AudioFocusEvent.REQUEST_DELAYED -> when (prev) {
                AudioFocusState.PAUSED_TRANSIENT -> AudioFocusTransition(state, pausePlayback = true)
                AudioFocusState.RELEASED -> AudioFocusTransition(prev)
                else -> {
                    state = AudioFocusState.PAUSED_TRANSIENT
                    AudioFocusTransition(
                        state = state,
                        pausePlayback = true,
                        notice = AudioFocusNotice.DELAYED,
                    )
                }
            }

            AudioFocusEvent.REQUEST_FAILED -> {
                // Only the FIRST failure (from a non-lost state) abandons playback and clears
                // the ledger/queue. Automatic retries tick REQUEST_FAILED again while already
                // LOST_PERMANENT; those must only refresh pause/notice/counters, otherwise
                // every retry would wipe audio that arrived in the meantime.
                val firstFailure = prev != AudioFocusState.LOST_PERMANENT
                state = AudioFocusState.LOST_PERMANENT
                AudioFocusTransition(
                    state = state,
                    pausePlayback = true,
                    abandonPlayback = firstFailure,
                    notice = AudioFocusNotice.REQUEST_FAILED,
                )
            }

            AudioFocusEvent.USER_RESUME -> when (prev) {
                AudioFocusState.LOST_PERMANENT, AudioFocusState.NONE ->
                    AudioFocusTransition(prev, requestFocus = true)
                else -> AudioFocusTransition(prev)
            }

            AudioFocusEvent.SESSION_END -> {
                state = AudioFocusState.RELEASED
                AudioFocusTransition(
                    state = state,
                    abandonFocus = prev == AudioFocusState.ACTIVE || prev == AudioFocusState.PAUSED_TRANSIENT,
                    pausePlayback = prev != AudioFocusState.NONE,
                    abandonPlayback = prev != AudioFocusState.NONE,
                )
            }
        }
    }
}
