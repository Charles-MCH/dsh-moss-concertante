package com.mossconcertante.audio

import android.content.Context
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Diagnostics snapshot of the persisted headset playback experiment switch.
 *
 *  - [voiceCommunication] is the EFFECTIVE value read from durable storage (A / false on a
 *    read failure, never an in-memory guess).
 *  - [readOk] is false when the last read failed (the value fell back to variant A).
 *  - [lastWriteOk] is false when the last persist attempt (synchronous `commit()`) did not
 *    durably store the requested value.
 */
data class HeadsetPlaybackUsageSnapshot(
    val voiceCommunication: Boolean,
    val readOk: Boolean,
    val lastWriteOk: Boolean,
)

/** Durable single-key store. Implementations must report failure instead of throwing. */
internal interface HeadsetPlaybackUsageStore {
    /** Stored value, or null when the read failed. */
    fun read(): Boolean?

    /** Synchronous persist; true ONLY when the value is durably stored. */
    fun write(enabled: Boolean): Boolean
}

/**
 * JVM-testable core of the persisted runtime A/B experiment switch for the HEADSET playback
 * stream type.
 *
 *  - OFF (default): variant A — headset routes play with USAGE_MEDIA / STREAM_MUSIC, the
 *    platform media volume is the ONLY attenuation and the app-side gain is the constant 1.0.
 *  - ON: variant B — headset routes play with USAGE_VOICE_COMMUNICATION (the voice path);
 *    the app-side gain is the CONSTANT 0.25 (-12 dB) ceiling through the single PCM16 gain
 *    layer, never scaled by any stream index/max. Volume keys stay with the platform:
 *    STREAM_VOICE_CALL built-in, STREAM_BLUETOOTH_SCO on a live Bluetooth SCO link. The
 *    ceiling only guards against deafening when the platform gain is large; it is not a
 *    volume control.
 *
 * L-2: a single boolean is persisted with a SYNCHRONOUS `commit()` (not async `apply()`), and
 * listeners are notified only after the new value was verified in durable storage and only
 * when the effective value actually changed. A failed read falls back to variant A; a failed
 * write leaves the previous persisted value in force (the UI re-reads the persisted value
 * instead of showing the tapped state).
 */
internal class HeadsetPlaybackUsageSettingsCore {
    private val listeners = CopyOnWriteArrayList<() -> Unit>()
    @Volatile
    private var readOk: Boolean = true
    @Volatile
    private var lastWriteOk: Boolean = true

    private fun readRaw(store: HeadsetPlaybackUsageStore): Boolean? = try {
        store.read()
    } catch (_: Exception) {
        null
    }

    /** True when variant B (USAGE_VOICE_COMMUNICATION on headset routes) is persisted. */
    fun isVoiceCommunication(store: HeadsetPlaybackUsageStore): Boolean {
        val raw = readRaw(store)
        readOk = raw != null
        // Read failure must never break playback: fall back to the default variant A.
        return raw ?: false
    }

    /** Current persisted value + read/write status, for diagnostics and the UI. */
    fun snapshot(store: HeadsetPlaybackUsageStore): HeadsetPlaybackUsageSnapshot {
        val raw = readRaw(store)
        readOk = raw != null
        return HeadsetPlaybackUsageSnapshot(
            voiceCommunication = raw ?: false,
            readOk = readOk,
            lastWriteOk = lastWriteOk,
        )
    }

    /**
     * Persists [enabled] synchronously and notifies listeners only when the durable value
     * actually changed. Returns true only when the stored value equals [enabled].
     */
    fun setVoiceCommunication(store: HeadsetPlaybackUsageStore, enabled: Boolean): Boolean {
        val raw = readRaw(store)
        readOk = raw != null
        val current = raw ?: false
        if (current == enabled) {
            // changed == false: no write, no listener notification.
            return raw == enabled
        }
        val committed = try {
            store.write(enabled)
        } catch (_: Exception) {
            false
        }
        if (!committed) {
            lastWriteOk = false
            return false
        }
        // Verify the value really landed in the durable layer before claiming success.
        val verified = readRaw(store)
        readOk = verified != null
        val persisted = verified == enabled
        lastWriteOk = persisted
        if (!persisted) return false
        for (listener in listeners) {
            try {
                listener()
            } catch (_: Exception) {
                // A listener failure must never break the setting toggle.
            }
        }
        return true
    }

    fun addListener(listener: () -> Unit) {
        listeners.addIfAbsent(listener)
    }

    fun removeListener(listener: () -> Unit) {
        listeners.remove(listener)
    }
}

/**
 * Process-wide persisted A/B experiment switch (see [HeadsetPlaybackUsageSettingsCore] for
 * the semantics). Only the playback AudioTrack usage and its constant gain cap follow it;
 * capture, routing decision, AEC, Bluetooth first-connect and hang-up logic are unchanged.
 * AudioTrack usage cannot be hot-changed, so a mid-call change is picked up by the existing
 * usage-switch path (the current track drains and the next playback track is rebuilt).
 * The persisted value is a single boolean in app-private SharedPreferences; no audio, device
 * name or token is stored.
 */
object HeadsetPlaybackUsageSetting {
    private const val PREFS = "moss_playback_experiment"
    private const val KEY_VOICE_COMMUNICATION = "headset_voice_communication"
    private val core = HeadsetPlaybackUsageSettingsCore()

    private class PrefsStore(context: Context) : HeadsetPlaybackUsageStore {
        private val prefs = try {
            context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        } catch (_: Exception) {
            null
        }

        override fun read(): Boolean? = prefs?.getBoolean(KEY_VOICE_COMMUNICATION, false)

        override fun write(enabled: Boolean): Boolean =
            prefs?.edit()?.putBoolean(KEY_VOICE_COMMUNICATION, enabled)?.commit() ?: false
    }

    private fun store(context: Context): HeadsetPlaybackUsageStore = PrefsStore(context)

    /** True when variant B (USAGE_VOICE_COMMUNICATION on headset routes) is selected. */
    fun isVoiceCommunication(context: Context): Boolean = core.isVoiceCommunication(store(context))

    /** Persisted value + read/write status for diagnostics and the UI. */
    fun snapshot(context: Context): HeadsetPlaybackUsageSnapshot = core.snapshot(store(context))

    /**
     * Persists the choice synchronously (commit) and notifies the live call (if any) only
     * when the durable value changed. Returns true only when the value is durably stored.
     */
    fun setVoiceCommunication(context: Context, enabled: Boolean): Boolean =
        core.setVoiceCommunication(store(context), enabled)

    fun addListener(listener: () -> Unit) {
        core.addListener(listener)
    }

    fun removeListener(listener: () -> Unit) {
        core.removeListener(listener)
    }
}
