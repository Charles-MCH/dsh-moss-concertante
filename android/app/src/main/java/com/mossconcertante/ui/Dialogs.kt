package com.mossconcertante.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.mossconcertante.R
import com.mossconcertante.call.CallUiState
import com.mossconcertante.protocol.CredentialRules
import com.mossconcertante.protocol.PairingResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean

// ======================================================================================
// Connection settings dialog (address / token)
// ======================================================================================

@Composable
fun SettingsDialog(
    state: CallUiState,
    settings: SettingsUiState,
    viewModel: MossViewModel,
    onDismiss: () -> Unit,
    onSaved: (String) -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val editable = !state.running
    var host by remember(settings.address) { mutableStateOf(settings.address) }
    var token by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    val context = LocalContext.current
    val mic by viewModel.micState.collectAsStateWithLifecycle()
    val applyPaired: (PairingResult.Valid) -> Unit = { paired ->
        host = paired.endpoint.wsUrl
        token = paired.token
        error = null
        notice = buildString {
            append("已从配对二维码")
            if (paired.label.isNotEmpty()) append("（${paired.label}）")
            append("填入 Host 地址与访问令牌。请核对后点击“保存设置”；令牌保存时写入 Android Keystore 加密存储。")
        }
    }
    val applyPairingMessage: (String) -> Unit = { text ->
        error = text
        notice = null
    }
    // Clipboard paste of a bare `mlg_…` token: only the token field changes,
    // the Host address stays exactly as it is.
    val applyPastedToken: (String) -> Unit = { pasted ->
        token = pasted
        error = null
        notice = "已从剪贴板粘贴访问令牌（Host 地址保持不变）。请核对地址后点击“保存设置”；令牌保存时写入 Android Keystore 加密存储。"
    }
    val pairingScanner = rememberPairingScanner(onPaired = applyPaired, onMessage = applyPairingMessage)

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            Modifier.fillMaxSize().imePadding().padding(horizontal = 18.dp, vertical = 24.dp),
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                shape = RoundedCornerShape(22.dp),
                color = cs.surfaceContainerHigh,
                tonalElevation = 4.dp,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    Modifier
                        .verticalScroll(rememberScrollState())
                        .padding(20.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text("连接设置", style = MaterialTheme.typography.titleLarge)
                    if (!editable) {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = cs.tertiaryContainer,
                            contentColor = cs.onTertiaryContainer,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(
                                "通话进行中不能修改连接设置。请先在通话页点击“挂断”（会结束整通共享通话，桌面端同步挂断），再回来修改地址或令牌。",
                                Modifier.padding(10.dp),
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                    OutlinedTextField(
                        value = host,
                        onValueChange = {
                            host = it
                            error = null
                            notice = null
                        },
                        label = { Text("Host 地址") },
                        placeholder = { Text("ws://100.x.y.z:17862") },
                        supportingText = { Text("ws://、wss://、http(s):// 均可；缺省端口明文 17862 / TLS 443。") },
                        singleLine = true,
                        enabled = editable,
                        isError = error != null,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = token,
                        onValueChange = {
                            token = it
                            error = null
                            notice = null
                        },
                        label = { Text("访问令牌") },
                        placeholder = {
                            Text(if (settings.hasToken) "已保存（不回显，留空保持不变）" else "mlg_…（Host 设置页生成）")
                        },
                        supportingText = { Text("可点下方“扫码配对”自动填入，或点“粘贴访问令牌”导入剪贴板中的配对内容 / 令牌；密码方式存入 Android Keystore 加密存储，保存后不再回显。") },
                        singleLine = true,
                        enabled = editable,
                        isError = error != null,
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
                            enabled = editable,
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
                            enabled = editable,
                            modifier = Modifier.weight(1f),
                        ) { Text(stringResource(R.string.pairing_paste_token)) }
                    }
                    // Microphone picker stays enabled during a call: switching rebuilds the
                    // live AudioRecord in place (uplink seq stays with MossWebSocket).
                    MicSelector(
                        state = state,
                        mic = mic,
                        onSelect = { key -> viewModel.selectMic(key) },
                        onPermissionResult = { viewModel.onMicPermissionResult() },
                    )
                    val err = error
                    if (err != null) {
                        Text(err, color = cs.error, style = MaterialTheme.typography.bodySmall)
                    }
                    val ok = notice
                    if (ok != null) {
                        Text(ok, color = cs.primary, style = MaterialTheme.typography.bodySmall)
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Button(
                            onClick = {
                                when (val result = viewModel.saveSettings(host, token, clearToken = false)) {
                                    is SettingsSaveResult.Error -> {
                                        error = result.message
                                        notice = null
                                    }
                                    is SettingsSaveResult.Ok -> {
                                        host = result.endpoint.wsUrl
                                        token = ""
                                        error = null
                                        notice = "已保存：${result.endpoint.displayAddress}（令牌已加密存储，不回显）"
                                        onSaved(result.endpoint.wsUrl)
                                    }
                                }
                            },
                            enabled = editable,
                            modifier = Modifier.weight(1f).height(46.dp),
                        ) { Text("保存设置") }
                        if (settings.hasToken) {
                            OutlinedButton(
                                onClick = {
                                    viewModel.clearSavedToken()
                                    token = ""
                                    error = null
                                    notice = "已清除保存的令牌"
                                },
                                enabled = editable,
                                modifier = Modifier.height(46.dp),
                            ) { Text("清除令牌") }
                        }
                    }
                    Text(
                        "安全说明：令牌只保存于 Keystore 加密存储，只随 Authorization: Bearer 头发送，不会出现在 URL、日志或通知中。明文 ws://、http:// 仅允许 Tailscale 私网地址（100.64.0.0/10、fd7a:115c:a1e0::/48、*.ts.net）或本机回环；其它主机必须 wss:// / https://。",
                        style = MaterialTheme.typography.bodySmall,
                        color = cs.onSurfaceVariant,
                    )
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = onDismiss) { Text("关闭") }
                    }
                }
            }
        }
    }
}

