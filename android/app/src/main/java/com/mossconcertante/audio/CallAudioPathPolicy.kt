package com.mossconcertante.audio

import com.mossconcertante.protocol.Protocol

/**
 * Pure-Kotlin policy for the Android capture / playback audio path of a live call.
 *
 * Why this exists (AEC root cause, Android 11 / API 30 in particular):
 *  - `MediaRecorder.AudioSource.VOICE_RECOGNITION` (the old non-Bluetooth default) explicitly
 *    does not guarantee platform echo cancellation / noise suppression / AGC. Creating an
 *    `AcousticEchoCanceler` on that record can report `enabled=true` while the vendor input
 *    path it selects never runs the canceller.
 *  - `AudioAttributes.USAGE_MEDIA` playback is not the "far end of a call" that the platform
 *    voice-processing path uses as its echo reference. The platform AEC is tied to the voice /
 *    communication stream ([USAGE_VOICE_COMMUNICATION]) and to `MODE_IN_COMMUNICATION`.
 *  - `AudioRecord.sampleRate` is the rate the client requested (16 kHz), NOT the SCO link rate.
 *
 * The app now keeps the whole call in the voice-communication path:
 *  - AudioManager mode: MODE_IN_COMMUNICATION for every in-call route (restored on detach).
 *  - Playback + audio focus: USAGE_VOICE_COMMUNICATION / CONTENT_TYPE_SPEECH.
 *  - Speakerphone on for the loudspeaker full-duplex route, off for headsets / Bluetooth SCO.
 *  - Capture: built-in / system-default inputs and Bluetooth SCO (echo-cancellation
 *    required) try VOICE_COMMUNICATION first: the Android CDD only asks vendors to insert AEC
 *    in the capture path for VOICE_COMMUNICATION, so an explicit AcousticEchoCanceler on
 *    VOICE_RECOGNITION reporting getEnabled()==true is not proof of acoustic cancellation.
 *    Wired / USB headsets keep VOICE_RECOGNITION first (ASR friendly, platform NS/AGC off).
 *    The explicit effect is still created and verified on every record (diagnostics), and an
 *    unverified fallback candidate is skipped when a later VOICE_COMMUNICATION candidate exists.
 *
 * All constants are plain ints mirroring the Android framework values so the policy is
 * JVM-testable without android.jar. Values verified against the API 35 android.jar.
 */
object CallAudioPathPolicy {
    // android.media.AudioAttributes.USAGE_*
    const val USAGE_UNKNOWN = 0
    const val USAGE_MEDIA = 1
    const val USAGE_VOICE_COMMUNICATION = 2

    // android.media.AudioAttributes.CONTENT_TYPE_*
    const val CONTENT_TYPE_UNKNOWN = 0
    const val CONTENT_TYPE_SPEECH = 1

    // android.media.AudioManager.MODE_*
    const val MODE_NORMAL = 0
    const val MODE_IN_COMMUNICATION = 3

    // android.media.AudioManager.STREAM_*
    const val STREAM_VOICE_CALL = 0
    const val STREAM_MUSIC = 3
    const val STREAM_BLUETOOTH_SCO = 6

    // android.media.MediaRecorder.AudioSource.*
    const val SOURCE_MIC = 1
    const val SOURCE_VOICE_RECOGNITION = 6
    const val SOURCE_VOICE_COMMUNICATION = 7

    /**
     * Default downlink (MOSS TTS) playback attributes before a route is known and the attributes
     * used on the built-in loudspeaker / earpiece route. USAGE_VOICE_COMMUNICATION is what makes
     * the phone's own echo canceller treat our playback as the far end of the call and include
     * it in its reference signal (required for loudspeaker full-duplex AEC).
     */
    const val PLAYBACK_USAGE = USAGE_VOICE_COMMUNICATION
    const val PLAYBACK_CONTENT_TYPE = CONTENT_TYPE_SPEECH

