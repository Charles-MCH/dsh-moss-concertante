package com.mossconcertante.audio

import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build

/**
 * Production [AudioTrackFactory]: builds an INITIALIZED streaming AudioTrack and returns
 * it WITHOUT calling play(). PlaybackEngine writes PCM first (prime-before-play), lowers
 * the Android 12+ start threshold to 1 frame (best effort) and only then starts rendering.
 */
class AndroidAudioTrackFactory : AudioTrackFactory {
    override fun create(rate: Int, chunkFrames: Int): PcmSink? =
        create(rate, chunkFrames, CallAudioPathPolicy.PLAYBACK_USAGE, 1f)

    override fun create(
        rate: Int,
        chunkFrames: Int,
        usage: Int,
        pcmGain: Float,
    ): PcmSink? {
        val minBuffer = try {
            AudioTrack.getMinBufferSize(
                rate,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
        } catch (_: Exception) {
            AudioTrack.ERROR
        }
        if (minBuffer <= 0) return null
        // getMinBufferSize is the platform's safe lower bound for jitter. Ask for enough room
        // for two whole chunks (2 bytes per mono PCM16 frame) so that when the start threshold
        // cannot be lowered, one or two chunks can still reach the default threshold
        // (buffer capacity) before play(). The device may round the capacity up regardless,
        // which is why PlaybackEngine keeps feeding until the ACTUAL threshold is reached.
        val requestedBytes = maxOf(minBuffer, chunkFrames * 2 * 2)
        // Route-dependent usage (CallAudioPathPolicy.playbackUsageForRoute): built-in
        // loudspeaker / earpiece keeps USAGE_VOICE_COMMUNICATION so the platform AEC treats TTS
        // as the call far end; Bluetooth / wired / USB-headset routes use USAGE_MEDIA so the
        // headset media volume controls playback (fixing the BTSCO loud-volume regression).
        // CallSession's AudioFocusRequest uses the same route-selected usage.
        val attributes = AudioAttributes.Builder()
            .setUsage(usage)
            .setContentType(CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE)
            .build()
        val format = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(rate)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()
        val track = try {
            AudioTrack.Builder()
                .setAudioAttributes(attributes)
                .setAudioFormat(format)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setBufferSizeInBytes(requestedBytes)
                .build()
        } catch (_: Exception) {
            return null
        }
        if (track.state != AudioTrack.STATE_INITIALIZED) {
            try {
                track.release()
            } catch (_: Exception) {
                // ignore
            }
            return null
        }
        // ONE gain layer only: the deterministic PCM16 multiply below. AudioTrack.setVolume is
        // deliberately never called, so the track keeps its default unity gain (1.0). The
        // previous sqrt(g) track gain combined with the PCM multiply by g produced g^1.5 and
        // made quiet TTS nearly inaudible; the HAL's respect for track gain is also not
        // guaranteed across devices, while PCM multiply always takes effect.
        val clampedPcmGain = pcmGain.coerceIn(0f, 1f)
        val pcmGainPermille = Math.round(clampedPcmGain * 1000f).coerceIn(0, 1000)
        return AndroidPcmSink(
            backend = AndroidTrackBackend(track),
            rate = rate,
            chunkFrames = chunkFrames,
            minBufferBytes = minBuffer,
            requestedBytes = requestedBytes,
            sdkInt = Build.VERSION.SDK_INT,
            usage = usage,
            contentType = CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE,
            trackGainPermille = 1000,
            pcmGain = clampedPcmGain,
            pcmGainPermille = pcmGainPermille,
        )
    }
}

/**
 * Minimal AudioTrack surface used by [AndroidPcmSink]. Extracted so JVM unit tests can drive
 * the REAL [AndroidPcmSink.write] gain path (offset / short write / second write / gain
 * change) with a fake backend, without an Android runtime. Production uses
 * [AndroidTrackBackend], a direct pass-through to the real AudioTrack.
 */
internal interface AudioTrackBackend {
    val playState: Int
    val playbackHeadPosition: Int
    val underrunCount: Int
    val state: Int
    val bufferSizeInFrames: Int
    val bufferCapacityInFrames: Int
    val startThresholdInFrames: Int
    val routedDevice: AudioDeviceInfo?
    fun setStartThresholdInFrames(frames: Int): Int
    fun play()
    fun pause()
    fun flush()
    fun write(pcm: ByteArray, offset: Int, size: Int, writeMode: Int): Int
    fun release()
}

/** Pass-through to the real framework AudioTrack (same calls as before the extraction). */
internal class AndroidTrackBackend(private val track: AudioTrack) : AudioTrackBackend {
    override val playState: Int get() = track.playState
    override val playbackHeadPosition: Int get() = track.playbackHeadPosition
    override val underrunCount: Int get() = track.underrunCount
    override val state: Int get() = track.state
    override val bufferSizeInFrames: Int get() = track.bufferSizeInFrames
    override val bufferCapacityInFrames: Int get() = track.bufferCapacityInFrames
    override val startThresholdInFrames: Int get() = track.startThresholdInFrames
    override val routedDevice: AudioDeviceInfo? get() = track.routedDevice
    override fun setStartThresholdInFrames(frames: Int): Int =
        track.setStartThresholdInFrames(frames)
    override fun play() = track.play()
    override fun pause() = track.pause()
    override fun flush() = track.flush()
    override fun write(pcm: ByteArray, offset: Int, size: Int, writeMode: Int): Int =
        track.write(pcm, offset, size, writeMode)
    override fun release() = track.release()
}

/**
 * Thin [PcmSink] wrapper around a real streaming [AudioTrack].
 *
 * While alive this is also the ONLY [PlaybackOutputSource] registered with
 * [PlaybackOutputRoute]: output-route diagnostics read `track.routedDevice` from this real
 * playback track (never from a probe stream). [release] unregisters it, so from then on a
 * live sample reports null -> -1 (unknown) until another real track exists; the last
 * successful real sample is retained separately for end-of-call diagnostics by
 * [PlaybackOutputRoute.lastKnown].
 */
internal class AndroidPcmSink(
    private val backend: AudioTrackBackend,
    override val rate: Int,
    private val chunkFrames: Int,
    private val minBufferBytes: Int,
    private val requestedBytes: Int,
    private val sdkInt: Int,
    private val usage: Int,
    private val contentType: Int,
    /** Reported track gain: always 1000 (unity, not applied — PCM is the only gain layer). */
    private val trackGainPermille: Int,
    pcmGain: Float,
    pcmGainPermille: Int,
) : PcmSink, PlaybackOutputSource {
    @Volatile
    private var thresholdApplied = false

    /** Current deterministic PCM16 gain applied by [write]; updated by [setPcmGain] (M-1). */
    @Volatile
    private var pcmGain: Float = pcmGain.coerceIn(0f, 1f)

    @Volatile
    private var pcmGainPermilleValue: Int = pcmGainPermille.coerceIn(0, 1000)

    /** Scratch buffer for the PCM gain stage; touched only by the playback thread. */
    private var scratch = ByteArray(0)

    init {
        PlaybackOutputRoute.attach(this)
    }

    /** Real AudioTrack.getRoutedDevice() as pure diagnostics numbers; null when unavailable. */
    override fun routedOutput(): RouteDeviceRef? {
        val device: AudioDeviceInfo = backend.routedDevice ?: return null
        return RouteDeviceRef(id = device.id, type = device.type)
    }

    override val info: PcmSinkInfo
        get() = PcmSinkInfo(
            sdkInt = sdkInt,
            rate = rate,
            chunkFrames = chunkFrames,
            minBufferBytes = minBufferBytes,
            requestedBytes = requestedBytes,
            bufferSizeInFrames = try {
                backend.bufferSizeInFrames
            } catch (_: Exception) {
                -1
            },
            bufferCapacityInFrames = try {
                backend.bufferCapacityInFrames
            } catch (_: Exception) {
                -1
            },
            startThresholdInFrames = if (sdkInt >= PcmSink.API_S_START_THRESHOLD) {
                try {
                    backend.startThresholdInFrames
                } catch (_: Exception) {
                    -1
                }
            } else {
                -1
            },
            thresholdApplied = thresholdApplied,
            state = try {
                backend.state
            } catch (_: Exception) {
                PcmSink.STATE_UNINITIALIZED
            },
            playState = try {
                backend.playState
            } catch (_: Exception) {
                PcmSink.PLAYSTATE_STOPPED
            },
            routedDevice = try {
                backend.routedDevice?.toString() ?: "none"
            } catch (_: Exception) {
                "unknown"
            },
            playbackUsage = usage,
            playbackContentType = contentType,
            trackGainPermille = trackGainPermille,
            pcmGainPermille = pcmGainPermilleValue,
        )

    override val playState: Int
        get() = try {
            backend.playState
        } catch (_: Exception) {
            PcmSink.PLAYSTATE_STOPPED
        }

    override val playbackHeadPosition: Int
        get() = backend.playbackHeadPosition

    override val underrunCount: Int
        get() = try {
            backend.underrunCount
        } catch (_: Exception) {
            -1
        }

    override fun setStartThresholdInFrames(frames: Int): Boolean {
        if (sdkInt < PcmSink.API_S_START_THRESHOLD) return false
        return try {
            val ok = backend.setStartThresholdInFrames(frames) == AudioTrack.SUCCESS
            if (ok) thresholdApplied = true
            ok
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Actual start threshold in frames. On API 31+ the platform is queried directly (this
     * reflects whether setStartThresholdInFrames(1) took effect). If the query throws or the
     * platform reports no positive value, the default start threshold equals the buffer
     * capacity. On API < 31 there is no threshold API, so the first chunk's frame count is
     * reported and the engine primes one whole chunk before play().
     */
    override fun getStartThresholdInFrames(): Int {
        if (sdkInt >= PcmSink.API_S_START_THRESHOLD) {
            try {
                val actual = backend.startThresholdInFrames
                if (actual > 0) return actual
            } catch (_: Exception) {
                // fall through to the capacity estimate below
            }
            try {
                val capacity = backend.bufferCapacityInFrames
                if (capacity > 0) return capacity
            } catch (_: Exception) {
                // fall through
            }
            try {
                val size = backend.bufferSizeInFrames
                if (size > 0) return size
            } catch (_: Exception) {
                // fall through
            }
            val requestedFrames = requestedBytes / 2
            if (requestedFrames > 0) return requestedFrames
        }
        return chunkFrames.coerceAtLeast(1)
    }

    override fun play() {
        backend.play()
    }

    override fun pause() {
        backend.pause()
    }

    override fun flush() {
        backend.flush()
    }

    override fun setPcmGain(gain: Float) {
        val clamped = gain.coerceIn(0f, 1f)
        pcmGain = clamped
        pcmGainPermilleValue = Math.round(clamped * 1000f).coerceIn(0, 1000)
    }

    override fun write(pcm: ByteArray, offset: Int, size: Int): Int {
        // Deterministic application-side gain: multiply every PCM16LE sample before the write.
        // Layout (rate / 16-bit / mono) and byte count are unchanged, so the engine's frame
        // offsets and played/playedRun receipts keep their exact meaning. The gain is read per
        // call so a per-chunk volume update (M-1) applies to the very next chunk/short write.
        val gain = pcmGain
        if (gain >= 0.9999f) return backend.write(pcm, offset, size, AudioTrack.WRITE_NON_BLOCKING)
        if (scratch.size < size) scratch = ByteArray(size)
        PlaybackGain.applyPcm16(pcm, offset, size, gain, scratch)
        return backend.write(scratch, 0, size, AudioTrack.WRITE_NON_BLOCKING)
    }

    override fun release() {
        // Diagnostics: the real track is gone -> later LIVE samples must report null/-1, not
        // the route of a dead/released track. Only detach our own registration (a newer real
        // track may already have replaced us); the last real sample is retained separately.
        PlaybackOutputRoute.detach(this)
        backend.release()
    }
}
