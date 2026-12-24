package com.mossconcertante.data

import com.mossconcertante.protocol.AddressResult
import com.mossconcertante.protocol.Endpoint
import com.mossconcertante.protocol.HostAddress
import com.mossconcertante.protocol.PairingResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * JVM tests for pairing persistence rules. [SecureSettings] implements the same
 * [ConnectionStore] port with EncryptedSharedPreferences on device; here an in-memory store
 * with a durable backing object simulates the Keystore-backed storage across app restarts.
 */
class PairingConfigTest {

    private class Backing {
        var address: String = ""
        var token: String = ""
        var storageAvailable: Boolean = true
        var failWrites: Boolean = false
    }

    private class FakeConnectionStore(val backing: Backing = Backing()) : ConnectionStore {
        val saves = mutableListOf<Pair<String, String?>>()
        var clearCalls = 0

        override val address: String get() = backing.address
        override val token: String get() = backing.token
        override val hasToken: Boolean get() = backing.token.isNotEmpty()
        override val storageAvailable: Boolean get() = backing.storageAvailable

        override fun save(address: String, newToken: String?): Boolean {
            saves.add(address to newToken)
            backing.address = address
            if (newToken != null) backing.token = newToken
            if (backing.failWrites) {
                backing.storageAvailable = false
                return false
            }
            backing.storageAvailable = true
            return true
        }

        override fun clearToken() {
            clearCalls++
            backing.token = ""
        }
    }

    private val tokenA = "mlg_" + "A".repeat(43)
    private val tokenB = "mlg_" + "B".repeat(43)
    private val tokenC = "mlg_" + "C".repeat(43)

    private fun endpoint(raw: String): Endpoint =
        (HostAddress.parse(raw) as AddressResult.Valid).endpoint

    private fun pairing(
        host: String = "100.64.1.2:17862",
        token: String = tokenA,
        label: String = "pairing-test",
    ): PairingResult.Valid = PairingResult.Valid(endpoint(host), token, label)

    @Test
    fun savePairingPersistsNormalizedAddressAndTokenOnlyAsConfiguration() {
        val backing = Backing()
        val store = FakeConnectionStore(backing)
        assertFalse(PairingConfig.snapshot(store).paired)
        assertEquals("", PairingConfig.snapshot(store).hostLabel)

        val result = PairingConfig.savePairing(store, pairing())
        assertTrue(result is ConfigSaveResult.Saved)
        val saved = result as ConfigSaveResult.Saved
        assertEquals("ws://100.64.1.2:17862/audio", backing.address)
        assertEquals(tokenA, backing.token)
        assertEquals("ws://100.64.1.2:17862/audio", saved.endpoint.wsUrl)
        assertTrue(saved.tokenChanged)
        assertTrue(saved.addressChanged)
        assertTrue(saved.state.paired)
        assertTrue(saved.state.hasToken)
        assertTrue(saved.state.storageAvailable)
        assertEquals("ws://100.64.1.2:17862/audio", saved.state.address)
        assertEquals("100.64.1.2:17862", saved.state.hostLabel)
        assertEquals(1, store.saves.size)
        assertEquals("ws://100.64.1.2:17862/audio" to tokenA, store.saves.single())
        // The token never leaks into the address/label/state and no connect is attempted.
        assertFalse(saved.state.address.contains(tokenA))
        assertFalse(saved.state.hostLabel.contains(tokenA))
        assertFalse(saved.state.toString().contains(tokenA))
        assertFalse(saved.endpoint.wsUrl.contains(tokenA))
    }

    @Test
    fun pairingSurvivesProcessRestartWithoutRescanning() {
        val backing = Backing()
        PairingConfig.savePairing(FakeConnectionStore(backing), pairing())

        // A fresh store over the same durable backing = app relaunched with saved Keystore data.
        val restarted = FakeConnectionStore(backing)
        val snapshot = PairingConfig.snapshot(restarted)
        assertTrue(snapshot.paired)
        assertTrue(snapshot.hasToken)
        assertTrue(snapshot.storageAvailable)
        assertEquals("ws://100.64.1.2:17862/audio", snapshot.address)
        assertEquals("100.64.1.2:17862", snapshot.hostLabel)
        assertEquals(tokenA, restarted.token)
        // No new write/connect happened just by reading the stored configuration.
        assertTrue(restarted.saves.isEmpty())
    }

