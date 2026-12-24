package com.mossconcertante.protocol

import org.json.JSONArray
import org.json.JSONObject

/**
 * Parsing / rendering models for the opaque `InteractionRequest.payload` (§3.1, §10.6).
 *
 * The gateway forwards the ORIGINAL DSH objects unchanged. In this repository:
 *  - question payload: `{ "questions": [{ id, question, detail?, header?,
 *    options?: [{ label, description? }], multiSelect? }], wait? }`
 *  - approval payload: `{ toolName?, callId?, reason?, displayReason?, ... }`
 *
 * Parsing is deliberately defensive: unknown extra fields are preserved in the raw
 * payload view, and malformed payloads never crash the UI.
 */
data class QuestionOption(val label: String, val description: String?)

data class QuestionItem(
    val id: String,
    val header: String?,
    val question: String,
    val detail: String?,
    val options: List<QuestionOption>,
    val multiSelect: Boolean,
)

data class ApprovalInfo(
    val toolName: String,
    val callId: String?,
    val reason: String?,
    val displayReason: String?,
    /** Pretty-printed original parameter/detail fields, when present. */
    val paramSummary: String?,
    /** Pretty-printed original payload (or raw text if it was not valid JSON). */
    val rawPretty: String?,
)

/** Host-normalized persistent labels paired behind the "remember" buttons (`intent.remember`). */
data class IntentRemember(val approve: String?, val reject: String?)

/**
 * Optional normalized intent of an approval-class pending interaction (Host
 * `UiPendingInteraction.intent`). `kind` is `"approval"` or `"plan-review"`. When
 * present, the card renders fixed approve/reject (+ remember) buttons and the answer is
 * the canonical `{kind:"approval", outcome, remember?}` payload — never question answer
 * text, even though the original `questions` payload is retained by the Host.
 */
data class InteractionIntent(
    val kind: String,
    val approve: String?,
    val reject: String?,
    val remember: IntentRemember?,
    val subject: String?,
    val display: String?,
    val valid: Boolean?,
) {
    val isPlanReview: Boolean get() = kind == "plan-review"
    /** Remember buttons are offered only when the Host supplied `intent.remember`. */
    val canRemember: Boolean get() = remember != null
}

sealed interface ParsedPayload {
    data class Questions(val questions: List<QuestionItem>) : ParsedPayload
    data class Approval(val info: ApprovalInfo) : ParsedPayload
    data class Invalid(val message: String, val rawPretty: String?) : ParsedPayload
}

enum class ApprovalOutcome(val wire: String) {
    ALLOW_ONCE("allowed-once"),
    REJECTED("rejected"),
}

object InteractionPayloads {
    private val APPROVAL_META_KEYS = setOf("toolName", "callId", "reason", "displayReason")
    private val APPROVAL_PARAM_KEYS = listOf(
        "args", "arguments", "parameters", "input", "params", "command", "summary", "details",
    )
    private const val MAX_PRETTY_CHARS = 24_000
    private const val MAX_INTENT_TEXT_CHARS = 4_000
    private const val MAX_INTENT_LABEL_CHARS = 2_000

    /**
     * Parses the optional Host `intent` object defensively. Returns null when absent,
     * not an object, or of an unknown kind. Unknown extra fields are ignored; malformed
     * sub-fields are dropped individually (never throws).
     */
    fun parseIntent(raw: Any?): InteractionIntent? {
        val obj = raw as? JSONObject ?: return null
        val kind = obj.opt("kind") as? String ?: return null
        if (kind != "approval" && kind != "plan-review") return null
        val approve = (obj.opt("approve") as? String)?.take(MAX_INTENT_LABEL_CHARS)
        val reject = (obj.opt("reject") as? String)?.take(MAX_INTENT_LABEL_CHARS)
        val remember: IntentRemember? = when (val r = obj.opt("remember")) {
            null, JSONObject.NULL -> null
            is JSONObject -> IntentRemember(
                approve = (r.opt("approve") as? String)?.take(MAX_INTENT_LABEL_CHARS),
                reject = (r.opt("reject") as? String)?.take(MAX_INTENT_LABEL_CHARS),
            )
            else -> null
        }
        val subject = when (val s = obj.opt("subject")) {
            is String -> s.take(MAX_INTENT_TEXT_CHARS)
            // Host InteractionIntent.subject is {name, icon?}; accept a plain string too.
            is JSONObject -> (s.opt("name") as? String)?.take(MAX_INTENT_TEXT_CHARS)
            else -> null
        }?.takeIf { it.isNotBlank() }
        val display = when (val d = obj.opt("display")) {
            is String -> d
            is JSONObject -> try { d.toString(2) } catch (_: Exception) { d.toString() }
            is JSONArray -> try { d.toString(2) } catch (_: Exception) { d.toString() }
            else -> null
        }?.take(MAX_INTENT_TEXT_CHARS)?.takeIf { it.isNotBlank() }
        val valid = obj.opt("valid") as? Boolean
        return InteractionIntent(kind, approve, reject, remember, subject, display, valid)
    }

