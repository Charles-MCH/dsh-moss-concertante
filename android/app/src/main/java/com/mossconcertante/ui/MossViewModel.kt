package com.mossconcertante.ui

import android.app.Application
import android.content.Intent
import android.Manifest
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.mossconcertante.MossApplication
import com.mossconcertante.audio.MicUiSnapshot
import com.mossconcertante.call.CallUiState
import com.mossconcertante.data.ConfigSaveResult
import com.mossconcertante.data.PairingConfig
import com.mossconcertante.data.PairingRedeem
import com.mossconcertante.net.ApiResult
import com.mossconcertante.protocol.AddressResult
import com.mossconcertante.protocol.ApprovalOutcome
import com.mossconcertante.protocol.CredentialRules
import com.mossconcertante.protocol.Endpoint
import com.mossconcertante.protocol.HostAddress
import com.mossconcertante.protocol.InteractionPayloads
import com.mossconcertante.protocol.PairingResult
import com.mossconcertante.protocol.TokenRules
import com.mossconcertante.service.CallService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

data class SettingsUiState(
    val address: String = "",
    val hasToken: Boolean = false,
    val storageAvailable: Boolean = true,
) {
    /** Both a Host address and an access token are persisted: pairing is complete. */
    val paired: Boolean get() = address.isNotBlank() && hasToken

    /** Human-readable Host (e.g. `100.x.y.z:17862`) for the "已配对 <host>" label. */
    val hostLabel: String get() = PairingConfig.hostLabel(address)
}

sealed interface SettingsSaveResult {
    data class Ok(val endpoint: Endpoint, val storageAvailable: Boolean = true) : SettingsSaveResult
    data class Error(val message: String) : SettingsSaveResult
}

sealed interface CredentialResult {
    data class Success(val ref: String) : CredentialResult
    data class Error(val message: String) : CredentialResult
}

/**
 * UI-facing coordinator. Owns settings edits, HTTP calls for interactions/credentials and
 * service control intents. All secrets stay in [com.mossconcertante.data.SecureSettings] /
 * local request bodies; nothing here logs or exposes a token or credential value.
 */
class MossViewModel(application: Application) : AndroidViewModel(application) {
    private val app: MossApplication = application as MossApplication
    private val container = app.container
    private val settings = container.settings
    private val api = container.api
    private val runtime = container.runtime

    val state: StateFlow<CallUiState> = runtime.state

    /** Microphone picker state: persisted selection, selectable inputs, fallback notices. */
    val micState: StateFlow<MicUiSnapshot> = container.micRoutes.snapshot

    private val _settingsState = MutableStateFlow(settingsUiState())
    val settingsState: StateFlow<SettingsUiState> = _settingsState.asStateFlow()

    private fun settingsUiState(): SettingsUiState {
        val snapshot = PairingConfig.snapshot(settings)
        return SettingsUiState(snapshot.address, snapshot.hasToken, snapshot.storageAvailable)
    }

    /**
     * Validates and persists manually edited connection settings. An empty [tokenInput]
     * keeps the stored token (the UI never reads it back); [clearToken] removes it.
     * Saving is configuration-only and never connects or starts a call; the user starts the
     * call separately with [startCall]. Editing is refused while a call is active so a
     * running session never switches credentials underneath itself.
     */
    fun saveSettings(hostInput: String, tokenInput: String, clearToken: Boolean): SettingsSaveResult {
        if (runtime.state.value.running) {
            return SettingsSaveResult.Error("通话进行中，请先挂断（会结束整通共享通话，桌面端同步挂断）再修改连接设置")
        }
        return when (val result = PairingConfig.saveManual(settings, hostInput, tokenInput, clearToken)) {
            is ConfigSaveResult.Invalid -> SettingsSaveResult.Error(result.message)
            is ConfigSaveResult.Saved -> applySavedConfig(result)
        }
    }

