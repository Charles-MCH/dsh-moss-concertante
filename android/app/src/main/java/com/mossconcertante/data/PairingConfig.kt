package com.mossconcertante.data

import com.mossconcertante.protocol.AddressResult
import com.mossconcertante.protocol.Endpoint
import com.mossconcertante.protocol.HostAddress
import com.mossconcertante.protocol.PairingResult
import com.mossconcertante.protocol.TokenRules

/**
 * Storage port for the connection configuration (Host address + access token).
 * [SecureSettings] is the production implementation backed by Android Keystore
 * (EncryptedSharedPreferences); JVM tests use an in-memory fake with the same contract.
 */
interface ConnectionStore {
    val address: String
    val token: String
    val hasToken: Boolean
    val storageAvailable: Boolean
    fun save(address: String, newToken: String?): Boolean
    fun clearToken()
}

/** Observable connection configuration. Never carries the token itself. */
data class ConnectionConfigState(
    val address: String = "",
    val hasToken: Boolean = false,
    val storageAvailable: Boolean = true,
) {
    /** True when both a Host address and an access token are stored (pairing complete). */
    val paired: Boolean get() = address.isNotBlank() && hasToken

    /** Human-readable host (e.g. `100.x.y.z:17862`) for the "已配对 <host>" label. */
    val hostLabel: String get() = PairingConfig.hostLabel(address)
}

sealed interface ConfigSaveResult {
    data class Saved(
        val state: ConnectionConfigState,
        val endpoint: Endpoint,
        /** True only when the stored token value actually changed. */
        val tokenChanged: Boolean,
        /** True only when the normalized stored address actually changed. */
        val addressChanged: Boolean,
    ) : ConfigSaveResult

    data class Invalid(val message: String) : ConfigSaveResult
}

/**
 * Pure pairing / connection-configuration persistence rules.
 *
 * Pairing is deliberately separated from calling: every function here only validates and
 * persists the normalized `ws(s)://…/audio` address plus the access token into the
 * Keystore-backed [ConnectionStore]. Nothing here starts a foreground service, opens a
 * WebSocket, calls `call.start` or otherwise connects. Starting/joining a call is an
 * explicit, separate user action (`MossViewModel.startCall()`).
 *
 * Token values are only handed to [ConnectionStore.save]; they are never placed in a URL,
 * returned in [ConfigSaveResult], logged, or included in error messages.
 */
object PairingConfig {
    fun snapshot(store: ConnectionStore): ConnectionConfigState = ConnectionConfigState(
        address = store.address,
        hasToken = store.hasToken,
        storageAvailable = store.storageAvailable,
    )

    /** Extracts the display host from a stored address; falls back to the raw text. */
    fun hostLabel(address: String): String {
        if (address.isBlank()) return ""
        return when (val parsed = HostAddress.parse(address)) {
            is AddressResult.Valid -> parsed.endpoint.displayAddress
            is AddressResult.Invalid -> address
        }
    }

    /**
     * Validates and persists manually edited connection settings.
     *
     * An empty [tokenInput] keeps the stored token; [clearToken] removes it. Refused while
     * a call is running by the ViewModel (a live session never switches credentials).
     */
    fun saveManual(
        store: ConnectionStore,
        hostInput: String,
        tokenInput: String,
        clearToken: Boolean,
    ): ConfigSaveResult {
        val endpoint = when (val parsed = HostAddress.parse(hostInput)) {
            is AddressResult.Valid -> parsed.endpoint
            is AddressResult.Invalid -> return ConfigSaveResult.Invalid(parsed.message)
        }
        val trimmedToken = tokenInput.trim()
        val existingToken = store.token
        val previousAddress = store.address
        val resultToken: String
        val newTokenForStore: String?
        if (clearToken) {
            if (trimmedToken.isNotEmpty()) {
                return ConfigSaveResult.Invalid("“清除已保存令牌”与输入新令牌不能同时进行")
            }
            resultToken = ""
            newTokenForStore = ""
        } else if (trimmedToken.isNotEmpty()) {
            TokenRules.validate(trimmedToken)?.let { return ConfigSaveResult.Invalid(it) }
            resultToken = trimmedToken
            newTokenForStore = trimmedToken
        } else {
            resultToken = existingToken
            newTokenForStore = null
        }
        // clearToken deliberately persists an empty token; every other path requires a valid one.
        if (!clearToken) {
            if (resultToken.isEmpty()) {
                return ConfigSaveResult.Invalid("请输入访问令牌（Host 设置页生成的 mlg_… 令牌）")
            }
            TokenRules.validate(resultToken)?.let { return ConfigSaveResult.Invalid(it) }
        }

        // Store the normalized ws(s) URL so the scheme (cleartext vs TLS) survives restarts.
        val storedAddress = endpoint.wsUrl
        if (clearToken) {
            store.clearToken()
            store.save(storedAddress, null)
        } else {
            store.save(storedAddress, newTokenForStore)
        }
        val tokenChanged = newTokenForStore != null && newTokenForStore != existingToken
        val addressChanged = storedAddress != previousAddress
        return ConfigSaveResult.Saved(snapshot(store), endpoint, tokenChanged, addressChanged)
    }

    /**
     * Persists a scanned/pasted pairing payload (normalized address + token). This is
     * configuration-only: it never connects or starts a call.
     */
    fun savePairing(store: ConnectionStore, pairing: PairingResult.Valid): ConfigSaveResult {
        val storedAddress = pairing.endpoint.wsUrl
        val previousAddress = store.address
        val existingToken = store.token
        store.save(storedAddress, pairing.token)
        return ConfigSaveResult.Saved(
            state = snapshot(store),
            endpoint = pairing.endpoint,
            tokenChanged = pairing.token != existingToken,
            addressChanged = storedAddress != previousAddress,
        )
    }

    /**
     * Persists a bare pasted access token against the already stored Host address.
     * Configuration-only: never connects or starts a call. Refuses when no valid Host
     * address has been saved yet (the caller then falls back to the address form).
     */
    fun saveTokenForStoredHost(store: ConnectionStore, tokenInput: String): ConfigSaveResult {
        val previousAddress = store.address
        val endpoint = when (val parsed = HostAddress.parse(previousAddress)) {
            is AddressResult.Valid -> parsed.endpoint
            is AddressResult.Invalid -> return ConfigSaveResult.Invalid("请先填写并保存 Host 地址，再粘贴访问令牌")
        }
        val trimmed = tokenInput.trim()
        if (trimmed.isEmpty()) {
            return ConfigSaveResult.Invalid("请输入访问令牌（Host 设置页生成的 mlg_… 令牌）")
        }
        TokenRules.validate(trimmed)?.let { return ConfigSaveResult.Invalid(it) }
        val existingToken = store.token
        store.save(endpoint.wsUrl, trimmed)
        return ConfigSaveResult.Saved(
            state = snapshot(store),
            endpoint = endpoint,
            tokenChanged = trimmed != existingToken,
            addressChanged = endpoint.wsUrl != previousAddress,
        )
    }

    /** Clears only the stored token; the Host address stays so re-pairing is one paste away. */
    fun clearToken(store: ConnectionStore): ConnectionConfigState {
        store.clearToken()
        return snapshot(store)
    }
}
