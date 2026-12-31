import type { CallState, LlmReviewSettings, PluginSettings, SessionCreatePermissionMode, SessionCreatePreset, VoiceProfile } from './types.js';
import type { DirectToolCatalog } from './direct-tools/types.js';
import { JsonStore } from './store.js';
import type { CreatedToken, GatewayTokenRecord } from './store.js';
import { MossConnection } from './moss/connection.js';
import type { MossConnectionOptions, MossLogger, MossTimingOptions } from './moss/connection.js';
import type { MossLlmErrorCode, MossUsage } from './moss/chat.js';
import { DelegationStateManager } from './delegation/manager.js';
import type { LoggerPort } from './delegation/ports.js';
import { TaskExecutor } from './executor/task-executor.js';
import type { CredentialRequestNotice } from './credentials/tools.js';
import { AnnounceService } from './announce/service.js';
import type { MossAnnounceToolDefinition } from './announce/tool.js';
export type { CredentialCaller, CredentialRequestNotice } from './credentials/tools.js';
import type { TaskView } from './sessions/tools.js';
import type { ReviewModelClient } from './moss/review-model.js';
import type { DshAuxiliarySlotLike } from './moss/dsh-review-model.js';
import type { SettingsPort } from './sessions/ports.js';
import { InteractionBridge } from './interaction.js';
import type { ResolvedNotice, UiPendingInteraction } from './interaction.js';
import { Summarizer } from './summarizer.js';
import { TimelineReceipts } from './timeline.js';
import type { TimelineTimers } from './timeline.js';
import { ControlPlane } from './rpc.js';
import type { MossVoicesPage, MossVoicePreviewResult } from './rpc.js';
import type { AudioUplinkResult, GatewayMuteState, GatewayUplinkDiagnostics } from './gateway/ports.js';
import type { VoiceActivityEvent } from './voice-activity.js';
export declare const PLUGIN_NAME = "dsh-moss-concertante";
export declare const PLUGIN_VERSION = "0.0.1";
/** Credential ref under which the MOSS API key is stored (settings page / ctx.credentials). */
export declare const MOSS_KEY_REF = "MOSS_LIVE_API_KEY";
export declare const MOSS_DEFAULT_URL = "wss://api.mosi.cn/v1/realtime";
export declare const MOSS_DEFAULT_MODEL = "moss-live-1.0";
export declare const MOSS_VOICES_URL = "https://api.mosi.cn/v1/audio/voices";
export declare const DEFAULT_STABLE_USER_ID = "dsh-moss-concertante-user";
export declare const INSTRUCTIONS_MAX_CHARS: number;
export declare const MOSS_KEY_MISSING_MESSAGE = "\u672A\u914D\u7F6E MOSS API Key\uFF1A\u8BF7\u5230 dsh-moss-concertante \u8BBE\u7F6E\u9875\u7684\u51ED\u636E\u8BBE\u7F6E\u4E2D\u5F55\u5165 MOSS_LIVE_API_KEY \u540E\u518D\u5F00\u59CB\u901A\u8BDD\u3002";
export declare const AUDIO_QUEUE_MAX = 512;
/**
 * H-1 receipt fallback: default grace (ms) after `response.audio.done` flushed
 * the last audio chunk before the Host sends `playback.completed` on the
 * client's behalf when no client `playedRun` receipt arrived. MOSS withholds
 * the finalized assistant transcript + `response.ended` until it receives that
 * receipt and gives up with `playback_timeout` (~15s), so a client that cannot
 * report completion (old build / tainted / stalled) would otherwise lose the
 * whole subtitle line. `0` disables the fallback.
 */
export declare const AUTO_PLAYBACK_COMPLETED_GRACE_MS = 5000;
/**
 * P2: default fallback-speech window (ms) for automatic Timeline receipts. A
 * receipt is spoken only when the active task has not produced any spoken
 * progress frame (agent `voice_report_progress`, interactive priority notices,
 * or an earlier spoken receipt) within this window; otherwise it stays silent
 * thinking and only carries the dedupe hint.
 */
export declare const AUTO_RECEIPT_SPOKEN_GAP_MS = 8000;
/**
 * P2: suffix appended to every automatic Timeline receipt (spoken and silent).
 * It reaches MOSS as part of the progress text so the model ignores receipts
 * that duplicate progress it has already voiced, and never re-voices them.
 */
export declare const TIMELINE_RECEIPT_DEDUPE_HINT = "\uFF08\u82E5\u4E0E\u5DF2\u64AD\u62A5\u7684\u8FDB\u5EA6\u91CD\u590D\uFF0C\u8BF7\u5FFD\u7565\u6B64\u6761\u56DE\u6267\uFF09";
/**
 * Connect greeting (probe P13b): a standalone spoken commentary appended
 * WITHOUT a delegation id right after the first configure() succeeds. The
 * real service accepts it (`session.commentary.appended{delegation_id:null}`)
 * and starts a spoken response, so the model greets the user without any
 * greeting sentence being added to `session.update.instructions`.
 */
export declare const CONNECT_GREETING_COMMENTARY = "\u65B0\u7684\u901A\u8BDD\u5F00\u59CB\u4E86\u3002\u8BF7\u53EA\u7B80\u77ED\u5411\u7528\u6237\u95EE\u4E2A\u597D\uFF0C\u7528\u6237\u6CA1\u95EE\u4E14\u5185\u5BB9\u6CA1\u53D8\u5C31\u4E0D\u8981\u4E3B\u52A8\u91CD\u590D\u3001\u7EED\u7B54\u6216\u603B\u7ED3\u8FD9\u53E5\u8BDD\u4E4B\u524D\u7684\u5185\u5BB9\u3002";
/**
 * Whether the optional connect greeting is enabled. Profile field
 * `greetingEnabled` (optional boolean, default true); absent or non-boolean
 * values keep the default on.
 */
export declare function greetingEnabledForProfile(profile: unknown): boolean;
/** Error with a stable machine-readable code (always prefixed `moss-concertante/`). */
export declare class VoiceManagerError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export declare function voiceError(code: string, message: string): VoiceManagerError;
declare function cloneSettings(): PluginSettings;
export declare function isValidCredentialRef(ref: unknown): ref is string;
/**
 * Build the MOSS `session.update.instructions` text from a voice profile.
 *
 * SECURITY / SEMANTICS (notes §9.1): instructions only carry answer rules,
 * style, tool-operation rules, the fixed "call dsh_pending_receipts first"
 * rule and the user's style additions (replyRules / personaPrompt). They NEVER
 * include summaries, receipt content, task objectives/results or any old
 * conversation. Receipts are delivered exclusively through the
 * `dsh_pending_receipts` function_call_output. Throws when the result would
 * exceed MOSS's 16000 code point limit (settings are rejected on save).
 */
export declare function buildInstructions(profile: VoiceProfile): string;
/**
 * Detect explicit attempts to override the fixed rules inside the free-form
 * style fields (replyRules / personaPrompt). Policy (M8): warn but still allow
 * saving (style is free-form); the fixed sections declare precedence.
 */
