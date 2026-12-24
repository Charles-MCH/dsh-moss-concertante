@file:OptIn(ExperimentalMaterial3Api::class)

package com.mossconcertante.ui

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings as AndroidSettings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.mossconcertante.R
import com.mossconcertante.call.CallUiState
import com.mossconcertante.call.TranscriptUi
import com.mossconcertante.call.TransportPhase
import com.mossconcertante.call.UplinkUiRole
import com.mossconcertante.call.buildDiagnosticsExportText
import com.mossconcertante.call.mutedWhileOtherUplink
import com.mossconcertante.call.uplinkRole
import com.mossconcertante.audio.CallAudioPathPolicy
import com.mossconcertante.audio.HeadsetPlaybackUsageSetting
import com.mossconcertante.audio.MicDeviceCatalog
import com.mossconcertante.audio.MicSelectionCodec
import com.mossconcertante.net.UplinkTap
import com.mossconcertante.protocol.PairingResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.ceil

@Composable
fun MossApp(viewModel: MossViewModel = viewModel()) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val settings by viewModel.settingsState.collectAsStateWithLifecycle()
    var hostInput by rememberSaveable { mutableStateOf("") }
    // Secret: keep the token draft out of Android saved instance state (disk-backed Bundle),
    // so it is lost on rotation / process recreation instead of being persisted.
    var tokenInput by remember { mutableStateOf("") }
    var showSettings by rememberSaveable { mutableStateOf(false) }
    var showCredential by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(settings.address) {
        if (hostInput.isBlank() && settings.address.isNotBlank()) hostInput = settings.address
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("MOSS 协奏", style = MaterialTheme.typography.titleLarge)
                        Text(
                            "MOSS 协奏 · 原生远程语音",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                actions = {
                    if (state.running) {
                        TransportPill(state.phase)
                        Spacer(Modifier.width(2.dp))
                    }
                    IconButton(onClick = { showCredential = true }) {
                        Icon(Icons.Filled.Lock, contentDescription = "录入凭据")
                    }
                    IconButton(onClick = { showSettings = true }) {
                        Icon(Icons.Filled.Settings, contentDescription = "连接设置")
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.background,
                    titleContentColor = MaterialTheme.colorScheme.onBackground,
                    actionIconContentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                ),
            )
        },
    ) { innerPadding ->
        Box(
            Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .consumeWindowInsets(innerPadding),
        ) {
            if (state.running) {
                CallScreen(state = state, viewModel = viewModel)
            } else {
                SetupScreen(
                    state = state,
                    settings = settings,
                    hostInput = hostInput,
                    tokenInput = tokenInput,
                    onHostChange = { hostInput = it },
                    onTokenChange = { tokenInput = it },
                    viewModel = viewModel,
                )
            }
        }
    }

    if (showSettings) {
        SettingsDialog(
            state = state,
            settings = settings,
            viewModel = viewModel,
            onDismiss = { showSettings = false },
            onSaved = { savedAddress ->
                hostInput = savedAddress
                tokenInput = ""
            },
        )
    }
    if (showCredential) {
        CredentialDialog(viewModel = viewModel, onDismiss = { showCredential = false })
    }
}

@Composable
private fun TransportPill(phase: TransportPhase) {
    val cs = MaterialTheme.colorScheme
    val (label, bg, fg) = when (phase) {
        TransportPhase.CONNECTED -> Triple("已连接", cs.primaryContainer, cs.onPrimaryContainer)
        TransportPhase.CONNECTING -> Triple("连接中", cs.tertiaryContainer, cs.onTertiaryContainer)
        TransportPhase.RECONNECTING -> Triple("重连中", cs.errorContainer, cs.onErrorContainer)
        TransportPhase.IDLE -> Triple("未连接", cs.surfaceVariant, cs.onSurfaceVariant)
    }
    Surface(shape = RoundedCornerShape(50), color = bg, contentColor = fg) {
        Text(
            label,
            Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
            style = MaterialTheme.typography.labelMedium,
        )
    }
}

// ======================================================================================
// Setup / connection settings screen (shown whenever no call is running)
// ======================================================================================

