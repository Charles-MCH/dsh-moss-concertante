package com.mossconcertante.audio

/**
 * Immutable diagnostics snapshot emitted by [PlaybackEngine] (counts / device state only —
 * never audio content, credentials or tokens). Kept separate from the engine so the
 * JVM-testable playback core does not depend on Android classes.
 */
data class PlaybackDiagnostics(
    // ---- Downlink parse / queue / ledger accounting ----------------------------------
    /** Valid, decodable chunks accepted by the RunLedger and queued for playback. */
    val acceptedChunks: Long = 0,
    /** PCM frames (decoded) refused by the RunLedger (onChunkAccepted == false). */
    val ledgerRejectedFrames: Long = 0,
    /** Number of chunks refused by the RunLedger. */
    val ledgerRejectedChunks: Long = 0,
    /** Rejected frames classified by RunLedger reason name (e.g. TAINTED, ALREADY_FINISHED). */
    val ledgerRejectedFramesByReason: Map<String, Long> = emptyMap(),
    /** Queued/written chunks dropped unplayed because their run was tainted/abandoned/finished. */
    val skippedChunks: Long = 0,
    /** Chunks currently waiting in the pending queue. */
    val queuedChunks: Int = 0,
    /** Chunks acknowledged as truly rendered (playback head crossed their last frame). */
    val playedChunks: Long = 0,
    /** RunLedger: runs settled cleanly with a playedRun receipt. */
    val ledgerCleanFinishedRuns: Long = 0,
    /** RunLedger: runs settled without playedRun because they were tainted (skipped/partial). */
    val ledgerTaintedSettledRuns: Long = 0,
    /** RunLedger: late/duplicate audioEnd frames ignored for already settled/abandoned runs. */
    val lateAudioEndsIgnored: Long = 0,
    /** audioEnd/audio frames for a runId already finished or abandoned (possible runId reuse). */
    val runIdReuseWarnings: Long = 0,
    /** audioEnd frames carrying dropped > 0 (gateway backpressure) that tainted their run. */
    val droppedAudioEnds: Long = 0,
    /** audioEnd dropped chunk count accumulated (gateway backpressure). */
    val droppedChunksReported: Long = 0,
    // ---- Current/last PCM sink (AudioTrack) -------------------------------------------
    val sdkInt: Int = 0,
    val trackRate: Int = 0,
    val chunkFrames: Int = 0,
    val minBufferBytes: Int = 0,
    val requestedBytes: Int = 0,
    val bufferSizeInFrames: Int = -1,
    val bufferCapacityInFrames: Int = -1,
    val startThresholdInFrames: Int = -1,
    val thresholdApplied: Boolean = false,
    val trackState: Int = 0,
    val trackPlayState: Int = 0,
    val routedDevice: String = "",
    val underrunCount: Int = -1,
    /** Frames written to the current (or most recent) sink. */
    val writtenFrames: Long = 0,
    /** Last playback-head position read from the current (or most recent) sink. */
    val lastHead: Long = -1,
    // ---- Route-dependent playback attributes & application gain safety cap ---------------
    /** Actual AudioAttributes.USAGE_* of the current/most recent playback track (0 = none yet). */
    val playbackUsage: Int = 0,
    /** Actual AudioAttributes.CONTENT_TYPE_* of the current/most recent playback track. */
    val playbackContentType: Int = 0,
    /**
     * AudioTrack track-level gain of the current track, permille 0..1000. Always 1000 (not
     * applied / default unity) while a track exists; -1 when there is no track at all.
     * Application attenuation is PCM-only.
     */
    val playbackTrackGainPermille: Int = 0,
    /**
     * Single applied APP-SIDE gain layer of the current track, permille 0..1000 (-1 when no
     * track exists). It does NOT include the platform stream volume and NEVER scales with a
     * volume index/max: USAGE_MEDIA is the constant 1000; USAGE_VOICE_COMMUNICATION is the
     * constant 250 (cap ceiling, -12 dB) because the platform itself applies the stream volume
     * (STREAM_VOICE_CALL on the built-in path, STREAM_BLUETOOTH_SCO on Bluetooth SCO). The
     * per-chunk refresh path is kept, but the value is constant for every route.
     */
    val playbackPcmGainPermille: Int = 0,
    /**
     * Hard ceiling on app-side gain for the track's usage, permille: 1000 for USAGE_MEDIA
     * headset routes (no attenuation), 250 (-12 dB) for USAGE_VOICE_COMMUNICATION; -1 when
     * no track exists.
     */
    val playbackGainCapPermille: Int = 0,
    /** STREAM_VOICE_CALL index/max at track creation (-1 unknown). */
    val playbackVoiceCallVolume: Int = -1,
    val playbackVoiceCallVolumeMax: Int = -1,
    /** STREAM_MUSIC index/max at track creation (-1 unknown). */
    val playbackMusicVolume: Int = -1,
    val playbackMusicVolumeMax: Int = -1,
    /** STREAM_BLUETOOTH_SCO index/max at track creation (-1 unknown). */
    val playbackScoVolume: Int = -1,
    val playbackScoVolumeMax: Int = -1,
    /** PCM16 signal statistics of the most recent accepted chunk (source bytes). */
    val playbackPcmPeakLast: Int = 0,
    val playbackPcmRmsLast: Int = 0,
    val playbackPcmClipPermilleLast: Int = 0,
    /** Max PCM peak / max hard-clipping ratio observed across accepted chunks. */
    val playbackPcmPeakMax: Int = 0,
    val playbackPcmClipPermilleMax: Int = 0,
    /** Number of AudioTrack rebuilds caused by a route-dependent usage change. */
    val playbackUsageSwitches: Long = 0,
    /**
     * Expected (route/experiment-selected) AudioAttributes.USAGE_* for the next track:
     * 1 = USAGE_MEDIA, 2 = USAGE_VOICE_COMMUNICATION. Updated immediately on route/experiment
     * changes, whether or not a track with that usage has been built yet.
     */
    val playbackExpectedUsage: Int = 0,
    /**
     * Bitmask of every usage successfully BUILT on a real AudioTrack in this call:
     * bit0 (value 1) = USAGE_MEDIA built, bit1 (value 2) = USAGE_VOICE_COMMUNICATION built.
     * 0 = no track built yet, 3 = both (A/B evidence). Accumulates across rebuilds.
     */
    val playbackUsageBuiltMask: Int = 0,
    /**
     * Number of successful tracks in this call for which at least one sample of the REAL
     * routed output contradicted the track usage class (>= 0).
     */
    val playbackUsageOutputMismatchCount: Long = 0,
    /** Usage of the most recent mismatching track (0 none yet, 1 MEDIA, 2 VC). */
    val playbackUsageOutputMismatchUsage: Int = 0,
    /** AudioDeviceInfo.TYPE_* of the real routed output at the last mismatch (-1 none yet). */
    val playbackUsageOutputMismatchOutputType: Int = -1,
)

/**
 * Retains the last in-call `AudioManager.mode` for END-OF-CALL diagnostics. Teardown restores
 * MODE_NORMAL before the final snapshot is assembled, so a pure live read would report 0 and
 * lose the mode the call actually ran in (observed: two of three calls reported audioMode=0).
 */
class RetainedAudioModeDiagnostic {
    data class Sample(val audioMode: Int, val retained: Boolean)

    private var lastInCallMode: Int = -1

    /** Observes a live AudioManager.mode (-1 = read failure) and returns the diagnostic value. */
    fun observe(liveMode: Int): Sample {
        if (liveMode >= 0 && liveMode != CallAudioPathPolicy.MODE_NORMAL) lastInCallMode = liveMode
        val value = when {
            liveMode >= 0 && liveMode != CallAudioPathPolicy.MODE_NORMAL -> liveMode
            lastInCallMode >= 0 -> lastInCallMode
            else -> liveMode
        }
        return Sample(audioMode = value, retained = value != liveMode)
    }
}
