/**
 * MOSS upstream transport layer (single managed WSS connection).
 *
 * Implements the MOSS realtime protocol:
 *  - URL query carries `model` and `user`; the API key only travels in the
 *    `Authorization: Bearer` header and is never logged.
 *  - `attach_session { session_id, memory_scope: 'user', delegation: { type: 'client' } }`
 *  - `session.update` limited to the verified fields (persona / instructions /
 *    tools / scenario / reply_language / idle_timeout_s / wake_policy).
 *  - `media.configure` negotiation + raw PCM16 downstream audio paired by
 *    `response.audio.context`.
 *  - WS protocol-level autoPong (ws default) plus an application level
 *    `ping`/`pong` liveness probe.
 *  - Backoff reconnect (1s, 2s, 4s, 8s, ... capped at 30s), preferring the
 *    original session id; HTTP 429 upgrade rejections back off (cap 90s).
 *  - Graceful close: `session.close` -> `session.closed` (usage) -> WS 1000,
 *    with a hard 3s timeout.
 *  - Client delegation append frames with ack/timeout/rejected outcomes
 *    (no automatic resend: the Outbox layer owns retries).
 *  - Foreground function tools: `submitToolResult` waits for the matching
 *    `function_call_output` echo before sending `response.create`.
 *
 * This module is intentionally self-contained at runtime (only `node:*`
 * builtins and `ws` via createRequire) so it can be executed directly from
 * TypeScript source by Node's type stripping as well as from compiled
 * `dist/`. Shared contract types are imported type-only.
 */
import { Buffer } from 'node:buffer';
export declare const MOSS_PROTOCOL_LIMITS: {
    readonly instructionsMaxChars: 16000;
    readonly toolsMax: 128;
    readonly appendMaxChars: 2000;
    readonly inputSampleRate: 16000;
    readonly inputFrameBytes: 640;
};
/**
 * Probe P15 (real service, 2026-12-21): legal ranges of `media.output.configure`.
 * All three are closed intervals and fractional values are accepted. A request
 * with ANY out-of-range field is rejected as a whole (`invalid_public_request`),
 * so these are validated locally before any frame is sent. Mirrored in
 * src/store.ts PROFILE_LIMITS (the settings UI reads those through
 * `settings.get.profileLimits`); keep both in sync.
 */
export declare const MOSS_OUTPUT_LIMITS: Readonly<{
    speechRate: Readonly<{
        min: 0.5;
        max: 1.5;
    }>;
    volumeDb: Readonly<{
        min: -20;
        max: 16;
    }>;
    deliveryLeadMs: Readonly<{
        min: 300;
        max: 10000;
    }>;
}>;
/** Fresh-session defaults echoed by the real service (probe P15). Not sent when a field is "follow server default". */
export declare const MOSS_OUTPUT_DEFAULTS: Readonly<{
    speed: 1;
    volumeDb: 0;
    deliveryLeadMs: 2000;
}>;
/**
 * M0 measured the raw downstream PCM16 default at 48000 Hz (P3 C: 9600-byte
 * blocks = 100 ms @ 48 kHz). This is BOTH the rate assumed for downstream
 * audio before negotiation on a socket and the sample rate configure()
 * requests when neither `outputSampleRate` nor `defaultOutputSampleRate` is set.
 */
export declare const DEFAULT_OUTPUT_SAMPLE_RATE: OutputSampleRate;
/** Maximum raw PCM16 bytes accepted in one uplink frame (matches the desktop/gateway 512-sample frame). */
export declare const MAX_UPLINK_AUDIO_FRAME_BYTES = 1024;
/** ws bufferedAmount high-water mark above which uplink audio frames are shed (default 1 MiB). */
export declare const DEFAULT_MAX_BUFFERED_AUDIO_BYTES: number;
export type MossConnectionState = 'idle' | 'connecting' | 'attached' | 'paused' | 'reconnecting' | 'closed';
export type OutputSampleRate = 16000 | 24000 | 48000;
export type AppendKind = 'thinking' | 'commentary';
/** Request kind accepted by sendAppend(): 'commentary' and 'final' both map to session.commentary.append. */
export type AppendRequestKind = 'thinking' | 'commentary' | 'final';
export type AppendStatus = 'in_progress' | 'completed' | 'failed';
export type ErrorKind = 'network' | 'auth' | 'attach-rejected' | 'session-expired' | 'server' | 'protocol' | 'heartbeat-timeout' | 'http';
export interface MossLogger {
    debug?(message: string, meta?: Record<string, unknown>): void;
    info?(message: string, meta?: Record<string, unknown>): void;
    warn?(message: string, meta?: Record<string, unknown>): void;
    error?(message: string, meta?: Record<string, unknown>): void;
}
/** One recent shed / send-failure / reconnect event (bounded ring; no PCM bytes or text). */
export interface MossConnectionDiagEvent {
    at: number;
    socketId: number | null;
    state: MossConnectionState;
    reason: string;
    bufferedAmount: number | null;
}
/** One state-timeline entry (state transition, socket open/close, attach, pause/resume, reconnect). */
export interface MossConnectionTimelineEvent {
    at: number;
    kind: string;
    state: MossConnectionState;
    socketId: number | null;
    [key: string]: unknown;
}
/**
 * Non-secret transport diagnostics snapshot. `attempted` counts every
 * sendAudioFrame() call; `sentOk` means ws.send() accepted the handoff
 * (callback success/failure is tracked separately), not that MOSS received
 * the audio. All byte→ms estimates use PCM16 16 kHz mono = 32 bytes/ms.
 */
