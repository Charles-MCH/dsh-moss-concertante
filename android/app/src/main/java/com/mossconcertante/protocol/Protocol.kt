package com.mossconcertante.protocol

import org.json.JSONArray
import org.json.JSONObject
import java.util.Base64

/**
 * Wire protocol v1 (`moss-concertante.v1`) constants and frame codecs.
 *
 * Everything in this file is pure Kotlin/JVM (no Android framework types) so it can be
 * covered by fast JVM unit tests. See docs/client-protocol.md §4 for the frame table.
 *
 * Security: nothing in this file logs frame contents. Audio payloads, tokens and
 * credential values must never reach logcat.
 */
object Protocol {
    const val WS_SUBPROTOCOL = "moss-concertante.v1"

    /** Uplink PCM16 mono frame size: 640 bytes = 320 samples = 20 ms at 16 kHz. */
    const val UPLINK_FRAME_BYTES = 640
    const val MAX_UPLINK_FRAME_BYTES = 1024
    const val UPLINK_SAMPLE_RATE = 16_000
    const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L

    // Downlink frame types.
    const val TYPE_STATE = "state"
    const val TYPE_TRANSCRIPT = "transcript"
    const val TYPE_AUDIO = "audio"
    const val TYPE_AUDIO_END = "audioEnd"
    const val TYPE_INTERACTION = "interaction"
    const val TYPE_INTERACTION_RESOLVED = "interactionResolved"
    const val TYPE_CREDENTIAL_REQUEST = "credential-request"
    const val TYPE_CREDENTIAL_REQUEST_RESOLVED = "credentialRequestResolved"
    const val TYPE_PONG = "pong"
    const val TYPE_ERROR = "error"

    // Uplink frame types.
    const val TYPE_PLAYED = "played"
    const val TYPE_PLAYED_RUN = "playedRun"
    const val TYPE_INTERRUPT = "interrupt"
    const val TYPE_MUTE = "mute"
    const val TYPE_PING = "ping"
    /** Compact phone-side uplink/capture counters reported to the Host (see ClientDiagnosticsReport). */
    const val TYPE_CLIENT_DIAGNOSTICS = "client-diagnostics"

    // Server error codes (§5.1).
    const val ERR_BAD_JSON = "bad-json"
    const val ERR_BAD_FRAME = "bad-frame"
    const val ERR_AUDIO_SEQ = "audio-seq"
    const val ERR_AUDIO_INVALID = "audio-invalid"
    const val ERR_UNAUTHORIZED = "unauthorized"
    const val ERR_INTERNAL = "internal"

    // WebSocket close codes (§5.2).
    const val CLOSE_UNAUTHORIZED = 4401
    const val CLOSE_NORMAL = 1000
    const val CLOSE_GOING_AWAY = 1001
    const val CLOSE_TOO_BIG = 1009

    val CALL_STATES = setOf("idle", "connecting", "attached", "paused", "reconnecting", "offline", "error")

    /**
     * Gateway-side sanitization bounds for `credential-request` notices
     * (`sanitizeCredentialNotice` in src/gateway/server.ts). The client re-applies the
     * same bounds defensively when decoding: requestId/ref are rejected when out of
     * range (or when ref violates the credential grammar), reason/caller fields are
     * clipped. Reminders never carry a credential value.
     */
    const val CREDENTIAL_REQUEST_ID_MAX_CHARS = 200
    const val CREDENTIAL_REF_MAX_CHARS = 128
    const val CREDENTIAL_REASON_MAX_CHARS = 500
    const val CREDENTIAL_CALLER_FIELD_MAX_CHARS = 200

    /** Server call states that may legitimately appear in a `state` frame. */
    fun isKnownCallState(state: String): Boolean = state in CALL_STATES
}

/** A pending interaction as sent by the gateway (`InteractionRequest`, §3.1). */
data class InteractionRequest(
    val requestId: String,
    val kind: String,
    val sessionId: String,
    val toolName: String?,
    /** Raw `payload` serialized as JSON text (or the raw string if Host sent a JSON string). */
    val payloadJson: String?,
    val createdAt: Long,
    /**
     * Optional Host-normalized intent (`UiPendingInteraction.intent`) for approval-class
     * entries. `kind` stays `"approval"` in the outer request; this drives fixed
     * approve/reject (+remember) buttons instead of question answers.
     */
    val intent: InteractionIntent? = null,
)