    /**
     * Exchanges the short-lived pairing token of a scanned/pasted pairing payload via
     * `POST /pairing/redeem` for the Host's long-lived device token, and only on success
     * persists the normalized Host address + device token into the Keystore-backed store
     * (replacing any previous token, including a device token with the same label).
     *
     * The old pairing token is NEVER stored: on 401/410/400/network failure the result is
     * [SettingsSaveResult.Error] with the user-facing message and the stored configuration
     * stays untouched. Configuration-only: does NOT connect or start a call. Refused while
     * a call is active. Callers invoke this from a coroutine; the HTTP request runs on
     * [Dispatchers.IO].
     */
    suspend fun redeemAndSavePairing(pairing: PairingResult.Valid): SettingsSaveResult {
        if (runtime.state.value.running) {
            return SettingsSaveResult.Error("通话进行中，请先挂断（会结束整通共享通话，桌面端同步挂断）再重新配对")
        }
        val result = withContext(Dispatchers.IO) {
            PairingRedeem.redeemAndSave(settings, pairing) { httpBase, pairingToken, label ->
                api.redeemPairing(httpBase, pairingToken, label)
            }
        }
        return when (result) {
            is ConfigSaveResult.Invalid -> SettingsSaveResult.Error(result.message)
            is ConfigSaveResult.Saved -> applySavedConfig(result)
        }
    }

    /**
     * Persists an already-redeemed payload (normalized Host address + long-lived device
     * token) into the Keystore-backed store without any network call. Used for tokens that
     * are known device tokens already; scanned/pasted pairing payloads go through
     * [redeemAndSavePairing] instead.
     */
    fun savePairing(pairing: PairingResult.Valid): SettingsSaveResult {
        if (runtime.state.value.running) {
            return SettingsSaveResult.Error("通话进行中，请先挂断（会结束整通共享通话，桌面端同步挂断）再修改连接设置")
        }
        return when (val result = PairingConfig.savePairing(settings, pairing)) {
            is ConfigSaveResult.Invalid -> SettingsSaveResult.Error(result.message)
            is ConfigSaveResult.Saved -> applySavedConfig(result)
        }
    }

    /**
     * Persists a bare pasted access token against the already stored Host address.
     * A bare `mlg_…` token is treated as a long-lived DEVICE token and saved directly
     * (no redeem call): with QR payloads exchanged automatically, the only bare token a
     * user copies is a device token from the Host settings page. Configuration-only:
     * does NOT connect or start a call. Refused while a call is active.
     */
    fun savePastedToken(tokenInput: String): SettingsSaveResult {
        if (runtime.state.value.running) {
            return SettingsSaveResult.Error("通话进行中，请先挂断（会结束整通共享通话，桌面端同步挂断）再修改连接设置")
        }
        return when (val result = PairingConfig.saveTokenForStoredHost(settings, tokenInput)) {
            is ConfigSaveResult.Invalid -> SettingsSaveResult.Error(result.message)
            is ConfigSaveResult.Saved -> applySavedConfig(result)
        }
    }

    private fun applySavedConfig(result: ConfigSaveResult.Saved): SettingsSaveResult {
        val state = result.state
        _settingsState.value = SettingsUiState(state.address, state.hasToken, state.storageAvailable)
        if (!state.storageAvailable) {
            runtime.onServerWarning("加密存储写入失败：连接设置仅保留在本次运行内存中，重启应用后需重新输入。")
        }
        if (result.tokenChanged || result.addressChanged) {
            runtime.onSettingsUpdated()
        }
        return SettingsSaveResult.Ok(result.endpoint, state.storageAvailable)
    }

    fun clearSavedToken() {
        if (runtime.state.value.running) return
        val state = PairingConfig.clearToken(settings)
        _settingsState.value = SettingsUiState(state.address, state.hasToken, state.storageAvailable)
        runtime.onSettingsUpdated()
    }

    fun refreshFromStore() {
        _settingsState.value = settingsUiState()
        container.micRoutes.onPermissionsChanged()
    }

    /**
     * Persists and applies a microphone selection (`auto` or a MicDeviceOption.key).
     * Works before the call and live during a call (the route manager rebuilds AudioRecord
     * in place; uplink seq stays with MossWebSocket). Returns false only when the encrypted
     * store could not commit (the choice still applies to the running process).
     */
    fun selectMic(selectionKey: String): Boolean = container.micRoutes.select(selectionKey)