export interface MossConnectionDiagnostics {
    state: MossConnectionState;
    socketId: number | null;
    attempted: number;
    sentOk: number;
    shedBackpressure: number;
    sendCallbackError: number;
    sendThrew: number;
    notAttached: number;
    socketClosedOrAbandoned: number;
    notOpenOrClosing: number;
    fatal: number;
    invalidFrame: number;
    controlSendCallbackError: number;
    controlSendThrew: number;
    bufferedAmount: {
        max: number;
        last: number;
    };
    shed: {
        totalFrames: number;
        totalBytes: number;
        estimatedLostMs: number;
        lastAt: number | null;
        lastBufferedAmount: number | null;
        sample: {
            at: number;
            socketId: number | null;
            state: MossConnectionState;
            bufferedAmount: number;
            frameBytes: number;
            estimatedMs: number;
        } | null;
        continuousCurrentMs: number;
        continuousMaxMs: number;
        windowFrames: number;
        windowBytes: number;
        windowStartedAt: number | null;
        warnCount: number;
    };
    sendCallback: {
        ok: number;
        error: number;
        avgLatencyMs: number;
        maxLatencyMs: number;
    };
    events: MossConnectionDiagEvent[];
    timeline: MossConnectionTimelineEvent[];
    reconnects: {
        scheduled: number;
        socketAttempts: number;
        backoffDelaysMs: number[];
        lastDelayMs: number | null;
        lastScheduledAt: number | null;
        attachCount: number;
        reattachCount: number;
        attachDurationLastMs: number | null;
        attachDurationMaxMs: number;
        lastOpenAt: number | null;
        lastCloseAt: number | null;
        lastAttachAt: number | null;
    };
    paused: {
        pausedAt: number | null;
        resumedAt: number | null;
        lastPausedMs: number | null;
        pauseCount: number;
        resumeCount: number;
    };
}
export interface MossTimingOptions {
    /** Application-level `ping` cadence. 30_000 by default; 0 disables the application heartbeat. */
    heartbeatIntervalMs?: number;
    /** How long to wait for the matching application `pong`. 10_000 by default. */
    heartbeatTimeoutMs?: number;
    /** First reconnect delay; doubles per consecutive failure. 1_000 by default. */
    initialBackoffMs?: number;
    /** Cap for ordinary reconnect delays. 30_000 by default. */
    maxBackoffMs?: number;
    /** Cap for HTTP 429 (rate limit / concurrency) retry delays. 90_000 by default. */
    maxRateLimitBackoffMs?: number;
    /** WebSocket handshake timeout. 15_000 by default. */
    connectTimeoutMs?: number;
    /** How long to wait for `session_attached` after sending attach. 15_000 by default. */
    attachTimeoutMs?: number;
    /** Grace period after an attach-stage `error` frame while waiting for the server's 1008 close. 1_000 by default. */
    attachRejectGraceMs?: number;
    /** How long configure() waits for `session.updated` / `media.configured`. 10_000 by default. */
    configureTimeoutMs?: number;
    /** How long verifyVoice() waits for a change_voice reply. 5_000 by default. */
    voiceTimeoutMs?: number;
    /** How long sendAppend() waits for the `.appended` ack. 15_000 by default. */
    appendAckTimeoutMs?: number;
    /** How long submitToolResult() waits for the matching `conversation.item.created` echo. 10_000 by default. */
    toolOutputTimeoutMs?: number;
    /**
     * M1: when response.done for a tool-call response has not (yet) been seen,
     * how long to coalesce function_call_output echoes of the same responseId
     * before sending the single aggregated response.create. 50ms by default.
     */
    toolRoundJoinMs?: number;
    /** M1: bound on waiting for a known sibling call's output before continuing with the ready subset. 60_000 by default. */
    toolRoundMaxWaitMs?: number;
    /** Graceful close budget (session.closed ack + WS close 1000). 3_000 by default. */
    closeTimeoutMs?: number;
}
export declare const MOSS_DEFAULT_TIMING: Readonly<Required<MossTimingOptions>>;
export interface MossConnectionOptions extends MossTimingOptions {
    /** Upstream realtime URL, e.g. `wss://api.mosi.cn/v1/realtime`. `model`/`user` are appended as query params. */
    url: string;
    /** Runtime-only API key. Sent only in the Authorization header; never logged or stored in the URL. */
    apiKey: string;
    /** Stable end-user id (`memory_scope: 'user'`). Sent as `user` URL query param, never in the attach body. */
    userId: string;
    /** Optional requested model (`model` URL query param). */
    model?: string;
    logger?: MossLogger;
    /** ws `autoPong` (protocol-level Pong replies). Default true (required by the real service). */
    autoPong?: boolean;
    /**
     * Output sample rate requested by configure() when `outputSampleRate` is
     * omitted and no earlier negotiation succeeded. Default 48000 (M0 raw default).
     * Downstream audio before the first successful media.configure on the current
     * socket is always labelled 48000 regardless of this option.
     */
    defaultOutputSampleRate?: OutputSampleRate;
    /**
     * Uplink audio backpressure high-water mark: when the ws `bufferedAmount`
     * exceeds this many bytes, sendAudioFrame() drops the frame and returns false.
     * Default 1 MiB.
     */
    maxBufferedAudioBytes?: number;
}
export interface MossErrorInfo {
    kind: ErrorKind;
    code?: string;
    message: string;
    status?: number;
    closeCode?: number;
    closeReason?: string;
    recoverable: boolean;
    raw?: unknown;
}
export declare class MossConnectionError extends Error {
    readonly code: string;
    readonly info?: MossErrorInfo;
    constructor(code: string, message: string, info?: MossErrorInfo);
}
export declare class MossServerError extends MossConnectionError {
    readonly raw?: unknown;
    constructor(code: string, message: string, raw?: unknown);
}
export declare class MossValidationError extends MossConnectionError {
    readonly field?: string;
    constructor(code: string, message: string, field?: string);
}
export interface AudioContextInfo {
    chunkId?: string;
    runId?: string;
    turnId?: string;
    durationMs?: number;
    raw?: Record<string, unknown>;
}
export interface AudioChunkInfo {
    data: Buffer;
    sampleRate: number;
    chunkId?: string;
    runId?: string;
    turnId?: string;
    durationMs?: number;
    context?: AudioContextInfo;
}
export interface AttachInfo {
    sessionId: string;
    /** Session id requested in this attach attempt (null when asking for a fresh session). */
    requested: string | null;
    actualModelId?: string;
    memoryScope?: string;
    delegation?: string;
    /** True when this attach was a reconnect after a previous successful attach. */
    reconnected: boolean;
    /** Whether the server returned the same session id that was requested (null when none was requested on an initial attach). */
    sameSession: boolean | null;
}
/**
 * Emitted as `attached` on EVERY successful `session_attached` (first attach
 * as well as reconnects). Upper layers reconcile their Outbox against the
 * actual session: `sameSession` is true only when a session id was explicitly
 * requested on this socket and the server restored exactly that id.
 */