/**
 * Audit-only caller identity attached to a credential reminder (`caller` on the wire).
 * Never contains a credential value; each field is clipped to 200 chars by the gateway.
 */
data class CredentialCaller(
    val agentId: String? = null,
    val sessionId: String? = null,
    val callId: String? = null,
    val rootCallId: String? = null,
) {
    val isEmpty: Boolean
        get() = agentId == null && sessionId == null && callId == null && rootCallId == null
}

/**
 * Client-safe uplink source summary from a tailored `state` frame (`state.uplink`).
 * Deliberately ONLY the opaque selected connection id and mode enum — the Host never
 * sends remote addresses, auth kinds or device labels here.
 */
data class UplinkSelection(
    /** Connection id currently feeding MOSS, or null when no source is selected. */
    val selectedConnectionId: Int? = null,
    /** `none` | `single` | `arbitrated`. */
    val mode: String,
)

/** Decoded server -> client frames (§4.2). */
sealed interface ServerFrame {
    /**
     * Call-state frame. Optional gateway metadata (M-2/M-3): [callEpoch] is the monotonic
     * call generation (echoed on call.start responses and used as `expectedEpoch` when
     * hanging up), [callId] the Host call id, and [recoverable] is true while the state is
     * a recoverable in-progress condition (e.g. Host reconfigure backoff). All default to
     * the historical `{type:"state",state}` shape.
     */
    data class State(
        val state: String,
        val callEpoch: Int? = null,
        val callId: String? = null,
        val recoverable: Boolean = false,
        /**
         * Per-connection mute state of THIS WebSocket connection (`state.muted` on the
         * wire). Hosts with per-connection mute send a boolean; older Hosts omit the field
         * and this stays null, in which case the client keeps its local mute state.
         * Non-boolean values are treated like an absent field (never coerced).
         */
        val muted: Boolean? = null,
        /**
         * This connection's own explicit WS mute flag (`state.explicitMuted`). This is what
         * the local mute switch/UI reconciles against. Absent on older Hosts, in which case
         * [muted] is used as the explicit per-connection value (pre-global-layer contract).
         */
        val explicitMuted: Boolean? = null,
        /**
         * Legacy Host-wide mute layer (`state.globalMuted`, set by HTTP /control/mute or the
         * RPC call.mute action). Reported for diagnostics; the effective uplink state is
         * already folded into [muted]. Absent on older Hosts.
         */
        val globalMuted: Boolean? = null,
        /** This WS connection's gateway id (`state.connectionId`); null on older Hosts. */
        val connectionId: Int? = null,
        /**
         * Which connection currently feeds MOSS (`state.uplink`): only the selected connection id
         * and the arbitration mode enum. Absent on older Hosts -> UI shows "not reported".
         */
        val uplink: UplinkSelection? = null,
    ) : ServerFrame
    /**
     * One transcript caption. [turn] is the optional Host **string** turn key (wire shape:
     * `turn?: string`, e.g. `"1"`, `"11"` — the raw MOSS `data.turn`). When present, the client
     * replaces the existing bubble for the same `(role, turn)` in place with the newest text
     * (final version / updated draft) instead of appending another bubble. Absent (older Hosts
     * / frames without a turn) keeps the historical append semantics deduplicated by
     * `(role, text, at)`. Parsing is lenient: a JSON number is converted to its string form.
     */
    data class Transcript(val role: String, val text: String, val at: Long, val turn: String? = null) : ServerFrame
    /**
     * Downlink audio chunk. [last] is the gateway's chunk-level terminal flag (recorded only).
     * [scopeEnd] (H-1 follow-up) is true on the last chunk of a playback scope: the Host saw
     * `audio.done` and all audio of this scope has now been delivered, even though [last] may
     * be false and the run may legitimately continue with another scope later. Absent/false
     * keeps the historical behaviour (completion waits for the terminal `audioEnd`).
     * [dropped] (M-4 × scopeEnd) is the gateway's backpressure drop count for this run,
     * attached to the audio frame (typically the `scopeEnd:true` frame of a slow connection):
     * how many audio chunks of this run were dropped before/around this frame. 0 means absent
     * or no drops. A value > 0 taints the run (never a `playedRun`), exactly like
     * `audioEnd.dropped > 0`. Parsing is lenient: a missing/non-integer/negative value is 0.
     */
    data class Audio(
        val data: String,
        val sampleRate: Int,
        val chunkId: String,
        val runId: String,
        val turnId: String,
        val last: Boolean,
        val scopeEnd: Boolean = false,
        val dropped: Int = 0,
    ) : ServerFrame
    /**
     * Terminal audio marker for a run. [dropped] is the gateway's optional backpressure
     * count (M-4): how many audio chunks of this run it dropped before sending audioEnd.
     * 0 means the field was absent (old shape / no drops).
     */
    data class AudioEnd(val runId: String, val dropped: Int = 0) : ServerFrame
    data class Interaction(val request: InteractionRequest) : ServerFrame
    data class InteractionResolved(val requestId: String) : ServerFrame
    /**
     * `credential-request`: the backend model asks the owner to enter a credential. The
     * wire frame is `{type:"credential-request", request:{requestId, ref, reason, caller?,
     * createdAt?, lastRequestedAt?, notifyCount?}}`; only sanitized reminder metadata is
     * kept (never a credential value). requestId≤200, ref≤128, reason≤500 (clipped),
     * caller fields≤200 each (clipped).
     */
    data class CredentialRequest(
        val requestId: String,
        val ref: String,
        val reason: String,
        val caller: CredentialCaller? = null,
        val createdAt: Long? = null,
        val lastRequestedAt: Long? = null,
        val notifyCount: Long? = null,
    ) : ServerFrame
    /** `credentialRequestResolved{requestId, ref}`: the reminder was cleared on the Host. */
    data class CredentialRequestResolved(val requestId: String, val ref: String) : ServerFrame
    data class Pong(val t: Double?) : ServerFrame
    data class ServerError(val code: String, val message: String) : ServerFrame
    /**
     * Frame could not be parsed or violated the schema; safe to drop and continue.
     * [runId] is populated for malformed `audio` frames when a non-empty string `runId`
     * could be extracted, so the playback ledger can taint that run and refuse a false
     * `playedRun` when its `audioEnd` arrives later.
     */
    data class Malformed(val reason: String, val runId: String? = null) : ServerFrame
    data class Unknown(val type: String) : ServerFrame
}