    /** Re-evaluates the BLUETOOTH_CONNECT gate after the runtime permission dialog. */
    fun onMicPermissionResult() = container.micRoutes.onPermissionsChanged()

    /**
     * Starts the microphone foreground service, which opens the WebSocket, sends
     * POST /control/call.start and only then starts local capture/playback.
     *
     * Caller must already hold RECORD_AUDIO (the UI requests RECORD_AUDIO and, on Android
     * 13+, POST_NOTIFICATIONS before calling this). The stored pairing is validated first
     * so an incomplete configuration never opens a "microphone only" session.
     */
    fun startCall() {
        if (runtime.state.value.running) return
        val snapshot = PairingConfig.snapshot(settings)
        if (!snapshot.paired) {
            runtime.onTerminalError("连接设置不完整：请先扫码配对，或填写并保存 Host 地址与访问令牌。")
            return
        }
        when (val parsed = HostAddress.parse(snapshot.address)) {
            is AddressResult.Invalid -> {
                runtime.onTerminalError("Host 地址无效：${parsed.message}")
                return
            }
            is AddressResult.Valid -> Unit
        }
        TokenRules.validate(settings.token)?.let {
            runtime.onTerminalError("访问令牌无效：$it")
            return
        }
        if (ContextCompat.checkSelfPermission(app, Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            runtime.onTerminalError("未授予麦克风权限（RECORD_AUDIO），无法开始采集。")
            return
        }
        val intent = Intent(app, CallService::class.java).setAction(CallService.ACTION_START)
        try {
            ContextCompat.startForegroundService(app, intent)
        } catch (e: Exception) {
            runtime.onTerminalError("无法启动前台通话服务：${e.javaClass.simpleName}。请保持应用在前台后重试。")
        }
    }

    /**
     * Hang up the shared call from this phone: asks the foreground service to send a
     * best-effort `POST /control/call.stop {"stopHost":true}` so the Host ends the single
     * shared MOSS session (the desktop/PC side syncs to idle), and ALWAYS stops local
     * capture/playback/focus/WebSocket/service regardless of that request's result. If the
     * Host stop cannot be confirmed, the service stores a visible warning telling the user
     * the Host call may still be running and to hang up on the desktop.
     *
     * Only this explicit user action (and the notification "挂断" action) stops the Host
     * call; fatal errors or network loss never do.
     */
    fun hangup() {
        val stop = Intent(app, CallService::class.java).setAction(CallService.ACTION_STOP)
        try {
            app.startService(stop)
        } catch (_: Exception) {
            try {
                app.stopService(Intent(app, CallService::class.java))
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    fun setMuted(muted: Boolean) {
        if (!runtime.state.value.running) {
            runtime.setMuted(muted)
            return
        }
        runtime.setMuted(muted) // optimistic; authoritative state is only the local mic switch
        try {
            app.startService(
                Intent(app, CallService::class.java)
                    .setAction(CallService.ACTION_SET_MUTE)
                    .putExtra(CallService.EXTRA_MUTED, muted),
            )
        } catch (e: Exception) {
            runtime.setMuted(!muted)
            runtime.onServerWarning("无法切换静音：${e.javaClass.simpleName}")
        }
    }

    fun interrupt() {
        if (!runtime.state.value.running) return
        try {
            app.startService(Intent(app, CallService::class.java).setAction(CallService.ACTION_INTERRUPT))
        } catch (e: Exception) {
            runtime.onServerWarning("无法发送打断请求：${e.javaClass.simpleName}")
        }
    }

    /**
     * User-initiated (or app-foreground, via MainActivity.onResume) resume after a
     * permanent audio-focus loss or a failed focus request: re-requests audio focus with
     * a fresh bounded retry budget. Playback resumes only when AudioManager grants it.
     */
    fun resumePlayback() {
        if (!runtime.state.value.running) return
        try {
            app.startService(Intent(app, CallService::class.java).setAction(CallService.ACTION_RESUME_PLAYBACK))
        } catch (e: Exception) {
            runtime.onServerWarning("无法恢复播放：${e.javaClass.simpleName}")
        }
    }

    fun dismissAudioFocusNotice() = runtime.dismissAudioFocusNotice()

    fun dismissWarning() = runtime.clearWarning()

    // ---- Interactions ----------------------------------------------------------------

    /**
     * Explicit approval decision. [remember] is only offered for Host intent approvals
     * with `intent.remember`; it adds `remember:true` to the canonical approval payload
     * (never question answer text).
     */
    fun submitApproval(requestId: String, outcome: ApprovalOutcome, remember: Boolean = false) {
        submitAnswer(requestId, InteractionPayloads.buildApprovalAnswer(outcome, remember))
    }

    fun submitQuestion(requestId: String, answer: JSONObject) {
        submitAnswer(requestId, answer)
    }

    private fun submitAnswer(requestId: String, answer: JSONObject) {
        val token = settings.token
        val base = currentEndpoint()?.httpBase
        if (base == null || token.isEmpty()) {
            runtime.setInteractionError(requestId, "连接设置不完整，无法提交应答")
            return
        }
        if (runtime.state.value.interactions.none { it.request.requestId == requestId && !it.submitting }) return
        runtime.markInteractionSubmitting(requestId, true)
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    api.answerInteraction(base, token, requestId, answer)
                } catch (e: Exception) {
                    ApiResult.NetworkError("请求失败：${e.javaClass.simpleName}")
                }
            }
            when (result) {
                is ApiResult.Ok -> {
                    // 200: Host accepted while pending. Close immediately; the broadcast will
                    // also arrive (and is harmless if it wins the race).
                    runtime.onInteractionResolved(requestId)
                }
                is ApiResult.HttpError -> handleAnswerHttpError(requestId, result)
                is ApiResult.NetworkError -> {
                    runtime.markInteractionSubmitting(requestId, false)
                    runtime.setInteractionError(requestId, "网络错误：${result.detail}")
                }
            }
        }
    }

    private fun handleAnswerHttpError(requestId: String, error: ApiResult.HttpError) {
        if (error.status == 409) {
            // Late/duplicate answer or schema rejection: never retry. Close the card, refresh.
            runtime.onInteractionResolved(requestId)
            runtime.onServerWarning("该交互已被处理或答案未被 Host 接受（409，${error.code}），已关闭对应卡片并刷新待处理列表。")
            refreshInteractions()
            return
        }
        runtime.markInteractionSubmitting(requestId, false)
        if (error.status == 401 || error.status == 403) {
            runtime.setInteractionError(requestId, error.message)
            handleHttpAuthFailure(error)
        } else {
            runtime.setInteractionError(requestId, "提交失败（${error.status} ${error.code}）：${error.message}")
        }
    }

    /** GET /interactions; merges results without resurrecting locally resolved cards. */
    fun refreshInteractions() {
        val token = settings.token
        val base = currentEndpoint()?.httpBase
        if (base == null || token.isEmpty()) return
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    api.getInteractions(base, token)
                } catch (e: Exception) {
                    ApiResult.NetworkError("请求失败：${e.javaClass.simpleName}")
                }
            }
            when (result) {
                is ApiResult.Ok -> runtime.mergeInteractionsSnapshot(result.value)
                is ApiResult.HttpError -> if (result.status == 401 || result.status == 403) {
                    handleHttpAuthFailure(result)
                } else {
                    runtime.onServerWarning("刷新待处理交互失败（${result.status}）：${result.message}")
                }
                is ApiResult.NetworkError -> runtime.onServerWarning("刷新待处理交互失败：${result.detail}")
            }
        }
    }

    // ---- Credentials -----------------------------------------------------------------

    /**
     * POST /credentials with the raw value held only in this call's stack/request body.
     * Callers must clear their input field afterwards regardless of the result. The value
     * never enters the returned result or any StateFlow.
     */
    suspend fun submitCredential(ref: String, value: String, allowBackendModelRead: Boolean): CredentialResult {
        CredentialRules.validateRef(ref)?.let { return CredentialResult.Error(it) }
        CredentialRules.validateValue(value)?.let { return CredentialResult.Error(it) }
        val token = settings.token
        val base = currentEndpoint()?.httpBase
        if (base == null) return CredentialResult.Error("请先填写并保存 Host 地址")
        if (token.isEmpty()) return CredentialResult.Error("请先填写并保存访问令牌")
        val allow: Boolean? = if (allowBackendModelRead) true else null
        val result = withContext(Dispatchers.IO) {
            try {
                api.setCredential(base, token, ref, value, allow)
            } catch (e: Exception) {
                ApiResult.NetworkError("请求失败：${e.javaClass.simpleName}")
            }
        }
        return when (result) {
            is ApiResult.Ok -> CredentialResult.Success(ref)
            is ApiResult.NetworkError -> CredentialResult.Error("网络错误：${result.detail}（凭据未确认保存，请重试）")
            is ApiResult.HttpError -> {
                if (result.status == 401 || result.status == 403) handleHttpAuthFailure(result)
                val suffix = if (allow == true) " 注意：本次请求带有 allowBackendModelRead=true。" else ""
                CredentialResult.Error("保存失败（${result.status} ${result.code}）：${result.message}$suffix")
            }
        }
    }

    /**
     * Saves the credential requested by a reminder card through the same POST /credentials
     * path as [submitCredential] (value only in the request body; never stored in state,
     * logged or echoed). On success the card is removed immediately and remembered as
     * settled for this call session (the gateway's `credentialRequestResolved` broadcast is
     * harmless if it arrives later). `allowBackendModelRead` is deliberately omitted from
     * the request body, matching the desktop reminder card: the Host keeps its default /
     * existing backend-read switch. Enabling backend read is only available via the explicit
     * high-risk opt-in in the top-bar credential dialog.
     */
    suspend fun submitCredentialForReminder(requestId: String, ref: String, value: String): CredentialResult {
        val notice = runtime.state.value.pendingCredentialRequests.firstOrNull { it.requestId == requestId }
            ?: return CredentialResult.Error("该凭据提醒已失效或已处理，请按最新提醒重试")
        if (notice.ref != ref) return CredentialResult.Error("凭据提醒内容已更新，请按最新提醒重试")
        val result = submitCredential(ref, value, allowBackendModelRead = false)
        if (result is CredentialResult.Success) runtime.onCredentialReminderSaved(requestId)
        return result
    }

    /**
     * Local-only "ignore" for a reminder card. Gateway v1 exposes no HTTP dismiss endpoint
     * (`credentials.dismissRequest` is a desktop RPC only), so the Host reminder is left
     * untouched; the card stays hidden for the rest of this call session.
     */
    fun dismissCredentialReminder(requestId: String) = runtime.dismissCredentialReminder(requestId)

    // ---- Helpers ---------------------------------------------------------------------

    private fun currentEndpoint(): Endpoint? = when (val parsed = HostAddress.parse(settings.address)) {
        is AddressResult.Valid -> parsed.endpoint
        is AddressResult.Invalid -> null
    }

    private fun handleHttpAuthFailure(error: ApiResult.HttpError) {
        when (error.status) {
            401 -> {
                runtime.onTerminalError(
                    "设备令牌无效或已被吊销（401）。请在 Host 设置页重新生成配对二维码，再回到这里点击“扫码配对”重新配对。",
                    tokenInvalid = true,
                )
                stopServiceQuietly()
            }
            403 -> {
                runtime.onTerminalError(
                    "Host 拒绝了此设备的源地址（403 forbidden-source）。请检查 Tailscale 连通性、源地址白名单与 Host 地址。",
                    forbidden = true,
                )
                stopServiceQuietly()
            }
        }
    }

    private fun stopServiceQuietly() {
        try {
            app.stopService(Intent(app, CallService::class.java))
        } catch (_: Exception) {
            // ignore
        }
    }
}