    /**
     * Loud-volume regression fix (de34a35 regression). When true the route-dependent playback
     * usage is enabled: Bluetooth / wired / USB-headset routes play with USAGE_MEDIA (so the
     * AudioFlinger stream is STREAM_MUSIC and the headset's media volume keys work normally),
     * while the built-in loudspeaker / earpiece keeps USAGE_VOICE_COMMUNICATION (platform AEC
     * needs the TTS to be the call far end). When false every route uses
     * USAGE_VOICE_COMMUNICATION again (the pre-fix behaviour; restores platform AEC far-end
     * treatment on headsets but brings back the BTSCO voice-call volume regression).
     *
     * True by default (variant A: headset uses USAGE_MEDIA / STREAM_MUSIC). The persisted
     * runtime experiment switch [HeadsetPlaybackUsageSetting] can force the voice-communication
     * variant B for a single APK A/B comparison; [playbackUsageForRoute] accepts
     * `headsetUsesMedia` so the switch takes effect per call/route update without changing
     * capture, routing or AEC. This constant remains the default when no override is supplied.
     * Flip to false to make variant B the compiled default as well (see
     * docs/client-protocol.md §10.7).
     */
    const val HEADSET_PLAYBACK_USES_MEDIA = true

    /** Built-in speaker / earpiece playback usage (kept on the voice-communication path for AEC). */
    const val PLAYBACK_USAGE_BUILTIN = USAGE_VOICE_COMMUNICATION
    /** Headset (Bluetooth / wired / USB headset) playback usage (media volume control). */
    const val PLAYBACK_USAGE_HEADSET = USAGE_MEDIA

    /**
     * Per-route CONSTANT ceiling on the application-side playback gain relative to the source
     * PCM. The app-side gain NEVER scales with any stream volume index/max: it is only the
     * usage-selected constant below.
     *
     * The gain is applied EXACTLY ONCE: the deterministic PCM16 multiply in [PlaybackGain]
     * (the AudioTrack track-level gain stays at its default 1.0, see
     * [AndroidAudioTrackFactory]). This is the APP-SIDE gain only and never includes the
     * platform's stream volume — the platform owns the volume keys.
     *
     * Why no index/max factor (verified on device by the user's logcat):
     *  - Built-in speaker/earpiece: the platform REALLY applies the STREAM_VOICE_CALL index
     *    (AudioFlinger setVolume on AUDIO_STREAM_VOICE_CALL, per-step −16/−19/−22 dB on the
     *    measured device). Multiplying by index/max again double-attenuated (at vc=6/15 another
     *    −8 dB on top; the minimum step was nearly inaudible).
     *  - Bluetooth SCO (variant B): the platform's effective stream is STREAM_BLUETOOTH_SCO
     *    (volume keys move the SCO index; AudioFlinger receives the SCO stream volume), while
     *    reading STREAM_VOICE_CALL returned a constant index. An app-side index map therefore
     *    did not follow the volume keys at all — it was only a constant extra attenuation.
     *
     *  - HEADSET (USAGE_MEDIA / STREAM_MUSIC): 1.0 = no application attenuation. The platform
     *    media volume is the normal, user-confirmed way to control Bluetooth / wired / USB
     *    headset loudness; an extra app-side cap only made the headset too quiet (H-1).
     *  - BUILT-IN speaker / earpiece and variant-B headsets (USAGE_VOICE_COMMUNICATION): 0.25
     *    (-12 dB) CONSTANT. The platform voice chain gain can be large (historical "too loud
     *    at minimum volume" regression), so the ceiling only guards against deafening; it is
     *    not a volume control. The volume keys stay entirely with the platform (built-in:
     *    STREAM_VOICE_CALL; Bluetooth SCO: STREAM_BLUETOOTH_SCO). index == 0 is NOT multiplied
     *    to 0 by the app: the platform mutes the stream itself.
     *
     * When [HEADSET_PLAYBACK_USES_MEDIA] is false, headsets use USAGE_VOICE_COMMUNICATION and
     * therefore automatically get the same 0.25 ceiling (see [maxPlaybackGainForUsage]).
     */
    const val MAX_PLAYBACK_GAIN_HEADSET = 1.0f
    const val MAX_PLAYBACK_GAIN_HEADSET_PERMILLE = 1000
    const val MAX_PLAYBACK_GAIN_BUILTIN = 0.25f
    const val MAX_PLAYBACK_GAIN_BUILTIN_PERMILLE = 250