@Composable
private fun SetupScreen(
    state: CallUiState,
    settings: SettingsUiState,
    hostInput: String,
    tokenInput: String,
    onHostChange: (String) -> Unit,
    onTokenChange: (String) -> Unit,
    viewModel: MossViewModel,
) {
    val context = LocalContext.current
    val mic by viewModel.micState.collectAsStateWithLifecycle()
    var formError by rememberSaveable { mutableStateOf<String?>(null) }
    var permissionMessage by rememberSaveable { mutableStateOf<String?>(null) }
    var pairingNotice by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    var pairingBusy by remember { mutableStateOf(false) }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { result ->
        val micGranted = result[Manifest.permission.RECORD_AUDIO] == true ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val notificationGranted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            result[Manifest.permission.POST_NOTIFICATIONS] == true ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        if (micGranted && notificationGranted) {
            permissionMessage = null
            viewModel.startCall()
        } else {
            permissionMessage = buildString {
                if (!micGranted) append("未授予麦克风权限（RECORD_AUDIO），无法采集语音。")
                if (!notificationGranted) {
                    if (isNotEmpty()) append(' ')
                    append("未授予通知权限（POST_NOTIFICATIONS），无法显示常驻通话通知。")
                }
                append(" 请在系统设置中允许后重试。")
            }
        }
    }

    fun connect() {
        formError = null
        permissionMessage = null
        pairingNotice = null
        // Pairing is already persisted (scan/paste) and the visible form is unchanged:
        // "开始通话" goes straight to the microphone foreground service. Manual edits or a
        // first-time manual entry are validated and saved first (configuration only).
        val storedIsCurrent = settings.paired &&
            hostInput.trim() == settings.address &&
            tokenInput.isBlank()
        if (!storedIsCurrent) {
            when (val saved = viewModel.saveSettings(hostInput, tokenInput, clearToken = false)) {
                is SettingsSaveResult.Error -> {
                    formError = saved.message
                    return
                }
                is SettingsSaveResult.Ok -> {
                    onHostChange(saved.endpoint.wsUrl)
                    onTokenChange("") // clear the password field from memory right after persisting
                }
            }
        }
        val required = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) add(Manifest.permission.POST_NOTIFICATIONS)
        }
        val missing = required.filter {
            ContextCompat.checkSelfPermission(context, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) viewModel.startCall() else permissionLauncher.launch(missing.toTypedArray())
    }

    // Scan / pasted full pairing payload: the payload carries a short-lived ONE-TIME pairing
    // token. Redeem it immediately at POST /pairing/redeem and only after the Host returns
    // the long-lived device token persist address + device token into the Keystore-backed
    // store (replacing the pairing token). NEVER connects automatically, and NEVER saves the
    // old pairing token when redemption fails (401 expired / 410 already consumed / network).
    // "开始通话" stays a separate tap and uses the stored device token.
    val applyPaired: (PairingResult.Valid) -> Unit = { paired ->
        if (!pairingBusy) {
            formError = null
            permissionMessage = null
            pairingNotice = "正在向 Host 兑换设备令牌…"
            pairingBusy = true
            val labelSuffix = if (paired.label.isNotEmpty()) "（${paired.label}）" else ""
            scope.launch {
                try {
                    when (val saved = viewModel.redeemAndSavePairing(paired)) {
                        is SettingsSaveResult.Error -> {
                            // 401/410 → saved.message is "配对令牌已过期或已使用，请重新扫码。";
                            // the old pairing token is never persisted as a fallback.
                            pairingNotice = null
                            formError = saved.message
                        }
                        is SettingsSaveResult.Ok -> {
                            onHostChange(saved.endpoint.wsUrl)
                            onTokenChange("") // the device token lives only in the Keystore-backed store, never echoed
                            pairingNotice = if (saved.storageAvailable) {
                                "已配对并兑换设备令牌$labelSuffix：Host 地址（${saved.endpoint.displayAddress}）与长期设备令牌已加密保存，不会自动连接。需要通话时点击下方“开始通话”。"
                            } else {
                                "已配对并兑换设备令牌$labelSuffix，但 Android Keystore 加密写入失败：设备令牌仅保留在本次运行内存中，重启应用后需重新扫码配对。"
                            }
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    pairingNotice = null
                    formError = "配对兑换失败：${e.javaClass.simpleName}。请重试或重新扫码。"
                } finally {
                    pairingBusy = false
                }
            }
        }
    }
    val applyPairingMessage: (String) -> Unit = { text ->
        pairingNotice = null
        formError = text
    }
    // Clipboard paste of a bare `mlg_…` token: treated as a long-lived DEVICE token and
    // saved directly (no redeem) against the Host address visible in the form (or the
    // already stored address when the field is blank). A full pairing JSON pasted via the
    // clipboard goes through [applyPaired] and is redeemed above. Configuration only —
    // never connects; the user starts the call with the separate "开始通话" button.
    val applyPastedToken: (String) -> Unit = { token ->
        if (!pairingBusy) {
            formError = null
            permissionMessage = null
            pairingNotice = null
            val visibleHost = hostInput.trim()
            val saved = if (visibleHost.isEmpty() || visibleHost == settings.address) {
                viewModel.savePastedToken(token)
            } else {
                // The user typed an address that is not saved yet: persist address + token together.
                viewModel.saveSettings(visibleHost, token, clearToken = false)
            }
            when (saved) {
                is SettingsSaveResult.Error -> formError = saved.message
                is SettingsSaveResult.Ok -> {
                    onHostChange(saved.endpoint.wsUrl)
                    onTokenChange("")
                    pairingNotice = if (saved.storageAvailable) {
                        "已将令牌作为设备令牌与 Host 地址（${saved.endpoint.displayAddress}）加密保存，不会自动连接。需要通话时点击下方“开始通话”。"
                    } else {
                        "令牌已作为设备令牌保存，但 Android Keystore 加密写入失败：仅保留在本次运行内存中，重启应用后需重新输入。"
                    }
                }
            }
        }
    }
    val pairingScanner = rememberPairingScanner(onPaired = applyPaired, onMessage = applyPairingMessage)

    val cs = MaterialTheme.colorScheme
    val lastError = state.lastError
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .imePadding()
            .padding(horizontal = 16.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("原生 Android 远程通话", style = MaterialTheme.typography.headlineSmall)
        Text(
            "通过 Tailscale WireGuard 私网直连 MOSS 协奏 Host 网关：实时语音上行、按采样率播放回复、待答交互与凭据录入。",
            style = MaterialTheme.typography.bodyMedium,
            color = cs.onSurfaceVariant,
        )

        if (lastError != null) {
            Banner(
                container = cs.errorContainer,
                content = cs.onErrorContainer,
                icon = Icons.Filled.Warning,
                title = when {
                    state.tokenInvalid -> "认证失败：令牌无效或已吊销"
                    state.forbidden -> "源地址被 Host 拒绝"
                    else -> "连接已结束"
                },
                body = lastError,
            )
        }
        // Post-call notices that must stay visible after the call screen closes:
        // e.g. "Host call may still be running" when hang-up could not reach the Host,
        // or "call ended on another device" when the desktop hung up.
        val warning = state.warning
        if (warning != null) {
            Banner(
                container = cs.tertiaryContainer,
                content = cs.onTertiaryContainer,
                icon = Icons.Filled.Info,
                title = "提示",
                body = warning,
                actionLabel = "忽略",
                onAction = viewModel::dismissWarning,
            )
        }
        if (!settings.storageAvailable) {
            Banner(
                container = cs.tertiaryContainer,
                content = cs.onTertiaryContainer,
                icon = Icons.Filled.Warning,
                title = "Android Keystore 加密存储不可用",
                body = "令牌仅保存在本次运行的内存中，不会写入明文磁盘；重启应用后需要重新输入令牌。",
            )
        }
        val pmsg = permissionMessage
        if (pmsg != null) {
            Banner(
                container = cs.errorContainer,
                content = cs.onErrorContainer,
                icon = Icons.Filled.Warning,
                title = "缺少必要权限，未开始采集",
                body = pmsg,
                actionLabel = "打开应用设置",
                onAction = { openAppSettings(context) },
            )
        }

        OutlinedCard(
            colors = CardDefaults.outlinedCardColors(containerColor = cs.surfaceContainer),
            border = androidx.compose.foundation.BorderStroke(1.dp, cs.outlineVariant),
        ) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("连接设置", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
                    Text(
                        if (settings.hasToken) "令牌：已保存（加密）" else "令牌：未保存",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (settings.hasToken) cs.primary else cs.onSurfaceVariant,
                    )
                }
                if (settings.paired) {
                    Text(
                        "已配对 ${settings.hostLabel}",
                        style = MaterialTheme.typography.titleSmall,
                        color = cs.primary,
                    )
                } else {
                    Text(
                        if (settings.hasToken) "已保存 Host 地址与令牌，可点击“开始通话”" else "未配对：扫码、粘贴或手动填写 Host 地址与访问令牌",
                        style = MaterialTheme.typography.bodySmall,
                        color = cs.onSurfaceVariant,
                    )
                }
                OutlinedTextField(
                    value = hostInput,
                    onValueChange = {
                        onHostChange(it)
                        formError = null
                    },
                    label = { Text("Host 地址") },
                    placeholder = { Text("ws://100.x.y.z:17862") },
                    supportingText = {
                        Text("支持 100.x:17862、ws://、wss://、http(s)://。默认端口 17862；明文只允许 Tailscale 私网或本机回环。")
                    },
                    singleLine = true,
                    isError = formError != null,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = tokenInput,
                    onValueChange = {
                        onTokenChange(it)
                        formError = null
                    },
                    label = { Text("访问令牌") },
                    placeholder = {
                        Text(if (settings.hasToken) "已保存（不回显，留空保持不变）" else "mlg_…（Host 设置页生成）")
                    },
                    supportingText = {
                        Text("“扫码配对”解析成功后立即把配对令牌兑换为长期设备令牌（配对码 15 分钟内有效且仅可兑换一次）并加密保存；“粘贴访问令牌”粘贴完整配对内容时同样自动兑换，若只是 mlg_ 开头的令牌则按设备令牌直接保存、无需兑换。配对只保存连接配置，不会自动连接；令牌以密码方式存入 Android Keystore 加密存储（EncryptedSharedPreferences），保存后不再回显，也不写入日志。")
                    },
                    singleLine = true,
                    isError = formError != null,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    FilledTonalButton(
                        onClick = { pairingScanner.launch() },
                        enabled = !pairingBusy,
                        modifier = Modifier.weight(1f),
                    ) { Text("扫码配对") }
                    OutlinedButton(
                        onClick = {
                            readClipboardPairing(
                                context,
                                onPaired = applyPaired,
                                onToken = applyPastedToken,
                                onMessage = applyPairingMessage,
                            )
                        },
                        enabled = !pairingBusy,
                        modifier = Modifier.weight(1f),
                    ) { Text(stringResource(R.string.pairing_paste_token)) }
                }
                val fe = formError
                if (fe != null) {
                    Text(fe, color = cs.error, style = MaterialTheme.typography.bodySmall)
                }
                val pn = pairingNotice
                if (pn != null) {
                    Text(pn, color = cs.primary, style = MaterialTheme.typography.bodySmall)
                }
                Button(
                    onClick = { connect() },
                    enabled = !pairingBusy,
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                ) {
                    Text(
                        if (lastError != null || state.tokenInvalid) "重新开始通话" else "开始通话",
                        style = MaterialTheme.typography.titleMedium,
                    )
                }
                // Microphone device selection (persisted in SecureSettings). It is also
                // reachable during a call from the settings dialog (gear icon).
                MicSelector(
                    state = state,
                    mic = mic,
                    onSelect = { key -> viewModel.selectMic(key) },
                    onPermissionResult = { viewModel.onMicPermissionResult() },
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        "扫码或粘贴配对内容只完成兑换与本地保存，点击“开始通话”后才用已保存的设备令牌连接 Host 并请求建立/加入 MOSS 通话。若桌面端吊销了该设备令牌，重连会提示认证失败，请重新扫码配对。首次会请求麦克风权限；Android 13+ 同时请求通知权限，拒绝则不会开始采集。",
                        style = MaterialTheme.typography.bodySmall,
                        color = cs.onSurfaceVariant,
                        modifier = Modifier.weight(1f),
                    )
                    if (settings.hasToken) {
                        TextButton(onClick = {
                            viewModel.clearSavedToken()
                            formError = null
                            permissionMessage = null
                        }) { Text("清除已保存令牌") }
                    }
                }
            }
        }

        if (lastError == null) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                StatusDot(Color(0xFF66756C))
                Spacer(Modifier.width(8.dp))
                Text("当前状态：未连接", style = MaterialTheme.typography.bodyMedium, color = cs.onSurfaceVariant)
            }
        }

        OemHintCard()
        SecurityNoteCard()
        Spacer(Modifier.height(10.dp))
    }
}

