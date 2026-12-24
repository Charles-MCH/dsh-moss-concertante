package com.mossconcertante.data

import com.mossconcertante.net.ApiResult
import com.mossconcertante.net.RedeemedPairing
import com.mossconcertante.net.RedeemedTokenRecord
import com.mossconcertante.protocol.AddressResult
import com.mossconcertante.protocol.ClipboardPairing
import com.mossconcertante.protocol.Endpoint
import com.mossconcertante.protocol.HostAddress
import com.mossconcertante.protocol.PairingPayload
import com.mossconcertante.protocol.PairingResult
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * JVM tests for the pairing redemption flow ([PairingRedeem]) with a fake transport and an
 * in-memory [ConnectionStore] standing in for the Keystore-backed [SecureSettings].
 *
 * Covers: successful redeem replaces the stored token with the device token (never stores the
 * pairing token), same-label replacement, 401/410/400/network failures keep the stored
 * configuration untouched, expired scan followed by a fresh rescan, and bare `mlg_…` tokens
 * being saved directly as device tokens without any redeem call.
 */
class PairingRedeemTest {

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

    private data class RedeemCall(val httpBase: String, val pairingToken: String, val label: String?)

    private val pairingToken1 = "mlg_" + "P".repeat(43)
    private val pairingToken2 = "mlg_" + "Q".repeat(43)
    private val deviceToken = "mlg_" + "D".repeat(43)
    private val deviceToken2 = "mlg_" + "E".repeat(43)
    private val oldDeviceToken = "mlg_" + "O".repeat(43)

    private val wsUrl = "ws://100.64.1.2:17862/audio"
    private val httpBase = "http://100.64.1.2:17862"

    private fun endpoint(raw: String = "100.64.1.2:17862"): Endpoint =
        (HostAddress.parse(raw) as AddressResult.Valid).endpoint

    private fun pairing(
        token: String = pairingToken1,
        label: String = "pairing-手机",
        host: String = "100.64.1.2:17862",
    ): PairingResult.Valid = PairingResult.Valid(endpoint(host), token, label)

    private fun redeemed(
        token: String = deviceToken,
        id: String = "dev-1",
        label: String = "pairing-手机",
    ): RedeemedPairing = RedeemedPairing(token, RedeemedTokenRecord(id, label, "device", 1_780_000_000_000L), null)

    /** Runs [PairingRedeem.redeemAndSave] with a fake transport, recording every call. */
    private fun redeem(
        store: FakeConnectionStore,
        payload: PairingResult.Valid,
        calls: MutableList<RedeemCall> = mutableListOf(),
        respond: (RedeemCall) -> ApiResult<RedeemedPairing>,
    ): ConfigSaveResult = runBlocking {
        PairingRedeem.redeemAndSave(store, payload) { base, token, label ->
            val call = RedeemCall(base, token, label)
            calls.add(call)
            respond(call)
        }
    }

    @Test
    fun redeemSuccessStoresDeviceTokenInPlaceOfPairingToken() {
        val backing = Backing()
        val store = FakeConnectionStore(backing)
        val calls = mutableListOf<RedeemCall>()

        val result = redeem(store, pairing(), calls) { ApiResult.Ok(redeemed(label = "pairing-手机")) }

        assertTrue(result is ConfigSaveResult.Saved)
        val saved = result as ConfigSaveResult.Saved
        // The exchange used the Host HTTP base URL + pairing token + payload label.
        assertEquals(listOf(RedeemCall(httpBase, pairingToken1, "pairing-手机")), calls)
        // Only the returned device token is persisted, with the normalized ws address.
        assertEquals(wsUrl, backing.address)
        assertEquals(deviceToken, backing.token)
        assertNotEquals(pairingToken1, backing.token)
        assertEquals(listOf(wsUrl to deviceToken), store.saves)
        assertTrue(saved.tokenChanged)
        assertTrue(saved.addressChanged)
        assertTrue(saved.state.paired)
        assertTrue(saved.state.hasToken)
        assertTrue(saved.state.storageAvailable)
        assertEquals("100.64.1.2:17862", saved.state.hostLabel)
        // No token leaks into any observable state/result text.
        assertFalse(saved.state.toString().contains(deviceToken))
        assertFalse(saved.state.toString().contains(pairingToken1))
        assertFalse(saved.toString().contains(deviceToken))
        assertFalse(saved.toString().contains(pairingToken1))
    }

    @Test
    fun redeemReplacesExistingSameLabelDeviceTokenAndDropsTheOldOne() {
        val backing = Backing().apply {
            address = wsUrl
            token = oldDeviceToken
        }
        val store = FakeConnectionStore(backing)

        val result = redeem(store, pairing(label = "我的手机")) { ApiResult.Ok(redeemed(label = "我的手机")) }

        assertTrue(result is ConfigSaveResult.Saved)
        assertEquals(wsUrl, backing.address)
        assertEquals(deviceToken, backing.token)
        assertNotEquals(oldDeviceToken, backing.token)
        assertEquals(listOf(wsUrl to deviceToken), store.saves)
        val saved = result as ConfigSaveResult.Saved
        assertTrue(saved.tokenChanged)
        assertFalse(saved.addressChanged)
        assertTrue(saved.state.paired)
    }

