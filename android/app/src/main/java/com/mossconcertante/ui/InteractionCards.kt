package com.mossconcertante.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mossconcertante.call.InteractionUi
import com.mossconcertante.protocol.ApprovalInfo
import com.mossconcertante.protocol.ApprovalOutcome
import com.mossconcertante.protocol.InteractionPayloads
import com.mossconcertante.protocol.InteractionIntent
import com.mossconcertante.protocol.ParsedPayload
import com.mossconcertante.protocol.QuestionItem
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * A pending interaction pushed by the gateway (`interaction` frame or snapshot).
 * Questions render the ORIGINAL DSH questions/options; approvals show the ORIGINAL tool
 * name, reason and parameter summary. Nothing here is derived from subtitles or receipts.
 */
@Composable
fun InteractionCard(
    ui: InteractionUi,
    onSubmitApproval: (ApprovalOutcome, Boolean) -> Unit,
    onSubmitQuestion: (JSONObject) -> Unit,
) {
    val req = ui.request
    val cs = MaterialTheme.colorScheme
    val intent = req.intent
    val parsed = remember(req.requestId, req.kind, req.toolName, req.payloadJson, intent) {
        InteractionPayloads.parse(req.kind, req.toolName, req.payloadJson)
    }
    val accent = when (req.kind) {
        "approval" -> cs.tertiary
        "question" -> cs.primary
        else -> cs.outline
    }
    val title = when {
        req.kind == "approval" && intent?.isPlanReview == true -> "计划审阅请求"
        req.kind == "approval" && intent != null -> "意图审批请求"
        req.kind == "approval" -> "工具审批请求"
        req.kind == "question" -> "需要你回答"
        else -> "交互请求"
    }
    val created = remember(req.createdAt) {
        if (req.createdAt > 0) {
            SimpleDateFormat("MM-dd HH:mm:ss", Locale.getDefault()).format(Date(req.createdAt))
        } else {
            ""
        }
    }
    OutlinedCard(
        colors = CardDefaults.outlinedCardColors(containerColor = cs.surfaceContainerHigh),
        border = BorderStroke(1.dp, accent.copy(alpha = 0.7f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    if (req.kind == "approval") Icons.Filled.Warning else Icons.Filled.Info,
                    contentDescription = null,
                    tint = accent,
                )
                Spacer(Modifier.width(8.dp))
                Column(Modifier.weight(1f)) {
                    Text(title, style = MaterialTheme.typography.titleMedium)
                    Text(
                        buildString {
                            append("来自会话 ")
                            append(if (req.sessionId.isNotBlank()) shortSessionId(req.sessionId) else "（未提供）")
                            if (created.isNotEmpty()) append(" · $created")
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = cs.onSurfaceVariant,
                    )
                }
            }
            when (parsed) {
                is ParsedPayload.Questions -> QuestionBody(
                    requestId = req.requestId,
                    questions = parsed.questions,
                    submitting = ui.submitting,
                    onSubmit = onSubmitQuestion,
                )
                is ParsedPayload.Approval -> ApprovalBody(
                    requestId = req.requestId,
                    info = parsed.info,
                    intent = intent,
                    submitting = ui.submitting,
                    onSubmit = onSubmitApproval,
                )
                is ParsedPayload.Invalid -> {
                    Text(parsed.message, style = MaterialTheme.typography.bodyMedium, color = cs.tertiary)
                    parsed.rawPretty?.let { RawBlock(it) }
                    Text(
                        "该交互载荷无法在本客户端作答，请在桌面端处理。",
                        style = MaterialTheme.typography.bodySmall,
                        color = cs.onSurfaceVariant,
                    )
                }
            }
            val error = ui.error
            if (error != null) {
                Surface(
                    color = cs.errorContainer,
                    contentColor = cs.onErrorContainer,
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        error,
                        Modifier.padding(10.dp),
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        }
    }
}

@Composable
private fun QuestionBody(
    requestId: String,
    questions: List<QuestionItem>,
    submitting: Boolean,
    onSubmit: (JSONObject) -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    var selections by remember(requestId) { mutableStateOf<Map<String, Set<String>>>(emptyMap()) }
    var customs by remember(requestId) { mutableStateOf<Map<String, String>>(emptyMap()) }
    val complete = InteractionPayloads.isAnswerComplete(questions, selections, customs)

    questions.forEachIndexed { index, q ->
        val chosen = selections[q.id].orEmpty()
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = cs.surfaceVariant,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                if (q.header != null) {
                    Text(
                        q.header,
                        style = MaterialTheme.typography.labelMedium,
                        color = cs.primary,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
                Text("${index + 1}. ${q.question}", style = MaterialTheme.typography.titleSmall)
                if (q.detail != null) {
                    Text(q.detail, style = MaterialTheme.typography.bodySmall, color = cs.onSurfaceVariant)
                }
                if (q.options.isNotEmpty()) {
                    if (q.multiSelect) {
                        Text(
                            "可多选",
                            style = MaterialTheme.typography.labelSmall,
                            color = cs.onSurfaceVariant,
                        )
                    }
                    q.options.forEach { opt ->
                        val isSelected = opt.label in chosen
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(9.dp))
                                .clickable(enabled = !submitting) {
                                    val next: Set<String> = if (q.multiSelect) {
                                        if (isSelected) chosen - opt.label else chosen + opt.label
                                    } else {
                                        if (isSelected) emptySet() else setOf(opt.label)
                                    }
                                    selections = selections + (q.id to next)
                                }
                                .padding(vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (q.multiSelect) {
                                Checkbox(checked = isSelected, onCheckedChange = null, enabled = !submitting)
                            } else {
                                RadioButton(selected = isSelected, onClick = null, enabled = !submitting)
                            }
                            Spacer(Modifier.width(6.dp))
                            Column(Modifier.weight(1f)) {
                                Text(opt.label, style = MaterialTheme.typography.bodyMedium)
                                if (opt.description != null) {
                                    Text(
                                        opt.description,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = cs.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                }
                OutlinedTextField(
                    value = customs[q.id].orEmpty(),
                    onValueChange = { value -> customs = customs + (q.id to value) },
                    label = {
                        Text(if (q.options.isEmpty()) "回答（必填）" else "补充 / 自定义文本（可选）")
                    },
                    enabled = !submitting,
                    maxLines = 4,
                    modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                )
            }
        }
    }

    Button(
        onClick = {
            val answer = InteractionPayloads.buildQuestionAnswer(questions, selections, customs)
            if (answer != null && complete) onSubmit(answer)
        },
        enabled = complete && !submitting,
        modifier = Modifier.fillMaxWidth().height(48.dp),
    ) {
        if (submitting) {
            CircularProgressIndicator(
                Modifier.size(18.dp),
                strokeWidth = 2.dp,
                color = LocalContentColor.current,
            )
            Spacer(Modifier.width(8.dp))
        }
        Text(if (submitting) "提交中…" else "提交回答")
    }
    Text(
        "答案将直接提交到 Host 的原始交互；语音、字幕与播放回执不会代替你作答。单选点选，多选可勾选多项；补充文本按原文转发。",
        style = MaterialTheme.typography.bodySmall,
        color = cs.onSurfaceVariant,
    )
}

@Composable
private fun ApprovalBody(
    requestId: String,
    info: ApprovalInfo,
    intent: InteractionIntent?,
    submitting: Boolean,
    onSubmit: (ApprovalOutcome, Boolean) -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    var showRaw by remember(requestId) { mutableStateOf(false) }
    val isIntent = intent != null
    val canRemember = intent?.canRemember == true
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = cs.surfaceVariant,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("原始工具名", style = MaterialTheme.typography.labelMedium, color = cs.onSurfaceVariant)
            Text(
                info.toolName,
                style = MaterialTheme.typography.titleMedium,
                fontFamily = FontFamily.Monospace,
                color = cs.tertiary,
            )
            val callId = info.callId
            if (callId != null) {
                Text(
                    "callId: $callId",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = cs.onSurfaceVariant,
                )
            }
            val display = info.displayReason
            val reason = info.reason
            if (display != null || reason != null) {
                Spacer(Modifier.height(2.dp))
                Text("审批说明", style = MaterialTheme.typography.labelMedium, color = cs.onSurfaceVariant)
                if (display != null) {
                    Text(display, style = MaterialTheme.typography.bodyMedium)
                }
                if (reason != null && reason != display) {
                    Text(
                        if (display != null) "原始 reason：$reason" else reason,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
            val params = info.paramSummary
            if (params != null) {
                Spacer(Modifier.height(2.dp))
                Text(
                    "参数 / 详情摘要（原始载荷字段）",
                    style = MaterialTheme.typography.labelMedium,
                    color = cs.onSurfaceVariant,
                )
                RawBlock(params, background = cs.surface)
            } else {
                Text(
                    "原始审批载荷未包含可展示的参数摘要；可展开原始载荷查看全部内容。",
                    style = MaterialTheme.typography.bodySmall,
                    color = cs.onSurfaceVariant,
                )
            }
        }
    }

    if (intent != null) {
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = cs.tertiaryContainer,
            contentColor = cs.onTertiaryContainer,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    if (intent.isPlanReview) "计划审阅（plan-review）" else "意图审批（approval）",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                val subject = intent.subject
                if (subject != null) {
                    Text("对象：$subject", style = MaterialTheme.typography.bodyMedium)
                }
                val display = intent.display
                if (display != null) {
                    Text(display, style = MaterialTheme.typography.bodyMedium)
                }
                Text(
                    "Host intent 标签：批准「${(intent.approve ?: "—").take(80)}」 · 拒绝「${(intent.reject ?: "—").take(80)}」",
                    style = MaterialTheme.typography.labelSmall,
                    color = cs.onTertiaryContainer.copy(alpha = 0.85f),
                )
                if (intent.valid == false) {
                    Text(
                        "Host 标记该 intent.valid=false（原始选项标签无法唯一映射）；提交可能被 Host 拒绝。",
                        style = MaterialTheme.typography.bodySmall,
                        color = cs.error,
                    )
                }
                Text(
                    "固定审批按钮：只提交 {kind:\"approval\", outcome, remember?}，由 Host 映射回原始 intent 标签；不会发送问题选项/答案文本。",
                    style = MaterialTheme.typography.labelSmall,
                    color = cs.onTertiaryContainer.copy(alpha = 0.85f),
                )
            }
        }
    }

    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        OutlinedButton(
            onClick = { onSubmit(ApprovalOutcome.REJECTED, false) },
            enabled = !submitting,
            modifier = Modifier.weight(1f).height(48.dp),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = cs.error),
            border = BorderStroke(1.dp, cs.error.copy(alpha = 0.6f)),
        ) { Text("拒绝") }
        Button(
            onClick = { onSubmit(ApprovalOutcome.ALLOW_ONCE, false) },
            enabled = !submitting,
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
            Text(if (submitting) "提交中…" else if (isIntent) "批准" else "批准一次")
        }
    }
    if (canRemember) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlinedButton(
                onClick = { onSubmit(ApprovalOutcome.REJECTED, true) },
                enabled = !submitting,
                modifier = Modifier.weight(1f).height(48.dp),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = cs.error),
                border = BorderStroke(1.dp, cs.error.copy(alpha = 0.6f)),
            ) { Text("拒绝并记住") }
            Button(
                onClick = { onSubmit(ApprovalOutcome.ALLOW_ONCE, true) },
                enabled = !submitting,
                modifier = Modifier.weight(1f).height(48.dp),
            ) { Text("批准并记住") }
        }
        Text(
            "“记住”按钮会在应答中携带 remember:true，由 Host 映射为原始 intent 的持久选项；不改变本次批准范围外任何内容。",
            style = MaterialTheme.typography.bodySmall,
            color = cs.onSurfaceVariant,
        )
    }
    TextButton(onClick = { showRaw = !showRaw }, enabled = !submitting) {
        Text(if (showRaw) "收起原始审批载荷" else "查看原始审批载荷")
    }
    if (showRaw) {
        info.rawPretty?.let { RawBlock(it) }
    }
    Text(
        if (isIntent) {
            "意图审批只能通过固定按钮作答；不会把原始 questions 的选项文本当作答案提交。字幕、语音、播放回执与任何回执都不参与授权或自动批准。"
        } else {
            "只有你的明确点击才会提交：批准仅对本次调用生效（allowed-once）；字幕、语音、播放回执与任何回执都不参与授权或自动批准。"
        },
        style = MaterialTheme.typography.bodySmall,
        color = cs.onSurfaceVariant,
    )
}

@Composable
private fun RawBlock(text: String, background: Color = MaterialTheme.colorScheme.surface) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = background,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            text,
            Modifier.padding(10.dp),
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
            lineHeight = 17.sp,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

private fun shortSessionId(id: String): String {
    if (id.length <= 22) return id
    return id.take(10) + "…" + id.takeLast(8)
}