@Composable
private fun OemHintCard() {
    val context = LocalContext.current
    val cs = MaterialTheme.colorScheme
    OutlinedCard(
        colors = CardDefaults.outlinedCardColors(containerColor = cs.surfaceContainer),
        border = androidx.compose.foundation.BorderStroke(1.dp, cs.outlineVariant),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Filled.Info, contentDescription = null, tint = cs.secondary)
                Spacer(Modifier.width(8.dp))
                Text("息屏 / 后台持续通话（OEM 省电提示）", style = MaterialTheme.typography.titleSmall)
            }
            Text(
                "• 开始通话后由 microphone|mediaPlayback 类型前台服务承载采集、播放与 WebSocket，并显示常驻通知（状态 / 静音 / 打断 / 挂断）。\n" +
                    "• 服务只在你点击“连接并开始通话”后启动；Android 14+ 需要 FOREGROUND_SERVICE_MICROPHONE 与 FOREGROUND_SERVICE_MEDIA_PLAYBACK，Android 11–13 走普通前台服务 + 麦克风运行时权限。\n" +
                    "• 部分厂商会额外清理后台：请在系统设置中允许本应用自启动 / 后台运行、将电池优化设为“不限制”，并在最近任务中锁定本应用。\n" +
                    "• 通话期间持有 PARTIAL_WAKE_LOCK 与音频焦点，挂断即释放；若仍被系统清理，请重新打开应用并连接。\n" +
                    "• 播放会先申请音频焦点再创建 AudioTrack：延迟授予时暂停并保留待播队列、焦点到达自动续播；被拒绝时每秒自动重试（最多 10 次），回到应用前台或点“恢复播放”会立即重试。请同时确认对应音量不为 0：外放 / 听筒为通话音量，蓝牙 / 有线 / USB 耳机默认为媒体音量（完整诊断内可开启“耳机播放流类型”对照开关改为通话音量）。",
                style = MaterialTheme.typography.bodySmall,
                color = cs.onSurfaceVariant,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = { openBatterySettings(context) }) { Text("电池优化设置") }
                TextButton(onClick = { openAppSettings(context) }) { Text("应用详情") }
            }
        }
    }
}

@Composable
private fun SecurityNoteCard() {
    val cs = MaterialTheme.colorScheme
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = cs.surfaceContainer,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("安全边界", style = MaterialTheme.typography.titleSmall)
            Text(
                "• 令牌只保存于 Android Keystore 加密存储（不回显、不入日志、不入 URL / 通知），只随 Authorization: Bearer 头发送。\n" +
                    "• 凭据值只写不读：仅进入 POST /credentials 请求体，不回显、不记录，保存后立即从输入框清除。\n" +
                    "• ws:// / http:// 明文只用于 Tailscale WireGuard 加密隧道内（100.64.0.0/10、fd7a:115c:a1e0::/48、*.ts.net）或本机回环；其它主机必须 wss:// / https://。\n" +
                    "• 语音回执只表示播放生命周期，绝不代替你的审批或回答；字幕与凭据不持久化。",
                style = MaterialTheme.typography.bodySmall,
                color = cs.onSurfaceVariant,
            )
        }
    }
}

// ======================================================================================
// Active call screen
// ======================================================================================