    /**
     * True when capture should try VOICE_COMMUNICATION before VOICE_RECOGNITION: the LEGACY
     * Bluetooth SCO route requires the voice-communication source, and while a SCO route is
     * still being established capture runs on the system-default input (also voice path).
     */
    fun preferCommunicationSource(bluetoothRoute: Boolean, bluetoothPending: Boolean): Boolean =
        bluetoothRoute || bluetoothPending

    /**
     * True when this input route can pick up this phone's own loudspeaker playback and
     * therefore needs real echo cancellation: built-in mic, system default (no inventory),
     * unknown types, and USB mics that are not a USB headset with its own earpiece/speaker.
     * Wired headsets, USB headsets and Bluetooth routes bring their own speaker in the same
     * earpiece, so acoustic echo back into the mic is negligible.
     */
    fun echoCancellationRequired(
        kind: MicKind?,
        deviceType: Int = 0,
        bluetoothRoute: Boolean,
        bluetoothPending: Boolean,
    ): Boolean {
        if (bluetoothRoute || bluetoothPending) return true
        return !isHeadsetRoute(kind, deviceType)
    }

    /**
     * Desired `AudioManager.isSpeakerphoneOn` for a route the controller has ACTUALLY selected
     * as a non-Bluetooth fallback: loudspeaker for the built-in full-duplex route, off for a
     * connected wired / USB headset.
     *
     * Bluetooth routes never ask for the loudspeaker here: a ready SCO headset plays through
     * its own earpiece and a PENDING SCO attempt does not own the output path at all. The
     * controller only calls this for the non-Bluetooth fallback (with `bluetoothPending =
     * false`); during a pending attempt it preserves whatever output path is already active
     * (first attempt: speakerphone off set by [BluetoothAudioRoute.enterLegacySco]; automatic
     * retry after a loudspeaker fallback: the loudspeaker stays on, H1). The pending branch
     * therefore returns false (no loudspeaker request), never true.
     */
    fun speakerphoneOn(
        kind: MicKind?,
        deviceType: Int = 0,
        bluetoothRoute: Boolean,
        bluetoothPending: Boolean,
    ): Boolean {
        if (bluetoothRoute) return false
        // M2/H1: a pending Bluetooth attempt must not be treated as a loudspeaker route.
        // The controller preserves the current output state itself and only calls this for a
        // real non-Bluetooth route.
        if (bluetoothPending) return false
        return !isHeadsetRoute(kind, deviceType)
    }

    /**
     * A route whose earpiece plays the call audio itself: wired headset, USB headset (type
     * USB_HEADSET only) and Bluetooth headsets. A bare USB mic / USB device is NOT a headset.
     */
    fun isHeadsetRoute(kind: MicKind?, deviceType: Int = 0): Boolean = when (kind) {
        MicKind.WIRED_HEADSET, MicKind.BLUETOOTH_SCO, MicKind.BLE_HEADSET -> true
        MicKind.USB -> deviceType == MicDeviceTypes.USB_HEADSET
        else -> false
    }

    /**
     * Diagnostic / nominal routing hint: the stream conventionally associated with a usage
     * (STREAM_VOICE_CALL for voice communication, STREAM_MUSIC for media). It is NOT used to
     * scale the application gain. On a live Bluetooth SCO link the platform actually applies
     * STREAM_BLUETOOTH_SCO for the voice path; that is why all three stream indices/maxima
     * are reported separately in the diagnostics and no index is fed back into the gain.
     */
    fun volumeStreamForUsage(usage: Int): Int =
        if (usage == USAGE_VOICE_COMMUNICATION) STREAM_VOICE_CALL else STREAM_MUSIC

