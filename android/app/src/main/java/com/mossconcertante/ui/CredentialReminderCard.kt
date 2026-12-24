package com.mossconcertante.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material3.Button
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.mossconcertante.protocol.CredentialRules
import com.mossconcertante.protocol.ServerFrame
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean

/**
 * "Please enter credential <ref>" reminder pushed by the gateway (`credential-request`).
 *
 * Shows the credential ref, the scrubbed/clipped reason and optional audit-only caller
 * session id. "去录入" opens an inline form with the ref read-only and a password value
 * field. The value lives only in this composable's transient state and the POST body; it
 * is never echoed, logged, or placed in any StateFlow, and it is cleared in `finally` on
 * every outcome. "忽略" is local-only for this call session (no HTTP dismiss endpoint).
 */
@Composable
fun CredentialReminderCard(
    notice: ServerFrame.CredentialRequest,
    onSave: suspend (ref: String, value: String) -> CredentialResult,
    onIgnore: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    val inFlight = remember(notice.requestId) { AtomicBoolean(false) }
    var expanded by remember(notice.requestId) { mutableStateOf(false) }
    var value by remember(notice.requestId) { mutableStateOf("") }
    var submitting by remember(notice.requestId) { mutableStateOf(false) }
    var error by remember(notice.requestId) { mutableStateOf<String?>(null) }

    val valueValidation = if (value.isEmpty()) null else CredentialRules.validateValue(value)
    val refValid = CredentialRules.validateRef(notice.ref) == null
    val canSubmit = !submitting && refValid && CredentialRules.validateValue(value) == null

    fun collapse() {
        if (submitting) return
        expanded = false
        value = ""
        error = null
    }

    fun submit() {
        if (!canSubmit) return
        if (!inFlight.compareAndSet(false, true)) return
        submitting = true
        error = null
        val valueToSend = value
        scope.launch {
            try {
                when (val result = onSave(notice.ref, valueToSend)) {
                    is CredentialResult.Success -> {
                        // The ViewModel removes the card from the pending list on success.
                        expanded = false
                        error = null
                    }
                    is CredentialResult.Error -> {
                        error = result.message
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = "保存失败：${e.javaClass.simpleName}"
            } finally {
                // The write-only value is cleared from UI memory on every outcome.
                value = ""
                submitting = false
                inFlight.set(false)
            }
        }
    }

    OutlinedCard(
        colors = CardDefaults.outlinedCardColors(containerColor = cs.surfaceContainerHigh),
        border = BorderStroke(1.dp, cs.tertiary.copy(alpha = 0.7f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Filled.Lock, contentDescription = null, tint = cs.tertiary)
                Spacer(Modifier.width(8.dp))
                Column(Modifier.weight(1f)) {
                    Text("需要录入凭据", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "后端模型经网关请求你录入凭据（提醒不含凭据值）",
                        style = MaterialTheme.typography.labelSmall,
                        color = cs.onSurfaceVariant,
                    )
                }
                Surface(
                    shape = RoundedCornerShape(50),
                    color = cs.tertiaryContainer,
                    contentColor = cs.onTertiaryContainer,
                ) {
                    Text(
                        "待录入",
                        Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                        style = MaterialTheme.typography.labelSmall,
                    )
                }
            }
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = cs.surfaceVariant,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("凭据 ref", style = MaterialTheme.typography.labelMedium, color = cs.onSurfaceVariant)
                    Text(
                        notice.ref,
                        style = MaterialTheme.typography.titleMedium,
                        fontFamily = FontFamily.Monospace,
                        color = cs.tertiary,
                    )
                    if (notice.reason.isNotBlank()) {
                        Text("申请原因", style = MaterialTheme.typography.labelMedium, color = cs.onSurfaceVariant)
                        Text(
                            notice.reason.take(500),
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                    val sessionId = notice.caller?.sessionId
                    if (!sessionId.isNullOrEmpty()) {
                        Text(
                            "来源会话：${shortCallerSession(sessionId)}",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = cs.onSurfaceVariant,
                        )
                    }
                }
            }
            if (expanded) {
                OutlinedTextField(
                    value = notice.ref,
                    onValueChange = {},
                    readOnly = true,
                    label = { Text("凭据 ref（只读）") },
                    singleLine = true,
                    enabled = !submitting,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = value,
                    onValueChange = { input ->
                        if (input.length <= CredentialRules.MAX_VALUE_LENGTH) {
                            value = input
                            error = null
                        }
                    },
                    label = { Text("凭据值（密码方式）") },
                    supportingText = {
                        Text(
                            valueValidation
                                ?: "非空且非纯空白，长度 ≤8192；支持多行（PEM/私钥等换行原样保留），按原样发送到 POST /credentials，不回显、不记录日志。",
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
                Text(
                    "请求体只含 {ref, value}，不携带 allowBackendModelRead（由 Host 沿用默认/现有开关）；如需开启后端读取，请保存后用顶部锁形「录入凭据」完成高风险确认。",
                    style = MaterialTheme.typography.labelSmall,
                    color = cs.onSurfaceVariant,
                )
            }
            val err = error
            if (err != null) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = cs.errorContainer,
                    contentColor = cs.onErrorContainer,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(err, Modifier.padding(10.dp), style = MaterialTheme.typography.bodySmall)
                }
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (!expanded) {
                    Button(
                        onClick = {
                            expanded = true
                            error = null
                        },
                        enabled = !submitting,
                        modifier = Modifier.weight(1f).height(44.dp),
                    ) { Text("去录入") }
                    TextButton(onClick = { onIgnore() }, enabled = !submitting) { Text("忽略") }
                } else {
                    Button(
                        onClick = { submit() },
                        enabled = canSubmit,
                        modifier = Modifier.weight(1f).height(44.dp),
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
                        onClick = { collapse() },
                        enabled = !submitting,
                        modifier = Modifier.height(44.dp),
                    ) { Text("取消") }
                }
            }
            if (expanded) {
                TextButton(
                    onClick = { onIgnore() },
                    enabled = !submitting,
                    modifier = Modifier.align(Alignment.End),
                ) { Text("忽略本次提醒") }
            }
            Text(
                "凭据值只写不读、绝不回显或写入日志，保存后立即清空输入框；成功后卡片消失。「忽略」仅在本机本次通话内隐藏，不会清除 Host 侧提醒（网关 v1 无忽略端点），重新开始通话后如仍待处理会再次提醒。",
                style = MaterialTheme.typography.bodySmall,
                color = cs.onSurfaceVariant,
            )
        }
    }
}

private fun shortCallerSession(sessionId: String): String {
    if (sessionId.length <= 24) return sessionId
    return sessionId.take(12) + "…" + sessionId.takeLast(10)
}
