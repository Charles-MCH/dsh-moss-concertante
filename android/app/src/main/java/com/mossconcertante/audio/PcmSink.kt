package com.mossconcertante.audio

/**
 * Diagnostics captured for one PCM sink (AudioTrack) at creation / while it is alive.
 * Pure numbers and device names only — never audio content, credentials or tokens.
 */
data class PcmSinkInfo(
    /** Build.VERSION.SDK_INT at creation. */
    val sdkInt: Int,
    val rate: Int,
    /** Frames of the first chunk this sink was created for. */
    val chunkFrames: Int,
    /** AudioTrack.getMinBufferSize(...) in bytes. */
    val minBufferBytes: Int,
    /** Buffer size we asked the builder for, in bytes. */
    val requestedBytes: Int,
    /** AudioTrack.getBufferSizeInFrames() (usable buffer in frames). */
    val bufferSizeInFrames: Int,
    /** AudioTrack.getBufferCapacityInFrames() (capacity in frames). */
    val bufferCapacityInFrames: Int,
    /** AudioTrack.getStartThresholdInFrames() on API 31+; -1 when unavailable. */
    val startThresholdInFrames: Int,
    /** True when setStartThresholdInFrames(1) was accepted by the platform. */
    val thresholdApplied: Boolean,
    /** AudioTrack.getState() (1 = STATE_INITIALIZED). */
    val state: Int,
    /** AudioTrack.getPlayState() (1 STOPPED, 2 PAUSED, 3 PLAYING). */
    val playState: Int,
    /** AudioTrack.getRoutedDevice()?.toString() or "none"/"unknown". */
    val routedDevice: String,
    /** Actual AudioAttributes.USAGE_* this track was built with (0 unknown). */
    val playbackUsage: Int = 0,
    /** Actual AudioAttributes.CONTENT_TYPE_* this track was built with (0 unknown). */
    val playbackContentType: Int = 0,
    /**
     * AudioTrack.setVolume(...) value in permille 0..1000. The playback path keeps the track
     * at its default unity gain (1000 = not applied); application attenuation is PCM-only.
     */
    val trackGainPermille: Int = -1,
    /** Deterministic PCM multiply applied by the sink in permille 0..1000 (-1 unknown). */
    val pcmGainPermille: Int = -1,
)

/**
 * Minimal PCM output device abstraction owned by PlaybackEngine. It exists so the playback
 * state machine (prime-before-play, continuous feeding, head-driven receipts, stall
 * detection) can be tested on the JVM against a fake that reproduces Android S AudioTrack
 * start-threshold semantics. Production uses [AndroidPcmSink] (a thin AudioTrack wrapper).
 *
 * Threading: the engine touches a sink only from its playback thread (plus close/release
 * from that same thread); implementations may synchronise internally.
 */
interface PcmSink {
    val rate: Int
    /** Live snapshot; [PcmSinkInfo.startThresholdInFrames] reflects later threshold changes. */
    val info: PcmSinkInfo

    /** 1 = STOPPED, 2 = PAUSED, 3 = PLAYING. */
    val playState: Int

    /** 32-bit hardware playback head (wraps); 0 until the track actually starts rendering. */
    val playbackHeadPosition: Int

    /** Number of buffer underruns observed by the platform (may be -1 when unavailable). */
    val underrunCount: Int

    /**
     * Best-effort start-threshold override (AudioTrack.setStartThresholdInFrames on API
     * 31+). Returns true only when the platform accepted the new threshold. Must not be
     * called before the track is initialized; may be called before play().
     */
    fun setStartThresholdInFrames(frames: Int): Boolean

    /**
     * Queries the start threshold that the platform will ACTUALLY apply the next time the
     * track starts rendering, in frames.
     *
     *  - API 31+: AudioTrack.getStartThresholdInFrames(). When the query itself fails (or the
     *    platform reports no positive value, e.g. because setStartThresholdInFrames was
     *    rejected) the platform default is assumed: the buffer capacity in frames.
     *  - API < 31 (no threshold API): the first chunk's frame count, so the engine still
     *    primes one whole chunk before play().
     *
     * Never returns 0 (at least 1). The engine keeps feeding PCM until framesWritten reaches
     * this value before calling play().
     */
    fun getStartThresholdInFrames(): Int

    /** Starts/resumes rendering. Does NOT require data to have been written yet. */
    fun play()

    /** Pauses rendering; buffered data is retained so play() resumes it. */
    fun pause()

    /** Discards buffered data (only used right before release()). */
    fun flush()

    /**
     * Non-blocking write of up to [size] bytes starting at [offset]. Returns the number of
     * bytes written (>0), 0 when the buffer is currently full, or a negative error code.
     */
    fun write(pcm: ByteArray, offset: Int, size: Int): Int

    /**
     * Updates the deterministic PCM16 application gain (0..1) used by SUBSEQUENT [write]
     * calls. M-1: the per-chunk hook is kept, but the app-side gain is now a CONSTANT
     * per-usage ceiling (USAGE_MEDIA 1.0 / USAGE_VOICE_COMMUNICATION 0.25) and NEVER scales
     * with any stream index/max: volume changes are handled by the platform (STREAM_VOICE_CALL
     * built-in, STREAM_BLUETOOTH_SCO on Bluetooth SCO). It still refreshes the voice-path
     * volume diagnostics snapshot without rebuilding a reused track. Each sample is still
     * multiplied exactly once. Legacy fakes may keep the default no-op.
     */
    fun setPcmGain(gain: Float) {}

    fun release()

    companion object {
        const val STATE_UNINITIALIZED = 0
        const val STATE_INITIALIZED = 1
        const val PLAYSTATE_STOPPED = 1
        const val PLAYSTATE_PAUSED = 2
        const val PLAYSTATE_PLAYING = 3
        const val SUCCESS = 0
        const val ERROR = -1
        const val ERROR_BAD_VALUE = -2
        const val ERROR_INVALID_OPERATION = -3
        /** First Android version with AudioTrack.setStartThresholdInFrames / getStartThresholdInFrames. */
        const val API_S_START_THRESHOLD = 31
    }
}

/**
 * Creates [PcmSink]s. [create] returns an INITIALIZED but NOT yet playing sink, or null when
 * the platform refuses to build one for [rate]. The engine lowers the start threshold and
 * primes data before it ever calls [PcmSink.play].
 */
interface AudioTrackFactory {
    fun create(rate: Int, chunkFrames: Int): PcmSink?

    /**
     * Route/gain-aware creation used by [PlaybackEngine]. [usage] is the route-dependent
     * AudioAttributes usage (USAGE_MEDIA for headsets, USAGE_VOICE_COMMUNICATION for the
     * built-in speaker/earpiece). [pcmGain] is the ONLY gain layer: the deterministic in-app
     * PCM16 multiply (0..1). The AudioTrack track-level gain is deliberately NOT passed here
     * and stays at its default 1.0, so gain can never be applied twice. Implementations that
     * do not care (legacy JVM fakes) inherit this default and delegate to [create].
     */
    fun create(rate: Int, chunkFrames: Int, usage: Int, pcmGain: Float): PcmSink? =
        create(rate, chunkFrames)
}