    /**
     * Route-dependent playback usage (the AudioTrack and AudioFocusRequest attributes follow
     * it). Headset routes get USAGE_MEDIA so the volume keys adjust STREAM_MUSIC, which is the
     * behaviour users confirmed works on Bluetooth headsets; built-in speaker / earpiece stay
     * on USAGE_VOICE_COMMUNICATION so the platform echo canceller keeps treating TTS as the
     * call far end. A PENDING Bluetooth route is not yet a live SCO output (playback is still
     * on the phone path while the speakerphone/communication device transitions), so it stays
     * on the built-in usage until the SCO/communication route is actually ready.
     */
    fun playbackUsageForRoute(
        deviceType: Int,
        bluetoothRoute: Boolean,
        bluetoothPending: Boolean,
        headsetUsesMedia: Boolean = HEADSET_PLAYBACK_USES_MEDIA,
    ): Int {
        if (!headsetUsesMedia) return PLAYBACK_USAGE_BUILTIN
        if (bluetoothRoute) return PLAYBACK_USAGE_HEADSET
        if (bluetoothPending) return PLAYBACK_USAGE_BUILTIN
        return if (isHeadsetOutputType(deviceType)) PLAYBACK_USAGE_HEADSET else PLAYBACK_USAGE_BUILTIN
    }

    /** Playback usage for a MicRouteUpdate (same route decision that drives speakerphone/AEC). */
    fun playbackUsageForUpdate(
        update: MicRouteUpdate,
        headsetUsesMedia: Boolean = HEADSET_PLAYBACK_USES_MEDIA,
    ): Int = playbackUsageForRoute(
        deviceType = update.deviceType,
        bluetoothRoute = update.bluetoothRoute,
        bluetoothPending = update.bluetoothPending,
        headsetUsesMedia = headsetUsesMedia,
    )

    /** Headset output device types: Bluetooth SCO/BLE, wired headset and USB headset. */
    fun isHeadsetOutputType(deviceType: Int): Boolean = when (deviceType) {
        MicDeviceTypes.WIRED_HEADSET,
        MicDeviceTypes.BLUETOOTH_SCO,
        MicDeviceTypes.BLE_HEADSET,
        MicDeviceTypes.USB_HEADSET,
        -> true
        else -> false
    }

    /**
     * Constant application-side gain for a playback usage. USAGE_MEDIA (headsets) is unity (the
     * platform media volume is the only attenuation); anything else (built-in
     * USAGE_VOICE_COMMUNICATION, and headsets when [HEADSET_PLAYBACK_USES_MEDIA] is false) gets
     * the conservative 0.25 ceiling. Independent of every stream index/max.
     */
    fun maxPlaybackGainForUsage(usage: Int): Float =
        if (usage == USAGE_MEDIA) MAX_PLAYBACK_GAIN_HEADSET else MAX_PLAYBACK_GAIN_BUILTIN

    /** [maxPlaybackGainForUsage] in permille for the wire diagnostics (1000 or 250). */
    fun maxPlaybackGainPermilleForUsage(usage: Int): Int =
        Math.round(maxPlaybackGainForUsage(usage) * 1000f).coerceIn(0, 1000)

    /**
     * Application-side gain for the route-selected [usage] (the ONE PCM16 gain layer; it
     * does NOT include the platform stream volume). It is the CONSTANT per-route ceiling only:
     *  - USAGE_MEDIA (headsets): 1.0;
     *  - USAGE_VOICE_COMMUNICATION (built-in speaker/earpiece and variant-B headsets): 0.25.
     *
     * [volumeIndex]/[volumeMax] are accepted for source compatibility and diagnostics only —
     * they never scale the gain (not even index == 0). The platform applies the stream volume
     * itself (STREAM_VOICE_CALL on the built-in path, STREAM_BLUETOOTH_SCO on Bluetooth SCO),
     * so re-applying an index here double-attenuated the built-in path and followed the wrong
     * stream on Bluetooth SCO. Per-chunk refresh is kept (an intentional no-op for the gain
     * value; it still refreshes the volume diagnostics snapshot).
     */
    @Suppress("UNUSED_PARAMETER")
    fun playbackGainForUsage(usage: Int, volumeIndex: Int, volumeMax: Int): Float =
        maxPlaybackGainForUsage(usage)

    // ---- Playback usage vs. REAL routed output consistency (diagnostics) ---------------

    const val PLAYBACK_OUTPUT_CLASS_UNKNOWN = 0
    const val PLAYBACK_OUTPUT_CLASS_BUILTIN = 1
    const val PLAYBACK_OUTPUT_CLASS_HEADSET = 2

