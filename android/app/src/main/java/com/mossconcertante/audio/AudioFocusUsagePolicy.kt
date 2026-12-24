package com.mossconcertante.audio

/** What CallSession should do to its cached AudioFocusRequest when the playback usage changes. */
enum class AudioFocusUsageChangeAction {
    /**
     * A focus request is currently held (granted or delayed): KEEP it. AudioAttributes on an
     * AudioFocusRequest are advisory; the real routing / AEC follow the AudioTrack attributes
     * (which are rebuilt by PlaybackEngine's own usage-switch path). The cached request is
     * rebuilt with the new attributes only on the next NATURAL request (loss / user resume /
     * new call), so a usage change never abandons focus, never issues a request that could
     * fail or be delayed, and never triggers abandonPlayback / pausePlayback.
     */
    KEEP_HELD_REQUEST,
    /**
     * No focus is held: drop only the cached (unheld) request so the next natural request is
     * built with the current usage. There is nothing to abandon and no state-machine event.
     */
    DROP_UNHELD_CACHED_REQUEST,
}

/**
 * H-2 pure policy: a playback usage change (route change, headset plug/unplug, experiment
 * toggle) must never disturb playback through the audio-focus path. Decides between keeping a
 * held focus grant and dropping an unheld cached request. Never returns an action that
 * abandons focus or re-requests it.
 */
object AudioFocusUsagePolicy {
    /**
     * @param hasCachedRequest true when CallSession has a cached AudioFocusRequest object
     * @param cachedUsage usage that cached request was built with (-1 none)
     * @param desiredUsage new route/experiment usage
     * @param focusHeld true when the request is currently granted or pending (delayed)
     * @return null when nothing needs to change
     */
    fun actionForUsageChange(
        hasCachedRequest: Boolean,
        cachedUsage: Int,
        desiredUsage: Int,
        focusHeld: Boolean,
    ): AudioFocusUsageChangeAction? {
        if (!hasCachedRequest || cachedUsage == desiredUsage) return null
        return if (focusHeld) {
            AudioFocusUsageChangeAction.KEEP_HELD_REQUEST
        } else {
            AudioFocusUsageChangeAction.DROP_UNHELD_CACHED_REQUEST
        }
    }
}