// ======================================================================================
// Credential entry dialog (ref + value, write-only)
// ======================================================================================

@Composable
fun CredentialDialog(viewModel: MossViewModel, onDismiss: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    val inFlight = remember { AtomicBoolean(false) }
    var ref by remember { mutableStateOf("") }
    var value by remember { mutableStateOf("") }
    var allowModelRead by remember { mutableStateOf(false) }
    var confirmingAllow by remember { mutableStateOf(false) }
    var submitting by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var messageIsError by remember { mutableStateOf(false) }

    val refValidation = if (ref.isEmpty()) null else CredentialRules.validateRef(ref)
    val valueValidation = if (value.isEmpty()) null else CredentialRules.validateValue(value)
    val canSubmit = !submitting &&
        CredentialRules.validateRef(ref) == null &&
        CredentialRules.validateValue(value) == null

    fun clearAndDismiss() {
        if (submitting) return
        value = ""
        ref = ""
        onDismiss()
    }

    fun submit() {
        if (!canSubmit) return
        if (!inFlight.compareAndSet(false, true)) return
        submitting = true
        message = null
        messageIsError = false
        val refToSend = ref
        val valueToSend = value
        val allowToSend = allowModelRead
        scope.launch {
            try {
                val result = viewModel.submitCredential(refToSend, valueToSend, allowToSend)
                when (result) {
                    is CredentialResult.Success -> {
                        message = "已保存到 Host：${result.ref}（configured=true）。明文已从输入框清除，不会回显。"
                        messageIsError = false
                        ref = ""
                        allowModelRead = false
                    }
                    is CredentialResult.Error -> {
                        message = result.message
                        messageIsError = true
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                message = "保存失败：${e.javaClass.simpleName}"
                messageIsError = true
            } finally {
                // The write-only value is cleared from UI memory on every outcome.
                value = ""
                submitting = false
                inFlight.set(false)
            }
        }
    }

    Dialog(
        onDismissRequest = { clearAndDismiss() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            Modifier.fillMaxSize().imePadding().padding(horizontal = 18.dp, vertical = 24.dp),
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                shape = RoundedCornerShape(22.dp),
                color = cs.surfaceContainerHigh,
                tonalElevation = 4.dp,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    Modifier
                        .verticalScroll(rememberScrollState())
                        .padding(20.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Filled.CheckCircle, contentDescription = null, tint = cs.primary)
                        Spacer(Modifier.width(8.dp))
                        Text("录入凭据（只写不读）", style = MaterialTheme.typography.titleLarge)
                    }
                    Text(
                        "凭据值会直接写入 Host 的 DSH credentials：不回显、不记录日志、不经过 WebSocket，也不进入通话记录或字幕。保存后本应用立即清空明文输入框。",
                        style = MaterialTheme.typography.bodySmall,
                        color = cs.onSurfaceVariant,
                    )
                    OutlinedTextField(
                        value = ref,
                        onValueChange = { input ->
                            if (input.length <= CredentialRules.MAX_REF_LENGTH) {
                                ref = input
                                message = null
                            }
                        },
                        label = { Text("凭据 ref") },
                        placeholder = { Text("例如 MY_SECRET") },
                        supportingText = {
                            Text(refValidation ?: "匹配 ^[A-Za-z_][A-Za-z0-9_]*$，长度 ≤128；例如 MOSS_API_KEY")
                        },
                        singleLine = true,
                        enabled = !submitting,
                        isError = refValidation != null,
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Text,
                            imeAction = ImeAction.Next,
                            autoCorrectEnabled = false,
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = value,
                        onValueChange = { input ->
                            if (input.length <= CredentialRules.MAX_VALUE_LENGTH) {
                                value = input
                                message = null
                            }
                        },
                        label = { Text("凭据值（密码方式）") },
                        supportingText = {
                            Text(
                                valueValidation
                                    ?: "非空且非纯空白，长度 ≤8192；支持多行（PEM/私钥等换行原样保留，不 trim、不回显）。",
                            )
                        },
                        singleLine = false,
                        minLines = 3,
                        maxLines = 10,
                        enabled = !submitting,
                        isError = valueValidation != null,
                        visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Password,
                            imeAction = ImeAction.Default,
                            autoCorrectEnabled = false,
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedCard(
                        colors = CardDefaults.outlinedCardColors(containerColor = cs.surfaceVariant),
                        border = BorderStroke(1.dp, if (allowModelRead) cs.error.copy(alpha = 0.7f) else cs.outlineVariant),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        "允许后端 DSH 模型读取该明文（高风险）",
                                        style = MaterialTheme.typography.titleSmall,
                                        color = if (allowModelRead) cs.error else cs.onSurface,
                                    )
                                    Text(
                                        "默认关闭。开启前必须单独确认；关闭时请求体不携带 allowBackendModelRead 字段，由 Host 沿用默认/现有开关。",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = cs.onSurfaceVariant,
                                    )
                                }
                                Spacer(Modifier.width(8.dp))
                                Switch(
                                    checked = allowModelRead,
                                    enabled = !submitting,
                                    onCheckedChange = { checked ->
                                        if (checked) {
                                            confirmingAllow = true
                                        } else {
                                            allowModelRead = false
                                        }
                                    },
                                )
                            }
                            if (allowModelRead) {
                                Text(
                                    "已开启 allowBackendModelRead=true：明文可能进入后端模型上下文、会话日志与模型提供方日志。请仅在确有必要时保留此开关。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = cs.error,
                                )
                            }
                        }
                    }
                    val msg = message
                    if (msg != null) {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = if (messageIsError) cs.errorContainer else cs.primaryContainer,
                            contentColor = if (messageIsError) cs.onErrorContainer else cs.onPrimaryContainer,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(msg, Modifier.padding(10.dp), style = MaterialTheme.typography.bodySmall)
                        }
                    } else {
                        Text(
                            "将提交：POST /credentials {ref, value, allowBackendModelRead?}。其中 value 为密码字段，不在界面或日志中显示。",
                            style = MaterialTheme.typography.bodySmall,
                            color = cs.onSurfaceVariant,
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        Button(
                            onClick = { submit() },
                            enabled = canSubmit,
                            modifier = Modifier.weight(1f).height(48.dp),
                        ) {
                            if (submitting) {
                                CircularProgressIndicator(
                                    Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = LocalContentColor.current,
                                )
                                Spacer(Modifier.width(6.dp))
                            }
                            Text(if (submitting) "保存中…" else "保存到 Host")
                        }
                        OutlinedButton(
                            onClick = { clearAndDismiss() },
                            enabled = !submitting,
                            modifier = Modifier.height(48.dp),
                        ) { Text("关闭") }
                    }
                    Text(
                        "提示：MOSS API Key 等 Host 禁止的 ref 会被 Host 拒绝并返回错误码（如 moss-key-not-allowed），错误信息已由 Host 脱敏。",
                        style = MaterialTheme.typography.labelSmall,
                        color = cs.onSurfaceVariant,
                    )
                }
            }
        }
    }

    if (confirmingAllow) {
        AlertDialog(
            onDismissRequest = { confirmingAllow = false },
            containerColor = cs.surfaceContainerHigh,
            title = { Text("允许后端 DSH 模型读取该凭据明文？") },
            text = {
                Text(
                    "开启后，Host 会把 allowBackendModelRead=true 随本次凭据提交。明文可能进入模型上下文、会话日志与模型提供方日志，属于高风险 opt-in。\n\n如非确有必要，请保持关闭。",
                    style = MaterialTheme.typography.bodyMedium,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    allowModelRead = true
                    confirmingAllow = false
                    message = null
                }) { Text("我已知晓，允许模型读取", color = cs.error) }
            },
            dismissButton = {
                TextButton(onClick = {
                    confirmingAllow = false
                    allowModelRead = false
                }) { Text("取消") }
            },
        )
    }
}