    /**
     * Classifies a real `AudioTrack.routedDevice.type` (AudioDeviceInfo.TYPE_*) for the
     * usage/output consistency check:
     *  - BUILTIN: earpiece / loudspeaker / speaker-safe -> expects USAGE_VOICE_COMMUNICATION.
     *  - HEADSET: wired headset/headphones, Bluetooth SCO/A2DP/BLE, USB audio/headset,
     *    hearing aid -> expects USAGE_MEDIA.
     *  - UNKNOWN: everything else (including -1 / 0): no verdict, never counted as a mismatch.
     */
    fun playbackOutputClass(deviceType: Int): Int = when (deviceType) {
        MicDeviceTypes.BUILTIN_EARPIECE,
        MicDeviceTypes.BUILTIN_SPEAKER,
        MicDeviceTypes.BUILTIN_SPEAKER_SAFE,
        -> PLAYBACK_OUTPUT_CLASS_BUILTIN

        MicDeviceTypes.WIRED_HEADSET,
        MicDeviceTypes.WIRED_HEADPHONES,
        MicDeviceTypes.BLUETOOTH_SCO,
        MicDeviceTypes.BLUETOOTH_A2DP,
        MicDeviceTypes.USB_DEVICE,
        MicDeviceTypes.USB_HEADSET,
        MicDeviceTypes.HEARING_AID,
        MicDeviceTypes.BLE_HEADSET,
        -> PLAYBACK_OUTPUT_CLASS_HEADSET

        else -> PLAYBACK_OUTPUT_CLASS_UNKNOWN
    }

    /**
     * True/false when the real [deviceType] class is known and matches / contradicts [usage];
     * null when the output cannot be classified (unknown) or [usage] is not a playback usage.
     */
    fun playbackUsageConsistentWithOutput(usage: Int, deviceType: Int): Boolean? =
        when (playbackOutputClass(deviceType)) {
            PLAYBACK_OUTPUT_CLASS_HEADSET -> usage == PLAYBACK_USAGE_HEADSET
            PLAYBACK_OUTPUT_CLASS_BUILTIN -> usage == PLAYBACK_USAGE_BUILTIN
            else -> null
        }

    /** Usage that matches a real output class (MEDIA for headset, VC for built-in, 0 unknown). */
    fun usageForOutputClass(outputClass: Int): Int = when (outputClass) {
        PLAYBACK_OUTPUT_CLASS_HEADSET -> PLAYBACK_USAGE_HEADSET
        PLAYBACK_OUTPUT_CLASS_BUILTIN -> PLAYBACK_USAGE_BUILTIN
        else -> USAGE_UNKNOWN
    }

    /**
     * Nominal stream index for [usage] in [volumes] (-1 unknown): STREAM_VOICE_CALL for voice
     * communication, STREAM_MUSIC for media. Diagnostics / source compatibility only — it NEVER
     * scales the app-side gain. On a live Bluetooth SCO link the platform actually applies
     * STREAM_BLUETOOTH_SCO (reported separately via [PlaybackStreamVolumes.scoVolume]).
     */
    fun volumeIndexForUsage(volumes: PlaybackStreamVolumes, usage: Int): Int =
        if (usage == USAGE_VOICE_COMMUNICATION) volumes.voiceCallVolume else volumes.musicVolume

    /**
     * Nominal stream max for [usage] in [volumes] (-1 unknown). Diagnostics / source
     * compatibility only; never used to scale the app-side gain (see [volumeIndexForUsage]).
     */
    fun volumeMaxForUsage(volumes: PlaybackStreamVolumes, usage: Int): Int =
        if (usage == USAGE_VOICE_COMMUNICATION) volumes.voiceCallVolumeMax else volumes.musicVolumeMax

    /** Short machine-readable source label for logs / rebuild summaries. */
    fun sourceName(source: Int): String = when (source) {
        SOURCE_MIC -> "MIC"
        SOURCE_VOICE_RECOGNITION -> "VOICE_RECOGNITION"
        SOURCE_VOICE_COMMUNICATION -> "VOICE_COMMUNICATION"
        else -> "SOURCE_$source"
    }
}

/**
 * Volume indices/maxima of the streams relevant to playback diagnostics (numbers only).
 * -1 = unknown / read failure; 0 is a real muted index.
 */