@Composable
private fun CallScreen(state: CallUiState, viewModel: MossViewModel) {
    val listState = rememberLazyListState()
    val interactionIds = state.interactions.map { it.request.requestId }
    val reminderIds = state.pendingCredentialRequests.map { it.requestId }
    var previousInteractionIds by remember { mutableStateOf(emptyList<String>()) }
    var previousReminderIds by remember { mutableStateOf(emptyList<String>()) }

    LaunchedEffect(interactionIds, reminderIds) {
        val newInteractions = interactionIds.filter { it !in previousInteractionIds }
        val newReminders = reminderIds.filter { it !in previousReminderIds }
        previousInteractionIds = interactionIds
        previousReminderIds = reminderIds
        if (newInteractions.isNotEmpty() || newReminders.isNotEmpty()) listState.animateScrollToItem(0)
    }
    // Follow the newest caption. The target comes from the same pure plan that builds the rows
    // below: banners / reminder cards / interaction cards are rows of this list too, so the old
    // `animateScrollToItem(transcripts.size)` index was off by the number of rows before them.
    LaunchedEffect(state.transcripts.size) {
        val lastIndex = callListAutoScrollIndex(state)
        if (lastIndex != null) listState.animateScrollToItem(lastIndex)
    }

    Column(Modifier.fillMaxSize().imePadding()) {
        // One scrollable list for the WHOLE call screen (status, banners, pending cards and the
        // live captions). The caption area used to be the only weighted child under a fixed
        // non-scrollable header: the always-expanded multi-line audio diagnostics plus a banner
        // could leave it zero height, so no subtitle was visible. As a single LazyColumn there is
        // no sibling that can take the caption viewport away, and even on an extremely short
        // window the list keeps a floor height (120dp) instead of collapsing to nothing.
        LazyColumn(
            state = listState,
            modifier = Modifier.weight(1f).fillMaxWidth().heightIn(min = 120.dp),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            items(callListPlan(state), key = { it.key }) { row ->
                when (row) {
                    CallListRow.StatusHeader -> StatusHeader(state)
                    CallListRow.FocusBanner -> {
                        val focusNotice = state.audioFocusNotice ?: return@items
                        val lost = state.audioFocusLost
                        Banner(
                            container = if (lost) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.tertiaryContainer,
                            content = if (lost) MaterialTheme.colorScheme.onErrorContainer else MaterialTheme.colorScheme.onTertiaryContainer,
                            icon = Icons.Filled.Warning,
                            title = when {
                                state.focusRequestResult == com.mossconcertante.audio.AudioFocusRequestOutcome.DELAYED ->
                                    "音频焦点延迟授予，播放已暂停"
                                lost -> "音频焦点不可用，播放已暂停"
                                else -> "播放已暂时暂停"
                            },
                            body = focusNotice,
                            actionLabel = if (lost) "恢复播放" else "忽略",
                            onAction = if (lost) viewModel::resumePlayback else viewModel::dismissAudioFocusNotice,
                        )
                    }
                    CallListRow.WarningBanner -> {
                        val warning = state.warning ?: return@items
                        Banner(
                            container = MaterialTheme.colorScheme.tertiaryContainer,
                            content = MaterialTheme.colorScheme.onTertiaryContainer,
                            icon = Icons.Filled.Info,
                            title = "提示",
                            body = warning,
                            actionLabel = "忽略",
                            onAction = viewModel::dismissWarning,
                        )
                    }
                    CallListRow.ErrorBanner -> {
                        val lastError = state.lastError ?: return@items
                        Banner(
                            container = MaterialTheme.colorScheme.errorContainer,
                            content = MaterialTheme.colorScheme.onErrorContainer,
                            icon = Icons.Filled.Warning,
                            title = "通话即将结束",
                            body = lastError,
                        )
                    }
                    CallListRow.CredentialHeader -> {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text("凭据录入提醒", style = MaterialTheme.typography.titleMedium)
                            Spacer(Modifier.weight(1f))
                            Text(
                                "${state.pendingCredentialRequests.size} 条待处理",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.tertiary,
                            )
                        }
                    }
                    is CallListRow.Credential -> {
                        val notice = row.notice
                        CredentialReminderCard(
                            notice = notice,
                            onSave = { ref, value -> viewModel.submitCredentialForReminder(notice.requestId, ref, value) },
                            onIgnore = { viewModel.dismissCredentialReminder(notice.requestId) },
                        )
                    }
                    is CallListRow.Interaction -> {
                        val item = row.item
                        InteractionCard(
                            ui = item,
                            onSubmitApproval = { outcome, remember ->
                                viewModel.submitApproval(item.request.requestId, outcome, remember)
                            },
                            onSubmitQuestion = { answer -> viewModel.submitQuestion(item.request.requestId, answer) },
                        )
                    }
                    CallListRow.TranscriptHeader -> TranscriptHeader(state)
                    CallListRow.TranscriptEmpty -> Text(
                        "暂无字幕。通话开始后，最终转写会实时显示在这里（仅内存，不重放、不持久化）。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(vertical = 6.dp),
                    )
                    is CallListRow.Transcript -> TranscriptBubble(row.entry)
                }
            }
        }

        ControlBar(
            state = state,
            onMute = { viewModel.setMuted(!state.muted) },
            onInterrupt = viewModel::interrupt,
            onHangup = viewModel::hangup,
        )
    }
}