/**
 * Client -> server frame encoders. Every method returns a single-line JSON object
 * (UTF-8 text frame). Field names and value types mirror §4.3 exactly.
 */
object Wire {

    /**
     * `{"type":"audio","seq":N,"data":"<canonical standard base64>"}`
     *
     * `data` uses RFC 4648 standard alphabet WITH `=` padding, no whitespace.
     * PCM must be non-empty, even length and at most 1024 bytes (PCM16LE mono 16 kHz).
     */
    fun encodeAudio(seq: Long, pcm: ByteArray): String {
        require(seq in 0..Protocol.MAX_SAFE_INTEGER) { "seq out of safe-integer range" }
        require(pcm.isNotEmpty() && pcm.size % 2 == 0 && pcm.size <= Protocol.MAX_UPLINK_FRAME_BYTES) {
            "audio frame must be non-empty, even-length PCM16 and <= 1024 bytes"
        }
        val data = Base64.getEncoder().encodeToString(pcm)
        return JSONObject()
            .put("type", Protocol.TYPE_AUDIO)
            .put("seq", seq)
            .put("data", data)
            .toString()
    }

    /** `{"type":"played","runId":...,"turnId":...,"chunkId":...}` — only after true completion. */
    fun encodePlayed(runId: String, turnId: String, chunkId: String): String {
        require(chunkId.isNotEmpty()) { "chunkId must be non-empty" }
        return JSONObject()
            .put("type", Protocol.TYPE_PLAYED)
            .put("runId", runId)
            .put("turnId", turnId)
            .put("chunkId", chunkId)
            .toString()
    }

    /**
     * `{"type":"playedRun","runId":...,"turnId"?:...}`. `turnId` is echoed when known
     * (non-empty); it is omitted for runs that never delivered any audio chunk.
     */
    fun encodePlayedRun(runId: String, turnId: String?): String {
        require(runId.isNotEmpty()) { "runId must be non-empty" }
        val json = JSONObject().put("type", Protocol.TYPE_PLAYED_RUN).put("runId", runId)
        if (!turnId.isNullOrEmpty()) json.put("turnId", turnId)
        return json.toString()
    }