data class PlaybackStreamVolumes(
    val voiceCallVolume: Int = -1,
    val voiceCallVolumeMax: Int = -1,
    val musicVolume: Int = -1,
    val musicVolumeMax: Int = -1,
    val scoVolume: Int = -1,
    val scoVolumeMax: Int = -1,
) {
    /** Single-line ASCII summary used only in playback logs. */
    fun logText(): String =
        "vc=$voiceCallVolume/$voiceCallVolumeMax mu=$musicVolume/$musicVolumeMax sco=$scoVolume/$scoVolumeMax"
}

/**
 * Pure PCM16LE signal statistics and the deterministic PCM gain stage (JVM-testable, no Android
 * classes). Statistics are computed on the decoded source bytes; the gain stage never changes
 * the layout (same sample rate / 16-bit / channels, same byte count).
 */
object PlaybackGain {
    /**
     * Multiplies every PCM16LE sample in `source[offset, offset+length)` by [gain] (clamped to
     * 0..1), rounds to nearest, clamps to the signed 16-bit range and writes the result to
     * `dest[0, length)`. A gain >= 1 copies the bytes unchanged. No overflow/clipping is
     * introduced because the gain is <= 1. Lengths are expected to be even (whole frames); a
     * trailing odd byte is copied through untouched.
     */
    fun applyPcm16(source: ByteArray, offset: Int, length: Int, gain: Float, dest: ByteArray) {
        val g = gain.coerceIn(0f, 1f)
        if (length <= 0) return
        if (g >= 0.9999f) {
            System.arraycopy(source, offset, dest, 0, length)
            return
        }
        var i = 0
        while (i + 1 < length) {
            val lo = source[offset + i].toInt() and 0xFF
            val hi = source[offset + i + 1].toInt()
            val sample = ((hi shl 8) or lo).toShort().toInt()
            val scaled = kotlin.math.round(sample.toDouble() * g.toDouble()).toInt().coerceIn(-32768, 32767)
            dest[i] = (scaled and 0xFF).toByte()
            dest[i + 1] = ((scaled shr 8) and 0xFF).toByte()
            i += 2
        }
        if (i < length) dest[i] = source[offset + i]
    }
}

/** Per-chunk PCM16LE level statistics (peak abs sample, RMS, hard-clipping ratio). */
data class PcmSignalStats(
    /** Maximum |sample| in 0..32768. */
    val peak: Int,
    /** Root-mean-square sample level in 0..32768. */
    val rms: Int,
    /** Hard-clipped samples (sample >= 32767 or <= -32768) as permille 0..1000. */
    val clipPermille: Int,
    val frames: Int,
) {
    companion object {
        val ZERO = PcmSignalStats(0, 0, 0, 0)

        /** Computes stats over the PCM16LE bytes `pcm[offset, offset+length)`. */
        fun of(pcm: ByteArray, offset: Int = 0, length: Int = pcm.size - offset): PcmSignalStats {
            val samples = (length / 2).coerceAtLeast(0)
            if (samples == 0) return ZERO
            var peak = 0
            var clipped = 0L
            var sumSquares = 0.0
            var i = offset
            val end = offset + samples * 2
            while (i + 1 < end) {
                val lo = pcm[i].toInt() and 0xFF
                val hi = pcm[i + 1].toInt()
                val sample = ((hi shl 8) or lo).toShort().toInt()
                val abs = if (sample == -32768) 32768 else kotlin.math.abs(sample)
                if (abs > peak) peak = abs
                if (sample >= 32767 || sample <= -32768) clipped++
                val d = sample.toDouble()
                sumSquares += d * d
                i += 2
            }
            val rms = kotlin.math.sqrt(sumSquares / samples.toDouble()).toInt().coerceIn(0, 32768)
            val clipPermille = ((clipped * 1000L) / samples.toLong()).toInt().coerceIn(0, 1000)
            return PcmSignalStats(peak = peak, rms = rms, clipPermille = clipPermille, frames = samples)
        }
    }
}

/** One AudioRecord attempt: requested client rate + MediaRecorder.AudioSource. */
data class CaptureRecordConfig(val requestedRate: Int, val source: Int)