    fun parse(kind: String, requestToolName: String?, payloadJson: String?): ParsedPayload {
        val obj: JSONObject? = payloadJson?.let {
            try {
                JSONObject(it)
            } catch (_: Exception) {
                null
            }
        }
        val rawPretty = payloadJson?.let { raw ->
            (obj?.toString(2) ?: raw).take(MAX_PRETTY_CHARS)
        }
        return when (kind) {
            "question" -> parseQuestions(obj, rawPretty)
            "approval" -> parseApproval(obj, requestToolName, rawPretty)
            else -> ParsedPayload.Invalid("未知交互类型：${kind.take(40)}", rawPretty)
        }
    }

    private fun parseQuestions(obj: JSONObject?, rawPretty: String?): ParsedPayload {
        if (obj == null) return ParsedPayload.Invalid("问题载荷为空或不是 JSON 对象", rawPretty)
        val array = obj.optJSONArray("questions")
            ?: return ParsedPayload.Invalid("问题载荷缺少 questions 数组", rawPretty)
        val out = ArrayList<QuestionItem>()
        for (i in 0 until array.length()) {
            val q = array.optJSONObject(i) ?: continue
            val id = q.opt("id") as? String ?: continue
            val question = q.opt("question") as? String ?: continue
            if (id.isEmpty()) continue
            val header = (q.opt("header") as? String)?.takeIf { it.isNotBlank() }
            val detail = (q.opt("detail") as? String)?.takeIf { it.isNotBlank() }
            val options = ArrayList<QuestionOption>()
            val rawOptions = q.optJSONArray("options")
            if (rawOptions != null) {
                for (j in 0 until rawOptions.length()) {
                    val o = rawOptions.optJSONObject(j) ?: continue
                    val label = o.opt("label") as? String ?: continue
                    if (label.isEmpty()) continue
                    val description = (o.opt("description") as? String)?.takeIf { it.isNotBlank() }
                    options.add(QuestionOption(label, description))
                }
            }
            val multiSelect = q.opt("multiSelect") as? Boolean ?: false
            out.add(QuestionItem(id, header, question, detail, options, multiSelect))
        }
        if (out.isEmpty()) return ParsedPayload.Invalid("问题载荷中没有可回答的问题", rawPretty)
        return ParsedPayload.Questions(out)
    }