    /**
     * `{"type":"interrupt","playedMs":...,"runId"?:...,"turnId"?:...}`.
     * `playedMs` is the actually rendered duration of the interrupted run, never queued audio.
     */
    fun encodeInterrupt(playedMs: Long, runId: String?, turnId: String?): String {
        require(playedMs >= 0) { "playedMs must be non-negative" }
        val json = JSONObject().put("type", Protocol.TYPE_INTERRUPT).put("playedMs", playedMs)
        if (!runId.isNullOrEmpty()) json.put("runId", runId)
        if (!turnId.isNullOrEmpty()) json.put("turnId", turnId)
        return json.toString()
    }

    /** `{"type":"mute","muted":<bool>}` (§4.3). */
    fun encodeMute(muted: Boolean): String =
        JSONObject().put("type", Protocol.TYPE_MUTE).put("muted", muted).toString()

    /** `{"type":"ping","t":<epoch ms>}` (§4.3). */
    fun encodePing(t: Long): String =
        JSONObject().put("type", Protocol.TYPE_PING).put("t", t).toString()

    /**
     * `{"type":"client-diagnostics","schema":"moss-concertante/client-diagnostics/v1","v":1,
     * "final":<bool>,"at":<epoch ms>,"uptimeMs":<ms>,"uplink":{...},"capture":{...}}`
     *
     * Periodic (every 2 s while ready) and final snapshot of the phone's compact uplink/capture
     * counters. Counts only — never audio, transcripts, tokens or device names.
     */
    fun encodeClientDiagnostics(report: ClientDiagnosticsReport): String = report.encode()
}

/**
 * Server frame parsing. Never throws on hostile/malformed input: returns
 * [ServerFrame.Malformed] or [ServerFrame.Unknown] instead.
 */
object ServerFrames {