export interface AttachedInfo {
    /** Server-assigned session id actually attached. */
    readonly sessionId: string;
    /** Session id requested on this socket (null when none was requested). */
    readonly requestedSessionId: string | null;
    /** requestedSessionId !== null && requestedSessionId === sessionId. */
    readonly sameSession: boolean;
}
export interface SessionChangedInfo {
    requested: string;
    actual: string;
}
export interface ReconnectedInfo {
    sessionId: string;
    sameSession: boolean;
}
export interface RateLimitedInfo {
    status: number;
    code: string;
    message?: string;
    /** 1-based consecutive failure counter. */
    attempt: number;
    /** Delay applied before the next upgrade attempt. */
    delayMs: number;
    /** Upper bound for rate-limit delays (90_000 by default). */
    maxDelayMs: number;
}
export interface AppendRequest {
    kind: AppendRequestKind;
    delegationId: string;
    eventId: string;
    content: string;
    status: AppendStatus;
    /** When true the frame is sent as `session.commentary.append` even for kind 'thinking'. */
    spoken?: boolean;
}
export interface FinalRequest {
    delegationId: string;
    eventId: string;
    content: string;
    /** Defaults to 'completed'. */
    status?: AppendStatus;
}
export interface AppendAckedInfo {
    eventId: string;
    action: string;
    delegationId?: string;
}
export interface AppendTimeoutInfo {
    eventId: string;
    delegationId: string;
    kind: AppendKind;
    action: string;
}
export interface AppendRejectedInfo {
    eventId: string;
    code: string;
    message?: string;
}
export interface DelegationContextLine {
    role: string;
    content: string;
}
/**
 * `session.delegation.created` payload. The snake_case fields (`owner_turn_id`,
 * `offset_ms`, `event_id`) mirror the wire payload / lead spec; camelCase
 * aliases are provided for convenience.
 */