    @Test
    fun savingSamePairingReportsNoChangeAndNewPairingReplacesConfig() {
        val backing = Backing()
        val store = FakeConnectionStore(backing)
        PairingConfig.savePairing(store, pairing())

        val same = PairingConfig.savePairing(store, pairing()) as ConfigSaveResult.Saved
        assertFalse(same.tokenChanged)
        assertFalse(same.addressChanged)
        assertTrue(same.state.paired)

        val moved = PairingConfig.savePairing(
            store,
            pairing(host = "ws://100.100.2.3:18000", token = tokenB),
        ) as ConfigSaveResult.Saved
        assertTrue(moved.tokenChanged)
        assertTrue(moved.addressChanged)
        assertEquals("ws://100.100.2.3:18000/audio", backing.address)
        assertEquals(tokenB, backing.token)
        assertEquals("100.100.2.3:18000", moved.state.hostLabel)
        assertNotEquals(tokenA, backing.token)
    }

    @Test
    fun saveManualValidatesAndKeepsStoredTokenWhenTokenInputIsBlank() {
        val backing = Backing()
        val store = FakeConnectionStore(backing)

        // No token stored and none typed → error, nothing persisted.
        val missingToken = PairingConfig.saveManual(store, "100.64.1.2:17862", "", clearToken = false)
        assertTrue(missingToken is ConfigSaveResult.Invalid)
        assertTrue((missingToken as ConfigSaveResult.Invalid).message.contains("令牌"))
        assertFalse(PairingConfig.snapshot(store).paired)
        assertTrue(store.saves.isEmpty())

        // Invalid Host addresses (foreign cleartext host / bad scheme) are refused.
        assertTrue(PairingConfig.saveManual(store, "ws://8.8.8.8:17862", tokenA, false) is ConfigSaveResult.Invalid)
        assertTrue(PairingConfig.saveManual(store, "ftp://100.64.1.2", tokenA, false) is ConfigSaveResult.Invalid)
        assertTrue(PairingConfig.saveManual(store, "", tokenA, false) is ConfigSaveResult.Invalid)
        assertTrue(store.saves.isEmpty())

        // Valid manual entry: normalized address + token persisted.
        val first = PairingConfig.saveManual(store, "100.64.1.2", tokenA, clearToken = false) as ConfigSaveResult.Saved
        assertEquals("ws://100.64.1.2:17862/audio", backing.address)
        assertEquals(tokenA, backing.token)
        assertTrue(first.tokenChanged)
        assertTrue(first.addressChanged)
        assertTrue(first.state.paired)
        assertEquals("100.64.1.2:17862", first.state.hostLabel)

        // Blank token input keeps the stored token (UI never echoes it back).
        val kept = PairingConfig.saveManual(store, "ws://100.64.1.2:17862/audio", "   ", clearToken = false) as ConfigSaveResult.Saved
        assertFalse(kept.tokenChanged)
        assertFalse(kept.addressChanged)
        assertEquals(tokenA, backing.token)
        assertEquals("ws://100.64.1.2:17862/audio", backing.address)

        // Invalid typed token is rejected and never overwrites the stored one.
        val badToken = PairingConfig.saveManual(store, "100.64.1.2", "mlg_bad token", clearToken = false)
        assertTrue(badToken is ConfigSaveResult.Invalid)
        assertEquals(tokenA, backing.token)
        assertFalse(backing.address.contains("mlg_bad"))

        // clearToken together with a new token is contradictory.
        val conflict = PairingConfig.saveManual(store, "100.64.1.2", tokenB, clearToken = true)
        assertTrue(conflict is ConfigSaveResult.Invalid)
        assertEquals(tokenA, backing.token)

        // clearToken removes only the token, keeping the address.
        val cleared = PairingConfig.saveManual(store, "100.64.1.2:17862", "", clearToken = true) as ConfigSaveResult.Saved
        assertFalse(cleared.state.hasToken)
        assertFalse(cleared.state.paired)
        assertEquals("", backing.token)
        assertEquals("ws://100.64.1.2:17862/audio", backing.address)
        assertTrue(cleared.tokenChanged)
        assertTrue(store.clearCalls >= 1)
    }