@Composable
private fun StatusHeader(state: CallUiState) {
    val cs = MaterialTheme.colorScheme
    // Diagnostics are COLLAPSED by default. They used to be three always-visible multi-line
    // paragraphs inside the fixed (non-scrollable) top block: on a small phone, a large font
    // scale or with a banner visible they consumed the entire remaining height, squeezing the
    // weighted caption list to zero. `rememberSaveable(false)` keeps them out of the layout
    // until the user taps the toggle; the expanded preview is capped at two lines per paragraph
    // and the full text is available in a scrollable dialog.
    var showDiag by rememberSaveable { mutableStateOf(false) }
    var showFullDiag by rememberSaveable { mutableStateOf(false) }
    var showHelp by rememberSaveable { mutableStateOf(false) }
    val (phaseText, phaseColor) = when (state.phase) {
        TransportPhase.CONNECTING -> "正在连接 Host…" to cs.tertiary
        TransportPhase.CONNECTED ->
            if (state.snapshotReceived) "已连接" to cs.primary else "已连接 · 等待重连快照…" to cs.primary
        TransportPhase.RECONNECTING -> {
            val seconds = ceil(state.reconnectDelayMs / 1000.0).toInt().coerceAtLeast(1)
            "连接中断 · 第 ${state.reconnectAttempt} 次重连（约 $seconds 秒后）" to cs.error
        }
        TransportPhase.IDLE -> "未连接" to cs.onSurfaceVariant
    }
    val callStateText = when (state.callState) {
        null -> if (state.phase == TransportPhase.CONNECTED) "等待 state 快照" else "—"
        "idle" -> "空闲（Host 未在通话）"
        "connecting" -> "正在附着会话"
        "attached" -> "通话中"
        "paused" -> "服务端待机"
        "reconnecting" -> "上游重连中"
        "offline" -> "上游离线"
        "error" -> "错误态"
        else -> state.callState
    }
    val targetSession = state.interactions.firstOrNull()?.request?.sessionId?.takeIf { it.isNotBlank() }
    // Uplink source visibility (fix-mute-ux): who is actually feeding MOSS right now. The Host
    // sends only connection ids + mode; this phone compares the selected id with its own.
    val uplinkRole = state.uplinkRole
    val uplinkRoleText = stringResource(
        when (uplinkRole) {
            UplinkUiRole.LOCAL -> R.string.uplink_role_local
            UplinkUiRole.OTHER -> R.string.uplink_role_other
            UplinkUiRole.NONE -> R.string.uplink_role_none
            UplinkUiRole.UNKNOWN -> R.string.uplink_role_unknown
        },
    )
    val mutedWhileOtherUplink = state.mutedWhileOtherUplink
    // On-device audio diagnostics (counts/state only — no audio content or tokens).
    // The strings are computed unconditionally (cheap) so the bounded inline preview inside the
    // Surface and the full-text dialog declared outside it share them; nothing diagnostic is
    // COMPOSED into the layout until the user opts in below.
    val trackText = when (state.createTrackSuccess) {
        true -> "成功"
        false -> "失败"
        null -> "未尝试"
    }
    val volumeText = state.mediaVolume?.let { volume ->
        state.mediaVolumeMax?.let { max -> "$volume/$max" } ?: volume.toString()
    } ?: "—"
    // M-2: label the stream of the ACTUAL live track, not the desired/route-selected usage.
    // When the desired usage differs from the real track (rebuild pending / no track yet),
    // say so explicitly instead of claiming the new stream is already in effect.
    val expectedUsageLabel = when (state.playbackExpectedUsage) {
        CallAudioPathPolicy.USAGE_MEDIA -> "媒体音量"
        CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION -> "通话音量"
        else -> "音量"
    }
    val actualUsageLabel = when (state.playbackUsage) {
        CallAudioPathPolicy.USAGE_MEDIA -> "媒体音量"
        CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION -> "通话音量"
        else -> "$expectedUsageLabel（尚未建轨，待下一次播放生效）"
    }
    val rebuildPending = state.playbackUsage != 0 && state.playbackExpectedUsage != 0 &&
        state.playbackUsage != state.playbackExpectedUsage
    val volumeLabel = if (rebuildPending) {
        "$actualUsageLabel（期望：$expectedUsageLabel，待重建/下一次播放生效）"
    } else {
        actualUsageLabel
    }
    val rejectedText = if (state.ledgerRejectedFrames > 0 || state.ledgerRejectedChunks > 0) {
        "（${state.ledgerRejectedChunks} 块" +
            (if (state.ledgerRejectedDetail.isNotBlank()) "；${state.ledgerRejectedDetail}" else "") + "）"
    } else {
        ""
    }
    val trackLine = if (state.trackRate > 0) {
        "轨道：${state.trackRate}Hz 首块 ${state.chunkFrames} 帧 · 写 ${state.writtenFrames} 帧 / 头 ${state.lastHead} 帧" +
            " · 启动阈值 ${state.startThresholdInFrames}${if (state.thresholdApplied) "(已降为1)" else ""}" +
            " · 容量 ${state.bufferCapacityInFrames} 帧 · 缓冲 ${state.bufferSizeInFrames} 帧" +
            "（请求 ${state.requestedBufferBytes}B / min ${state.minBufferBytes}B）" +
            " · 欠载 ${state.underrunCount}" +
            " · state=${state.trackState} play=${state.trackPlayState}" +
            " · SDK ${state.sdkInt} · 设备 ${state.routedDevice.ifBlank { "—" }}"
    } else {
        "轨道：未创建"
    }
    val audioDiagLine =
        "音频诊断：WS收到下行帧 ${state.receivedAudioFrames} · 入队 ${state.acceptedChunks} 块" +
            " · 账本拒帧 ${state.ledgerRejectedFrames} 帧$rejectedText" +
            " · 跳过 ${state.skippedChunks} 块 · 待播队列 ${state.queuedChunks}" +
            " · 已确认播放 ${state.playedChunks} 块" +
            " · 干净结束 ${state.ledgerCleanFinishedRuns} / tainted 结算 ${state.ledgerTaintedSettledRuns}" +
            " · runId 复用告警 ${state.runIdReuseWarnings} · 迟到 audioEnd ${state.lateAudioEndsIgnored}" +
            " · 网关丢块 ${state.droppedChunksReported}"
    val buildLine =
        "建轨 $trackText" +
            "（成功 ${state.audioTrackCreatedCount} / 失败 ${state.audioTrackCreateFailedCount}）" +
            " · 焦点 ${state.focusRequestResult?.name ?: "—"}" +
            " · 自动重试 ${state.focusRetryCount}" +
            " · $volumeLabel $volumeText" +
            " · 播放 usage 实际 ${state.playbackUsage}/期望 ${state.playbackExpectedUsage}" +
            " · 已建 usage 位图 ${state.playbackUsageBuiltMask}"
    // Microphone diagnostics: actual device from AudioRecord.getRoutedDevice() + the
    // policy's expected device / route / fallback notice (labels only, never audio).
    val micLine =
        "麦克风：实际 ${state.micActualName.ifBlank { "—" }}" +
            (if (state.micActualName.isNotBlank()) "（${MicDeviceCatalog.typeLabel(state.micActualType)}）" else "") +
            " · 目标 ${state.micExpectedName.ifBlank { "—" }}" +
            " · 选择 ${if (MicSelectionCodec.isAuto(state.micSelection)) "自动" else "指定"}" +
            " · 路由 ${state.micRoute.ifBlank { "—" }}" +
            " · 采集重建 ${state.micSwitchCount} 次" +
            (state.micNotice?.let { " · 提示：$it" } ?: "")
    // Uplink transport diagnostics (counts only): time-budget queue, preroll ring, drop
    // classification, seq gaps, reconnect times, not-ready durations, per-connection sends.
    val u = state.uplink
    val uplinkLine =
        "上行：采 ${u.capturedFrames} 帧 · 发 ${u.sentOk} 帧 · 丢：未就绪 ${u.dropNotReady} / 静音 ${u.dropMuted}" +
            " / 无连接 ${u.dropNoSocket} / 拥塞清旧 ${u.dropBackpressure} / 编码 ${u.dropEncodeError}" +
            " / 发送失败 ${u.dropSendFalse} / 队满丢最旧 ${u.dropQueueOverflow}" +
            " · 队列 ${u.queueFrames} 帧(${u.queueMs}ms) 重放 ${u.replayFrames} 帧 · 峰值 ${u.maxQueueBytes}B 丢弃时 ${u.queueAtDrop}B" +
            " · 预滚 ${u.prerollFrames} 帧 · 冲刷 ${u.prerollFlushedFrames} 帧 / 丢 ${u.prerollDroppedFrames} 帧"
    val uplinkConnLine =
        "上行链路：未就绪累计 ${u.notReadyTotalMs}ms（最长 ${u.maxNotReadyMs}ms）· 重连 ${u.reconnectCount} 次" +
            (if (u.reconnectTimesMs.isNotEmpty()) "（${u.reconnectTimesMs.takeLast(4).joinToString("、") { formatClock(it) }}）" else "") +
            " · 连接 ${u.connectionCount} 个 · seq ${u.lastSeq}/${u.allocatedSeq} · 跳号 ${u.seqGapCount} 处 / ${u.seqSkippedTotal} 帧" +
            " · 本连接发 ${u.framesSent} 帧 ${u.bytesSent}B · 首/末发送 ${formatClock(u.firstSendTsMs)}/${formatClock(u.lastSendTsMs)}" +
            " · 丢弃时长 队满 ${u.droppedOverflowMs}ms / 背压 ${u.droppedBackpressureMs}ms / 未就绪 ${u.droppedNotReadyMs}ms"
    // Capture pipeline diagnostics (overruns, read cadence, chunker, rebuilds).
    val cap = state.capture
    val captureLine =
        "采集：${cap.phase}${if (cap.active) "·活跃" else ""} · 帧 ${cap.framesProduced} / 采样 ${cap.samplesProduced}" +
            " · overrun ${cap.overrunCount}（疑似 ${cap.overrunSuspected}）· 读 ${cap.readCalls}（0=${cap.readZero} 错 DeadObject=${cap.readErrorsDeadObject}" +
            " InvalidOp=${cap.readErrorsInvalidOperation} BadValue=${cap.readErrorsBadValue} 其它=${cap.readErrorsOther}）" +
            " · 读dt max ${cap.readDtMaxMs}ms（>40 ${cap.readDtOver40} / >60 ${cap.readDtOver60} / >100 ${cap.readDtOver100} / >150 ${cap.readDtOver150}）" +
            " · 帧间隔max ${cap.frameIntervalMaxMs}ms · 首帧 ${cap.startToFirstFrameMs}ms" +
            " · 重建 ${cap.rebuildCount} 次（累计gap ${cap.cumulativeGapMs}ms）· 重试 ${cap.retryCount}" +
            " · rate ${cap.actualRate} source ${cap.source} 设备 ${cap.routedDeviceType}/${cap.routedDeviceId} 首选接受 ${cap.preferredDeviceAccepted}" +
            " · 静音期间采集 ${cap.mutedCapturingMs}ms / ${cap.mutedReadBuffers} 次读取 / ${cap.mutedSamplesDiscarded} 采样" +
            "（静音中=${cap.mutedWhileCapturing}；AudioRecord 仍在读，帧在入队前丢弃、不编码不发送）" +
            " · 尾帧 ${cap.chunkerTailFlushedBytes}B 弃 ${cap.chunkerDiscardedBytes}B" +
            (cap.lastError?.let { " · 错误：${it.take(120)}" } ?: "") +
            (cap.rebuilds.lastOrNull()?.let { r -> " · 最近重建[${r.reason}] ${r.prevDevice}→${r.nextDevice} gap ${r.gapMs}ms" } ?: "")
    // H7: last-call snapshot retained across call end / the start of the next call.
    val lastUp = state.lastCallUplink
    val lastCap = state.lastCallCapture
    val lastCallLine = if (lastUp != null || lastCap != null) {
        "上次通话（${formatClock(state.lastCallEndedAtMs)} 结束）：上行采 ${lastUp?.capturedFrames ?: 0} 帧 · 发 ${lastUp?.sentOk ?: 0} 帧" +
            " · 未就绪丢 ${lastUp?.dropNotReady ?: 0} / 静音 ${lastUp?.dropMuted ?: 0} / 无连接 ${lastUp?.dropNoSocket ?: 0}" +
            " / 背压 ${lastUp?.dropBackpressure ?: 0} / 编码 ${lastUp?.dropEncodeError ?: 0} / 发送失败 ${lastUp?.dropSendFalse ?: 0}" +
            " / 队满丢最旧 ${lastUp?.dropQueueOverflow ?: 0} · 预滚丢 ${lastUp?.prerollDroppedFrames ?: 0}" +
            " · 采集 overrun ${lastCap?.overrunCount ?: 0}（疑似 ${lastCap?.overrunSuspected ?: 0}）· 帧 ${lastCap?.framesProduced ?: 0}" +
            " · 重建 ${lastCap?.rebuildCount ?: 0}（累计 gap ${lastCap?.cumulativeGapMs ?: 0}ms）— 保留至下次通话结束，可复制/导出"
    } else {
        ""
    }
    Surface(shape = RoundedCornerShape(18.dp), color = cs.surfaceContainerHigh, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                StatusDot(phaseColor)
                Spacer(Modifier.width(8.dp))
                Text(
                    phaseText,
                    style = MaterialTheme.typography.titleSmall,
                    color = phaseColor,
                    modifier = Modifier.weight(1f),
                )
                if (state.muted) {
                    MiniChip("已静音", cs.tertiaryContainer, cs.onTertiaryContainer)
                    Spacer(Modifier.width(6.dp))
                }
                if (state.playbackActive) MiniChip("正在播放", cs.secondaryContainer, cs.onSecondaryContainer)
            }
            // Uplink source: always visible, independent of the collapsed diagnostics section.
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    stringResource(R.string.uplink_label),
                    style = MaterialTheme.typography.labelMedium,
                    color = cs.onSurfaceVariant,
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    uplinkRoleText,
                    style = MaterialTheme.typography.titleSmall,
                    color = when (uplinkRole) {
                        UplinkUiRole.LOCAL -> cs.primary
                        UplinkUiRole.OTHER -> cs.tertiary
                        UplinkUiRole.NONE, UplinkUiRole.UNKNOWN -> cs.onSurfaceVariant
                    },
                    modifier = Modifier.weight(1f),
                )
            }
            if (mutedWhileOtherUplink) {
                // The exact answer to "静音后是不是就没人在采集了？": this phone is muted, but
                // another device is still capturing and feeding MOSS.
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = cs.errorContainer,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(
                            stringResource(R.string.uplink_muted_other_title),
                            style = MaterialTheme.typography.titleSmall,
                            color = cs.onErrorContainer,
                        )
                        Text(
                            stringResource(R.string.uplink_muted_other_body),
                            style = MaterialTheme.typography.bodySmall,
                            color = cs.onErrorContainer,
                        )
                    }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("通话状态", style = MaterialTheme.typography.labelMedium, color = cs.onSurfaceVariant)
                Spacer(Modifier.width(8.dp))
                Text(callStateText, style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.weight(1f))
                Text("当前目标", style = MaterialTheme.typography.labelMedium, color = cs.onSurfaceVariant)
                Spacer(Modifier.width(8.dp))
                Text(
                    targetSession?.let { shortSession(it) } ?: "未推送",
                    style = MaterialTheme.typography.titleSmall,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.widthIn(max = 150.dp),
                )
            }
            Text(
                if (targetSession != null) {
                    "当前目标取自待处理交互的会话 ID；网关 v1 不单独下发目标。"
                } else {
                    "网关 v1 的 state 帧不包含当前目标 / 会话名，因此这里显示“未推送”；通话状态来自 state 帧。"
                },
                style = MaterialTheme.typography.bodySmall,
                color = cs.onSurfaceVariant,
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "回执 played ${state.playedCount} · playedRun ${state.playedRunCount}",
                    style = MaterialTheme.typography.labelSmall,
                    color = cs.onSurfaceVariant,
                )
                if (state.lastInterruptMs > 0) {
                    Spacer(Modifier.width(12.dp))
                    Text(
                        "最近打断：已播 ${state.lastInterruptMs} ms",
                        style = MaterialTheme.typography.labelSmall,
                        color = cs.onSurfaceVariant,
                    )
                }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth(),
            ) {
                // Compact one-line summary while collapsed; tapping toggles the bounded preview.
                Text(
                    if (showDiag) "收起诊断" else "诊断：收 ${state.receivedAudioFrames} 帧 · 播 ${state.playedChunks} 块",
                    style = MaterialTheme.typography.labelMedium,
                    color = cs.primary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f)
                        .clickable { showDiag = !showDiag }
                        .padding(vertical = 4.dp),
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    "操作说明",
                    style = MaterialTheme.typography.labelMedium,
                    color = cs.primary,
                    maxLines = 1,
                    modifier = Modifier
                        .clickable { showHelp = true }
                        .padding(vertical = 4.dp),
                )
            }
            if (showDiag) {
                val diagStyle = MaterialTheme.typography.labelSmall
                val diagColor = cs.onSurfaceVariant
                Text(audioDiagLine, style = diagStyle, color = diagColor, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(trackLine, style = diagStyle, color = diagColor, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(buildLine, style = diagStyle, color = diagColor, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(micLine, style = diagStyle, color = diagColor, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(captureLine, style = diagStyle, color = diagColor, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(uplinkLine, style = diagStyle, color = diagColor, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(uplinkConnLine, style = diagStyle, color = diagColor, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (lastCallLine.isNotEmpty()) {
                    Text(lastCallLine, style = diagStyle, color = diagColor, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                Text(
                    "查看完整诊断",
                    style = MaterialTheme.typography.labelMedium,
                    color = cs.primary,
                    maxLines = 1,
                    modifier = Modifier
                        .clickable { showFullDiag = true }
                        .padding(vertical = 4.dp),
                )
            }
            if (state.phase == TransportPhase.CONNECTING || state.phase == TransportPhase.RECONNECTING) {
                LinearProgressIndicator(Modifier.fillMaxWidth().padding(top = 2.dp))
            }
        }
    }
    if (showFullDiag) {
        AlertDialog(
            onDismissRequest = { showFullDiag = false },
            title = { Text("音频诊断（完整）") },
            text = {
                Column(
                    Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(audioDiagLine, style = MaterialTheme.typography.bodySmall)
                    Text(trackLine, style = MaterialTheme.typography.bodySmall)
                    Text(buildLine, style = MaterialTheme.typography.bodySmall)
                    Text(micLine, style = MaterialTheme.typography.bodySmall)
                    Text(captureLine, style = MaterialTheme.typography.bodySmall)
                    Text(uplinkLine, style = MaterialTheme.typography.bodySmall)
                    Text(uplinkConnLine, style = MaterialTheme.typography.bodySmall)
                    if (lastCallLine.isNotEmpty()) {
                        Text(lastCallLine, style = MaterialTheme.typography.bodySmall)
                    }
                    DiagnosticsExportControls(state)
                    UplinkTapControls()
                    HeadsetPlaybackUsageControls()
                }
            },
            confirmButton = { TextButton(onClick = { showFullDiag = false }) { Text("关闭") } },
        )
    }
    if (showHelp) {
        AlertDialog(
            onDismissRequest = { showHelp = false },
            title = { Text("操作说明") },
            text = {
                Text(
                    "打断：清空本地播放队列并上报已真实播放的毫秒数。\n\n" +
                        "静音：只影响本机麦克风上行。静音期间本机仍保持麦克风采集（以便取消静音即时生效、不丢开头），但采集的帧在入队前就被丢弃：不入队、不编码、不发送；其它设备是否在上行见“当前上行设备”。\n\n" +
                        "挂断：结束本机采集/播放并请求 Host 结束整通共享通话，桌面端同步挂断；若未能确认 Host 已结束，会提示你到桌面端手动挂断。",
                    style = MaterialTheme.typography.bodySmall,
                )
            },
            confirmButton = { TextButton(onClick = { showHelp = false }) { Text("关闭") } },
        )
    }
}

/**
 * Opt-in local uplink PCM tap controls (shown only inside the full diagnostics dialog).
 * Default OFF; files stay in app-private `filesDir/uplink-tap/`, are never uploaded or logged
 * to logcat, are rotated/bounded to ≤50 MB, and can be deleted here.
 */
@Composable
private fun UplinkTapControls() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var enabled by remember { mutableStateOf(UplinkTap.isEnabled(context)) }
    var info by remember { mutableStateOf(UplinkTap.snapshot(context)) }
    var clearing by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
            Text(
                "本地留存原始上行 PCM（仅本机 filesDir/uplink-tap，不上传、不写日志；调查后请清除）",
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.weight(1f),
            )
            Switch(
                checked = enabled,
                onCheckedChange = { checked ->
                    UplinkTap.setEnabled(context, checked)
                    enabled = checked
                    info = UplinkTap.snapshot(context)
                },
            )
        }
        Text(
            "tap：${if (info.enabled) "开" else "关"} · ${info.files} 个文件 / ${info.totalBytes / 1024} KB" +
                " · 已写 ${info.framesWritten} 帧 · tap 队列丢弃 ${info.droppedRecords} 帧",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            "自动关闭：开启后最多 ${UplinkTap.MAX_ENABLED_MS / 60_000} 分钟，或通话结束时立即关闭（并写入 tap:off 事件）。",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        TextButton(
            enabled = !clearing,
            onClick = {
                // L2: clearBlocking can wait up to 3 s for the writer thread; never run it on
                // the Compose main thread.
                clearing = true
                scope.launch {
                    val snapshot = withContext(Dispatchers.IO) {
                        UplinkTap.clear(context)
                        UplinkTap.snapshot(context)
                    }
                    info = snapshot
                    clearing = false
                }
            },
        ) { Text(if (clearing) "正在清除 tap 文件…" else "清除 tap 文件") }
    }
}

/**
 * Persisted runtime A/B switch for the HEADSET playback stream type (full diagnostics only).
 * Default OFF = variant A (USAGE_MEDIA / STREAM_MUSIC, app-side gain constant 1.0). ON =
 * variant B (USAGE_VOICE_COMMUNICATION, app-side gain CONSTANT 0.25 / -12 dB ceiling, never
 * scaled by any stream index/max). Volume keys stay with the platform (STREAM_MUSIC for A;
 * STREAM_VOICE_CALL / STREAM_BLUETOOTH_SCO on SCO for B). Only the playback AudioTrack usage
 * and its constant gain cap follow the switch; capture, routing, AEC and Bluetooth
 * first-connect logic are unchanged. AudioTrack usage is not hot-swapped: the existing
 * usage-switch path drains the current track and rebuilds the next playback track.
 */
@Composable
private fun HeadsetPlaybackUsageControls() {
    val context = LocalContext.current
    var voiceCommunication by remember {
        mutableStateOf(HeadsetPlaybackUsageSetting.isVoiceCommunication(context))
    }
    var persistFailed by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
            Text(
                "耳机播放流类型（诊断对照）：改用通话模式 USAGE_VOICE_COMMUNICATION（STREAM_VOICE_CALL）",
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.weight(1f),
            )
            Switch(
                checked = voiceCommunication,
                onCheckedChange = { checked ->
                    // L-2: the persisted layer is the source of truth (synchronous commit).
                    // Re-read it after the write so a failed commit never shows "B" while the
                    // stored value is still A.
                    val ok = HeadsetPlaybackUsageSetting.setVoiceCommunication(context, checked)
                    voiceCommunication = HeadsetPlaybackUsageSetting.isVoiceCommunication(context)
                    persistFailed = !ok || voiceCommunication != checked
                },
            )
        }
        Text(
            "关（默认）= A 媒体模式 USAGE_MEDIA / STREAM_MUSIC：应用侧恒为上限 1.0（不额外衰减），完全交给平台媒体音量；开 = B 通话模式 USAGE_VOICE_COMMUNICATION：应用侧只有常数上限 25%（−12 dB，仅防平台增益过大震耳），不随任何音量档位缩放。音量键由平台控制（内置扬声器/听筒走 STREAM_VOICE_CALL，蓝牙 SCO 走 STREAM_BLUETOOTH_SCO）。切换后从下一次播放 / 音轨重建起生效（usage 不能热改），仅用于对比耳机响度与是否出现回声。",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            "当前（已持久化）：${if (voiceCommunication) "B · 通话模式（应用侧常数上限 25%，音量键由平台控制）" else "A · 媒体模式（应用侧恒为 1.0，仅平台媒体音量控制）"}。" +
                (if (persistFailed) "写入持久层失败：仍以上一次已保存的值为准。" else "") +
                "做 B 变体对照请先在此打开开关并确认持久化，再新开一通（不要在通话中切换）。只影响耳机（蓝牙/有线/USB）的播放轨 usage 与增益上限；内置扬声器/听筒、采集、AEC 与路由逻辑不变。",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/**
 * H7: copy / export the phone-side diagnostics (current call when running + retained
 * last-call snapshot). Counts only (no audio, transcripts or tokens). File export runs on
 * Dispatchers.IO so neither clipboard nor disk I/O touches the main thread.
 */
@Composable
private fun DiagnosticsExportControls(state: CallUiState) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var status by remember { mutableStateOf("") }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            "诊断快照含本通与上次通话的上行/采集计数（无音频、无转写、无令牌）；通话中每 2 秒随 WS 上报 Host，并在结束时上报最终快照。",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(verticalAlignment = Alignment.CenterVertically) {
            TextButton(
                onClick = {
                    val text = buildDiagnosticsExportText(state)
                    status = try {
                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        cm.setPrimaryClip(ClipData.newPlainText("moss-diagnostics", text))
                        "已复制诊断到剪贴板（${text.length} 字符）"
                    } catch (_: Throwable) {
                        "复制诊断失败"
                    }
                },
            ) { Text("复制诊断") }
            TextButton(
                onClick = {
                    scope.launch {
                        val text = buildDiagnosticsExportText(state)
                        status = withContext(Dispatchers.IO) {
                            try {
                                val base = context.getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS) ?: context.filesDir
                                val dir = File(base, "diagnostics").apply { mkdirs() }
                                val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
                                val file = File(dir, "moss-diagnostics-$stamp.json")
                                file.writeText(text)
                                "已导出：${file.absolutePath}"
                            } catch (e: Throwable) {
                                "导出失败：${e.javaClass.simpleName}"
                            }
                        }
                    }
                },
            ) { Text("导出诊断文件") }
        }
        if (status.isNotEmpty()) {
            Text(status, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
        }
    }
}

@Composable
private fun MiniChip(text: String, background: Color, foreground: Color) {
    Surface(shape = RoundedCornerShape(50), color = background, contentColor = foreground) {
        Text(
            text,
            Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            style = MaterialTheme.typography.labelSmall,
        )
    }
}

@Composable
private fun TranscriptHeader(state: CallUiState) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
    ) {
        Text("实时字幕", style = MaterialTheme.typography.titleMedium)
        Spacer(Modifier.weight(1f))
        Text(
            "${state.transcripts.size} 条 · 仅内存，不重放",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun TranscriptBubble(entry: TranscriptUi) {
    val cs = MaterialTheme.colorScheme
    val isUser = entry.role == "user"
    val label = when (entry.role) {
        "user" -> "你"
        "assistant" -> "助手"
        "system" -> "系统"
        else -> entry.role.ifBlank { "未知" }
    }
    val background = if (isUser) cs.primaryContainer else cs.surfaceVariant
    val foreground = if (isUser) cs.onPrimaryContainer else cs.onSurface
    val time = remember(entry.at) {
        if (entry.at > 0) SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(entry.at)) else ""
    }
    Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
    ) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = background,
            contentColor = foreground,
            modifier = Modifier.fillMaxWidth(0.9f),
        ) {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        label,
                        style = MaterialTheme.typography.labelSmall,
                        color = foreground.copy(alpha = 0.8f),
                        fontWeight = FontWeight.SemiBold,
                    )
                    if (time.isNotEmpty()) {
                        Spacer(Modifier.width(8.dp))
                        Text(
                            time,
                            style = MaterialTheme.typography.labelSmall,
                            color = foreground.copy(alpha = 0.6f),
                        )
                    }
                }
                Spacer(Modifier.height(2.dp))
                Text(entry.text, style = MaterialTheme.typography.bodyLarge.copy(fontSize = 15.sp, lineHeight = 22.sp))
            }
        }
    }
}

