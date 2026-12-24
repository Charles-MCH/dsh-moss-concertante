package com.mossconcertante.audio

/**
 * A live source of the REAL call-playback output route. Production implements this with
 * [AndroidPcmSink], i.e. the very `AudioTrack` that [PlaybackEngine] (MossPlayback) writes TTS
 * PCM to. Its `getRoutedDevice()` is the actual AudioPolicy routing of the call output stream.
 */
internal interface PlaybackOutputSource {
    /** Current AudioTrack.routedDevice as a pure ref, or null when unavailable / no route. */
    fun routedOutput(): RouteDeviceRef?
}

/**
 * Process-wide registry of the live playback track(s) used for OUTPUT-ROUTE DIAGNOSTICS ONLY.
 *
 * Why this exists: the previous diagnostics used a separate silent, zero-volume
 * USAGE_VOICE_COMMUNICATION probe AudioTrack. AudioPolicy routed that probe to a DIFFERENT
 * output than the real MossPlayback track (observed: probe -> output 549 / A2DP type 8, real
 * playback -> output 37 / built-in earpiece type 3), so `outputRoutedDeviceType = 8` did not
 * describe the audio the user actually heard. It also created an extra call-path stream.
 *
 * This registry keeps NO track of its own: [AndroidPcmSink] attaches itself when the real
 * playback track is built and detaches on release. Sampling therefore always reads exactly the
 * real playback track, and when no real playback track exists the sample is `null` (which the
 * diagnostics encode as -1 = unknown). No probe track is created, started or sampled anywhere.
 *
 * Threading: the playback thread attaches/detaches while the capture-control / main thread
 * samples. Writes are synchronized; [sample] reads the reference under the lock but invokes
 * `routedDevice` outside it (a framework call must never run under our lock).
 *
 * Retention (end-of-call diagnostics): every successful sample from a REAL playback track is
 * remembered in [lastKnown] for the rest of the call. Teardown restores the audio mode and
 * releases the track, so a pure live sample taken by the final snapshot would be -1 and the
 * actual output route the user heard would be lost. [lastKnown] keeps that last real value;
 * [sample] itself stays LIVE-only (null when no live track / read failure) so routing/gating
 * decisions never act on a stale route. CallSession resets [lastKnown] at the start of a new
 * call and writes type/id into the diagnostics, distinguishing "never sampled" (-1) from
 * "no live track now, sampled earlier" (value retained + `outputRoutedRetained=1`).
 */
internal object PlaybackOutputRoute {
    private val lock = Any()
    private var active: PlaybackOutputSource? = null
    @Volatile
    private var lastKnown: RouteDeviceRef? = null

    /** Registers the newest real playback track. Later attaches win; older ones are released. */
    fun attach(source: PlaybackOutputSource) {
        synchronized(lock) { active = source }
    }

    /** Detaches [source] only if it is still the active track (never clears a newer track). */
    fun detach(source: PlaybackOutputSource) {
        synchronized(lock) {
            if (active === source) active = null
        }
    }

    /**
     * Real playback track's current routed output, or null when there is no live real playback
     * track at this moment / the read fails. Callers encode null as -1 (unknown).
     */
    fun sample(): RouteDeviceRef? {
        val source = synchronized(lock) { active } ?: return null
        val sample = try {
            source.routedOutput()
        } catch (_: Exception) {
            null
        }
        if (sample != null) lastKnown = sample
        return sample
    }

    /**
     * Samples the given REAL playback track (even if it is no longer the registered active
     * source, e.g. just before release) and retains a successful result for diagnostics.
     * Never creates a probe track and never influences routing decisions.
     */
    fun sampleAndRetain(source: PlaybackOutputSource?): RouteDeviceRef? {
        if (source == null) return null
        val sample = try {
            source.routedOutput()
        } catch (_: Exception) {
            null
        }
        if (sample != null) lastKnown = sample
        return sample
    }

    /** Most recent successful sample of a REAL playback track in this call (null = never). */
    fun lastKnown(): RouteDeviceRef? = lastKnown

    /** New call: forget any retained output route from the previous call. */
    fun resetRetainedForNewCall() {
        lastKnown = null
    }

    /** Test-only: drop any registration left by a previous test. */
    internal fun resetForTest() {
        synchronized(lock) { active = null }
        lastKnown = null
    }
}