    fun parse(text: String): ServerFrame {
        val obj = try {
            JSONObject(text)
        } catch (_: Exception) {
            return ServerFrame.Malformed("bad-json")
        }
        val type = obj.stringOrNull("type") ?: return ServerFrame.Malformed("missing-type")
        return try {
            when (type) {
                Protocol.TYPE_STATE -> {
                    val state = obj.stringOrNull("state")
                    if (state.isNullOrEmpty()) {
                        ServerFrame.Malformed("bad-state")
                    } else {
                        val epochRaw = obj.opt("callEpoch") as? Number
                        val callEpoch = epochRaw?.let { n ->
                            val d = n.toDouble()
                            if (d.isFinite() && d >= 0.0 && d == Math.floor(d) && d <= Int.MAX_VALUE.toDouble()) d.toInt() else null
                        }
                        val callId = (obj.opt("callId") as? String)?.takeIf { it.isNotEmpty() }
                        val recoverable = obj.opt("recoverable") as? Boolean ?: false
                        // Connection-scoped mute: only a strict JSON boolean is accepted;
                        // absent / non-boolean (old Host) stays null -> keep local state.
                        val muted = obj.opt("muted") as? Boolean
                        val explicitMuted = obj.opt("explicitMuted") as? Boolean
                        val globalMuted = obj.opt("globalMuted") as? Boolean
                        val connectionId = (obj.opt("connectionId") as? Number)?.let { raw ->
                            val d = raw.toDouble()
                            if (d.isFinite() && d >= 1.0 && d == Math.floor(d) && d <= Int.MAX_VALUE.toDouble()) d.toInt() else null
                        }
                        // Uplink source summary: strict. Missing / malformed uplink -> null (old Host
                        // behaviour: UI shows "not reported") rather than inventing a source.
                        val uplink: UplinkSelection? = run {
                            val u = obj.optJSONObject("uplink") ?: return@run null
                            val mode = u.opt("mode") as? String
                            if (mode != "none" && mode != "single" && mode != "arbitrated") return@run null
                            var selected: Int? = null
                            if (u.has("selectedConnectionId") && !u.isNull("selectedConnectionId")) {
                                val raw = u.opt("selectedConnectionId") as? Number ?: return@run null
                                val d = raw.toDouble()
                                if (!d.isFinite() || d < 1.0 || d != Math.floor(d) || d > Int.MAX_VALUE.toDouble()) {
                                    return@run null
                                }
                                selected = d.toInt()
                            }
                            UplinkSelection(selected, mode)
                        }
                        ServerFrame.State(
                            state, callEpoch, callId, recoverable, muted, explicitMuted, globalMuted,
                            connectionId, uplink,
                        )
                    }
                }

                Protocol.TYPE_TRANSCRIPT -> {
                    val role = obj.stringOrNull("role")
                    val body = obj.stringOrNull("text")
                    if (role == null || body == null) ServerFrame.Malformed("bad-transcript")
                    else {
                        val at = (obj.opt("at") as? Number)?.toLong() ?: 0L
                        // Optional `turn`: on the wire it is a STRING (raw MOSS turn id, e.g.
                        // "1", "11"). Parsing is lenient: a non-empty string is kept verbatim,
                        // a finite JSON number is converted to its string form, and anything
                        // else (missing/null/empty/non-finite/bool/object/array) is ignored as
                        // null — never making the transcript frame malformed.
                        val turn: String? = when (val rawTurn = obj.opt("turn")) {
                            is String -> rawTurn.takeIf { it.isNotEmpty() }
                            is Number -> {
                                val d = rawTurn.toDouble()
                                if (d.isFinite()) {
                                    if (d == Math.floor(d) && Math.abs(d) <= Long.MAX_VALUE.toDouble()) {
                                        d.toLong().toString()
                                    } else {
                                        rawTurn.toString()
                                    }
                                } else {
                                    null
                                }
                            }
                            else -> null
                        }
                        ServerFrame.Transcript(role, body, at, turn)
                    }
                }

                Protocol.TYPE_AUDIO -> parseAudio(obj)

                Protocol.TYPE_AUDIO_END -> {
                    val runId = obj.stringOrNull("runId")
                    if (runId.isNullOrEmpty()) {
                        ServerFrame.Malformed("bad-audio-end")
                    } else {
                        val rawDropped = obj.opt("dropped")
                        val dropped: Int? = when {
                            rawDropped == null -> 0
                            rawDropped is Number -> {
                                val d = rawDropped.toDouble()
                                if (d.isFinite() && d >= 0.0 && d == Math.floor(d) && d <= Int.MAX_VALUE.toDouble()) {
                                    d.toInt()
                                } else {
                                    null
                                }
                            }
                            else -> null
                        }
                        if (dropped == null) ServerFrame.Malformed("bad-audio-end-dropped")
                        else ServerFrame.AudioEnd(runId, dropped)
                    }
                }

                Protocol.TYPE_INTERACTION -> {
                    val req = obj.optJSONObject("req")
                    val parsed = req?.let { parseInteraction(it) }
                    if (parsed == null) ServerFrame.Malformed("bad-interaction")
                    else ServerFrame.Interaction(parsed)
                }

                Protocol.TYPE_INTERACTION_RESOLVED -> {
                    val id = obj.stringOrNull("requestId")
                    if (id.isNullOrEmpty()) ServerFrame.Malformed("bad-interaction-resolved")
                    else ServerFrame.InteractionResolved(id)
                }

                Protocol.TYPE_CREDENTIAL_REQUEST -> parseCredentialRequest(obj)

                Protocol.TYPE_CREDENTIAL_REQUEST_RESOLVED -> {
                    val requestId = (obj.opt("requestId") as? String)?.trim().orEmpty()
                    val ref = (obj.opt("ref") as? String)?.trim().orEmpty()
                    if (!isValidCredentialRequestId(requestId) || !isValidCredentialRef(ref)) {
                        ServerFrame.Malformed("bad-credential-request-resolved")
                    } else {
                        ServerFrame.CredentialRequestResolved(requestId, ref)
                    }
                }

                Protocol.TYPE_PONG -> {
                    val t = obj.opt("t") as? Number
                    ServerFrame.Pong(t?.toDouble()?.takeIf { it.isFinite() })
                }

                Protocol.TYPE_ERROR -> {
                    val code = obj.stringOrNull("code")
                    val message = obj.stringOrNull("message") ?: ""
                    if (code.isNullOrEmpty()) ServerFrame.Malformed("bad-error")
                    else ServerFrame.ServerError(code, message)
                }

                else -> ServerFrame.Unknown(type)
            }
        } catch (_: Exception) {
            ServerFrame.Malformed("parse-error")
        }
    }