export declare function detectInstructionOverrideWarnings(profile: VoiceProfile): string[];
export interface CredentialsLike {
    resolve(ref: string): Promise<{
        value?: string;
        source?: string;
    } | string | undefined> | {
        value?: string;
        source?: string;
    } | string | undefined;
    set?(ref: string, value: string): Promise<void> | void;
    unset?(ref: string): Promise<void> | void;
    describe?(ref: string): Promise<any> | any;
}
export interface GlobalVoiceManagerOptions {
    /** Host plugin context (real Cordis ctx or a structurally compatible fake). */
    ctx: any;
    store?: JsonStore;
    dataDir?: string;
    config?: Record<string, unknown>;
    logger?: LoggerPort;
    now?: () => number;
    randomUUID?: () => string;
    mossUrl?: string;
    mossModel?: string;
    voicesUrl?: string;
    /** TTS speech endpoint used by the settings-page voice preview (defaults to the official /v1/audio/speech). */
    voicePreviewUrl?: string;
    /** Deadline for one preview RPC, both model attempts included (default 15000ms). */
    voicePreviewTimeoutMs?: number;
    /** In-memory cache lifetime for a successful preview per (voiceId, text) (default 5 minutes). */
    voicePreviewCacheTtlMs?: number;
    /**
     * MOSS text-model preflight (new `api.moss.cn/v1` client). The preflight is
     * ON DEMAND only (`mossLlm.preflight` RPC / `runMossLlmPreflight()`): DSH
     * startup never sends an automatic billed request, so `mossLlm.status`
     * stays `not-run` until a manual run. `baseUrl` overrides
     * `https://api.moss.cn/v1` (tests; must be https or loopback http, never
     * with userinfo), `model` overrides `nex-n2.6`, `timeoutMs` overrides the
     * per-request deadline and `fetch` injects a fake transport (tests).
     */
    mossLlm?: {
        baseUrl?: string;
        model?: string;
        timeoutMs?: number;
        fetch?: typeof fetch;
    };
    mossTiming?: MossTimingOptions;
    mossLogger?: MossLogger;
    /**
     * Opt-in privacy-safe debug logging of raw `input.transcript.*` frames:
     * action + turn + text/previous/stable LENGTHS only (never text). Default off.
     */
    debugTranscriptFrames?: boolean;
    connectionFactory?: (options: MossConnectionOptions) => MossConnection;
    fetchImpl?: typeof fetch;
    /**
     * Optional review-model client override (tests). When absent, each watchdog
     * review creates the client from the current `llmReview.model` setting.
     */
    reviewModel?: ReviewModelClient;
    /**
     * DSH auxiliary-model task slot for the `dsh-auxiliary` review model, bound
     * lazily by the Host plugin entry (`apply`). Absent when the optional
     * auxiliary-model package/service is unavailable (the review degrades; it
     * never silently falls back to MOSS).
     */
    auxiliaryReviewSlot?: DshAuxiliarySlotLike;
    /** Override how the per-Agent tool registry is created (tests / advanced Host wiring). */
    createToolRegistry?: () => any | null;
    /**
     * Read-only provider for the `directTools.catalog` RPC. Injected by the Host
     * wiring (the lister lives with the dedicated-agent integration); the
     * manager never enumerates `ctx.tools` itself.
     */
    directToolsCatalog?: () => Promise<DirectToolCatalog>;
    /**
     * Runtime module loader used to resolve DSH's `AgentToolRegistry`
     * (`@deepseek-ai/dsh-tools/pipeline`). Defaults to
     * `createRequire(import.meta.url)`; tests inject a fake to exercise both the
     * successful-resolution and the degraded (warn + toolRegistryAvailable:false)
     * paths without `createToolRegistry`.
     */
    toolRegistryRequire?: (id: string) => any;
    hasRemoteClient?: () => boolean;
    interactionTimeoutMs?: number;
    summarizerTimeoutMs?: number;
    summarizerMaxTokens?: number;
    voicesTimeoutMs?: number;
    /** Base backoff for retrying MOSS session re-configuration after a reconnect (default 1000ms). */
    reconfigureRetryBaseMs?: number;
    /** Bounded wait for active runs to settle + persist during dispose (default 5000ms). */
    disposeDrainMs?: number;
    /**
     * Credential-entry reminder tuning: identical re-pushes for the same ref are
     * suppressed for this long (default 30000ms); the reminder entry expires
     * after credentialReminderTtlMs without a new request (default 600000ms).
     */
    credentialReminderIntervalMs?: number;
    credentialReminderTtlMs?: number;
    /**
     * P2: fallback-speech window (ms) for automatic Timeline receipts (default
     * {@link AUTO_RECEIPT_SPOKEN_GAP_MS} = 8000). Also readable from the Cordis
     * plugin config field of the same name. `0` always requests spoken receipts
     * (still subject to the delegation spoken-progress budget). Non-finite or
     * negative values fall back to the default.
     */
    autoReceiptSpokenGapMs?: number;
    /**
     * Bug2: hold window (ms) for spoken progress before it is sent as a
     * commentary frame; a final result arriving inside the window supersedes
     * the pending spoken progress (default 1500ms, `0` disables buffering).
     */
    spokenProgressHoldMs?: number;
    /**
     * H-1 receipt fallback grace (ms) after `response.audio.done` flushed the
     * last chunk: when no client `playedRun` arrived within this window the Host
     * sends `playback.completed` itself (deduplicated against real receipts).
     * Default {@link AUTO_PLAYBACK_COMPLETED_GRACE_MS} = 5000; `0` disables.
     */
    playbackCompletedGraceMs?: number;
    timeline?: {
        minIntervalMs?: number;
        burst?: number;
        selfCheckMs?: number;
        now?: () => number;
        timers?: TimelineTimers;
    };
    /** Extra TaskExecutor deps (tests tune grace/poll intervals). */
    executorOptions?: Record<string, unknown>;
    /**
     * Dispatch-promise watchdog tuning (tests / advanced Host wiring). Defaults:
     * graceMs 10000, cooldownMs 30000, recentTaskWindowMs 120000 (claim mode
     * only), delegationLookbackMs 15000 (delegation created just before).
     */
    dispatchWatchdog?: {
        graceMs?: number;
        cooldownMs?: number;
        recentTaskWindowMs?: number;
        delegationLookbackMs?: number;
    };
}
export interface CallSnapshot {
    callId: string | null;
    state: CallState;
    sessionId: string | null;
    targetSessionId: string | null;
    muted: boolean;
    startedAt: number | null;
    lastError: {
        code?: string;
        message: string;
    } | null;
    /**
     * Monotonic call generation (M-3). It is bumped by every fresh startCall and
     * echoed on `call.start` responses / `state` frames so a late stop request can
     * be bound to the call it was meant for (`stopCall({expectedEpoch})`).
     */
    callEpoch: number;
    /**
     * True while the state is a recoverable in-progress condition, e.g. a
     * reconnect whose session reconfiguration failed and is being retried with
     * backoff (M-2). Clients must not treat such a state as a terminal hang-up.
     */
    recoverable: boolean;
}
export interface StopCallResult {
    stopped: boolean;
    callId: string | null;
    state: 'idle';
    graceful: boolean;
    sessionClosed: boolean;
    forced: boolean;
    usage?: Record<string, unknown>;
    /** M-3: present when the stop was rejected because the call generation moved on. */
    reason?: 'epoch-mismatch' | string;
    /** M-3: the generation that is current after this stop attempt. */
    currentEpoch?: number;
}
/** Metadata attached to every call-state notification (optional second listener argument). */
export interface StateChangeInfo {
    readonly callEpoch: number;
    readonly callId: string | null;
    readonly recoverable: boolean;
}
/**
 * Downstream audio chunk as delivered to `onAudioOut` subscribers (gateway).
 * `chunkId` / `runId` / `turnId` are always filled (generated or carried over
 * from the last known context).
 *
 * H-1 two-signal model:
 *  - `scopeEnd:true` (always with `last:false`) marks the last chunk of an
 *    audio SCOPE that MOSS closed with `response.audio.done` (the live probe
 *    shows this is the only segment-end signal). It tells clients "all audio
 *    of this scope has been delivered" so they can finish playback and send
 *    `playedRun` → MOSS `playback.completed`, which MOSS needs BEFORE it
 *    emits the assistant transcript and `response.ended`. It is NOT a run
 *    terminal and never emits `audioEnd`.
 *  - `last:true` is true ONLY on the final carrier chunk of the whole response
 *    run, emitted at a true run terminal (`response.ended`, terminal
 *    `response.done`, `response.audio.stop`, `response.interrupted`, user
 *    interrupt / hang-up / teardown). The gateway emits `audioEnd` right after
 *    it; when the final chunk was already flushed with `scopeEnd:true`, the
 *    manager emits an independent run-end signal (`onRunAudioEnd`) instead so
 *    `audioEnd` still fires exactly once per run.
 */
export interface VoiceAudioChunk {
    readonly data: Buffer;
    readonly sampleRate: number;
    readonly chunkId: string;
    readonly runId: string;
    readonly turnId: string;
    readonly last: boolean;
    /** True on the last chunk of an audio scope closed by `response.audio.done` (never with `last`). */
    readonly scopeEnd?: boolean;
    readonly durationMs?: number;
}
/** Playback receipts the gateway reports back for the phone's actual playback. */
export type PlaybackEvent = {
    readonly kind: 'played';
    readonly runId?: string;
    readonly turnId?: string;
    readonly chunkId: string;
} | {
    readonly kind: 'playedRun';
    readonly runId: string;
    readonly turnId?: string;
} | {
    readonly kind: 'interrupted';
    readonly playedMs?: number;
    readonly runId?: string;
    readonly turnId?: string;
};
export type InteractionResolvedListener = (notice: ResolvedNotice & {
    readonly pending: UiPendingInteraction | null;
}) => void;
/**
 * Everything the manager may push through `setRemoteNotifier`: resolved
 * interactions, call-state snapshots, and owner-facing credential-entry
 * reminders requested by a backend model (`voice_request_credential`).
 */
export type RemoteNotifierNotice = ResolvedNotice | {
    type: 'state';
    state: CallSnapshot;
} | {
    type: 'credential-request';
    request: CredentialRequestNotice;
};
export interface ManagerStateFile {
    version: 1;
    summarizerCloudConsent: boolean;
    lastMossSessionId: string | null;
    /**
     * The MOSS `user` identity that owned `lastMossSessionId`. A MOSS session is
     * bound to the `user` that created it, so a recorded session may only be
     * resumed when this matches the current effective userId. `null` (legacy
     * state files written before this field existed) is untrusted: start fresh.
     */
    lastMossUserId: string | null;
}
/** Result of one MOSS text-model preflight (pure metadata; never the key, prompt or content). */
export interface MossLlmPreflightResult {
    ok: boolean;
    baseUrl: string;
    model: string;
    modelVisible: boolean;
    chatOk: boolean;
    latencyMs: {
        models: number;
        chat: number;
    };
    usage: MossUsage | null;
    finishReason: string | null;
    errorCode: MossLlmErrorCode | 'model-not-visible' | null;
}
/** `mossLlm.status` value: the last completed preflight, or `not-run`. */
export type MossLlmStatus = MossLlmPreflightResult | {
    ok: false;
    errorCode: 'not-run';
};
/**
 * Module-level kill switch for speech dedupe. `true` (default) enables
 * task-lifetime per-task exact-content dedupe for eligible append frames (see
 * `ConnectionHub.appendDedupeKey` for the single eligibility rule).
 * Approval notices are never deduped by content; question notices, the
 * "任务已创建" receipt and unbound frames (no delegationId) are exempt.
 * `false` restores the exact pre-dedupe behaviour.
 */
export declare let SPEECH_DEDUP_ENABLED: boolean;
/** Flip the module-level {@link SPEECH_DEDUP_ENABLED} switch. */
export declare function setSpeechDedupEnabled(enabled: boolean): void;
/**
 * Safety TTL for exact-content dedupe entries (24 h). Entries are valid for the
 * whole task lifecycle and do not expire with time; this TTL only reclaims
 * memory for delegationIds that stayed inactive for 24 hours.
 */