/**
 * Ordered AudioRecord candidates. Rate first (16 kHz preferred, then device rates that are
 * resampled in software), source second.
 *
 *  - Bluetooth SCO / pending: VOICE_COMMUNICATION first (platform AEC required).
 *  - Built-in speaker full duplex (aecRequired): VOICE_COMMUNICATION first (platform AEC per
 *    Android CDD 5.4.4). Wired / USB headset: VOICE_RECOGNITION first (ASR friendly, no
 *    platform NS/AGC; no echo path). Every record still gets the explicit
 *    AcousticEchoCanceler, verified via getEnabled(); if a non-communication fallback candidate
 *    is unverified it is skipped in favour of a later VOICE_COMMUNICATION candidate (AecPolicy).
 */
object CaptureConfigPlanner {
    val SAMPLE_RATES: IntArray = intArrayOf(
        Protocol.UPLINK_SAMPLE_RATE,
        48000,
        44100,
        32000,
        24000,
        8000,
    )

    /**
     * M3: the ONLY part of `preferCommunicationSource` that changes the candidate plan. When
     * `aecRequired` is true the plan is already VOICE_COMMUNICATION-first, so the raw flag has
     * no effect; two targets that differ only there are the same capture configuration.
     */
    fun effectivePreferCommunicationSource(
        preferCommunicationSource: Boolean,
        aecRequired: Boolean,
    ): Boolean = preferCommunicationSource && !aecRequired

    fun sourceOrder(preferCommunicationSource: Boolean, aecRequired: Boolean): IntArray =
        if (preferCommunicationSource || aecRequired) {
            intArrayOf(
                CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION,
                CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
                CallAudioPathPolicy.SOURCE_MIC,
            )
        } else {
            intArrayOf(
                CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
                CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION,
                CallAudioPathPolicy.SOURCE_MIC,
            )
        }

    fun plan(preferCommunicationSource: Boolean, aecRequired: Boolean): List<CaptureRecordConfig> {
        val sources = sourceOrder(preferCommunicationSource, aecRequired)
        val result = ArrayList<CaptureRecordConfig>(SAMPLE_RATES.size * sources.size)
        for (rate in SAMPLE_RATES) {
            for (source in sources) result += CaptureRecordConfig(rate, source)
        }
        return result
    }

    /** True when a later attempt can still fall back to VOICE_COMMUNICATION (any rate). */
    fun hasCommunicationSourceAfter(configs: List<CaptureRecordConfig>, index: Int): Boolean {
        for (i in index + 1 until configs.size) {
            if (configs[i].source == CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION) return true
        }
        return false
    }
}

/**
 * Explicit AEC activation / fallback decision (pure, unit-tested).
 *
 * The only public, in-process proof that the explicit effect is active is
 * `AcousticEchoCanceler.getEnabled()` after `setEnabled(true)`. That is necessary evidence,
 * not a guarantee of acoustic cancellation (a vendor HAL can still no-op on a given source);
 * therefore when the effect is NOT verified on a VOICE_RECOGNITION/MIC candidate on a route
 * that needs echo cancellation, the caller skips it and tries a VOICE_COMMUNICATION candidate,
 * whose platform AEC is the documented, vendor-supported path.
 */
object AecPolicy {
    /** The explicit effect is verified only when available, requested and reported enabled. */
    fun isExplicitlyVerified(available: Boolean, requested: Boolean, enabledAfterSet: Boolean): Boolean =
        available && requested && enabledAfterSet

    /**
     * Skip the current candidate if echo cancellation is required, it is not already the
     * VOICE_COMMUNICATION source, the explicit effect was not verified, and a later
     * VOICE_COMMUNICATION candidate exists. When no such candidate remains the current one is
     * kept: a working microphone without verified AEC is better than no microphone at all.
     */
    fun shouldFallbackToCommunicationSource(
        echoCancellationRequired: Boolean,
        source: Int,
        explicitAecVerified: Boolean,
        communicationFallbackRemains: Boolean,
    ): Boolean = echoCancellationRequired &&
        source != CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION &&
        !explicitAecVerified &&
        communicationFallbackRemains

    /**
     * Diagnostic: does the active record have a plausible platform echo-cancellation path?
     * Either it is a VOICE_COMMUNICATION record (platform AEC) or the explicit effect was
     * verified enabled.
     */
    fun pathHasEchoCancellationEvidence(source: Int, explicitAecVerified: Boolean): Boolean =
        source == CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION || explicitAecVerified
}