    @Test
    fun redeemOmitsBlankLabelAndRejectsMalformedSuccessTokens() {
        val backing = Backing()
        val store = FakeConnectionStore(backing)
        val calls = mutableListOf<RedeemCall>()

        // Blank label: the transport receives null so the Host keeps its default label.
        redeem(store, pairing(label = "   "), calls) { ApiResult.Ok(redeemed(label = "pairing-手机")) }
        assertEquals(null, calls.single().label)
        assertEquals(deviceToken, backing.token)

        // A "success" that echoes the pairing token or carries an unusable token is refused.
        for (bad in listOf(pairingToken1, "", "mlg_bad token", "mlg_" + "x".repeat(600))) {
            val freshBacking = Backing()
            val freshStore = FakeConnectionStore(freshBacking)
            val result = redeem(freshStore, pairing()) { ApiResult.Ok(redeemed(token = bad)) }
            assertTrue("token=$bad -> $result", result is ConfigSaveResult.Invalid)
            assertTrue((result as ConfigSaveResult.Invalid).message.contains("兑换结果无效"))
            assertEquals("", freshBacking.token)
            assertTrue(freshStore.saves.isEmpty())
            assertFalse(result.message.contains(pairingToken1))
            if (bad.isNotEmpty()) assertFalse(result.message.contains(bad))
        }
    }

    @Test
    fun redeem401And410ShowExpiredOrUsedAndNeverSaveThePairingToken() {
        for ((status, code) in listOf(401 to "invalid-token", 410 to "already-consumed")) {
            val backing = Backing()
            val store = FakeConnectionStore(backing)
            val result = redeem(store, pairing()) { ApiResult.HttpError(status, code, "host message") }

            assertTrue("HTTP $status -> $result", result is ConfigSaveResult.Invalid)
            val message = (result as ConfigSaveResult.Invalid).message
            assertEquals(PairingRedeem.MESSAGE_EXPIRED_OR_USED, message)
            assertEquals("配对令牌已过期或已使用，请重新扫码。", message)
            // Nothing was persisted: no address, no token, and never the old pairing token.
            assertEquals("", backing.address)
            assertEquals("", backing.token)
            assertTrue(store.saves.isEmpty())
            assertEquals(0, store.clearCalls)
        }
    }

    @Test
    fun failedRedeemKeepsAPreviouslyStoredDeviceTokenUsable() {
        for ((status, code) in listOf(401 to "invalid-token", 410 to "already-consumed", 400 to "bad-request")) {
            val backing = Backing().apply {
                address = wsUrl
                token = oldDeviceToken
            }
            val store = FakeConnectionStore(backing)
            val result = redeem(store, pairing(token = pairingToken1)) { ApiResult.HttpError(status, code, "host message") }
            assertTrue(result is ConfigSaveResult.Invalid)
            // The existing device token is neither replaced nor cleared by a failed rescan.
            assertEquals(wsUrl, backing.address)
            assertEquals(oldDeviceToken, backing.token)
            assertTrue("HTTP $status must not save anything", store.saves.isEmpty())
            assertEquals(0, store.clearCalls)
        }
    }

    @Test
    fun redeem400ShowsBadRequestAndDoesNotPersist() {
        val backing = Backing()
        val store = FakeConnectionStore(backing)
        val result = redeem(store, pairing(label = "x".repeat(200))) {
            ApiResult.HttpError(400, "bad-request", "label 过长")
        }
        assertTrue(result is ConfigSaveResult.Invalid)
        val message = (result as ConfigSaveResult.Invalid).message
        assertTrue(message, message.contains("配对请求无效（400 bad-request）"))
        assertTrue(message, message.contains("未兑换"))
        assertFalse(message, message.contains(pairingToken1))
        assertEquals("", backing.token)
        assertTrue(store.saves.isEmpty())
    }

    @Test
    fun redeemRateLimitedOrUnavailableIsReportedWithoutPersisting() {
        for ((status, code) in listOf(429 to "too-many-requests", 503 to "service-unavailable", 500 to "http-500")) {
            val backing = Backing()
            val store = FakeConnectionStore(backing)
            val result = redeem(store, pairing()) { ApiResult.HttpError(status, code, "host message") }
            assertTrue("HTTP $status -> $result", result is ConfigSaveResult.Invalid)
            val message = (result as ConfigSaveResult.Invalid).message
            assertTrue(message, message.contains("HTTP $status"))
            assertTrue(message, message.contains(code))
            assertEquals("", backing.token)
            assertTrue(store.saves.isEmpty())
        }
    }

