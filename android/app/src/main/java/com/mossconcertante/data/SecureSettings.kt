package com.mossconcertante.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.mossconcertante.audio.MicSelectionCodec
import com.mossconcertante.audio.MicSelectionStorage

/**
 * Token + Host address storage backed by Android Keystore (AES-256-GCM master key) through
 * EncryptedSharedPreferences. The token is never written to plain SharedPreferences, files,
 * logs, URLs, notifications or clipboard.
 *
 * If the Keystore-backed store cannot be opened (e.g. corrupted keystore after a device
 * restore), the encrypted file is discarded once and recreated. If it still fails, the
 * store degrades to MEMORY-ONLY for this process (never plaintext-on-disk) and reports
 * [storageAvailable] = false so the UI can tell the user.
 */
class SecureSettings(context: Context) : ConnectionStore, MicSelectionStorage {
    private val appContext = context.applicationContext
    private var prefs: SharedPreferences? = null
    private val lock = Any()

    @Volatile
    private var cachedAddress: String = ""

    @Volatile
    private var cachedToken: String = ""

    /** Persisted microphone preference (`auto` or a MicDeviceOption.key); not a secret. */
    @Volatile
    private var cachedMicSelection: String = MicSelectionCodec.AUTO

    @Volatile
    override var storageAvailable: Boolean = false
        private set

    init {
        synchronized(lock) {
            openEncrypted()
            readCache()
        }
    }

    private fun openEncrypted() {
        for (attempt in 0..1) {
            try {
                val masterKey = MasterKey.Builder(appContext)
                    .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                    .build()
                @Suppress("DEPRECATION")
                val opened = EncryptedSharedPreferences.create(
                    appContext,
                    FILE_NAME,
                    masterKey,
                    EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
                )
                // Force a read so a corrupt payload is detected here, not later.
                opened.getString(KEY_ADDRESS, "")
                opened.getString(KEY_TOKEN, "")
                opened.getString(KEY_MIC_DEVICE, "")
                prefs = opened
                storageAvailable = true
                return
            } catch (_: Exception) {
                prefs = null
                if (attempt == 0) {
                    try {
                        appContext.deleteSharedPreferences(FILE_NAME)
                    } catch (_: Exception) {
                        // Fall through to memory-only mode below.
                    }
                }
            }
        }
        storageAvailable = false
    }

    private fun readCache() {
        val p = prefs ?: return
        try {
            cachedAddress = p.getString(KEY_ADDRESS, "") ?: ""
            cachedToken = p.getString(KEY_TOKEN, "") ?: ""
            cachedMicSelection = MicSelectionCodec.normalize(p.getString(KEY_MIC_DEVICE, ""))
        } catch (_: Exception) {
            cachedAddress = ""
            cachedToken = ""
            cachedMicSelection = MicSelectionCodec.AUTO
            prefs = null
            storageAvailable = false
        }
    }

    override val address: String
        get() = synchronized(lock) { cachedAddress }

    /** Plain token for in-memory use only (Authorization header / credentials check). Never log. */
    override val token: String
        get() = synchronized(lock) { cachedToken }

    override val hasToken: Boolean
        get() = synchronized(lock) { cachedToken.isNotEmpty() }

    /**
     * Saves the address and (when [newToken] is non-null) replaces the token.
     * A null [newToken] keeps the currently stored token (the UI never echoes it back).
     * Uses a synchronous commit so a failed write is observed instead of swallowed:
     * on failure [storageAvailable] flips to false (the in-memory copies stay usable and
     * the UI shows the memory-only warning). Returns true only when the encrypted store
     * actually persisted the write.
     */
    override fun save(address: String, newToken: String?): Boolean = synchronized(lock) {
        cachedAddress = address
        if (newToken != null) cachedToken = newToken
        val p = prefs
        if (p == null) {
            storageAvailable = false
            return@synchronized false
        }
        try {
            val editor = p.edit().putString(KEY_ADDRESS, cachedAddress)
            if (newToken != null) editor.putString(KEY_TOKEN, cachedToken)
            if (!editor.commit()) {
                markStorageFailedLocked()
                return@synchronized false
            }
            true
        } catch (_: Exception) {
            // Keep the in-memory copy usable, but never silently claim storage still works.
            markStorageFailedLocked()
            false
        }
    }

    override fun clearToken() = synchronized(lock) {
        cachedToken = ""
        val p = prefs
        if (p == null) {
            storageAvailable = false
            return@synchronized
        }
        try {
            if (!p.edit().remove(KEY_TOKEN).commit()) markStorageFailedLocked()
        } catch (_: Exception) {
            // Memory copy is already cleared; reflect that persistent storage failed.
            markStorageFailedLocked()
        }
    }

    /**
     * Microphone selection stored next to the pairing configuration in the same
     * Keystore-backed encrypted store. Never touches the token. When the encrypted store is
     * unavailable the in-memory value is still updated so the current process honours the
     * choice, but false is returned (and [storageAvailable] flips) so the UI can warn.
     */
    override fun readMicSelection(): String = synchronized(lock) { cachedMicSelection }

    override fun writeMicSelection(value: String): Boolean = synchronized(lock) {
        cachedMicSelection = MicSelectionCodec.normalize(value)
        val p = prefs
        if (p == null) {
            storageAvailable = false
            return@synchronized false
        }
        try {
            if (!p.edit().putString(KEY_MIC_DEVICE, cachedMicSelection).commit()) {
                markStorageFailedLocked()
                return@synchronized false
            }
            true
        } catch (_: Exception) {
            markStorageFailedLocked()
            false
        }
    }

    /** Must be called with [lock] held. Degrades to memory-only and reports it to the UI. */
    private fun markStorageFailedLocked() {
        prefs = null
        storageAvailable = false
    }

    private companion object {
        const val FILE_NAME = "moss_concertante_secure"
        const val KEY_ADDRESS = "host_address"
        const val KEY_TOKEN = "access_token"
        const val KEY_MIC_DEVICE = "mic_device_key"
    }
}