    @Test
    fun manualSavePreservesTlsSchemeAcrossRestart() {
        val backing = Backing()
        val store = FakeConnectionStore(backing)
        val saved = PairingConfig.saveManual(store, "wss://moss.example.com", tokenA, clearToken = false) as ConfigSaveResult.Saved
        assertEquals("wss://moss.example.com:443/audio", backing.address)
        assertTrue(saved.state.paired)
        // Tls scheme is still the stored ws URL after relaunch.
        val restarted = PairingConfig.snapshot(FakeConnectionStore(backing))
        assertEquals("wss://moss.example.com:443/audio", restarted.address)
        assertEquals("moss.example.com:443", restarted.hostLabel)
    }

    @Test
    fun savePastedTokenUsesStoredHostAndNeverConnects() {
        val backing = Backing()
        val store = FakeConnectionStore(backing)

        // Nothing saved yet: a bare token alone cannot form a connection config.
        val noHost = PairingConfig.saveTokenForStoredHost(store, tokenA)
        assertTrue(noHost is ConfigSaveResult.Invalid)
        assertTrue((noHost as ConfigSaveResult.Invalid).message.contains("Host 地址"))
        assertEquals("", backing.token)

        PairingConfig.savePairing(store, pairing())
        val updated = PairingConfig.saveTokenForStoredHost(store, "  $tokenC  ") as ConfigSaveResult.Saved
        assertTrue(updated.tokenChanged)
        assertFalse(updated.addressChanged)
        assertEquals("ws://100.64.1.2:17862/audio", backing.address)
        assertEquals(tokenC, backing.token)
        assertTrue(updated.state.paired)
        assertEquals("100.64.1.2:17862", updated.state.hostLabel)

        // Same token again: no change flagged.
        val same = PairingConfig.saveTokenForStoredHost(store, tokenC) as ConfigSaveResult.Saved
        assertFalse(same.tokenChanged)
        assertFalse(same.addressChanged)

        // Invalid or empty token never overwrites the stored token.
        assertTrue(PairingConfig.saveTokenForStoredHost(store, "mlg_bad token") is ConfigSaveResult.Invalid)
        assertTrue(PairingConfig.saveTokenForStoredHost(store, "   ") is ConfigSaveResult.Invalid)
        assertEquals(tokenC, backing.token)
    }

    @Test
    fun clearTokenKeepsAddressAndFailedEncryptedWritesAreReported() {
        val backing = Backing()
        val store = FakeConnectionStore(backing)
        PairingConfig.savePairing(store, pairing())

        val afterClear = PairingConfig.clearToken(store)
        assertEquals("ws://100.64.1.2:17862/audio", afterClear.address)
        assertFalse(afterClear.hasToken)
        assertFalse(afterClear.paired)
        assertEquals("100.64.1.2:17862", afterClear.hostLabel)
        assertTrue(backing.token.isEmpty())

        // Memory-only mode: the write did not persist, and the state says so explicitly.
        val failingBacking = Backing().apply { failWrites = true }
        val failingStore = FakeConnectionStore(failingBacking)
        val saved = PairingConfig.savePairing(failingStore, pairing()) as ConfigSaveResult.Saved
        assertFalse(saved.state.storageAvailable)
        // In-memory copies stay usable for this process even though disk persistence failed.
        assertTrue(saved.state.paired)
        assertEquals(tokenA, failingStore.token)
        assertEquals("100.64.1.2:17862", saved.state.hostLabel)
    }

    @Test
    fun hostLabelAndPairedReflectOnlyStoredConfiguration() {
        assertEquals("", PairingConfig.hostLabel(""))
        assertEquals("100.64.1.2:17862", PairingConfig.hostLabel("ws://100.64.1.2:17862/audio"))
        assertEquals("not a host", PairingConfig.hostLabel("not a host"))

        assertFalse(ConnectionConfigState().paired)
        assertFalse(ConnectionConfigState(address = "ws://100.64.1.2:17862/audio", hasToken = false).paired)
        assertFalse(ConnectionConfigState(address = "", hasToken = true).paired)
        assertTrue(ConnectionConfigState(address = "ws://100.64.1.2:17862/audio", hasToken = true).paired)
    }
}