    private fun parseAudio(obj: JSONObject): ServerFrame {
        // Extract runId before any other validation so a malformed audio frame can still
        // taint its run. Without this, audioEnd would look like a zero-chunk run and
        // produce a false playedRun even though audio was dropped.
        val rawRunId = obj.stringOrNull("runId")?.takeIf { it.isNotEmpty() }
        fun malformed(reason: String): ServerFrame = ServerFrame.Malformed(reason, rawRunId)
        val data = obj.stringOrNull("data") ?: return malformed("bad-audio-data")
        val chunkId = obj.stringOrNull("chunkId") ?: return malformed("bad-audio-chunk")
        val runId = rawRunId ?: return malformed("bad-audio-run")
        val turnId = obj.stringOrNull("turnId") ?: return malformed("bad-audio-turn")
        if (chunkId.isEmpty()) return malformed("bad-audio-id")
        val rateRaw = obj.opt("sampleRate") as? Number ?: return malformed("bad-audio-rate")
        val rateDouble = rateRaw.toDouble()
        if (!rateDouble.isFinite() || rateDouble <= 0.0 || rateDouble != Math.floor(rateDouble) ||
            rateDouble > Int.MAX_VALUE.toDouble()
        ) {
            return malformed("bad-audio-rate")
        }
        // `last` is strictly boolean when present: a non-boolean value is a malformed
        // frame (never silently coerced to false). Missing `last` keeps the default false.
        val lastRaw = obj.opt("last")
        val last = when {
            lastRaw == null -> false
            lastRaw is Boolean -> lastRaw
            else -> return malformed("bad-audio-last")
        }
        // `scopeEnd` is likewise strictly boolean when present: a non-boolean value is a
        // malformed frame (never silently coerced to false). Missing `scopeEnd` keeps the
        // default false (older gateways / old clients on the wire).
        val scopeEndRaw = obj.opt("scopeEnd")
        val scopeEnd = when {
            scopeEndRaw == null -> false
            scopeEndRaw is Boolean -> scopeEndRaw
            else -> return malformed("bad-audio-scope-end")
        }
        // `dropped` (M-4 × scopeEnd): optional backpressure drop count carried on the audio
        // frame. Parsing is deliberately lenient (unlike audioEnd.dropped): absent, null,
        // non-numeric, non-integer, negative or out-of-range values are ignored as 0 and never
        // make the frame malformed, so a slightly different gateway encoding cannot drop audio.
        val droppedRaw = obj.opt("dropped")
        val dropped = if (droppedRaw is Number) {
            val d = droppedRaw.toDouble()
            if (d.isFinite() && d > 0.0 && d == Math.floor(d) && d <= Int.MAX_VALUE.toDouble()) d.toInt() else 0
        } else {
            0
        }
        return ServerFrame.Audio(data, rateDouble.toInt(), chunkId, runId, turnId, last, scopeEnd, dropped)
    }

    /** Parses one `InteractionRequest` object (used by WS `interaction` frames and GET /interactions). */
    fun parseInteraction(obj: JSONObject): InteractionRequest? {
        val requestId = obj.stringOrNull("requestId")
        val kind = obj.stringOrNull("kind")
        if (requestId.isNullOrEmpty() || kind.isNullOrEmpty()) return null
        val sessionId = obj.stringOrNull("sessionId") ?: ""
        val toolName = obj.stringOrNull("toolName")?.takeIf { it.isNotEmpty() }
        val rawPayload: Any? = obj.opt("payload")
        val payloadJson: String? = when (rawPayload) {
            null, JSONObject.NULL -> null
            is JSONObject, is JSONArray -> rawPayload.toString()
            is String -> rawPayload
            else -> rawPayload.toString()
        }
        val createdAt = (obj.opt("createdAt") as? Number)?.toLong() ?: 0L
        val intent = InteractionPayloads.parseIntent(obj.opt("intent"))
        return InteractionRequest(requestId, kind, sessionId, toolName, payloadJson, createdAt, intent)
    }

    private val CREDENTIAL_REF_PATTERN = Regex("^[A-Za-z_][A-Za-z0-9_]*$")

    private fun isValidCredentialRequestId(value: String): Boolean =
        value.isNotEmpty() && value.length <= Protocol.CREDENTIAL_REQUEST_ID_MAX_CHARS

