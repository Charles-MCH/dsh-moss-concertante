package com.mossconcertante.data

import com.mossconcertante.net.ApiResult
import com.mossconcertante.net.RedeemedPairing
import com.mossconcertante.protocol.PairingResult
import com.mossconcertante.protocol.TokenRules

/**
 * Pairing redemption rules: a scanned / pasted **pairing payload** carries a short-lived,
 * one-time pairing token that is only accepted by `POST /pairing/redeem`. It is exchanged
 * immediately for the long-lived device token, and only the device token is persisted in
 * the Keystore-backed [ConnectionStore].
 *
 * Safety rules:
 *  - redeem FIRST, save second: the pairing token is never stored, not even as a fallback;
 *  - any failure (401 invalid-token, 410 already-consumed, 400 bad-request, network or a
 *    malformed 200) leaves the stored configuration untouched — an already working device
 *    token is not clobbered by a failed re-scan;
 *  - token plaintexts only travel in the Authorization header / request plumbing, never in
 *    URLs, messages, return values or logs. Errors are [ConfigSaveResult.Invalid] with a
 *    user-facing message only.
 */
object PairingRedeem {
    /** User-facing message for 401 invalid-token and 410 already-consumed (lead-agreed copy). */
    const val MESSAGE_EXPIRED_OR_USED = "配对令牌已过期或已使用，请重新扫码。"

    /**
     * Redeems [pairing] through [redeem] and, on success only, saves the Host address plus
     * the returned device token (replacing any previous token for the same label / at the
     * same address). [redeem] receives the Host HTTP base URL, the pairing token and the
     * optional non-blank label from the payload. Never throws for transport failures.
     */
    suspend fun redeemAndSave(
        store: ConnectionStore,
        pairing: PairingResult.Valid,
        redeem: suspend (httpBase: String, pairingToken: String, label: String?) -> ApiResult<RedeemedPairing>,
    ): ConfigSaveResult {
        val pairingToken = pairing.token
        val httpBase = pairing.endpoint.httpBase
        val label = pairing.label.takeIf { it.isNotBlank() }
        val result = try {
            redeem(httpBase, pairingToken, label)
        } catch (e: Exception) {
            return ConfigSaveResult.Invalid("配对兑换失败：${e.javaClass.simpleName}。请重试或重新扫码。")
        }
        return when (result) {
            is ApiResult.Ok -> {
                val deviceToken = result.value.token
                // A device token must be a new, valid bearer token. Saving the same pairing
                // token back would only persist an already-consumed credential.
                if (deviceToken == pairingToken || TokenRules.validate(deviceToken) != null) {
                    return ConfigSaveResult.Invalid("Host 返回的兑换结果无效，请重新扫码。")
                }
                PairingConfig.savePairing(store, pairing.copy(token = deviceToken))
            }
            is ApiResult.HttpError -> ConfigSaveResult.Invalid(redeemFailureMessage(result))
            is ApiResult.NetworkError -> ConfigSaveResult.Invalid(
                "无法连接 Host，配对令牌未兑换：${result.detail}。请检查网络后重新扫码。",
            )
        }
    }

    /** Maps a redeem HTTP failure to the user-facing copy; never includes any token. */
    fun redeemFailureMessage(error: ApiResult.HttpError): String = when (error.status) {
        401, 410 -> MESSAGE_EXPIRED_OR_USED
        400 -> "配对请求无效（400 ${error.code}），配对令牌未兑换；请在 Host 设置页重新生成配对二维码后再扫码。"
        0 -> "Host 返回的兑换结果无效，请重新扫码。"
        else -> "配对兑换失败（HTTP ${error.status} ${error.code}），请重试或重新扫码。"
    }
}