@Composable
private fun ControlBar(
    state: CallUiState,
    onMute: () -> Unit,
    onInterrupt: () -> Unit,
    onHangup: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    Surface(color = cs.surfaceContainer, tonalElevation = 2.dp) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                FilledTonalButton(
                    onClick = onMute,
                    modifier = Modifier.weight(1f).height(50.dp),
                    contentPadding = PaddingValues(horizontal = 6.dp),
                    colors = if (state.muted) {
                        ButtonDefaults.filledTonalButtonColors(
                            containerColor = cs.tertiary,
                            contentColor = cs.onTertiary,
                        )
                    } else {
                        ButtonDefaults.filledTonalButtonColors()
                    },
                ) { Text(if (state.muted) "取消静音" else "静音", maxLines = 1) }
                FilledTonalButton(
                    onClick = onInterrupt,
                    modifier = Modifier.weight(1f).height(50.dp),
                    contentPadding = PaddingValues(horizontal = 6.dp),
                ) { Text("打断", maxLines = 1) }
                Button(
                    onClick = onHangup,
                    modifier = Modifier.weight(1f).height(50.dp),
                    contentPadding = PaddingValues(horizontal = 6.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = cs.error, contentColor = cs.onError),
                ) { Text("挂断", maxLines = 1) }
            }
            // The long 打断/挂断 explanation moved into the "操作说明" dialog (StatusHeader):
            // as a permanent multi-line paragraph above the bottom bar it stole vertical space
            // from the caption list on short screens. The bar is now buttons only.
        }
    }
}