export interface DelegationCreatedInfo {
    delegation: {
        id: string;
        target: string;
        type: string;
    };
    /** Flat aliases of delegation.id (convenience; the raw MOSS shape is `delegation`). */
    delegationId?: string;
    delegation_id?: string;
    objective: string;
    purpose: string;
    context: DelegationContextLine[];
    owner_turn_id?: string;
    offset_ms?: number;
    event_id?: string;
    ownerTurnId?: string;
    offsetMs?: number;
    eventId?: string;
    sessionId?: string;
}
export interface DelegationCancelledInfo {
    delegationId: string;
    /** Snake-case wire alias of delegationId. */
    delegation_id: string;
    eventId?: string;
    reason?: string;
    type?: string;
    raw?: Record<string, unknown>;
}
export interface FunctionCallInfo {
    callId: string;
    name: string;
    arguments: string;
    outputIndex?: number;
    responseId?: string;
    itemId?: string;
    raw?: unknown;
}
export interface PongInfo {
    clientTimestamp?: number;
    serverRecvTimestamp?: number;
    rttMs?: number;
}
export type SessionUsage = {
    audio_duration_ms?: number;
    video_duration_ms?: number;
    web_search_count?: number;
    [key: string]: unknown;
};
export interface SessionClosedInfo {
    sessionId?: string;
    usage?: SessionUsage;
    raw?: unknown;
}
export interface SessionPausedInfo {
    idleTimeoutS?: number;
    reason?: string;
    wakePolicy?: Record<string, unknown>;
    raw?: Record<string, unknown>;
}
export interface SessionResumedInfo {
    pausedMs?: number;
    reason?: string;
    raw?: Record<string, unknown>;
}
export interface FrameInfo {
    action: string;
    data: unknown;
    raw: Record<string, unknown>;
}
export interface MossPersona {
    name?: string;
    aliases?: string[];
    prompt?: string;
    [key: string]: unknown;
}
export interface MossScenario {
    preset?: string;
    description?: string;
    [key: string]: unknown;
}
export type MossWakePolicy = 'speech' | 'none' | {
    type: 'speech' | 'none';
};
export interface MossToolDefinition {
    type?: string;
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    [key: string]: unknown;
}
export interface ConfigureOptions {
    persona?: MossPersona;
    instructions?: string;
    tools?: MossToolDefinition[];
    scenario?: MossScenario;
    replyLanguage?: string;
    idleTimeoutS?: number;
    wakePolicy?: MossWakePolicy;
    outputSampleRate?: OutputSampleRate;
    /**
     * Voice id from the account voice list (`GET /v1/audio/voices` → `id`).
     * Sent as a separate `change_voice {voice_name}` after session.update +
     * media.configure succeed (probe P13: the real service accepts the list id,
     * echoes it as `voice_changed {name}`, and rejects display names with
     * `voice_unavailable`). Blank/whitespace-only strings send nothing.
     */
    voiceId?: string;
    /**
     * Probe P15: speech speed sent as `media.output.configure {speed}` AFTER
     * `media.configured`. Closed range 0.5..1.5 (fractions allowed). Omitted /
     * undefined = the field is not sent at all (keep the server's current value).
     */
    speechRate?: number;
    /** Probe P15: `media.output.configure {volume_db}`. Closed range -20..16 dB. Omitted = not sent. */
    volumeDb?: number;
    /** Probe P15: `media.output.configure {delivery_lead_ms}`. Closed range 300..10000 ms. Omitted = not sent. */
    deliveryLeadMs?: number;
    /** Overrides configureTimeoutMs for this call. */
    timeoutMs?: number;
}
/**
 * Outcome of the optional `change_voice` step of configure(). A rejected or
 * unavailable voice never fails configure() (the call keeps running on the
 * official default voice); the failure is reported here so the Host can show
 * a recoverable notice instead of retrying forever.
 */
export interface ConfigureVoiceResult {
    requestedVoiceId: string;
    applied: boolean;
    /** Server / transport error code when applied === false (e.g. `voice_unavailable`). */
    code?: string;
    message?: string;
    /** True when this connection deliberately skipped the retry (terminal failure for this voice id). */
    skipped?: boolean;
}
/**
 * Outcome of the optional `media.output.configure` step of configure().
 * Probe P15: the real service replies `media.output.configured` with a FLAT
 * data object echoing the CUMULATIVE effective `{volume_db, speed,
 * delivery_lead_ms}` (all three, even when only one was sent). Those echoed
 * values are exposed here (camelCase) for display / diagnostics. A rejected or
 * timed-out step never fails configure(): the call keeps running on the
 * server's current audio settings and `applied:false` carries `code`/`message`.
 */
export interface ConfigureOutputResult {
    applied: boolean;
    /** Cumulative effective values echoed by the server (present when applied === true and echoed). */
    speed?: number;
    volumeDb?: number;
    deliveryLeadMs?: number;
    /** Allow-listed echo payload (`error`, `speed`, `volume_db`, `delivery_lead_ms`). */
    raw?: unknown;
    /** Server / transport error code when applied === false (e.g. `invalid_public_request`, `timeout`). */
    code?: string;
    message?: string;
    /** True when this connection deliberately skipped the retry (terminal failure for this exact tuple). */
    skipped?: boolean;
}
export interface ConfigureResult {
    updatedSession: boolean;
    sessionUpdated?: {
        tools: string[];
        replyLanguage?: string;
        raw: unknown;
    };
    media: {
        outputSampleRate: number;
        inputSampleRate: number;
        raw: unknown;
    };
    /** Present only when configure() was asked for a non-empty voiceId. */
    voice?: ConfigureVoiceResult;
    /** Present only when configure() was asked for at least one of speechRate / volumeDb / deliveryLeadMs. */
    output?: ConfigureOutputResult;
}
export type VoiceVerifyResult = {
    ok: true;
    voiceId: string;
    frame: FrameInfo;
} | {
    ok: false;
    voiceId: string;
    code: string;
    message?: string;
};
export type ToolResultFailReason = 'not-connected' | 'timeout' | 'closed' | 'fatal' | 'duplicate' | 'invalid' | 'disconnected';
export type ToolResultOutcome = {
    ok: true;
    callId: string;
} | {
    ok: false;
    callId: string;
    reason: ToolResultFailReason;
};
export interface CloseResult {
    /** True only when `session.closed` was received and the WS closed within the budget. */
    graceful: boolean;
    /** Whether the server acknowledged with `session.closed` (includes usage). */
    sessionClosed: boolean;
    usage?: SessionUsage;
    wsCloseCode?: number;
    /** True when the close budget expired and the socket had to be terminated. */
    forced: boolean;
}
export interface MossConnectionEvents {
    state: MossConnectionState;
    error: MossErrorInfo;
    fatal: MossErrorInfo;
    /** Every successful attach (including the first one). */
    attached: AttachedInfo;
    'session-attached': AttachInfo;
    'session-changed': SessionChangedInfo;
    reconnected: ReconnectedInfo;
    'rate-limited': RateLimitedInfo;
    audio: AudioChunkInfo;
    'audio-context': AudioContextInfo;
    'audio-done': {
        runId?: string;
        turnId?: string;
        raw?: Record<string, unknown>;
    };
    'audio-stop': {
        runId?: string;
        turnId?: string;
        reason?: string;
        raw?: Record<string, unknown>;
    };
    'append-acked': AppendAckedInfo;
    'append-timeout': AppendTimeoutInfo;
    'append-rejected': AppendRejectedInfo;
    'delegation-created': DelegationCreatedInfo;
    'delegation-cancelled': DelegationCancelledInfo;
    'function-call': FunctionCallInfo;
    pong: PongInfo;
    'session-closed': SessionClosedInfo;
    'session-paused': SessionPausedInfo;
    'session-resumed': SessionResumedInfo;
    'tool-output-created': {
        callId: string;
        item: Record<string, unknown>;
    };
    /**
     * Diagnostic only: emitted after `flushToolResponseRound` successfully
     * sent the ONE `response.create` for a tool round. `callIds` are exactly
     * the ids written into `response.create.response.call_ids` (the ready
     * subset on a max-wait partial flush); late siblings that missed the flush
     * still echo `tool-output-created` but never produce this event.
     */
    'tool-continuation-flushed': {
        callIds: string[];
        callCount: number;
    };
    frame: FrameInfo;
}
/** Count Unicode code points (not UTF-16 units, not bytes), matching the server's limit semantics. */
export declare function unicodeLength(value: string): number;
/**
 * Backoff delay for a 1-based consecutive failure counter:
 * initial, initial*2, initial*4, ... capped at `maxMs`.
 */