    @Test
    fun redeemNetworkFailureAndExceptionNeverFallBackToThePairingToken() {
        val backing = Backing()
        val store = FakeConnectionStore(backing)
        val network = redeem(store, pairing()) { ApiResult.NetworkError("无法连接 Host：timeout") }
        assertTrue(network is ConfigSaveResult.Invalid)
        val networkMessage = (network as ConfigSaveResult.Invalid).message
        assertTrue(networkMessage, networkMessage.contains("无法连接 Host"))
        assertTrue(networkMessage, networkMessage.contains("未兑换"))
        assertFalse(networkMessage, networkMessage.contains(pairingToken1))
        assertEquals("", backing.token)
        assertTrue(store.saves.isEmpty())

        val thrown = redeem(store, pairing()) { throw IllegalStateException("boom") }
        assertTrue(thrown is ConfigSaveResult.Invalid)
        val thrownMessage = (thrown as ConfigSaveResult.Invalid).message
        assertTrue(thrownMessage, thrownMessage.contains("配对兑换失败：IllegalStateException"))
        assertEquals("", backing.token)
        assertTrue(store.saves.isEmpty())
    }

    @Test
    fun expiredScanThenFreshRescanSucceedsWithTheNewDeviceToken() {
        // A device token from an earlier pairing is already stored.
        val backing = Backing().apply {
            address = wsUrl
            token = oldDeviceToken
        }
        val store = FakeConnectionStore(backing)
        val calls = mutableListOf<RedeemCall>()
        val transport: (RedeemCall) -> ApiResult<RedeemedPairing> = { call ->
            when (call.pairingToken) {
                pairingToken1 -> ApiResult.HttpError(401, "invalid-token", "配对令牌已过期")
                pairingToken2 -> ApiResult.Ok(redeemed(token = deviceToken2, id = "dev-2", label = "新手机"))
                else -> ApiResult.HttpError(401, "invalid-token", "unexpected")
            }
        }

        // First scan: the QR sat too long / was already redeemed -> expired-or-used message, no write.
        val first = redeem(store, pairing(token = pairingToken1, label = "旧手机"), calls, transport)
        assertTrue(first is ConfigSaveResult.Invalid)
        assertEquals("配对令牌已过期或已使用，请重新扫码。", (first as ConfigSaveResult.Invalid).message)
        assertEquals(oldDeviceToken, backing.token)
        assertTrue(store.saves.isEmpty())

        // User rescans a freshly generated QR: redeem succeeds and replaces what is stored.
        val second = redeem(store, pairing(token = pairingToken2, label = "新手机"), calls, transport)
        assertTrue(second is ConfigSaveResult.Saved)
        assertEquals(listOf(pairingToken1, pairingToken2), calls.map { it.pairingToken })
        assertEquals(wsUrl, backing.address)
        assertEquals(deviceToken2, backing.token)
        assertNotEquals(oldDeviceToken, backing.token)
        assertNotEquals(pairingToken2, backing.token)
        assertEquals(listOf(wsUrl to deviceToken2), store.saves)
        assertTrue((second as ConfigSaveResult.Saved).state.paired)
        assertTrue(second.state.storageAvailable)
    }

    @Test
    fun encryptedWriteFailureAfterRedeemIsReportedAsMemoryOnly() {
        val backing = Backing().apply { failWrites = true }
        val store = FakeConnectionStore(backing)
        val result = redeem(store, pairing()) { ApiResult.Ok(redeemed()) }
        assertTrue(result is ConfigSaveResult.Saved)
        val saved = result as ConfigSaveResult.Saved
        // The exchanged device token stays usable in memory for this process but storage failed.
        assertEquals(deviceToken, backing.token)
        assertTrue(saved.state.paired)
        assertFalse(saved.state.storageAvailable)
    }

    @Test
    fun barePastedMlgTokenIsSavedDirectlyAsADeviceTokenWithoutRedeem() {
        val backing = Backing().apply {
            address = wsUrl
            token = oldDeviceToken
        }
        val store = FakeConnectionStore(backing)

        // Classification: a bare mlg_ token is TokenOnly (not a pairing JSON payload).
        val clipboard = PairingPayload.parseClipboard("  $deviceToken2  ")
        assertTrue(clipboard is ClipboardPairing.TokenOnly)
        assertEquals(deviceToken2, (clipboard as ClipboardPairing.TokenOnly).token)

        // The bare token path is the synchronous PairingConfig.saveTokenForStoredHost store
        // write: it saves the token as a device token directly, without any redeem transport.
        val saved = PairingConfig.saveTokenForStoredHost(store, clipboard.token) as ConfigSaveResult.Saved
        assertEquals(wsUrl, backing.address)
        assertEquals(deviceToken2, backing.token)
        assertEquals(listOf(wsUrl to deviceToken2), store.saves)
        assertTrue(saved.tokenChanged)
        assertFalse(saved.addressChanged)
        assertTrue(saved.state.paired)

        // In contrast, the same token inside a v1 pairing JSON is a pairing payload that must
        // be redeemed through the coordinator (classified as Payload, never saved directly).
        val payloadJson = """{"v":1,"host":"ws://100.64.1.2:17862","token":"$pairingToken1","label":"pairing-手机"}"""
        assertTrue(PairingPayload.parseClipboard(payloadJson) is ClipboardPairing.Payload)
        val viaPayload = redeem(store, pairing(token = pairingToken1)) { ApiResult.Ok(redeemed(token = deviceToken)) }
        assertTrue(viaPayload is ConfigSaveResult.Saved)
        assertEquals(deviceToken, backing.token)
    }
}