export declare const APPEND_CONTENT_DEDUPE_TTL_MS: number;
/** Maximum retained dedupe entries (4096); overflow evicts the least-recently-used key. */
export declare const APPEND_CONTENT_DEDUPE_MAX_ENTRIES = 4096;
/** One transcript event pushed to listeners (ControlPlane / gateway). */
export interface TranscriptEvent {
    role: string;
    text: string;
    at: number;
    /**
     * Internal: id of the call this line belongs to (never sent on the wire).
     * Downstream in-memory buffers (RPC ControlPlane / gateway) compare it with
     * the call id of the previous line to drop captions of an older call even
     * when a state notification was missed or raced.
     */
    callId?: string;
    /** Internal: assistant draft/final marker and run id (never sent on the wire). */
    runId?: string;
    final?: boolean;
    /**
     * Fold key for turn-keyed user captions: `<sessionGen>:<raw MOSS turn>`
     * (e.g. "1:1"). `sessionGen` is monotonic for the lifetime of the manager:
     * every new call bumps it at `doStartCall`, and every mid-call MOSS session
     * change (session_expired / sameSession=false) bumps it again. The key is
     * therefore unique across calls AND across MOSS sessions even when a fresh
     * session restarts turn numbering at "1". The raw MOSS turn is kept only in
     * diagnostics (UserTranscriptEntry.rawTurn).
     */
    turn?: string;
    /** Monotonic revision within a turn (drafts 0, confirmed/revised ≥1). */
    revision?: number;
}
export declare class GlobalVoiceManager implements SettingsPort {
    readonly store: JsonStore;
    readonly delegation: DelegationStateManager;
    readonly executor: TaskExecutor;
    readonly bridge: InteractionBridge;
    readonly summarizer: Summarizer;
    readonly timeline: TimelineReceipts;
    readonly controlPlane: ControlPlane;
    /** Inbound `moss_announce` queue service (own small JSON file, not the Outbox). */
    readonly announceService: AnnounceService;
    /** DSH tool definition registered on the Host tool registry by `index.apply`. */
    readonly mossAnnounceTool: MossAnnounceToolDefinition;
    private readonly ctx;
    private readonly logger;
    private readonly now;
    private readonly autoReceiptSpokenGapMs;
    /** H-1 receipt fallback grace (ms); 0 disables the Host-side `playback.completed`. */
    private readonly playbackCompletedGraceMs;
    private readonly options;
    private readonly mossUrl;
    private readonly mossModel;
    private readonly voicesUrl;
    private readonly voicePreviewUrl;
    private readonly mossTiming;
    private readonly mossLogger;
    private readonly debugTranscriptFrames;
    private readonly connectionFactory;
    private readonly fetchImpl;
    private readonly voicesTimeoutMs;
    private readonly voicePreviewTimeoutMs;
    private readonly voicePreviewCacheTtlMs;
    /** Successful previews keyed by `voiceId\0text`; bounded, TTL-checked, memory only (audio is never written to disk). */
    private readonly voicePreviewCache;
    /** Serializes upstream preview requests (global concurrency 1) so a burst cannot fan out billed TTS calls. */
    private voicePreviewTail;
    private readonly mossLlmBaseUrl;
    private readonly mossLlmModel;
    private readonly mossLlmTimeoutMs;
    private readonly mossLlmFetch;
    private mossLlmStatus;
    private mossLlmInFlight;
    private readonly hub;
    private readonly wrappedExecutor;
    private settings;
    private currentTarget;
    private readonly titleCache;
    private summarizerCloudConsent;
    /** Lazily created `dsh-auxiliary` review client; undefined until a slot + llm are available. */
    private dshReviewModelClientCache;
    private lastMossSessionId;
    private lastMossUserId;
    private readonly initPromise;
    private settingsChain;
    private stateChain;
    private call;
    private callProfile;
    private callState;
    private mossSessionId;
    /**
     * H4 global mute layer exposed through RPC state for old desktop builds and
     * mirrored to the gateway via connectionMuteHandler. It NEVER gates uplink
     * audio here: the gateway enforces effective mute (global layer OR each
     * connection's explicit WS mute) before `sendAudioUp` is reached.
     */
    private muted;
    /**
     * Gateway-registered handler for GLOBAL mute layer commands (RPC
     * `call.mute`): sets/clears the layer for current and future gateway
     * connections. Null when no gateway is attached (legacy flag-only behaviour).
     */
    private connectionMuteHandler;
    /** Latest mute summary reported by the gateway (RPC state single source). */
    private gatewayMuteState;
    private lastError;
    private starting;
    private stopping;
    private disposed;
    private configuredConn;
    private readonly connListeners;
    private readonly toolControllers;
    private toolChain;
    private readonly directToolsAgent;
    private readonly directToolsInvoker;
    /**
     * Per-call capture box for direct-tool diagnostics. The shared invoker's
     * observer writes into the box active for the current `invoke()`; ALS keeps
     * concurrent direct calls (and queued/cancelled ones) correlated to their
     * own `executeDirectFunctionCall` closure without changing `invoke()`.
     */
    private readonly directToolDiagnosticScope;
    /** Frozen offer (schemas + MOSS alias -> real name) for the current call generation; null = none. */
    private directToolsOffer;
    /**
     * M1: every foreground function call that was dispatched and whose output
     * submission has not settled yet, mapped callId -> runId (responseId or the
     * last audio run). A sibling's submission failure must only release the
     * shared run's deferred terminal when the LAST call settled and no sibling's
     * aggregated continuation was sent.
     */
    private readonly pendingToolCalls;
    /**
     * Dispatch-promise watchdog (pure state machine in src/watchdog): after an
     * assistant caption promises/claims a backend dispatch, reminds once through
     * the existing unbound standalone-commentary (spoken) channel when no
     * delegation arrives in time. Metadata-only logging; no diagnostics fields.
     */
    private readonly dispatchWatchdog;
    /**
     * Watchdog LLM review rings (per call, memory only, scrubbed at snapshot
     * time): finalized transcript lines, delegation creations, task-control
     * outcomes. Never exposed through diagnostics or RPC.
     */
    private readonly watchdogTranscript;
    private readonly watchdogDelegations;
    private readonly watchdogTaskControl;
    /**
     * m3: per-call best-effort ok classification of foreground CONTROL tool
     * outputs (keyed by the same scrubbed callId as the diagnostics entry).
     * Review metadata only; never a diagnostics field, never the output text.
     */
    private readonly watchdogControlToolOk;
    /** Per-call review cost/breaker counters (reset at call start/end). */
    private watchdogReviewCalls;
    private watchdogReviewFailures;
    /** Pre-voice filter (dedupe / summarize before a task frame is spoken); see src/moss/prevoice.ts. */
    private preVoiceFilter;
    /** M1: bounded set of runs for which at least one aggregated continuation was sent. */
    private readonly toolContinuedRuns;
    /** M1: delegation ids of receipts reserved by an in-flight dsh_pending_receipts call. */
    private readonly reservedReceiptIds;
    /** Active secrets: the MOSS API key + every saved user credential value. Host memory only. */
    private activeSecrets;
    private secretsLoaded;
    private secretsRefreshing;
    /** Monotonic version of the secret set: bumped by rememberSecret and every refresh request. */
    private secretsVersion;
    /** True while a (re)load is requested; an in-flight refresh loops while this stays true. */
    private secretsDirty;
    /** MOSS key currently used by the live connection (kept in activeSecrets while the call lives). */
    private activeApiKey;
    private readonly credentialEventDisposers;
    private readonly credentialToolDisposers;
    private credentialToolsInstalled;
    private readonly credentialRequests;
    private readonly credentialRequestLastPushAt;
    private readonly credentialRequestListeners;
    private readonly credentialReminderIntervalMs;
    private readonly credentialReminderTtlMs;
    private readonly toolRegistryRequire;
    private toolRegistryResolved;
    private toolRegistryCtor;
    private toolRegistryAvailable;
    private toolRegistryError;
    private reconfigureRetryTimer;
    private reconfigureRetryAttempt;
    /** True between 'attached'(reconnected) and its paired 'reconnected' event. */
    private attachedEventForReconnect;
    /** M-2: true while the state is a recoverable retry condition (reconfigure backoff). */
    private stateRecoverable;
    private readonly callTaskIds;
    private readonly callTargetIds;
    private transcriptChain;
    private activeRun;
    /** Serializes public startCall()/stopCall() (H3): a start waits for an in-flight stop. */
    private callChain;
    /** Monotonic call generation (H3): old teardowns may only clear state they still own. */
    private callEpoch;
    private readonly playbackQueue;
    private lastAudio;
    /**
     * Most recent audio chunk held back until the next chunk arrives (it was not
     * the last one), `response.audio.done` closes the current audio scope (then
     * it is flushed with `last:false, scopeEnd:true`), or the run reaches a true
     * terminal (then it is flushed with `last:true` so the gateway emits the
     * closing `audioEnd`).
     */
    private bufferedAudio;
    /** Call generation the held `bufferedAudio` chunk belongs to (voice activity epoch isolation). */
    private bufferedAudioEpoch;
    /** Runs for which a true terminal was already signalled (duplicate terminals are ignored). Bounded. */
    private readonly endedAudioRuns;
    /**
     * Runs whose held final chunk was already flushed with `scopeEnd:true` at
     * `response.audio.done`. A later true terminal (`response.ended` etc.) finds
     * no carrier chunk left, so it emits `audioEnd` independently and removes
     * the run here. A continuation chunk for the same run removes it too.
     * Bounded.
     */
    private readonly scopeEndedRuns;
    /** H-1 receipt fallback timers: runId -> pending auto `playback.completed`. */
    private readonly playbackCompletedTimers;
    /** Runs for which a client `playedRun` receipt was already forwarded. Bounded. */
    private readonly clientCompletedRuns;
    /** Runs for which the Host auto-fallback already sent `playback.completed`. Bounded. */
    private readonly autoCompletedRuns;
    /** Runs for which an independent (no carrier chunk) `audioEnd` was emitted. Bounded. */
    private readonly independentAudioEndRuns;
    /** Runs with a tool round in flight: the continuation shares the same run_id, so terminal frames are deferred. */
    private readonly toolPendingRuns;
    /** Terminal frames received while the run is waiting for its tool continuation. */
    private readonly deferredRunEnds;
    private readonly deferredRunTimers;
    private audioChunkSeq;
    private audioRunSeq;
    private readonly audioOutListeners;
    private readonly transcriptListeners;
    /** Listeners that want a standalone `audioEnd` signal (true terminal after the carrier was flushed with scopeEnd). */
    private readonly runEndListeners;
    /**
     * Read-only voice activity tracker (contract v1). It stores only ids, enums,
     * counters and timestamps — never PCM, text, tool arguments or payloads.
     * Every observer call is synchronous and guarded: it can never affect the
     * voice hot path.
     */
    private readonly voiceActivity;
    /** Disposers of this manager's own state/audio/run-end subscriptions to the tracker. */
    private readonly voiceObserverDisposers;
    /**
     * Runs whose upstream `response.interrupted` frame was seen by the voice
     * funnel: the `barge-in(moss)` delta is emitted together with `run.end`
     * AFTER `finishAudioRun` flushed the carried audio chunk. Value = call epoch.
     */
    private readonly voiceMossBargeInRuns;
    /** Recoverability classification of the current `lastError` (voice activity only; never exposes message). */
    private lastErrorRecoverable;
    /**
     * P1: in-progress assistant captions from `output.transcript.updated`,
     * keyed by run id. A newer update REPLACES the cached draft of the same run
     * (latest cumulative text wins). Drafts are cached ONLY: they are never
     * pushed to transcript listeners and never persisted, so downstream
     * consumers (RPC state.recentTranscript, gateway broadcast/replay, Android)
     * receive exactly one assistant caption per run. Only a finalized caption
     * (done or terminal fallback) is pushed once + persisted once. Bounded.
     */
    private readonly liveAssistantTranscripts;
    /** Runs whose assistant caption was already finalized (persisted once). Bounded. */
    private readonly finalizedAssistantTranscripts;
    /**
     * Per-turn user transcript state (bounded FIFO by first-seen insertion
     * order). Reset at every new call. Keyed by `sessionGen + raw turn` so a
     * fresh MOSS session that restarts turn numbering ("1" again) gets its own
     * entry instead of hitting the old session's confirmed row.
     */
    private readonly userTranscripts;
    /**
     * Monotonic MOSS-session generation within the current call. 1 for the first
     * session; bumped whenever the connection attaches to a different MOSS
     * session (session_expired / sameSession=false). The emitted turn key is
     * `<sessionGen>:<rawTurn>`.
     */
    /**
     * Transcript fold-key generation. Instance-level monotonic (never reset to 1
     * per call): `doStartCall` bumps it for every new call and `noteMossSession`
     * bumps it again for a mid-call MOSS session change, so a turn key like
     * `"1:6"` from one call can never collide with `"1:6"` from another call.
     */
    private transcriptSessionGen;
    /** Wall-clock time of the first `response.created{kind:"speech"}` per turn (backchannels excluded). */
    private readonly speechResponseCreatedByTurn;
    /** Last response.created record for diagnostics (turn/kind/run id only, never text). */
    private lastResponseCreated;
    /** Latest gateway uplink snapshot for the current call (assigned via reportGatewayUplinkDiagnostics). */
    private gatewayUplinkDiagnostics;
    /** Latest Android client-diagnostics report (H7); replaced wholesale per frame. */
    private clientDiagnostics;
    /** Last captured connection diagnostics (kept after the connection is torn down). */
    private lastConnectionDiagnostics;
    /** Per-call uplink accounting (manager → MOSS connection). */
    private readonly uplinkDiagnostics;
    /** Bounded real-audio preroll for the manager → MOSS segment (never silence). */
    private readonly uplinkPreroll;
    private uplinkPrerollBytes;
    private readonly uplinkPrerollDiagnostics;
    /** Per-call MOSS inbound frame/transcript diagnostics (no text, only lengths/ids/timestamps). */
    private readonly mossDiagnostics;
    private diagnosticsPersistTimer;
    private diagnosticsPersistAt;
    /** Non-secret diagnostic counters exposed through getState() (cumulative for this manager). */
    private readonly diagnostics;
    private readonly stateListeners;
    private readonly interactionNewListeners;
    private readonly interactionResolvedListeners;
    private readonly interactionResolvedIdListeners;
    private readonly openInteractions;
    private remoteProbe;
    private remoteNotifier;
    private readonly delegationHandlers;
    constructor(options: GlobalVoiceManagerOptions);
    private createExecutor;
    /**
     * Resolve DSH's `AgentToolRegistry` from the Host process at runtime
     * (`@deepseek-ai/dsh-tools/pipeline`, a peer dependency). The result is
     * cached on the manager INSTANCE (never module-level). A resolution failure
     * is reported loudly: explicit warn log + `toolRegistryAvailable:false` /
     * `toolRegistryError` exposed through the state RPC — never silent debug.
     */
    private resolveAgentToolRegistryCtor;
    /**
     * Lazily build and cache the DSH auxiliary-model review client. Returns
     * undefined when the optional slot or `ctx.llm.prepareCall` is unavailable,
     * so `createReviewModel` returns undefined and the existing rule fallback
     * runs (there is NO silent fallback to MOSS). Consent and the primary model
     * are read dynamically on every review call.
     */
    private dshReviewModelClient;
    /**
     * M9: only exempt a provider from the cloud-consent gate when DSH provider
     * metadata explicitly marks it as on-device. DSH 0.3.0-rc.4 `LlmProviderInfo`
     * has no such field, so with the real Host this is always false and every
     * summarizer model requires explicit user consent.
     */
    private providerLooksLocal;
    /** Scrub every active secret (MOSS key + all saved credential values) out of `text`. */
    private scrub;
    /** M10/M1: scrub for the interaction bridge; any scrub failure fails closed (never returns raw text). */
    private scrubForInteraction;
    /** M10: recursive scrub + clamp for interaction payloads/questions (sanitizer is shared with the bridge). */
    private scrubInteractionPayload;
    private rememberSecret;
    /**
     * Reload the in-memory secret set: the MOSS key plus every ref listed in
     * `settings.credentials` (and the key held by the active call). Values live
     * only in Host memory and are never written to disk or returned by any RPC.
     *
     * H2: versioned + dirty. A refresh that observed any change while in flight
     * (new rememberSecret, credential settings mutation, another refresh request)
     * runs another round; results are always merged with values remembered
     * meanwhile, so an old snapshot can never drop a newer secret. The scrub
     * set is therefore monotonic: removing a credential stops re-reading it but
     * never makes a previously known value un-scrubbable in this process.
     */
    private refreshActiveSecrets;
    private ensureSecretsFresh;
    /** Subscribe to DSH credential updates (credentials/reference-updated) → refresh the secret set. */
    private bindCredentialEvents;
    /**
     * Register `voice_get_credential` and `voice_request_credential` GLOBALLY on
     * the Host `ctx.tools` (the backend DSH model of any session/turn can call
     * them). Authorisation is NOT visibility-based: `voice_get_credential`
     * re-reads `settings.credentials[ref].allowBackendModelRead` on every call.
     * Returns are ignored; the disposers are released in dispose().
     */
    private installCredentialTools;
    /**
     * Narrow ports for the inbound announcement service. Read-only adapters over
     * the existing manager state: live call gate, standalone commentary send,
     * live whitelist, title lookup, scrubber and clock. Never logs the body.
     */
    private createAnnouncePorts;
    /**
     * Dispatch-promise watchdog wiring: mirror the call lifecycle into the pure
     * state machine. Only an attached call keeps a pending check armed; paused,
     * reconnecting, offline, closed and error all reset the per-call state.
     * Never touches wire/diagnostics state.
     */
    private syncDispatchWatchdogCallState;
    /** Clear the per-call review rings and cost/breaker counters. */
    private clearWatchdogReviewState;
    /** Record one finalized transcript line (never a draft); text capped at 600 code points. */
    private recordWatchdogTranscriptLine;
    /** Record one inbound `session.delegation.created` frame (purpose + current target title). */
    private recordWatchdogDelegationFrame;
    /** Fill the target title for a delegation creation once its TaskRecord exists. */
    private recordWatchdogDelegationTask;
    /** Last N user/assistant rounds of finalized lines (at most 2*N entries). */
    private watchdogLastTurns;
    /**
     * Build the review input JSON per WATCHDOG_INPUT_SHAPE. Every string is
     * scrubbed with the active-secret scrubber; no API key or extra field ever
     * enters it.
     */
    private buildWatchdogReviewInput;
    /**
     * One model call. The hard deadline race lives in the watchdog around the
     * WHOLE review callback (input assembly + store.list() + this model call);
     * the client also receives the same timeoutMs so it aborts its own request.
     */
    private completeWatchdogReview;
    /**
     * Dispatch-promise watchdog review callback. `off` never calls the model;
     * `shadow` calls it and logs metadata only, always returning undefined so the
     * watchdog keeps the deterministic reminder; `on` applies the validated
     * verdict. At most 12 reviews per call; 3 consecutive failures open the
     * breaker for the rest of the call. Any failure returns undefined (rule
     * fallback). Logs carry metadata only — never prompts, transcripts, model
     * output or factLine text.
     */
    private reviewWatchdogCandidate;
    /** Metadata-only review log (never transcript, prompt, output or factLine text). */
    private logWatchdogReview;
    /**
     * Replay queued `moss_announce` notifications once a call is attached AND
     * configured (first attach and every successful reconnect). No timers: the
     * service scans the queue only here. Bounded to 5 sends per scan.
     */
    private replayAnnouncements;
    /**
     * `voice_request_credential` sink. One pending reminder per ref (stable
     * requestId); a reminder is pushed on first request, when the reason/caller
     * changes, or when the throttle interval elapsed since the last push. Every
     * call still returns the fixed waiting shape to the model.
     */
    private handleCredentialRequest;
    /** Drop one pending reminder (credential saved/toggled/read/expired or dismissed). */
    private clearCredentialRequest;
    private pruneCredentialRequests;
    /**
     * Gateway/UI hook: subscribe to owner-facing credential-entry reminders
     * requested by a backend model. Receives the scrubbed notice (never a value).
     */
    onCredentialRequest(listener: (notice: CredentialRequestNotice) => void): () => void;
    /** Pending credential-entry reminders (settings page / gateway reconnect snapshot). */
    pendingCredentialRequests(): CredentialRequestNotice[];
    /** Owner dismissed a reminder (UI hook); returns true when one was pending. */
    dismissCredentialRequest(ref: unknown): boolean;
    /**
     * Interaction binding (H3/M7): true only when `sessionId` is the CURRENT
     * voice target — a call is live, the target is selected, and the session is
     * still whitelisted. External sessions never qualify.
     */
    isVoiceTargetSession(sessionId: string): boolean;
    /**
     * FR-08: recover the raw tool-call arguments for an approval card. DSH's
     * approval waterfall omits arguments (callId links the PC card), so scan the
     * target session's recent `tool/call` events for the matching callId.
     *
     * A2: `sessionController.wait()` only returns assistant/message records, so
     * this uses the real events API instead:
     *   sessionController.events({ address: { kind: 'session', sessionId },
     *     maxMessages: 20 }, AbortSignal.timeout(3000))
     *     -> Promise<{ records: SessionEventEntry[], hasMore, cursor }>
     *     -> record = { type: 'event', event: { type, seq, time, data } }
     *     -> event.type === 'tool/call' && event.data.callId === callId
     *     -> event.data.arguments (raw JSON string).
     * When only `follow` exists, its first `snapshot` frame's records are used.
     * The page is message-aligned (maxMessages counts user/assistant messages
     * and carries every tool/call in between), so the active approval's
     * tool/call is in the newest window; scanning is capped at 200 records.
     * Best effort and bounded; the result is scrubbed of saved secrets.
     */
    private lookupToolArguments;
    /**
     * `sessionController.follow()` is an AsyncIterable whose first frame is the
     * complete opening `{ type: 'snapshot', cursor, records, hasMore, ... }`.
     * Read only that frame, bounded by the same 3s timeout, and always close the
     * iterator. (Primary path is `events`; this is only a compatibility fallback.)
     */
    private readFollowSnapshotRecords;
    private init;
    /** Resolves once persisted settings/state have been loaded. */
    ensureReady(): Promise<void>;
    private stateFilePath;
    private persistState;
    /** Best-effort persist of manager options into the Cordis plugin config (configEditor). */
    private persistConfig;
    private loadSettingsFresh;
    private serializeSettings;
    getAllowedSessionIds(): readonly string[];
    /**
     * SettingsPort: permission mode for sessions created by
     * `concertante_voice_session_create`, read from the current settings.
     * Any illegal/absent value falls back to the default `'auto'`.
     */
    getSessionCreatePermission(): SessionCreatePermissionMode;
    /**
     * SettingsPort: agent preset requested for sessions created by
     * `concertante_voice_session_create`, read from the current settings. Any
     * illegal/absent value falls back to the default `'standard'`.
     */
    getSessionCreatePreset(): SessionCreatePreset;
    /**
     * Optional SettingsPort capability: probe whether the native `standard`
     * preset is currently usable before the voice create tool requests it.
     * `agentPresets` is read optionally via `ctx.get` (never a static inject).
     * Returns `false` for not-found / broken / invalid, `true` for a healthy
     * `standard`, and `undefined` when the service is unavailable (unknown).
     */
    canCreateWithStandardPreset(): Promise<boolean | undefined>;
    /**
     * SettingsPort: LLM review switches (model / watchdog / prevoice), read from
     * the current settings. Any illegal/absent field falls back to its default
     * (`model: 'moss'`, `watchdog: 'off'`, `prevoice: 'off'`).
     */
    getLlmReviewSettings(): LlmReviewSettings;
    addAllowedSession(id: string): Promise<void>;
    getCurrentTarget(): string | null;
    /**
     * Select (or clear) the voice target. Only whitelisted sessions are
     * accepted; the selection is in-memory only (a restart requires selecting
     * again, matching the agreed design) and is recorded on the active call.
     */
    setCurrentTarget(id: string | null): Promise<void>;
    private resolveTitleFor;
    private currentTargetSnapshot;
    /** Current target with display title (for RPC/state). */
    getTargetInfo(): {
        sessionId: string;
        title: string;
    } | null;
    /** Subscribe to call/task state changes (overlay fan-out); called with no arguments. */
    onStateChanged(listener: () => void): () => void;
    /**
     * Gateway hook: subscribe to call-state changes; the listener receives the
     * new CallState and (as an optional second argument) the generation /
     * recoverable metadata for `state` frames (M-2/M-3).
     */
    onStateChange(listener: (state: CallState, info?: StateChangeInfo) => void): () => void;
    private addStateListener;
    private notifyState;
    /**
     * Read-only voice activity stream (contract v1). Each accepted change is
     * published as one delta; a phase change is always published. Listeners are
     * called synchronously inside try/catch and are never awaited, so a slow or
     * throwing subscriber can never affect the voice hot path. Returns an
     * unsubscribe function.
     */
    onVoiceActivity(listener: (event: VoiceActivityEvent) => void): () => void;
    /** Authoritative current voice activity state (same shape as the SSE snapshot frame). */
    getVoiceActivitySnapshot(): VoiceActivityEvent;
    getCallSnapshot(): CallSnapshot;
    isCallLive(): boolean;
    private settingsView;
    /** Full snapshot for `state` RPC (overlay + settings page bootstrap). */
    getState(): Promise<Record<string, unknown>>;
    private uplinkSnapshot;
    /** MOSS frame/transcript diagnostics: counts, timestamps, lengths, ids — never text. */
    private mossSnapshot;
    private connectionSnapshot;
    /**
     * GatewayHostPort hook: latest gateway uplink diagnostics snapshot. Stores
     * it for getState()/the per-call summary and schedules a throttled
     * persistence into the per-call diagnostics file while a call is active.
     */
    reportGatewayUplinkDiagnostics(summary: GatewayUplinkDiagnostics): void;
    /**
     * GatewayHostPort hook (H4): the gateway reports its mute summary after any
     * connection open/close or mute change. Stored for the RPC state mirror so
     * the legacy global indicator and the per-connection effective states can
     * never silently diverge.
     */
    reportGatewayMuteState(state: GatewayMuteState): void;
    /**
     * GatewayHostPort hook (H7): replace the latest Android client-diagnostics
     * report. The frame is cumulative per client session, so the newest one
     * replaces the previous wholesale (never summed). Persisted (throttled) as
     * the `clientDiagnostics` segment of the per-call diagnostics file.
     */
    reportClientDiagnostics(report: Record<string, unknown>): void;
    /** Per-call incident summary persisted into diagnostics/<callId>.json (counters/events/timeline only). */
    private buildCallDiagnosticsSummary;
    private persistCallDiagnostics;
    private scheduleDiagnosticsPersist;
    private clearDiagnosticsPersistTimer;
    /** Reset per-call observability state when a new call generation begins. */
    private resetCallDiagnostics;
    private runExecutor;
    private reportThroughActiveRun;
    /**
     * L2: a concrete approval/question notice failed to persist after its async
     * announce had already suppressed the executor's generic waiting_user hint
     * (the record was treated as announceable while the Promise was in flight).
     * Speak that remembered generic hint now so the user is never left in
     * silence while an approval/question is pending. Runs at most once per
     * suppressed hint: the slot is cleared before reporting. If another
     * concrete notice is accepted/in flight for the session, keep waiting; if
     * nothing is pending any more, drop the stale hint.
     */
    private replayWaitingFallback;
    /**
     * Report one Timeline receipt line on the active run. DelegationStateManager
     * records every reportProgress entry with source 'backend-tool'; the entry
     * pushed by this synchronous call is re-tagged 'timeline' right after it is
     * accepted (same TaskRecord object, before the queued upsert reads it).
     *
     * P2 (auto-receipt fallback + dedupe):
     *  - Every receipt carries {@link TIMELINE_RECEIPT_DEDUPE_HINT} so MOSS
     *    ignores it (no repeat speech, no paraphrase) when the progress was
     *    already voiced. The hint is appended for silent receipts too, because
     *    the model still reads the thinking entry.
     *  - Conditional speech: when the active task has no spoken progress frame
     *    within `autoReceiptSpokenGapMs` (default 8000ms), the receipt is
     *    upgraded to `spoken: true` (never priority) so progress is still voiced
     *    when the agent reports nothing. When the agent (or an interactive
     *    priority notice, or an earlier spoken receipt) spoke recently, the
     *    receipt stays silent `thinking.append` (`spoken: false`) and never talks
     *    over the agent. A spoken receipt is still bound by the delegation
     *    layer's minSpokenIntervalMs budget and may be downgraded to thinking.
     *  - The 'timeline' source attribution is unchanged.
     */
    private reportTimelineProgress;
    /** M1: scrub helper that fails closed (null) when the scrubber throws or returns a non-string. */
    private scrubOrNull;
    /**
     * M1/M10: build the spoken question commentary from the (already bridge-
     * sanitized) original questions. The complete text is scrubbed BEFORE any
     * length clamp; a scrub failure suppresses the announcement entirely.
     */
    private announceQuestion;
    /**
     * M3: assemble the trailing question-id meta from COMPLETE ids only. Ids
     * are added one by one while they fit `metaBudget` code points (wrapper and
     * the "等 N 个问题" suffix included). An id that does not fit is omitted
     * whole and counted; no id is ever cut in half. If not even one id fits,
     * the whole meta is omitted. Returns the meta string ('' when omitted).
     */
    private buildQuestionIdsMeta;
    /**
     * M1/M10: approval hint only (never spoken as an answerable question). Covers
     * legacy approval/request, CUA intent approvals and plan review. Full scrub
     * happens before the clamp; scrub failure suppresses the hint.
     */
    private announceApproval;
    private handleInteractionNew;
    private handleResolvedNotice;
    /** Gateway hook: subscribe to newly pending interactions (questions + approvals, original payload). */
    onInteractionNew(listener: (entry: UiPendingInteraction) => void): () => void;
    /**
     * Gateway hook (GatewayHostPort): notified with the requestId whenever an
     * interaction stops being pending (answered on any side, timed out,
     * cancelled or disposed) so remote clients can close their card.
     */
    onInteractionResolved(cb: (requestId: string) => void): () => void;
    /** Rich variant of {@link onInteractionResolved}: winner + the settled entry (for logging/UI). */
    onInteractionNotice(listener: InteractionResolvedListener): () => void;
    /** Gateway hook: all currently pending interactions with their original payload. */
    pendingInteractions(): UiPendingInteraction[];
    /** Gateway hook: whether an authenticated phone is online right now. */
    hasRemoteClient(): boolean;
    setHasRemoteClient(fn: () => boolean): void;
    /** Gateway hook: receives resolved notices + call state snapshots for push to phones. */
    setRemoteNotifier(fn: ((notice: RemoteNotifierNotice) => void) | null): void;
    private handleTaskUpdated;
    /**
     * Dispatch-receipt fix: a runnable TaskRecord was really created (emitted
     * once per delegation). Diagnostics only — ids, target session id, the
     * target title LENGTH, status and timestamp; never title/objective text.
     */
    private handleTaskCreated;
    /** Scrub + clamp one opaque diagnostic id/label (ids are never secret text, but scrub anyway). */
    private diagnosticId;
    /** Append to a bounded diagnostic ring (oldest entries are dropped first). */
    private pushBoundedDiagnostic;
    /**
     * Dispatch-receipt fix: record the inbound `session.delegation.created` /
     * `session.delegation.cancelled` frame itself: ids, target label, owner
     * turn id, objective LENGTH only, purpose label, MOSS session id, time.
     * It never stores the objective text or any other free text.
     */
    private recordDelegationEvent;
    /**
     * Dispatch-receipt fix: record an inbound `error` frame BEFORE the
     * connection turns it into lastError: scrubbed code, message LENGTH only
     * and the (opaque) client_event_id of an append rejection when present.
     */
    private recordInboundError;
    /** Dispatch-receipt fix: append one bounded foreground-tool-call diagnostic and schedule persistence. */
    private recordForegroundToolCall;
    private updateCallIndex;
    private requireMossKey;
    /** Current normalized direct-tool settings (master switch defaults to off). */
    private currentDirectToolSettings;
    /**
     * Catalog + original lister entries. With the master switch OFF this never
     * creates the dedicated Agent and never runs an on-demand MCP loader: it
     * reads the unscoped `ctx.tools.getAll()`. Only when enabled does it ensure
     * the dedicated Agent and load on-demand servers.
     */
    private collectDirectCatalog;
    /**
     * Catalog used when the dedicated Agent cannot mount a native preset
     * (`no-native-preset`): list the global tool definitions but mark EVERY row
     * unavailable with the explicit reason so the settings page explains why
     * nothing is offered. `selectEnabledDirectTools` never picks unavailable
     * rows, so the direct-tool offer stays empty.
     */
    private noNativePresetDirectCatalog;
    /**
     * Read-only provider for `directTools.catalog`. Never throws. With the
     * master switch off it does not create an Agent and does not run loaders.
     */
    directToolsCatalog(): Promise<DirectToolCatalog>;
    private clearDirectToolsOffer;
    /**
     * Prepare the direct-tool offer right before `conn.configure(...)` (call
     * start and reconnect). Ensures the Agent + a fresh catalog within 3s; any
     * failure/timeout means this call silently offers NO direct tools. On
     * success the MOSS alias -> real name mapping and real-name set are frozen
     * for the whole call generation (M-3).
     */
    prepareDirectTools(): Promise<void>;
    /**
     * Build the frozen offer from the prepared catalog + original lister
     * entries: MOSS `session.update.tools` schemas (alias + spoken suffix +
     * original JSON Schema), the alias -> real mapping and the real-name set.
     * Oversized schemas (>6000) are skipped (debug) and the total tool list
     * never exceeds MOSS's 128 ceiling (warn).
     */
    private buildDirectToolOffer;
    /** Schemas sent to MOSS for this call generation (none when the switch is off). */
    private currentDirectToolSchemas;
    private buildConfigureOptions;
    /**
     * P13: a rejected/unavailable voice must never block or fail the call.
     * configure() already fell back to the official default voice; surface a
     * recoverable hint in lastError so the user knows why the chosen voice is
     * not in effect. `applied:true` / no voice step leaves lastError untouched.
     */
    private applyConfigureVoiceOutcome;
    /**
     * P15: speech rate / volume / delivery lead are best-effort. A server
     * rejection or timeout never fails configure() and never blocks the call;
     * expose a recoverable hint in lastError so the user knows the chosen
     * audio-output settings are not in effect. `applied:true` / no output step
     * (all three null) leaves lastError untouched.
     */
    private applyConfigureOutputOutcome;
    /**
     * H3: serialize public call lifecycle operations. A `startCall` waits for an
     * in-flight `stopCall` (including its connection close) to complete before
     * opening the next call generation, and concurrent starts share the queued
     * turn (the later ones observe the live call and return its snapshot).
     */
    private enqueueCallOp;
    /**
     * Start the single global call. Idempotent: concurrent calls are serialized
     * through the lifecycle queue; while one is attached/paused/reconnecting the
     * current snapshot is returned without opening a second connection.
     */
    startCall(options?: {
        sessionId?: string;
    }): Promise<CallSnapshot>;
    private startCallOnce;
    /** Effective MOSS `user` query identity for a profile (trimmed stableUserId, else the default). */
    private effectiveMossUserId;
    private doStartCall;
    /**
     * Stop the MOSS call gracefully (`session.close`). Local delegation tasks
     * keep running; their unacked receipts remain persisted in the Outbox and
     * are summarized for the next call. Serialized with startCall via the
     * lifecycle queue (H3): a start waits until this teardown has fully finished.
     */
    stopCall(options?: {
        expectedEpoch?: number;
    }): Promise<StopCallResult>;
    private stopCallOnce;
    /**
     * H3: tear down the connection/call captured at entry. Only state that still
     * belongs to that generation (same call record identity + same callEpoch +
     * same activeApiKey/configured connection) is cleared after the async
     * `conn.close()`, so a slow old stop can never end or orphan a newer call.
     */
    private teardownConnection;
    private attachConnectionListeners;
    private removeConnectionListeners;
    private onConnectionState;
    private onConnectionError;
    private onConnectionFatal;
    /**
     * Record the actual MOSS session id. Whenever it changes within a call (a
     * fresh session after session_expired, or sameSession=false on reconnect),
     * bump the transcript session generation so a restarted turn numbering
     * ("1" again) gets a new fold key instead of colliding with the old row.
     */
    private noteMossSession;
    private onSessionAttached;
    private onSessionChanged;
    /** Lifecycle reconcile on EVERY successful attach (first attach and reconnects). */
    private onConnectionAttached;
    private onReconnected;
    private clearReconfigureTimer;
    private scheduleReconfigureRetry;
    private reconfigureAfterReconnect;
    /**
     * Incoming PCM16 chunk. The most recent chunk is held back until either the
     * next chunk arrives (the held one was not last), `response.audio.done`
     * closes the current audio scope (flushed with `last:false, scopeEnd:true`),
     * or a TRUE run terminal is observed: `response.ended`, a terminal
     * `response.done`, `response.audio.stop`, `response.interrupted`, a user
     * interrupt, hang-up or teardown (then it is flushed with `last:true`).
     *
     * H-1 two-signal model: `scopeEnd` tells clients "all audio of this scope
     * has been delivered" so a fully-played run can emit `playedRun` →
     * `playback.completed` (MOSS withholds the assistant transcript and
     * `response.ended` until it receives that receipt). `last`/`audioEnd` remain
     * reserved for the true run terminal. Same-run continuation audio simply
     * re-opens the scope; clients support re-opening after either signal and
     * `playedRun` stays once per run id.
     */
    private onConnectionAudio;
    /**
     * H-1: `response.audio.done` closes the current audio scope. Flush the held
     * final chunk NOW with `last:false, scopeEnd:true` (the gateway forwards
     * `scopeEnd:true` on that audio frame and emits NO `audioEnd`): the clients
     * can finish playing and send `playedRun` → MOSS `playback.completed`, which
     * MOSS needs before it emits `output.transcript.done` + `response.ended`.
     * Holding this chunk until `response.ended` deadlocked that dependency
     * (c3731e8 regression: no audio → no receipt → ~15s playback_timeout →
     * interrupted{text:""} → no assistant caption at all).
     *
     * The run is remembered in `scopeEndedRuns` (NOT `endedAudioRuns`): the
     * later true terminal finds no carrier chunk left and emits an independent
     * `audioEnd` (see finishAudioRun). Continuation audio for the same run_id
     * clears the mark and keeps playing.
     *
     * Receipt fallback: a run whose clients never report `playedRun` (old
     * Android build, tainted run, stalled playback) would still lose its
     * transcript, so schedule a short grace timer that sends
     * `playback.completed` on the clients' behalf (deduplicated against real
     * receipts in onPlaybackEvent).
     */
    private onAudioSegmentDone;
    /** H-1: `response.audio.stop` is a true terminal for its run. */
    private onAudioStop;
    /**
     * A run terminal frame arrived. If a tool round of the same run is in flight
     * the continuation reuses this run_id (probe P4), so the first terminal is
     * deferred until continuation audio arrives or a second terminal confirms
     * the end (with a short safety timer).
     */
    private handleRunTerminal;
    /**
     * Emit the true run terminal. Two mutually exclusive cases:
     *  - a held carrier chunk of this run exists: flush it with `last:true`
     *    (the gateway turns that into the trailing audio + `audioEnd`);
     *  - the held carrier was already flushed at `response.audio.done`
     *    (scopeEnd, `scopeEndedRuns`): emit an independent `audioEnd` through
     *    `onRunAudioEnd` so clients still learn the run truly ended.
     * Remember the run so duplicate terminals never emit a second audioEnd.
     * Runs without any audio have no carrier and no scope end → no audioEnd.
     */
    private finishAudioRun;
    private rememberEndedRun;
    /** Insert into a bounded run-id set (newest last, max 256 entries). */
    private rememberBoundedRun;
    /** Notify gateway listeners that `runId` truly ended although its carrier chunk was already flushed. */
    private emitRunAudioEnd;
    private scheduleDeferredRunFinish;
    private clearDeferredRunTimer;
    /** A foreground tool round started for `runId`: its continuation reuses the same run. */
    private noteToolRound;
    /** Tool result submission failed/never continued: release a deferred terminal immediately. */
    private releaseToolPendingRun;
    private resetAudioRunState;
    /**
     * Emit the buffered chunk to the queue + audio-out listeners. `last:true`
     * marks the whole-run terminal carrier; `scopeEnd:true` (always with
     * `last:false`) marks the end of an audio scope closed by
     * `response.audio.done`.
     */
    private flushBufferedAudio;
    /**
     * H-1 receipt fallback. MOSS withholds the assistant transcript and
     * `response.ended` until it receives `playback.completed` for the run, and
     * gives up with `playback_timeout` (~15s). If no client reports `playedRun`
     * within the grace window after `response.audio.done` (old build without
     * scopeEnd support, tainted run, stalled playback) the Host sends the
     * receipt itself. Deduplicated against real receipts:
     *  - a real `playedRun` in onPlaybackEvent clears the timer;
     *  - once the fallback fires, a later real `playedRun` for that run is not
     *    forwarded again (`autoCompletedRuns`).
     */
    private scheduleAutoPlaybackCompleted;
    private onAutoPlaybackCompletedTimer;
    private clearPlaybackCompletedTimer;
    private clearAllPlaybackCompletedTimers;
    /**
     * Gateway hook: report the phone's real playback progress back to MOSS.
     * Returns true when the receipt frame was handed to the transport.
     */
    onPlaybackEvent(event: PlaybackEvent | null | undefined): boolean;
    private onConnectionFrame;
    private pickString;
    /** Run id of a MOSS response frame (snake/camel/response nested shapes), falling back to the last audio run. */
    private pickFrameRunId;
    /** Explicit run id of an output.transcript.* frame (no lastAudio fallback). */
    private pickTranscriptRunId;
    private pickTranscriptTurnId;
    /** Trim + scrub one transcript text with the complete active-secret set; absent/empty → ''. */
    private scrubTranscriptText;
    /**
     * Push one transcript line to every listener. Finalized lines carry
     * `final:true`; live assistant drafts from `output.transcript.updated`
     * carry `final:false` + `runId` so the gateway can coalesce successive
     * versions of the same reply in its replay buffer. ControlPlane (RPC) only
     * reads role/text/at. Neither `runId` nor `final` is sent on the wire.
     */
    private emitTranscriptLine;
    /** Append one finalized transcript line to the call record (serialized chain). */
    private persistTranscriptLine;
    /**
     * Legacy user speech done handler for frames WITHOUT `data.turn` (old
     * synthetic shape `{text, turn_id}`): push once + persist once, no turn.
     * Real MOSS frames carry `data.turn` and go through `onInputTranscriptDoneTurn`.
     */
    private onInputTranscriptDone;
    private debugInputTranscriptFrame;
    /** Bounded per-turn user transcript state; insertion order = first-seen order. */
    private userTranscriptEntry;
    /**
     * M5 display-only hygiene: MOSS `updated` drafts can begin with all or part
     * of a previous, already-confirmed turn of the same MOSS session (E3). Strip
     * the longest known confirmed-turn prefix from the live caption so the old
     * sentence never appears as the new turn's draft. This never changes what
     * MOSS said: `done` remains the clean final text and is not rewritten here.
     */
    private stripStaleTurnPrefix;
    /**
     * `input.transcript.updated` = the live DRAFT of one turn. MOSS updated text
     * is NOT monotonic: the 10-case p16 probe saw 7/14 turns shrink or rewrite
     * non-prefix-wise, and some turns briefly begin with the previous turn's
     * whole sentence before resetting. Therefore replace this turn's draft
     * WHOLESALE (never append, never assume a stable prefix, never accumulate
     * into another turn). Drafts are real-time captions only: pushed with
     * `final:false` + `turn` (downstream replaces the same (role, turn) row) and
     * never persisted. `done` is the clean final text of the turn.
     */
    private onInputTranscriptUpdated;
    /**
     * Turn-keyed `input.transcript.done`: confirms this turn's clean final text
     * only (M5: an empty done.text is never promoted from the possibly
     * cross-turn-poisoned draft — the turn stays unfinalized), keeps the
     * first-seen `at`, emits one finalized replacement and appends a revisioned
     * line to the JSONL audit trail. A duplicate done with identical text is
     * ignored so one turn never yields two dialogue rows; M9: a late done with
     * different text is ignored once this confirmed turn has seen a `revised`.
     */
    private onInputTranscriptDoneTurn;
    /**
     * `input.transcript.revised` (official protocol; NOT observed from the real
     * service in the p16 probe, so this is protocol completeness, not the fix
     * for the truncation incident): replace the already-confirmed entry of
     * `data.turn` with `data.text` in place — never append a second dialogue
     * row. `data.previous` is compared against the current text for an audit
     * flag/length only; its plaintext is never persisted. Revisions arriving
     * after that turn's first `response.created{kind:"speech"}` are counted with
     * the time delta; backchannel responses are deliberately excluded.
     */
    private onInputTranscriptRevised;
    /**
     * `response.created`: remember its kind. A `backchannel` ("嗯") is created
     * BEFORE input.transcript.done in the real service and must never be read
     * as "the user's input is final"; only `kind:"speech"` counts as the main
     * response for revisedAfterResponseCreated diagnostics.
     */
    private onResponseCreated;
    /** `input.completed`: associate outcome + run_id with the turn for diagnostics (no text). */
    private onInputCompletedTurn;
    private onInputSpeech;
    /**
     * P1: `output.transcript.updated` carries the in-progress assistant
     * caption for one run (`{run_id, text, turn_id}`). Keep only the latest
     * cumulative text per run as an INTERNAL draft: do NOT push it to
     * transcript listeners and do NOT persist it (store.appendTranscript is
     * reserved for the finalized line, written exactly once per run). Pushing
     * every cumulative update made append-only consumers (RPC state, gateway,
     * Android CallRuntime) render one reply as many stacked captions at the
     * same timestamp; only the finalized caption (done / terminal fallback) is
     * pushed, exactly once. Drafts keep their first-seen time internally only
     * (`pending.at`); the emitted/persisted caption's `at` is the finalization
     * time (`finalizeAssistantTranscript`), so the display clock never goes
     * backwards when a reply is finalized after a later user sentence. An
     * identical re-send is ignored. A draft that arrives after the run was
     * already finalized is dropped.
     */
    private onAssistantTranscriptUpdated;
    /**
     * P1: `output.transcript.done` finalizes the assistant caption of a run.
     * `done.text` wins; if it is empty the last buffered draft is finalized. A
     * run is finalized (persisted + pushed) at most once: duplicate `done`
     * frames and a terminal fallback arriving after it are ignored.
     */
    private onAssistantTranscriptDone;
    /**
     * Finalize one assistant caption: push it to listeners exactly once and
     * persist it to the call transcript exactly once per run. Live drafts are
     * never pushed, so the finalized text is always the single caption push for
     * the run (whether it equals the last draft or replaces it). The caption's
     * `at` is the moment it is finalized (arrival order == display clock order);
     * the draft's first-seen time stays internal and is not carried over.
     */
    private finalizeAssistantTranscript;
    /**
     * P1 fallback for a run that ends WITHOUT `output.transcript.done`
     * (barge-in: `output.transcript.updated` → `response.interrupted{text}`, no
     * done; or any true terminal after drafts). Text preference:
     * `response.interrupted` frame text (data.text / response.text) > buffered
     * draft. Empty text with no draft (e.g. playback_timeout
     * `interrupted{text:""}`) produces NO line. Idempotent per run: a run
     * already finalized by `done` is never persisted twice; the pending draft is
     * cleared either way.
     */
    private finalizeAssistantFallback;
    /** Teardown fallback: finalize every still-open live assistant caption once. */
    private finalizeAllLiveAssistantTranscripts;
    /**
     * H-1 run-terminal classification for MOSS response frames.
     *  - `response.ended` (any terminal status) and `response.done` WITHOUT a
     *    function_call item are true run terminals.
     *  - `response.done` carrying a function_call is the end of a tool round
     *    only; the continuation shares the same run_id (probe P4), so it must
     *    not emit audioEnd. Its eventual terminal is deferred while the tool
     *    round is pending (see handleRunTerminal).
     *  - `response.interrupted` is a true terminal as well.
     */
    /** `playback_timeout` / explicit timeout reasons are not a user barge-in. */
    private isNonBargeInterruptionReason;
    private onResponseTerminalFrame;
    private toolContext;
    /**
     * Task-control adapter for `dsh_task_update`: classify the LIVE task state
     * and route to the executor (own open turn -> steer), the delegation queue
     * (still queued -> append to objective), or report terminal/ambiguous/not-found.
     *
     * M-2: every supplement is scrubbed HERE, before any route (steer or queued
     * amendment) can write it into the target session / persisted objective,
     * matching the queued path (`amendQueuedTask` scrubs again). Fail closed: a
     * scrub failure or an empty scrubbed result sends nothing and throws a fixed
     * failure text (surfaced by the tool as `补充说明发送失败：…`); the raw
     * supplement is never echoed, logged or persisted.
     */
    private resolveTaskUpdateOutcome;
    /**
     * fix-multi-call-count: `tool-continuation-flushed` is emitted by
     * MossConnection ONLY after `flushToolResponseRound` successfully sent the
     * ONE `response.create` for a tool round, carrying the exact callIds that
     * went on the wire. Count only when that REAL send aggregated >= 2 distinct
     * calls: separate continuation turns (even sharing a run/response id) each
     * send `call_ids:[1]` and never count, and a late sibling after a max-wait
     * partial flush echoes its output without another response.create, so it
     * never counts either.
     */
    private onToolContinuationFlushed;
    private onFunctionCall;
    private executeFunctionCall;
    /**
     * Route one MOSS direct-tool call through the independent invoker and submit
     * its text output through the existing `conn.submitToolResult` flow (echo +
     * aggregated `response.create`). Never enters `this.toolChain`.
     */
    private executeDirectFunctionCall;
    /** M1: remove a settled call from the per-run pending set; returns its runId. */
    private settlePendingToolCall;
    /** M1: whether any call of this run still has an unsettled output submission. */
    private hasPendingToolCallForRun;
    /**
     * M1: reserve the pending-receipt delegation ids carried by a
     * dsh_pending_receipts output while that output is in flight. Reservation is
     * released on submission settlement (success marks them delivered first).
     */
    private reserveReceiptsFromOutput;
    /** M1: release in-flight receipt reservations of a settled call. */
    private releaseReservedReceipts;
    /**
     * Phase two of receipt delivery: parse the `dsh_pending_receipts` JSON
     * output and mark exactly the receipts that were handed to MOSS as
     * delivered. Any parse problem or unknown delegation is ignored (the
     * receipt simply stays pending and may be delivered again later).
     */
    private markReceiptsDeliveredFromOutput;
    /** Run a voice-activity observer without ever letting it disturb the voice path. */
    private voiceActivitySafe;
    /** Coarse, content-free sample of the manager state for the tracker. */
    private voiceActivitySample;
    /** onStateChange observer: diffed by the tracker, so repeated notifications are free. */
    private observeVoiceState;
    /**
     * Flushed-audio observer (called from `flushBufferedAudio`): flags only, no
     * PCM, no chunk ids/text. `voiceEpoch` is the call generation the audio chunk
     * was received in; a stale generation is ignored before it reaches the
     * tracker.
     */
    private observeVoiceAudioChunk;
    /**
     * onRunAudioEnd observer: safety net for a scope-ended run's true terminal
     * (the precise reason is normally ingested first by finishAudioRun/barge-in/
     * teardown; duplicate terminals are ignored by the tracker).
     */
    private observeVoiceRunAudioEnd;
    /** finishAudioRun backup: every true terminal path, including no-audio runs and deferred tool rounds. */
    private observeVoiceFinishedRun;
    private observeVoicePlayback;
    /**
     * Whitelisted inbound-frame funnel. Only the actions below are translated to
     * coarse voice-activity signals. Nothing else is read or forwarded: no text,
     * no audio, no tool names/arguments, no raw payload or frame dump.
     * Called from onConnectionFrame after action/data were parsed and before the
     * normal handling; it never changes or short-circuits that handling.
     */
    private observeVoiceFrame;
    private observeVoiceTerminalFrame;
    /** Gateway hook: subscribe to downstream audio chunks. Returns an unsubscribe function. */
    onAudioOut(listener: (chunk: VoiceAudioChunk) => void): () => void;
    /**
     * Gateway hook: subscribe to transcript lines. Only finalized lines are
     * emitted: user speech carries `final:true`, and each assistant run emits
     * exactly ONE finalized line carrying `final:true` (+ `runId` when known).
     * `output.transcript.updated` drafts are cached internally and never reach
     * listeners, so append-only consumers never see intermediate versions. Only
     * finalized lines are persisted to the call record.
     */
    onTranscript(cb: (line: TranscriptEvent) => void): () => void;
    /**
     * Gateway hook: subscribe to standalone `audioEnd` signals. H-1: when the
     * final carrier chunk was already flushed at `response.audio.done`
     * (scopeEnd:true) there is no `last:true` chunk left, so this signal tells
     * the gateway to emit `audioEnd{runId}` for the true run terminal. Fires at
     * most once per run (duplicate terminals are ignored).
     */
    onRunAudioEnd(cb: (info: {
        runId: string;
    }) => void): () => void;
    /** Gateway hook: current call lifecycle state. */
    getCallState(): CallState;
    /**
     * Gateway hook: live call status including the call generation (`callEpoch`,
     * M-3) and whether the current state is a recoverable in-progress condition
     * (`recoverable`, M-2). `state` frames and `/control/call.*` responses are
     * built from this.
     */
    getCallStatus(): {
        state: CallState;
        callId: string | null;
        callEpoch: number;
        recoverable: boolean;
    };
    /**
     * Gateway hook: forward one validated upstream PCM16 frame to MOSS (dropped
     * while disposed/without a connection, or when the connection sheds or
     * refuses it). Per-connection mute and source arbitration are enforced by
     * the gateway before this is called. Returns structured `{accepted, reason}` so the gateway can
     * distinguish "handed to the manager" from "the manager actually accepted
     * it"; `accepted:true` still only means the connection accepted the send
     * attempt, not that MOSS received the audio.
     */
    sendAudioUp(pcm16: Buffer): AudioUplinkResult;
    /**
     * Gateway hook / legacy control-plane global mute (`true` = microphone
     * muted). Sets the legacy flag exposed in RPC state and asks the gateway to
     * mute every live connection through the registered handler. It does NOT
     * gate `sendAudioUp`: per-connection mute is decided in the gateway.
     */
    mute(muted: boolean): void;
    /**
     * Gateway registration for GLOBAL mute layer commands from the control plane
     * (RPC `call.mute`). `null` unregisters it on gateway dispose. On
     * registration the manager immediately syncs its current layer flag so a
     * mute set before gateway start is inherited by the gateway and its new
     * connections.
     */
    setConnectionMuteHandler(handler: ((muted: boolean) => void) | null): void;
    /** Gateway hook: remote barge-in/interrupt. */
    interrupt(): void;
    /**
     * Manager-side uplink accounting: `in` counts every call, `sentOk` counts
     * connection.sendAudioFrame() returning true, and every drop is attributed
     * to one of disposed/noConnection/connectionReturnedFalse/threw/invalidFrame.
     * There is no global `muted` drop here: per-connection mute (and source
     * arbitration) happens in the gateway before a frame reaches the Host.
     * M7: a frame the live connection refuses (reconnecting / not attached /
     * backpressure shed) is also kept in a bounded 3000 ms REAL-audio preroll and
     * replayed FIFO after re-attach; the same applies to `noConnection` frames
     * while a call exists (e.g. a reconnect window with no connection object in
     * the hub). No silence is ever synthesized.
     */
    private sendUplinkFrame;
    /** Queue one REAL recorded frame for short replay after re-attach (never silence). */
    private bufferUplinkPreroll;
    /** Replay buffered real frames FIFO once the connection accepts audio again. */
    private flushUplinkPreroll;
    /** Gateway hook: forward one upstream PCM16 frame; dropped while disposed or not attached. */
    sendAudioFrame(pcm16: Buffer | Uint8Array): boolean;
    /**
     * Legacy GLOBAL mute layer (RPC `call.mute`, old desktop UIs): set the flag
     * mirrored to the gateway global layer via the registered handler. The
     * gateway gates every current AND future connection by that layer without
     * changing any connection's explicit WS mute. Uplink gating is never done
     * here, so `sendAudioUp` keeps working for unmuted connections.
     */
    setMuted(muted: boolean): boolean;
    /**
     * H4 single path for changing the global mute layer. Lifecycle resets use
     * `notify=false` because their callers already notify state, but they STILL
     * invoke the gateway handler so a connection that survives across calls
     * never stays gated while RPC state says unmuted.
     */
    private applyMuted;
    isMuted(): boolean;
    /** Take (and clear) the queued downstream audio chunks (gateway playback). */
    takePlaybackQueue(): VoiceAudioChunk[];
    pendingPlaybackCount(): number;
    /**
     * Barge-in: clear the pending playback queue and send `playback.stopped` for
     * the run whose audio was last received. (The concrete client audio queue is
     * driven by the gateway through `takePlaybackQueue` / `onAudioOut`.)
     */
    interruptPlayback(): {
        interrupted: true;
        cleared: number;
        stopped: boolean;
    };
    handleRpc(endpoint: string, payload: unknown, signal?: AbortSignal, peer?: any): Promise<any>;
    /** Whitelisted + selectable sessions for the overlay settings UI. */
    listSessions(signal?: AbortSignal): Promise<Record<string, unknown>>;
    listTasks(taskId?: string): Promise<{
        tasks: TaskView[];
    }>;
    /** Internal tombstone records written by the delegation layer are not user-visible tasks. */
    private isTombstoneTask;
    /** Scrub every free-text field of a task view before it leaves over RPC. */
    private scrubTaskView;
    /** `settings.get` value. */
    getSettingsView(): Promise<Record<string, unknown>>;
    /**
     * `settings.set`: merge over the current settings, validate (including the
     * 16000-char instructions limit), persist and return the "takes effect on
     * the next call" notice. `summarizerCloudConsent` is stored in
     * `manager-state.json` (the store's PluginSettings schema drops unknown
     * fields on reload) and best-effort mirrored into the Cordis config.
     */
    updateSettings(raw: unknown, consent?: boolean): Promise<Record<string, unknown>>;
    listCredentials(): Promise<Record<string, unknown>>;
    private assertCredentialRef;
    setCredential(refRaw: unknown, value: unknown, allowBackendModelRead?: unknown): Promise<Record<string, unknown>>;
    deleteCredential(refRaw: unknown): Promise<Record<string, unknown>>;
    toggleBackendRead(refRaw: unknown, allow?: unknown): Promise<Record<string, unknown>>;
    listTokens(options?: {
        includeRevoked?: boolean;
        includeExpired?: boolean;
    }): Promise<{
        tokens: GatewayTokenRecord[];
    }>;
    /**
     * Create a gateway token. Options are passed through to the store:
     * `{kind?: 'device'|'pairing', ttlMs?: number, label?: string}` (`kind`
     * defaults to `'device'`; `'pairing'` requires a positive `ttlMs`).
     */
    createToken(label?: unknown, options?: {
        ttlMs?: number;
        kind?: 'device' | 'pairing';
        label?: string;
    }): Promise<CreatedToken>;
    revokeToken(id: unknown): Promise<{
        id: string;
        revoked: boolean;
    }>;
    pendingInteractionsForUi(): ReturnType<InteractionBridge['pendingForUi']>;
    /**
     * Gateway-facing answer helper: accepts
     * `{kind:'question', answers}` or `{kind:'approval', outcome}` (or a bare
     * `{answers}` / `{outcome}`) and returns true only when the answer was
     * accepted for a still-pending request.
     */
    answerInteraction(requestId: unknown, payload: unknown): boolean;
    /** Same as {@link answerInteraction} but with a machine-readable reason on rejection (RPC). */
    answerInteractionDetailed(requestId: unknown, payload: unknown): {
        accepted: boolean;
        reason?: string;
    };
    /** Owner-only read-only `mossLlm.status`: last completed preflight, else `not-run`. */
    getMossLlmStatus(): MossLlmStatus;
    /**
     * Run GET /models (confirm the model is visible) then one minimal JSON chat.
     * Single-flight; the completed result stays in memory for `mossLlm.status`.
     * Returns pure metadata — never the key, the prompt or the model output.
     */
    runMossLlmPreflight(): Promise<MossLlmStatus>;
    private executeMossLlmPreflight;
    listVoices(params?: {
        limit?: number;
        offset?: number;
        after?: string;
    }, signal?: AbortSignal): Promise<MossVoicesPage>;
    verifyVoice(voiceIdRaw: unknown): Promise<Record<string, unknown>>;
    /** Read a non-expired cached preview (returns null and evicts an expired entry otherwise). */
    private readVoicePreviewCache;
    /**
     * Settings-page voice preview: an independent one-shot TTS call, never part
     * of the live call. The MOSS key is resolved Host-side and only sent in the
     * Authorization header; it never reaches the response, logs or URL.
     *
     * - Successful audio is cached in memory per (voiceId, text) for 5 minutes
     *   (configurable) to avoid duplicate billing; audio never touches disk.
     * - Upstream requests are serialized globally (concurrency 1); a queued
     *   request that already has a cached result or was aborted never calls out.
     * - Errors carry stable codes: invalid-moss-key / voice-unavailable /
     *   tts-failed / timeout (bad-request for invalid inputs, cancelled on abort).
     */
    previewVoice(voiceIdRaw: unknown, textRaw?: unknown, signal?: AbortSignal): Promise<MossVoicePreviewResult>;
    /** Release every module, timer, subscription, socket and pending promise. Idempotent. */
    dispose(): Promise<void>;
}
export { cloneSettings as cloneDefaultSettingsHelper };
