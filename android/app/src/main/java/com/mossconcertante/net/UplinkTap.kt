package com.mossconcertante.net

import android.content.Context
import java.io.File

/** UI-facing tap status (counts/sizes only — never PCM or tokens). */
data class TapSnapshot(
    val enabled: Boolean = false,
    val files: Int = 0,
    val totalBytes: Long = 0L,
    val framesWritten: Long = 0L,
    val droppedRecords: Long = 0L,
)

/**
 * Android glue for the opt-in local uplink PCM tap.
 *
 * - Default **off**: the persisted boolean is false until the user explicitly flips the switch
 *   in the diagnostics dialog; turning it on during a call takes effect for the next captured
 *   frame (the writer is read dynamically by [UplinkPipeline]).
 * - Files live only in the app-private directory `filesDir/uplink-tap/`; nothing is uploaded and
 *   nothing is written to logcat.
 * - Only a boolean + enable timestamp live in plain SharedPreferences; no audio or token is
 *   stored there.
 * - **Auto-off (L1)**: raw PCM must not stay enabled forever. The tap auto-disables
 *   [MAX_ENABLED_MS] (10 minutes) after it was switched on, and [onCallEnded] switches it off
 *   when the call ends. The `.events` file always records the transition (`tap:off`,
 *   `tap:off expired`, `tap:off call-ended`), written BEFORE `enabled` is flipped.
 * - [clear] deletes all tap files (and the UI shows the resulting size); call it from a
 *   background thread ([clearAsync] / `Dispatchers.IO`), never on the Compose main thread.
 */
object UplinkTap {
    const val DIR_NAME = "uplink-tap"
    /** Raw capture is kept for at most this long after the switch was turned on. */
    const val MAX_ENABLED_MS = 10L * 60_000L
    private const val PREFS = "moss_uplink_tap"
    private const val KEY_ENABLED = "enabled"
    private const val KEY_ENABLED_AT = "enabledAtMs"

    @Volatile
    private var writer: PcmTapWriter? = null

    fun writer(context: Context): PcmTapWriter {
        writer?.let { return it }
        synchronized(this) {
            writer?.let { return it }
            val app = context.applicationContext
            val prefs = prefs(app)
            val now = System.currentTimeMillis()
            var enabled = prefs.getBoolean(KEY_ENABLED, false)
            var enabledAt = prefs.getLong(KEY_ENABLED_AT, 0L)
            var expiredAtLoad = false
            if (enabled) {
                // Missing/corrupt timestamp (e.g. upgraded from the old boolean-only pref):
                // start the TTL now so the tap can never remain enabled indefinitely.
                if (enabledAt <= 0L || enabledAt > now + MAX_ENABLED_MS) {
                    enabledAt = now
                    prefs.edit().putLong(KEY_ENABLED_AT, enabledAt).apply()
                }
                if (now - enabledAt >= MAX_ENABLED_MS) {
                    enabled = false
                    expiredAtLoad = true
                    persistDisabled(app)
                }
            }
            val w = PcmTapWriter(
                dir = File(app.filesDir, DIR_NAME),
                maxTotalBytes = PcmTapWriter.DEFAULT_MAX_TOTAL_BYTES,
                segmentMs = PcmTapWriter.DEFAULT_SEGMENT_MS,
                maxSegmentBytes = PcmTapWriter.DEFAULT_MAX_SEGMENT_BYTES,
            )
            w.enabled = enabled
            w.expiresAtMs = if (enabled) enabledAt + MAX_ENABLED_MS else Long.MAX_VALUE
            w.onAutoDisable = { persistDisabled(app) }
            if (expiredAtLoad) w.offerEventAlways(now, -1L, -1L, "tap:off expired")
            writer = w
            return w
        }
    }

    fun isEnabled(context: Context): Boolean {
        val w = writer(context)
        w.enforceExpiry()
        return w.enabled
    }

    fun setEnabled(context: Context, enabled: Boolean) {
        val w = writer(context)
        w.enforceExpiry()
        val now = System.currentTimeMillis()
        val changed = w.enabled != enabled
        if (enabled) {
            prefs(context).edit()
                .putBoolean(KEY_ENABLED, true)
                .putLong(KEY_ENABLED_AT, now)
                .apply()
            w.expiresAtMs = now + MAX_ENABLED_MS
            w.enabled = true
            if (changed) w.offerEventAlways(now, -1L, -1L, "tap:on")
        } else {
            // L1 fix: write the off event BEFORE flipping enabled=false. offerEvent() refuses
            // to queue anything while disabled, so the old order lost every off transition.
            if (changed) w.offerEventAlways(now, -1L, -1L, "tap:off")
            w.enabled = false
            w.expiresAtMs = Long.MAX_VALUE
            persistDisabled(context.applicationContext)
        }
    }

    /**
     * Call-end auto-off: invoked by the socket layer on explicit shutdown / terminal failure.
     * No-op when the tap is already off.
     */
    fun onCallEnded(context: Context) {
        val w = writer(context)
        w.enforceExpiry()
        if (!w.enabled) return
        w.offerEventAlways(System.currentTimeMillis(), -1L, -1L, "tap:off call-ended")
        w.enabled = false
        w.expiresAtMs = Long.MAX_VALUE
        persistDisabled(context.applicationContext)
    }

    /**
     * Deletes every tap file. This crosses the writer thread and can block for up to 3 s, so
     * the UI must call it off the main thread (see [clearAsync] / `Dispatchers.IO`).
     */
    fun clear(context: Context) {
        val w = writer(context)
        w.clearBlocking()
    }

    /** Runs [clear] on a dedicated background thread; [onDone] is invoked after it finishes. */
    fun clearAsync(context: Context, onDone: () -> Unit = {}) {
        val app = context.applicationContext
        Thread({
            try {
                clear(app)
            } finally {
                onDone()
            }
        }, "moss-tap-clear").apply {
            isDaemon = true
            start()
        }
    }

    fun snapshot(context: Context): TapSnapshot {
        val w = writer(context)
        w.enforceExpiry()
        val s = w.stats()
        return TapSnapshot(
            enabled = w.enabled,
            files = s.fileCount,
            totalBytes = s.totalBytes,
            framesWritten = s.framesWritten,
            droppedRecords = s.droppedRecords,
        )
    }

    private fun persistDisabled(app: Context) {
        prefs(app).edit().putBoolean(KEY_ENABLED, false).remove(KEY_ENABLED_AT).apply()
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