// ======================================================================================
// Shared small pieces
// ======================================================================================

@Composable
private fun Banner(
    container: Color,
    content: Color,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    title: String,
    body: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Surface(
        color = container,
        contentColor = content,
        shape = RoundedCornerShape(14.dp),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.Top) {
            Icon(icon, contentDescription = null, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(8.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(title, style = MaterialTheme.typography.titleSmall)
                Text(body, style = MaterialTheme.typography.bodySmall)
            }
            if (actionLabel != null && onAction != null) {
                TextButton(onClick = onAction) { Text(actionLabel, color = content) }
            }
        }
    }
}

@Composable
private fun StatusDot(color: Color) {
    Box(Modifier.size(10.dp).clip(CircleShape).background(color))
}

private fun shortSession(sessionId: String): String {
    if (sessionId.length <= 20) return sessionId
    return sessionId.take(9) + "…" + sessionId.takeLast(7)
}

/** Formats an epoch-ms timestamp as local HH:mm:ss.SSS (for reconnect/send diagnostics). */
private fun formatClock(epochMs: Long): String {
    if (epochMs <= 0L) return "—"
    return SimpleDateFormat("HH:mm:ss.SSS", Locale.getDefault()).format(Date(epochMs))
}

private fun openAppSettings(context: Context) {
    try {
        val intent = Intent(
            AndroidSettings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.parse("package:${context.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
    } catch (_: Exception) {
        // Some OEM builds do not expose this screen; nothing else to do from here.
    }
}

private fun openBatterySettings(context: Context) {
    try {
        val intent = Intent(AndroidSettings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
    } catch (_: Exception) {
        openAppSettings(context)
    }
}
