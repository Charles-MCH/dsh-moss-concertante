package com.mossconcertante.protocol

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class InteractionPayloadsTest {

    private val questionPayload = """
        {
          "questions": [
            {
              "id": "q1", "header": "Choose", "question": "Pick one", "detail": "Only one",
              "options": [{"label": "A", "description": "first"}, {"label": "B"}, {"label": "C"}],
              "multiSelect": false
            },
            {
              "id": "q2", "question": "Pick many",
              "options": [{"label": "X"}, {"label": "Y"}, {"label": "Z"}],
              "multiSelect": true
            }
          ],
          "wait": {"timeoutMs": 60000}
        }
    """.trimIndent()

    @Test
    fun parsesOriginalDshQuestionSchemaIncludingSingleAndMultiSelect() {
        val parsed = InteractionPayloads.parse("question", null, questionPayload)
        assertTrue(parsed is ParsedPayload.Questions)
        val qs = (parsed as ParsedPayload.Questions).questions
        assertEquals(2, qs.size)
        assertEquals("q1", qs[0].id)
        assertEquals("Choose", qs[0].header)
        assertEquals("Pick one", qs[0].question)
        assertEquals("Only one", qs[0].detail)
        assertFalse(qs[0].multiSelect)
        assertEquals(listOf("A", "B", "C"), qs[0].options.map { it.label })
        assertEquals("first", qs[0].options[0].description)
        assertNull(qs[0].options[1].description)
        assertTrue(qs[1].multiSelect)
        assertNull(qs[1].header)
    }

    @Test
    fun buildsExplicitCanonicalQuestionAnswerPreservingCustomText() {
        val qs = (InteractionPayloads.parse("question", null, questionPayload) as ParsedPayload.Questions).questions
        val selections = mapOf<String, Set<String>>(
            "q1" to setOf("A"),
            // Deliberately unordered; output must follow original option order.
            "q2" to setOf("Z", "X"),
        )
        val customs = mapOf("q2" to "  补充说明  ")
        assertTrue(InteractionPayloads.isAnswerComplete(qs, selections, customs))
        val answer = InteractionPayloads.buildQuestionAnswer(qs, selections, customs)!!
        assertEquals("question", answer.getString("kind"))
        val answers = answer.getJSONArray("answers")
        assertEquals(2, answers.length())
        val a0 = answers.getJSONObject(0)
        assertEquals("q1", a0.getString("id"))
        assertEquals(listOf("A"), a0.getJSONArray("selected").let { arr -> (0 until arr.length()).map { arr.getString(it) } })
        assertFalse(a0.has("custom"))
        val a1 = answers.getJSONObject(1)
        assertEquals("q2", a1.getString("id"))
        assertEquals(listOf("X", "Z"), a1.getJSONArray("selected").let { arr -> (0 until arr.length()).map { arr.getString(it) } })
        assertEquals("  补充说明  ", a1.getString("custom")) // forwarded verbatim, never trimmed
    }

    @Test
    fun omitsCustomWhenBlankAndValidatesCompleteness() {
        val qs = (InteractionPayloads.parse("question", null, questionPayload) as ParsedPayload.Questions).questions
        // Nothing selected → incomplete.
        assertFalse(InteractionPayloads.isAnswerComplete(qs, emptyMap(), emptyMap()))
        // Only first question answered → incomplete.
        assertFalse(InteractionPayloads.isAnswerComplete(qs, mapOf("q1" to setOf("B")), emptyMap()))
        // Whitespace-only custom text does not count as an answer.
        assertFalse(InteractionPayloads.isAnswerComplete(qs, mapOf("q1" to setOf("B")), mapOf("q2" to "   ")))
        // Custom text alone (no selection) counts for a question.
        assertTrue(InteractionPayloads.isAnswerComplete(qs, mapOf("q1" to setOf("B")), mapOf("q2" to "自由回答")))
        val answer = InteractionPayloads.buildQuestionAnswer(
            qs,
            mapOf("q1" to setOf("B"), "q2" to emptySet()),
            mapOf("q2" to "自由回答", "q1" to "   "),
        )!!
        val a0 = answer.getJSONArray("answers").getJSONObject(0)
        assertFalse(a0.has("custom"))
        assertTrue(a0.getJSONArray("selected").length() == 1)
        val a1 = answer.getJSONArray("answers").getJSONObject(1)
        assertEquals(0, a1.getJSONArray("selected").length())
        assertEquals("自由回答", a1.getString("custom"))
    }

    @Test
    fun singleSelectRejectsMultipleSelectionsAndUnknownLabelsAreDropped() {
        val qs = (InteractionPayloads.parse("question", null, questionPayload) as ParsedPayload.Questions).questions
        val bad = mapOf("q1" to setOf("A", "B"), "q2" to setOf("X"))
        assertFalse(InteractionPayloads.isAnswerComplete(qs, bad, emptyMap()))
        assertNull(InteractionPayloads.buildQuestionAnswer(qs, bad, emptyMap()))
        val answer = InteractionPayloads.buildQuestionAnswer(
            qs,
            mapOf("q1" to setOf("A", "not-an-option"), "q2" to setOf("X")),
            emptyMap(),
        )!!
        val a0 = answer.getJSONArray("answers").getJSONObject(0)
        assertEquals(listOf("A"), a0.getJSONArray("selected").let { arr -> (0 until arr.length()).map { arr.getString(it) } })
    }

    @Test
    fun freeFormQuestionWithoutOptionsRequiresCustomText() {
        val payload = """{"questions":[{"id":"q-free","question":"有什么要补充的？"}]}"""
        val qs = (InteractionPayloads.parse("question", null, payload) as ParsedPayload.Questions).questions
        assertTrue(qs[0].options.isEmpty())
        assertFalse(qs[0].multiSelect)
        assertFalse(InteractionPayloads.isAnswerComplete(qs, emptyMap(), emptyMap()))
        assertFalse(InteractionPayloads.isAnswerComplete(qs, emptyMap(), mapOf("q-free" to "  ")))
        assertTrue(InteractionPayloads.isAnswerComplete(qs, emptyMap(), mapOf("q-free" to "没有了")))
        val answer = InteractionPayloads.buildQuestionAnswer(qs, emptyMap(), mapOf("q-free" to "没有了"))!!
        val a = answer.getJSONArray("answers").getJSONObject(0)
        assertEquals("q-free", a.getString("id"))
        assertEquals(0, a.getJSONArray("selected").length())
        assertEquals("没有了", a.getString("custom"))
    }

    @Test
    fun invalidQuestionPayloadsAreReportedWithoutCrashing() {
        assertTrue(InteractionPayloads.parse("question", null, null) is ParsedPayload.Invalid)
        assertTrue(InteractionPayloads.parse("question", null, "not json") is ParsedPayload.Invalid)
        assertTrue(InteractionPayloads.parse("question", null, "{}") is ParsedPayload.Invalid)
        assertTrue(InteractionPayloads.parse("question", null, """{"questions":[]}""") is ParsedPayload.Invalid)
        val skipped = InteractionPayloads.parse(
            "question",
            null,
            """{"questions":[{"id":"","question":"x"},{"id":"q","options":[]}]}""",
        )
        assertTrue(skipped is ParsedPayload.Invalid)
        // One valid question among malformed entries is still usable.
        val mixed = InteractionPayloads.parse(
            "question",
            null,
            """{"questions":[{"id":"","question":"skip"},{"id":"q1","question":"ok","options":[{"label":"A"},{"label":""}]}]}""",
        ) as ParsedPayload.Questions
        assertEquals(1, mixed.questions.size)
        assertEquals(listOf("A"), mixed.questions[0].options.map { it.label })
    }

    @Test
    fun approvalSummaryUsesOriginalToolNameReasonAndParameterFields() {
        val payload = """
            {
              "toolName": "bash", "callId": "call_42", "reason": "run a command",
              "displayReason": "需要执行磁盘检查", "args": {"command": "df -h"}
            }
        """.trimIndent()
        val parsed = InteractionPayloads.parse("approval", "fallback-tool", payload) as ParsedPayload.Approval
        val info = parsed.info
        assertEquals("bash", info.toolName)
        assertEquals("call_42", info.callId)
        assertEquals("run a command", info.reason)
        assertEquals("需要执行磁盘检查", info.displayReason)
        assertNotNull(info.paramSummary)
        assertTrue(info.paramSummary!!.contains("\"args\""))
        assertTrue(info.paramSummary!!.contains("df -h"))
        assertTrue(info.rawPretty!!.contains("\"displayReason\""))
    }

    @Test
    fun approvalFallsBackToRequestToolNameAndHandlesUnknownOrMissingPayload() {
        val fromRequest = InteractionPayloads.parse("approval", "write_file", """{"callId":"c","reason":"r"}""") as ParsedPayload.Approval
        assertEquals("write_file", fromRequest.info.toolName)
        assertEquals("c", fromRequest.info.callId)
        assertEquals("r", fromRequest.info.reason)
        // callId/reason are already shown explicitly; there are no extra parameter fields.
        assertNull(fromRequest.info.paramSummary)

        // Unknown extra fields are preserved and surfaced verbatim as the parameter summary.
        val withExtra = InteractionPayloads.parse(
            "approval",
            "write_file",
            """{"callId":"c","reason":"r","permissions":{"path":"/tmp"},"extra":"value"}""",
        ) as ParsedPayload.Approval
        assertNotNull(withExtra.info.paramSummary)
        assertTrue(withExtra.info.paramSummary!!.contains("\"permissions\""))
        assertTrue(withExtra.info.paramSummary!!.contains("/tmp"))
        assertTrue(withExtra.info.paramSummary!!.contains("\"extra\""))

        val summaryField = InteractionPayloads.parse(
            "approval",
            null,
            """{"id":"a1","toolName":"bash","summary":"run a command"}""",
        ) as ParsedPayload.Approval
        assertEquals("bash", summaryField.info.toolName)
        assertTrue(summaryField.info.paramSummary!!.contains("run a command"))

        val empty = InteractionPayloads.parse("approval", null, null) as ParsedPayload.Approval
        assertEquals("（未提供工具名）", empty.info.toolName)
        assertNull(empty.info.paramSummary)
        assertNull(empty.info.rawPretty)

        val rawText = InteractionPayloads.parse("approval", "bash", "not-json") as ParsedPayload.Approval
        assertEquals("not-json", rawText.info.rawPretty)
        assertNull(rawText.info.paramSummary)
    }

    @Test
    fun approvalAnswersAreRestrictedToAllowedOnceOrRejected() {
        val allow = InteractionPayloads.buildApprovalAnswer(ApprovalOutcome.ALLOW_ONCE)
        assertEquals("approval", allow.getString("kind"))
        assertEquals("allowed-once", allow.getString("outcome"))
        assertEquals(2, allow.length())
        assertFalse(allow.has("remember"))
        val reject = InteractionPayloads.buildApprovalAnswer(ApprovalOutcome.REJECTED)
        assertEquals("rejected", reject.getString("outcome"))
        assertEquals(2, reject.length())
        assertFalse(reject.has("remember"))
        // Remember variants add only `remember:true`; never question answers/decision/requestId.
        val allowRemember = InteractionPayloads.buildApprovalAnswer(ApprovalOutcome.ALLOW_ONCE, remember = true)
        assertEquals("approval", allowRemember.getString("kind"))
        assertEquals("allowed-once", allowRemember.getString("outcome"))
        assertTrue(allowRemember.getBoolean("remember"))
        assertEquals(setOf("kind", "outcome", "remember"), allowRemember.keys().asSequence().toSet())
        val rejectRemember = InteractionPayloads.buildApprovalAnswer(ApprovalOutcome.REJECTED, remember = true)
        assertEquals("rejected", rejectRemember.getString("outcome"))
        assertTrue(rejectRemember.getBoolean("remember"))
        assertEquals(setOf("kind", "outcome", "remember"), rejectRemember.keys().asSequence().toSet())
        assertFalse(allowRemember.has("answers"))
        assertFalse(allowRemember.has("decision"))
        assertFalse(allowRemember.has("requestId"))
        assertEquals(setOf("allowed-once", "rejected"), ApprovalOutcome.values().map { it.wire }.toSet())
        // The only public outcome enum entries are the two permitted ones.
        assertEquals(2, ApprovalOutcome.values().size)
        val unknown = InteractionPayloads.parse("approval_request", null, "{}")
        assertTrue(unknown is ParsedPayload.Invalid)
    }

    @Test
    fun parsesHostIntentApprovalAndPlanReviewMetadataDefensively() {
        val raw = JSONObject(
            """
            {
              "kind": "approval",
              "approve": "Approve once",
              "reject": "Reject",
              "remember": {"approve": "Always approve", "reject": "Always reject"},
              "subject": {"name": "Refund #42", "icon": "receipt"},
              "display": "Refund 42 to the original card",
              "valid": true,
              "extra": "ignored"
            }
            """.trimIndent(),
        )
        val intent = InteractionPayloads.parseIntent(raw)!!
        assertEquals("approval", intent.kind)
        assertFalse(intent.isPlanReview)
        assertEquals("Approve once", intent.approve)
        assertEquals("Reject", intent.reject)
        assertEquals(IntentRemember("Always approve", "Always reject"), intent.remember)
        assertTrue(intent.canRemember)
        assertEquals("Refund #42", intent.subject)
        assertEquals("Refund 42 to the original card", intent.display)
        assertEquals(true, intent.valid)

        val plan = InteractionPayloads.parseIntent(
            JSONObject("""{"kind":"plan-review","approve":"Approve plan","reject":"Request changes","subject":"Plan A","display":{"steps":["a","b"]},"valid":false}"""),
        )!!
        assertTrue(plan.isPlanReview)
        assertFalse(plan.canRemember)
        assertEquals("Plan A", plan.subject)
        assertTrue(plan.display!!.contains("\"steps\""))
        assertEquals(false, plan.valid)

        // remember:null and malformed sub-fields never crash or invent capabilities.
        val noRemember = InteractionPayloads.parseIntent(JSONObject("""{"kind":"approval","approve":"A","reject":"R","remember":null,"valid":"yes"}"""))!!
        assertNull(noRemember.remember)
        assertFalse(noRemember.canRemember)
        assertNull(noRemember.valid)
        val emptyRemember = InteractionPayloads.parseIntent(JSONObject("""{"kind":"approval","remember":{}}"""))!!
        assertNotNull(emptyRemember.remember)
        assertTrue(emptyRemember.canRemember)
        assertNull(InteractionPayloads.parseIntent(null))
        assertNull(InteractionPayloads.parseIntent("not-an-object"))
        assertNull(InteractionPayloads.parseIntent(JSONObject("""{"kind":"other","approve":"A"}""")))
        assertNull(InteractionPayloads.parseIntent(JSONObject("""{"approve":"A"}""")))
    }

    @Test
    fun intentApprovalWithRetainedQuestionsStillParsesAsApprovalNotQuestion() {
        // Host keeps the original `questions` (including nested intent) on intent approvals,
        // with outer kind staying "approval": Android must use fixed approval buttons and
        // must not build question answers from those option labels.
        val payload = """
            {
              "questions": [
                {"id": "q1", "question": "Approve this intent?",
                 "options": [{"label": "Approve once"}, {"label": "Reject"}, {"label": "Always approve"}, {"label": "Always reject"}],
                 "intent": {"kind": "approval", "approve": "Approve once", "reject": "Reject",
                            "remember": {"approve": "Always approve", "reject": "Always reject"}, "valid": true}}
              ]
            }
        """.trimIndent()
        val parsed = InteractionPayloads.parse("approval", "voice_ask", payload)
        assertTrue(parsed is ParsedPayload.Approval)
        val answer = InteractionPayloads.buildApprovalAnswer(ApprovalOutcome.ALLOW_ONCE, remember = true)
        assertEquals(setOf("kind", "outcome", "remember"), answer.keys().asSequence().toSet())
        assertEquals("approval", answer.getString("kind"))
        assertEquals("allowed-once", answer.getString("outcome"))
        assertTrue(answer.getBoolean("remember"))
        assertFalse(answer.has("answers"))
    }

    @Test
    fun credentialRulesMirrorGatewayValidation() {
        assertNull(CredentialRules.validateRef("MY_SECRET"))
        assertNull(CredentialRules.validateRef("_A1"))
        assertNull(CredentialRules.validateRef("a".repeat(128)))
        assertNotNull(CredentialRules.validateRef(""))
        assertNotNull(CredentialRules.validateRef("1ABC"))
        assertNotNull(CredentialRules.validateRef("MY-SECRET"))
        assertNotNull(CredentialRules.validateRef("MY SECRET"))
        assertNotNull(CredentialRules.validateRef("A".repeat(129)))
        assertNotNull(CredentialRules.validateRef("密钥"))

        assertNull(CredentialRules.validateValue("x"))
        assertNull(CredentialRules.validateValue("  padded value  "))
        assertNull(CredentialRules.validateValue("v".repeat(8192)))
        assertNotNull(CredentialRules.validateValue(""))
        assertNotNull(CredentialRules.validateValue("   \t\n "))
        assertNotNull(CredentialRules.validateValue("v".repeat(8193)))
    }
}