    private fun parseApproval(
        obj: JSONObject?,
        requestToolName: String?,
        rawPretty: String?,
    ): ParsedPayload {
        val toolName = (obj?.opt("toolName") as? String)?.takeIf { it.isNotBlank() }
            ?: requestToolName?.takeIf { it.isNotBlank() }
            ?: "（未提供工具名）"
        val callId = (obj?.opt("callId") as? String)?.takeIf { it.isNotBlank() }
        val reason = (obj?.opt("reason") as? String)?.takeIf { it.isNotBlank() }
        val displayReason = (obj?.opt("displayReason") as? String)?.takeIf { it.isNotBlank() }

        var paramSummary: String? = null
        if (obj != null) {
            val subset = JSONObject()
            for (key in APPROVAL_PARAM_KEYS) {
                if (obj.has(key) && obj.opt(key) != null && obj.opt(key) != JSONObject.NULL) {
                    subset.put(key, obj.opt(key))
                }
            }
            if (subset.length() == 0) {
                // No well-known parameter key: surface every remaining original field verbatim.
                val it = obj.keys()
                while (it.hasNext()) {
                    val key = it.next()
                    if (key in APPROVAL_META_KEYS) continue
                    if (key == "id" && obj.opt(key) is String) continue
                    val value = obj.opt(key)
                    if (value != null && value != JSONObject.NULL) subset.put(key, value)
                }
            }
            if (subset.length() > 0) {
                paramSummary = (try {
                    subset.toString(2)
                } catch (_: Exception) {
                    subset.toString()
                }).take(MAX_PRETTY_CHARS)
            }
        }
        return ParsedPayload.Approval(
            ApprovalInfo(toolName, callId, reason, displayReason, paramSummary, rawPretty),
        )
    }

    /**
     * Builds the explicit `kind:"question"` InteractionAnswer (§3.1). `selected` labels
     * are emitted in the original option order; `custom` is forwarded verbatim (never
     * trimmed) when non-blank. Returns null if selections violate single-select rules.
     */
    fun buildQuestionAnswer(
        questions: List<QuestionItem>,
        selected: Map<String, Set<String>>,
        custom: Map<String, String>,
    ): JSONObject? {
        val answers = JSONArray()
        for (q in questions) {
            val chosen = selected[q.id].orEmpty()
            val labels = q.options.map { it.label }.filter { it in chosen }
            // Unknown labels are not real options; only valid single-select labels count.
            if (!q.multiSelect && labels.size > 1) return null
            val entry = JSONObject().put("id", q.id).put("selected", JSONArray(labels))
            val extra = custom[q.id]
            if (!extra.isNullOrBlank()) entry.put("custom", extra)
            answers.put(entry)
        }
        return JSONObject().put("kind", "question").put("answers", answers)
    }

    /**
     * Explicit `kind:"approval"` answer; only the two closed outcomes are ever produced.
     * When [remember] is true, adds `remember:true` (the Host maps it onto the original
     * intent labels; gateway passes it through). `remember` is omitted when false. No
     * question answer / decision / requestId fields are sent, so no extra field can be
     * rejected and intent approvals never submit free-form question answers.
     */
    fun buildApprovalAnswer(outcome: ApprovalOutcome, remember: Boolean = false): JSONObject {
        val json = JSONObject().put("kind", "approval").put("outcome", outcome.wire)
        if (remember) json.put("remember", true)
        return json
    }

    /** True when every question has at least one selected option or non-blank custom text. */
    fun isAnswerComplete(
        questions: List<QuestionItem>,
        selected: Map<String, Set<String>>,
        custom: Map<String, String>,
    ): Boolean {
        if (questions.isEmpty()) return false
        for (q in questions) {
            val chosen = selected[q.id].orEmpty()
            val validChosen = q.options.count { it.label in chosen }
            if (q.multiSelect) {
                if (validChosen == 0 && custom[q.id].isNullOrBlank()) return false
            } else {
                if (validChosen > 1) return false
                if (validChosen == 0 && custom[q.id].isNullOrBlank()) return false
            }
        }
        return true
    }
}

/** Client-side validation mirroring the gateway rules for POST /credentials (§3.1). */
object CredentialRules {
    private val REF_REGEX = Regex("^[A-Za-z_][A-Za-z0-9_]*$")
    const val MAX_REF_LENGTH = 128
    const val MAX_VALUE_LENGTH = 8192

    fun validateRef(ref: String): String? = when {
        ref.isEmpty() -> "请输入凭据 ref"
        ref.length > MAX_REF_LENGTH -> "ref 长度不能超过 128"
        !REF_REGEX.matches(ref) -> "ref 只能包含字母、数字、下划线，且不能以数字开头"
        else -> null
    }

    fun validateValue(value: String): String? = when {
        value.isEmpty() || value.isBlank() -> "凭据值不能为空或纯空白"
        value.length > MAX_VALUE_LENGTH -> "凭据值长度不能超过 8192"
        else -> null
    }
}