/**
 * Compact, device-name-free ASCII summary of the most recent capture rebuild for the wire
 * `client-diagnostics` frame (`capture.lastRebuildReason`, max 96 printable ASCII chars).
 * Chinese device names / free-form route labels from the internal rebuild records are
 * stripped: only the reason category, source/rate transition, requested device TYPE
 * transition and the ACTUAL routed device type observed after the rebuild are kept, e.g.
 * `route-sco-ready src=7/16000->src=7/16000 dev=sys->7 routed=7` or
 * `route-fail-sco-timeout-1 src=7/16000->src=7/16000 dev=sys->sys routed=15` or
 * `read-error src=6/16000->src=6/48000 dev=15->15`. A side that never had a started record
 * (source/rate both 0 and no `source=/rate=` route label) is reported as `unstarted`, never `?/?`.
 */
object RebuildReasonSummary {
    const val MAX_CHARS = 96
    private const val MAX_REASON_CHARS = 48

    fun of(record: CaptureRebuildRecord?): String {
        if (record == null) return ""
        val reason = reasonToken(record.reason)
        val prev = sourceToken(record.prevSource, record.prevRate, record.prevRoute)
        val next = sourceToken(record.nextSource, record.nextRate, record.nextRoute)
        val text = buildString {
            append(reason).append(" src=").append(prev).append("->src=").append(next)
            val prevDev = deviceTypeToken(record.prevDevice)
            val nextDev = deviceTypeToken(record.nextDevice)
            if (prevDev != null || nextDev != null) {
                append(" dev=").append(prevDev ?: "?").append("->").append(nextDev ?: "?")
            }
            if (record.routedDeviceType >= 0) append(" routed=").append(record.routedDeviceType)
        }
        return text.filter { it.code in 0x20..0x7E }.take(MAX_CHARS)
    }

    private fun reasonToken(raw: String): String {
        var cut = raw.length
        for (i in raw.indices) {
            val c = raw[i]
            if (c == ':' || c == '(' || c == ' ') {
                cut = i
                break
            }
        }
        val head = raw.substring(0, cut)
        val safe = buildString {
            for (c in head) {
                if (c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' || c == '_' || c == '-' || c == '.' || c == '+') append(c)
            }
        }
        return safe.take(MAX_REASON_CHARS).ifEmpty { "unknown" }
    }

    private fun sourceToken(source: Int, rate: Int, rawRoute: String): String {
        if (source > 0 && rate > 0) return "$source/$rate"
        routeToken(rawRoute)?.let { return it }
        // L2c: a chain that never successfully started a record has no source/rate at all.
        // Report a recognisable placeholder instead of two question marks.
        if (source == 0 && rate == 0) return "unstarted"
        if (source > 0) return "$source/?"
        return "?/?"
    }

    /** Extracts `source=<n>,rate=<m>` (internal AudioRecord rebuild route labels). */
    private fun routeToken(raw: String): String? {
        val source = SOURCE_RE.find(raw)?.groupValues?.get(1)?.toIntOrNull() ?: return null
        val rate = RATE_RE.find(raw)?.groupValues?.get(1)?.toIntOrNull() ?: return null
        if (source < 0 || rate <= 0) return null
        if (source > 64) return null
        return "$source/$rate"
    }

    /**
     * Device TYPE transition from a CaptureTarget identity: `system-default|...` → `sys`;
     * `dev:<id>/<type>[...]` → `<type>`. Anything else (device display names, Chinese labels)
     * yields null so it can never leak onto the wire.
     */
    private fun deviceTypeToken(raw: String): String? {
        if (raw.startsWith("system-default")) return "sys"
        val match = DEVICE_TYPE_RE.find(raw) ?: return null
        val type = match.groupValues[1].toIntOrNull() ?: return null
        if (type <= 0) return null
        return type.toString()
    }

    private val SOURCE_RE = Regex("source=(\\d+)")
    private val RATE_RE = Regex("rate=(\\d+)")
    private val DEVICE_TYPE_RE = Regex("^dev:\\d+/(\\d+)")
}