    /** Same grammar as POST /credentials (`^[A-Za-z_][A-Za-z0-9_]*$`, ≤128 after trim). */
    private fun isValidCredentialRef(value: String): Boolean =
        value.isNotEmpty() &&
            value.length <= Protocol.CREDENTIAL_REF_MAX_CHARS &&
            CREDENTIAL_REF_PATTERN.matches(value)

    /**
     * Parses `credential-request` mirroring gateway `sanitizeCredentialNotice`:
     *  - requestId/ref: trimmed; empty, oversized, non-string or invalid ref grammar ->
     *    the whole frame is [ServerFrame.Malformed] (never truncated: a truncated id
     *    could not be matched against `credentialRequestResolved`);
     *  - reason: non-string/missing -> ""; clipped to 500 UTF-16 code units;
     *  - caller: non-object -> null; each of agentId/sessionId/callId/rootCallId that is
     *    a non-empty string is clipped to 200; empty/non-string entries are dropped;
     *  - createdAt/lastRequestedAt: finite numbers else omitted;
     *  - notifyCount: finite number >= 0 floored, else omitted.
     * Never throws on hostile input and never logs reminder contents.
     */
    private fun parseCredentialRequest(obj: JSONObject): ServerFrame {
        val req = obj.opt("request") as? JSONObject
            ?: return ServerFrame.Malformed("bad-credential-request")
        val requestId = (req.opt("requestId") as? String)?.trim().orEmpty()
        val ref = (req.opt("ref") as? String)?.trim().orEmpty()
        if (!isValidCredentialRequestId(requestId) || !isValidCredentialRef(ref)) {
            return ServerFrame.Malformed("bad-credential-request")
        }
        val reason = clipUtf16((req.opt("reason") as? String) ?: "", Protocol.CREDENTIAL_REASON_MAX_CHARS)
        return ServerFrame.CredentialRequest(
            requestId = requestId,
            ref = ref,
            reason = reason,
            caller = parseCredentialCaller(req.opt("caller") as? JSONObject),
            createdAt = finiteLongOrNull(req, "createdAt"),
            lastRequestedAt = finiteLongOrNull(req, "lastRequestedAt"),
            notifyCount = nonNegativeFlooredLongOrNull(req, "notifyCount"),
        )
    }

    private fun parseCredentialCaller(raw: JSONObject?): CredentialCaller? {
        if (raw == null) return null
        fun field(key: String): String? {
            val value = raw.opt(key) as? String ?: return null
            if (value.isEmpty()) return null
            return clipUtf16(value, Protocol.CREDENTIAL_CALLER_FIELD_MAX_CHARS)
        }
        val caller = CredentialCaller(
            agentId = field("agentId"),
            sessionId = field("sessionId"),
            callId = field("callId"),
            rootCallId = field("rootCallId"),
        )
        return caller.takeUnless { it.isEmpty }
    }

    private fun finiteLongOrNull(obj: JSONObject, key: String): Long? {
        val number = obj.opt(key) as? Number ?: return null
        val value = number.toDouble()
        if (!value.isFinite()) return null
        return value.toLong()
    }

    private fun nonNegativeFlooredLongOrNull(obj: JSONObject, key: String): Long? {
        val number = obj.opt(key) as? Number ?: return null
        val value = number.toDouble()
        if (!value.isFinite() || value < 0.0) return null
        return Math.floor(value).coerceAtMost(Long.MAX_VALUE.toDouble()).toLong()
    }

    /**
     * Clips [text] to at most [max] UTF-16 code units (the unit used by the gateway's JS
     * `slice`) without leaving a dangling high surrogate at the cut point.
     */
    internal fun clipUtf16(text: String, max: Int): String {
        if (max <= 0) return ""
        if (text.length <= max) return text
        var end = max
        if (Character.isHighSurrogate(text[end - 1])) end -= 1
        return text.substring(0, end)
    }

    private fun JSONObject.stringOrNull(key: String): String? = opt(key) as? String

    /**
     * Decodes a downlink `audio.data` string. Returns null when it is not valid standard
     * base64 or the PCM is empty / has odd byte length (cannot be PCM16LE).
     */
    fun decodeAudio(data: String): ByteArray? {
        if (data.isEmpty()) return null
        val bytes = try {
            Base64.getDecoder().decode(data)
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (bytes.isEmpty() || bytes.size % 2 != 0) return null
        return bytes
    }
}