export declare function computeBackoffDelay(attempt: number, initialMs: number, maxMs: number): number;
export declare class MossConnection {
    #private;
    private readonly baseUrl;
    private readonly userId;
    private readonly model;
    private readonly logger;
    private readonly timing;
    private readonly autoPong;
    private readonly maxBufferedAudioBytes;
    private readonly emitter;
    /** Non-secret transport/observability counters exposed by getDiagnostics(). */
    private readonly diag;
    private stateValue;
    private currentSocket;
    private socketSeq;
    private currentSessionId;
    private requestedSessionId;
    private connectRequestedSessionId;
    private sessionExpiredFrom;
    /**
     * The attach rejection that triggered the one-shot fresh-session fallback for
     * the current connect/reconnect cycle. Cleared by a successful attach; used to
     * report "resume rejected + fresh session also failed" when both attempts die.
     */
    private resumeRejection;
    private hasAttachedOnce;
    private lastAttachInfoValue;
    private lastUsageValue;
    private connectDeferred;
    private reconnectTimer;
    private attempt;
    private explicitClosing;
    private closedFlag;
    private closePromise;
    private fatalInfo;
    private pendingCloseAck;
    /** Actual downstream PCM16 rate on the current socket (M0 default 48000 until media.configured). */
    private outputSampleRateValue;
    /** Rate configure() requests when outputSampleRate is omitted (last negotiated or caller default). */
    private desiredOutputSampleRate;
    private taggedMode;
    private readonly pendingAppends;
    private activeControl;
    /**
     * P13: voice ids that failed `change_voice` on this connection. A server
     * rejection (e.g. `voice_unavailable`) is terminal — it is never retried on
     * the same connection; timeout/transport failures are retried at most once
     * (the second failure degrades to the official default without another
     * attempt) so a reconnect can never fall into a voice-change storm.
     */
    private readonly voiceFailures;
    /**
     * P15: exact `media.output.configure` tuples (speed / volume_db /
     * delivery_lead_ms) that failed on this connection. Same degradation rule as
     * change_voice: a server rejection is terminal immediately; a timeout /
     * transport failure is retried at most once, then terminal — so a reconnect
     * can never turn into an output-configure storm. A different tuple is tried
     * fresh (the user changed the settings).
     */
    private readonly outputFailures;
    private controlChain;
    private readonly toolWaiters;
    private readonly seenFunctionCalls;
    /** M1: callId -> responseId of the response the function call arrived in. */
    private readonly toolCallResponseIds;
    /**
     * M1: call ids that were known members of a response round flushed with
     * only a ready subset (toolRoundMaxWaitMs). A late output for such a call
     * is still sent as function_call_output, but it must NOT trigger a second
     * response.create for the same response.
     */
    private readonly lateFlushedToolCalls;
    /** M1: per-responseId aggregation of tool outputs into ONE continuation. */
    private readonly toolResponseRounds;
    private pendingContext;
    private readonly contextsByChunkKey;
    private readonly contextsByRun;
    constructor(options: MossConnectionOptions);
    get state(): MossConnectionState;
    /** Actual server-assigned session id (null before attach / after expiry). */
    get sessionId(): string | null;
    /**
     * Actual downstream sample rate for the current socket: M0 raw default 48000
     * until a media.configure round-trip succeeds on this socket; reset to 48000
     * on every (re)attach.
     */
    get outputSampleRate(): OutputSampleRate;
    get taggedModeEnabled(): boolean;
    get lastAttach(): AttachInfo | null;
    get lastUsage(): SessionUsage | null;
    get fatalError(): MossErrorInfo | null;
    get timingOptions(): Readonly<Required<MossTimingOptions>>;
    /**
     * Snapshot of non-secret uplink/transport diagnostics: send counters and
     * exact drop categories, bufferedAmount high-water mark, backpressure shed
     * samples/continuous duration/window aggregates, ws.send callback latency
     * stats, recent shed/reconnect events and the state/socket/pause timeline.
     * Never includes audio bytes, transcript text, API keys or Authorization.
     * L5: a pure getter — reading diagnostics never mutates bufferedAmountMax,
     * shedContinuousMaxMs or any other counter (continuous duration is derived
     * from the recorded start timestamp, not recorded as a side effect).
     */
    getDiagnostics(): MossConnectionDiagnostics;
    private readBufferedAmount;
    private noteBufferedAmount;
    private pushDiagEvent;
    private pushTimeline;
    on<K extends keyof MossConnectionEvents>(event: K, listener: (payload: MossConnectionEvents[K]) => void): this;
    on(event: string, listener: (payload: any) => void): this;
    once<K extends keyof MossConnectionEvents>(event: K, listener: (payload: MossConnectionEvents[K]) => void): this;
    once(event: string, listener: (payload: any) => void): this;
    off<K extends keyof MossConnectionEvents>(event: K, listener: (payload: MossConnectionEvents[K]) => void): this;
    off(event: string, listener: (payload: any) => void): this;
    addListener<K extends keyof MossConnectionEvents>(event: K, listener: (payload: MossConnectionEvents[K]) => void): this;
    addListener(event: string, listener: (payload: any) => void): this;
    removeListener<K extends keyof MossConnectionEvents>(event: K, listener: (payload: MossConnectionEvents[K]) => void): this;
    removeListener(event: string, listener: (payload: any) => void): this;
    removeAllListeners(event?: keyof MossConnectionEvents): this;
    listenerCount(event: keyof MossConnectionEvents): number;
    private scrub;
    /** Recursively scrub every string and redact secret-named fields; bounded depth and cycle-safe. */
    private sanitize;
    /**
     * Sanitized, optionally allow-listed copy of a server payload for outward
     * `raw` fields. Only whitelisted top-level keys survive; nested strings and
     * secret-named fields are still scrubbed/redacted recursively.
     */
    private safeRaw;
    private sanitizeFrame;
    /** Sanitized server error handed to callers / control round-trips. */
    private makeServerError;
    private resetOutputSampleRate;
    private log;
    private safeEmit;
    private emitError;
    /**
     * Scrub the MOSS key (and bearer-shaped text) out of every error message /
     * close reason BEFORE it is logged or emitted to upper layers, and sanitize
     * the raw server payload. A server or socket error string can echo request
     * headers or the presented key, so the emitted copy must never carry it.
     */
    private scrubErrorInfo;
    private setState;
    private buildUrl;
    private sendOnSocket;
    /** Send a JSON frame on the current, attached socket (unless allowUnattached). */
    private rawSendJson;
    /**
     * Open the upstream connection and attach with `memory_scope: 'user'` and
     * `delegation: { type: 'client' }`. Resolves on the first `session_attached`
     * (after any automatic retries). Rejects on fatal errors or explicit close.
     */
    connect(sessionId?: string): Promise<AttachInfo>;
    private resolveConnect;
    private rejectConnect;
    /**
     * A new call resumes the session recorded in manager-state. The service binds
     * a session to the `user` query identity that created it, and answers a
     * resume under a different `user` with WS close 1008 and NO error frame. A
     * rejected resume is therefore not immediately fatal: abandon the rejected
     * socket, forget the rejected session id and open ONE new socket that asks
     * for a brand-new session (`session_id: null`).
     *
     * The fresh attempt is the last resort. Once a socket sends
     * `session_id: null` (`sentSessionId === null`) a rejection is fatal, so this
     * fallback can never loop: each connect/reconnect cycle falls back at most
     * once, and a fallback that succeeds is followed by ordinary reconnects to
     * the newly assigned session id.
     *
     * Returns true when the fallback socket was started (the rejected attempt is
     * NOT fatal and nothing must be emitted for it besides the warn log/timeline).
     */
    private tryFreshSessionFallback;
    /**
     * When the one-shot fresh-session retry is rejected as well, surface the
     * ORIGINAL resume rejection (kind/code/close details) to the caller and make
     * the message name both failures. A socket that never asked to resume (a
     * first fresh attach, or a rejection with no prior fallback) is unchanged.
     */
    private withResumeRejection;
    private startSocketAttempt;
    private onSocketOpen;
    private onAttachTimeout;
    private onUnexpectedResponse;
    private onUpgradeFailure;
    private onSocketError;
    private clearSocketTimers;
    private onSocketClose;
    private scheduleReconnect;
    private emitFatal;
    private markSessionExpired;
    private startHeartbeat;
    private scheduleHeartbeatTick;
    private onHeartbeatTick;
    private onPongTimeout;
    private stopHeartbeat;
    private onSocketMessage;
    private dispatchFrame;
    /**
     * Field-level match for `session.updated` completing our `session.update`:
     * the ack must carry an error string or a tools echo, and every echoed field
     * we asked for (reply_language / tools) must equal what we sent.
     * When the patch asked for reply_language the ack MUST echo it with the same
     * value: right after attach the service also pushes a plain session.updated
     * state snapshot (tools only, no reply_language) that is not the
     * acknowledgement of our session.update and must not complete the control.
     * Tools are matched as an order-independent multiset: the real MOSS service
     * echoes tool names in alphabetical order, not in registration order, so
     * positional comparison would reject every multi-tool ack whose sent order
     * differs. Sorting both sides keeps duplicate counts strict.
     */
    private sessionUpdateAckMatches;
    /**
     * Verify a voice-change reply (probe P13): empty error and either an echo of
     * exactly the requested voice or — unless `requireEcho` — no voice field at
     * all. Echo fields seen in the wild: `voice_changed.name` (real service,
     * carries the requested list id) and `voice_name` (mock / session.updated
     * variants). A different voice in the echo is always a mismatch.
     */
    private voiceReplyMatches;
    private onAttachAck;
    private handleErrorFrame;
    private handleAttachError;
    private onSessionPaused;
    private onSessionResumed;
    private onAppPong;
    private onSessionClosed;
    /**
     * Send one delegation append frame. Resolves as soon as the frame has been
     * handed to the open, attached transport ("发出即 resolve"); the ack /
     * rejection / timeout arrives later as the events 'append-acked' |
     * 'append-rejected' | 'append-timeout'. Rejects with a MossConnectionError
     * (`code: 'not_connected' | 'closed' | 'fatal'`) when the frame could NOT be
     * sent (offline / reconnecting / closed); no append-* failure event is
     * emitted in that case, so the Outbox can keep the frame for replay.
     *
     * Mapping: kind 'thinking' -> session.thinking.append; kind 'commentary' or
     * 'final' (or spoken:true, or a terminal status) -> session.commentary.append.
     * Never resends automatically: resending an unacked event_id (e.g. after a
     * reconnect, driven by the Outbox) keeps the original event_id, reuses the
     * pending ack waiter and refreshes its ack timeout.
     */
    sendAppend(req: AppendRequest): Promise<void>;
    /** Send the final delegation result (always `session.commentary.append`, completed/failed). Same contract as sendAppend. */
    sendFinal(req: FinalRequest): Promise<void>;
    /**
     * P1-1: wait until every in-flight append has settled (acked, rejected or
     * timed out), bounded by `timeoutMs` (default 300). Resolves `true` as soon
     * as nothing is pending (immediately when the map is already empty), or
     * `false` when the budget elapsed with frames still unacknowledged.
     *
     * The Host teardown awaits this BEFORE detaching the connection hub so a
     * late ack/reject arriving during the hang-up window still reaches the
     * delegation Outbox and deletes the persisted row instead of leaving it to
     * be replayed on the next call.
     */
    waitPendingAppendsSettled(timeoutMs?: number): Promise<boolean>;
    private dispatchAppend;
    private armAppendTimer;
    private onAppendTimeout;
    private onAppendAcked;
    private settleAppendRejected;
    private failAllAppends;
    /** Send `session.delegation.cancel` for the given delegation. Returns false when not connected. */
    sendDelegationCancel(delegationId: string): boolean;
    private onDelegationCreated;
    private onDelegationCancelled;
    private emitFunctionCall;
    private onFunctionCallDone;
    private scanFunctionCallsInResponseDone;
    /** Send only `conversation.item.create` with the function_call_output item. */
    sendFunctionOutput(callId: string, output: string): boolean;
    /** Send `response.create { response: { call_ids } }` to resume the answer for the given tool calls. */
    sendResponseCreate(callIds: string[]): boolean;
    /**
     * Tool result submission, aggregated per MOSS response (M1):
     *   1. `conversation.item.create` with `{ type: 'function_call_output', call_id, output }`
     *   2. wait for `conversation.item.created` whose `item.type === 'function_call_output'`
     *      AND `item.call_id === callId` (echoes of `function_call` items or other
     *      call ids are ignored and never trigger the continuation)
     *   3. mark this call's output ready in its response round. When EVERY
     *      function call known for that responseId has its output echoed, send
     *      ONE `response.create { response: { call_ids: [...all of them...] } }`.
     *      A single-call response therefore still yields exactly one
     *      `response.create{call_ids:[callId]}` (immediately when response.done
     *      was observed, otherwise after the short join grace).
     *
     * Current observation: MOSS sends one function call per response (see
     * docs/client-protocol.md). The aggregation is defensive; when a response
     * really carries several calls it submits every output first and continues
     * exactly once.
     */
    submitToolResult(callId: string, output: string, opts?: {
        timeoutMs?: number;
    }): Promise<ToolResultOutcome>;
    private toolResponseRoundFor;
    /** Register a function call (from arguments.done or response.done) under its responseId. */
    private noteFunctionCallForResponse;
    /**
     * The call can no longer contribute an output (its function_call_output
     * echo failed / timed out): remove it from its response round and let the
     * remaining ready calls continue.
     */
    private forgetToolCallInRound;
    /** response.done was observed for this responseId: its call set is complete. */
    private markToolResponseDone;
    private refreshToolResponseRound;
    private clearToolRoundJoinTimer;
    private armToolRoundJoinTimer;
    private armToolRoundMaxWait;
    /** Send the ONE aggregated response.create for a round and settle its waiters. */
    private flushToolResponseRound;
    private dropToolResponseRound;
    private onConversationItemCreated;
    private failToolWaiters;
    private resetAudioContexts;
    /** Composite key: real servers restart chunk_id at "1" for every run. */
    private audioContextKey;
    private pruneAudioContexts;
    private enforceAudioContextCap;
    /** `response.audio.done` / `response.audio.stop`: drop the run's (or all) context bookkeeping. */
    private clearAudioContextsFor;
    private onAudioContext;
    private handleBinaryAudio;
    /**
     * Send an upstream audio frame (mono s16le PCM16). By default the payload is
     * raw PCM16; after `setTaggedMode(true)` it is prefixed with the tagged-v1
     * tag byte 0x00 (and `media.mode { binary_protocol: 'tagged-v1' }` is sent).
     * Validates non-empty, even-length (PCM16 sample aligned) frames up to
     * MAX_UPLINK_AUDIO_FRAME_BYTES. Returns false when the connection is not
     * attached/open, the frame is invalid, or ws is above the bufferedAmount
     * backpressure high-water mark (the frame is shed, never queued unboundedly).
     */
    sendAudioFrame(pcm16: Buffer | Uint8Array): boolean;
    /**
     * Toggle tagged-v1 framing for upstream audio frames. Enabling it sends the
     * `media.mode { binary_protocol: 'tagged-v1' }` frame (now if attached, or
     * right after every (re)attach). Disabling only affects local framing; the
     * server-side tagged-v1 mode has no verified reset.
     */
    setTaggedMode(enabled: boolean): void;
    /** `playback.chunk.completed` receipt for a played downstream audio chunk. */
    sendPlaybackCompleted(chunkId: string, meta?: {
        runId?: string;
        turnId?: string;
    }): boolean;
    /** `playback.completed` receipt for a finished response run. */
    sendPlaybackRunCompleted(runId: string, meta?: {
        turnId?: string;
    }): boolean;
    /** `playback.stopped` receipt (e.g. user interrupted playback). */
    sendPlaybackStopped(runId: string, opts?: {
        turnId?: string;
        playedAudioMs?: number;
        reason?: string;
    }): boolean;
    private requireAttached;
    private enqueueControl;
    private controlRoundTrip;
    private completeControl;
    private failActiveControl;
    /**
     * Configure the attached session:
     *  1. local validation (instructions <= 16000 Unicode chars, tools <= 128,
     *     only verified fields) — rejects with MossValidationError before any
     *     frame is sent;
     *  2. `session.update` with the verified fields -> `session.updated {error:""}`;
     *  3. `media.configure` (pcm16 in/out, client playback) -> `media.configured`.
     *  4. optional `media.output.configure {speed?, volume_db?, delivery_lead_ms?}`
     *     -> `media.output.configured {volume_db, speed, delivery_lead_ms}`
     *     (probe P15). Sent only when at least one of speechRate / volumeDb /
     *     deliveryLeadMs was given, and only with those fields. Never fails
     *     configure: the failure is reported in `result.output`.
     *  5. optional `change_voice {voice_name: voiceId}` -> `voice_changed
     *     {name: voiceId}` (probe P13). A rejected/unavailable voice (e.g.
     *     `voice_unavailable`) does NOT fail configure: the session keeps the
     *     official default voice and the failure is reported in `result.voice`.
      * Calls are serialized. The connection layer never replays configuration
      * automatically after a reconnect; the upper layer calls configure() again
      * when it receives 'reconnected'.
     */
    configure(options: ConfigureOptions): Promise<ConfigureResult>;
    private runConfigure;
    /**
     * P15: apply speechRate / volumeDb / deliveryLeadMs via a dedicated
     * `media.output.configure` frame. Only the requested fields are put in the
     * frame body (protocol names `speed` / `volume_db` / `delivery_lead_ms`);
     * omitted fields keep the server's current cumulative value. Never throws:
     * a rejected / timed-out step must not take the call down. A server
     * rejection (e.g. `invalid_public_request`) is terminal for this exact tuple
     * on this connection (never retried); timeout/transport failures are
     * retried at most once on a later configure(), then degrade permanently so
     * reconnects cannot loop on it.
     */
    private applyOutputAfterConfigure;
    /**
     * P13: apply the requested voice after the session is configured. Never
     * throws: the call must stay usable on the official default voice when the
     * account rejects / cannot use the chosen voice. A server rejection is
     * terminal for this connection (never retried); a timeout/transport failure
     * is retried at most once on a later configure (reconnect), then degrades
     * permanently for this connection so reconnects cannot loop on it.
     */
    private applyVoiceAfterConfigure;
    /**
     * Verify a voice id via the separate `change_voice {voice_name}` action.
     * Resolves `{ ok: true }` on a success frame (`voice_changed` / `voice.changed`
     * / `voice.updated` / `session.updated`) or `{ ok: false, code }` for
     * `voice_unavailable` (and other server errors / timeout). Rejects only for
     * transport misuse (not attached, closed, invalid argument).
     */
    verifyVoice(voiceId: string): Promise<VoiceVerifyResult>;
    /**
     * Send a standalone spoken commentary that is NOT bound to a delegation.
     * Probe P13b (real service): `session.commentary.append` without
     * `delegation_id` is accepted, acknowledged as
     * `session.commentary.appended {delegation_id:null, client_event_id}` and
     * starts a spoken response (`response.created{kind:"speech"}` + audio).
     * Used only for the optional connect greeting; never throws and never
     * enters the delegation Outbox. Returns true when the frame was handed to
     * the open, attached socket.
     */
    sendStandaloneCommentary(content: string): boolean;
    /**
     * Graceful shutdown: send `session.close`, wait for `session.closed` (usage),
     * then close the WebSocket with code 1000. The whole sequence is bounded by
     * closeTimeoutMs (3s by default); on timeout the socket is terminated.
     * Explicit close never reconnects.
     */
    close(): Promise<CloseResult>;
    private doClose;
    /** Same as close(), then drops every listener and timer. */
    dispose(): Promise<CloseResult>;
}
