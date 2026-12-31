import type { AskUserQuestionItem, PendingVoiceInteraction, QuestionAnswerItem, QuestionResolutionPort } from './sessions/ports.js';
export declare const APPROVAL_OUTCOMES: readonly ["allowed-once", "rejected", "cancelled", "unavailable"];
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];
export type RemoteAnswerOutcome = 'allowed-once' | 'rejected' | 'cancelled';
/** Fixed decision vocabulary accepted from the phone/UI for intent approvals. */
export declare const INTENT_DECISIONS: readonly ["approve", "reject", "remember-approve", "remember-reject"];
export type IntentDecision = (typeof INTENT_DECISIONS)[number];
export declare const DEFAULT_INTERACTION_TIMEOUT_MS = 300000;
/**
 * Display limits for everything that leaves the Host towards MOSS or a remote
 * UI (applied after full scrubbing — never before). The payload budget is total.
 */
export declare const INTERACTION_LIMITS: {
    readonly id: 256;
    readonly question: 4000;
    readonly optionLabel: 500;
    readonly optionDescription: 2000;
    readonly detail: 100000;
    readonly reason: 8000;
    readonly generic: 100000;
    readonly toolArguments: 200000;
    readonly subject: 512;
    readonly icon: 4096;
    readonly maxQuestions: 64;
    readonly maxOptions: 100;
    readonly maxPayloadDepth: 8;
    readonly maxPayloadKeys: 128;
    readonly maxPayloadItems: 128;
    readonly maxPayloadChars: 512000;
};
/** Minimal Cordis-context surface used to register the waterfalls. */
export interface InteractionHostContext {
    on?: (event: string, handler: (...args: any[]) => any, options?: {
        prepend?: boolean;
    }) => (() => void) | void;
}
export interface TimersLike {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}
export interface ResolvedNotice {
    readonly requestId: string;
    readonly sessionId: string;
    readonly kind: 'question' | 'approval';
    readonly winner: 'local' | 'remote' | 'moss' | 'timeout' | 'cancelled' | 'disposed';
}
/** Normalized (never paraphrased) presentation intent of one question. */
export interface InteractionIntent {
    readonly kind: 'approval' | 'plan-review';
    /** Option label granting the scope / approving the plan. */
    readonly approve: string;
    /** Option label declining: `reject` for approval; first non-approve option for plan-review. */
    readonly reject: string;
    /** Persistent choices paired behind a remember toggle (approval intent only). */
    readonly remember?: {
        readonly approve: string;
        readonly reject: string;
    };
    readonly subject?: {
        readonly name: string;
        readonly icon?: string;
    };
    readonly display?: unknown;
    readonly callId?: string;
    /** True only when the declared labels are all offered and unambiguous. */
    readonly valid: boolean;
}
/** AskUserQuestionItem plus the preserved (normalized) presentation intent. */
export type InteractionQuestionItem = AskUserQuestionItem & {
    readonly intent?: InteractionIntent;
};
/** One pending interaction as shown to the phone/PC UI (original payload, scrubbed + clamped). */
export interface UiPendingInteraction {
    readonly requestId: string;
    readonly kind: 'question' | 'approval';
    readonly sessionId: string;
    readonly toolName?: string;
    readonly payload: unknown;
    readonly questions: readonly InteractionQuestionItem[];
    readonly forwardedToMoss: boolean;
    readonly createdAt: number;
    /** Present for approval-class questions (intent approval / plan-review); absent for plain questions. */
    readonly intent?: InteractionIntent;
    /** True when the remote branch expired but the PC branch is still pending (not answerable remotely). */
    readonly waitingForLocal?: boolean;
}
export interface InteractionAnnounceQuestion {
    readonly requestId: string;
    readonly sessionId: string;
    readonly questions: readonly InteractionQuestionItem[];
    readonly toolName?: string;
}
export interface InteractionAnnounceApproval {
    readonly requestId: string;
    readonly sessionId: string;
    readonly toolName?: string;
    readonly reason?: string;
    readonly intent?: 'approval' | 'plan-review';
    readonly subjectName?: string;
}
/** Answer payload accepted from the phone / PC plugin UI. */
export interface InteractionAnswerPayload {
    readonly answers?: unknown;
    readonly outcome?: unknown;
    readonly decision?: unknown;
    readonly remember?: unknown;
}
/** Answer schema outcome: normalized answers or a machine-readable rejection reason. */
export type InteractionAnswerValidation = {
    readonly ok: true;
    readonly answers: QuestionAnswerItem[];
} | {
    readonly ok: false;
    readonly reason: string;
};
export interface InteractionBridgeOptions {
    ctx?: InteractionHostContext;
    /** Whether an authenticated phone client is online right now. Default: false. */
    hasRemoteClient?: () => boolean;
    /**
     * True while a voice call is active. Questions/approvals are only bridged
     * (and announced to MOSS) for the current voice target while this holds —
     * a phone being online is NOT required (MOSS can answer desktop-only).
     * When omitted it falls back to `hasRemoteClient` for backward compatibility.
     */
    hasActiveCall?: () => boolean;
    /**
     * Binding predicate: true only when `sessionId` is the CURRENT voice target
     * (selected target === sessionId AND still whitelisted AND a call is live).
     * Requests from any other session are pure pass-through (`return next()`),
     * never announced, never answerable through MOSS or the phone UI.
     * When omitted (direct construction in tests) every session is eligible.
     */
    isVoiceTarget?: (sessionId: string) => boolean;
    /** Announce an ordinary question to the MOSS foreground (spoken commentary). */
    announceQuestion?: (info: InteractionAnnounceQuestion) => boolean | void | Promise<boolean | void>;
    /** Emit a short spoken "需要审批" hint; approvals can never be answered by MOSS. */
    announceApproval?: (info: InteractionAnnounceApproval) => boolean | void | Promise<boolean | void>;
    /** Tell the other side (phone/PC) that a request is settled; late answers are ignored. */
    notifyResolved?: (info: ResolvedNotice) => void;
    /** Fired whenever pending entries change (for UI state refresh). */
    onPendingChanged?: () => void;
    /** Fired when a new pending interaction appears, and again (same requestId, complete payload) when enriched. */
    onNew?: (entry: UiPendingInteraction) => void;
    /**
     * Resolve the original tool-call arguments for an approval by callId.
     * Best effort: return undefined when unavailable. The result is scrubbed by the caller.
     */
    lookupToolArguments?: (sessionId: string, callId: string) => Promise<string | undefined> | string | undefined;
    /** Full secret scrubber for any text leaving the bridge (MOSS announcement / remote UI). Failures fail closed. */
    scrubText?: (text: string) => string;
    /** Structured scrubber for payloads (M10). Failures fail closed (payload withheld). */
    scrubPayload?: (payload: unknown) => unknown;
    /** Remote-answer timeout; 0 disables the timer (only the request signal can cancel). Default 300000ms. */
    timeoutMs?: number;
    randomUUID?: () => string;
    now?: () => number;
    timers?: TimersLike;
    logger?: {
        debug?(...a: unknown[]): void;
        info?(...a: unknown[]): void;
        warn?(...a: unknown[]): void;
        error?(...a: unknown[]): void;
    };
}
export interface QuestionRequestLike {
    readonly questions?: unknown;
    readonly agent?: any;
    readonly signal?: AbortSignal;
    readonly wait?: {
        readonly callId?: string;
        readonly timed?: boolean;
    };
    readonly timeout?: {
        readonly id?: unknown;
    };
    readonly [key: string]: unknown;
}
export interface ApprovalRequestLike {
    readonly agent?: any;
    readonly toolName?: string;
    readonly callId?: string;
    readonly reason?: string;
    readonly displayReason?: unknown;
    readonly signal?: AbortSignal;
    readonly [key: string]: unknown;
}
/** Fail-closed error for rejected ordinary-question requests. */
export declare function makeUnavailableError(message?: string): Error & {
    code: string;
};
/**
 * Unified answer schema used for local DSH answers and remote answers (M10):
 * every question answered exactly once, no unknown/duplicate ids, `selected`
 * only existing string option labels (single-select <= 1), non-string options
 * rejected, empty answers rejected. For DSH timed waits (`allowSkip`) a
 * question explicitly skipped by the user (`selected: []` and no custom) is
 * legal and normalized to `{id, selected: []}`.
 */
export declare function validateInteractionAnswers(questions: readonly InteractionQuestionItem[], rawAnswers: unknown, options?: {
    readonly allowSkip?: boolean;
}): InteractionAnswerValidation;
interface ScrubState {
    remaining: number;
    failed: boolean;
}
/**
 * Recursively scrub + clamp a JSON-like payload. `scrubText` is called on
 * every string (full scrub BEFORE any truncation). If the scrubber throws the
 * raw text is never returned: the string becomes a fail-closed marker and
 * `state.failed` is set. Exported so the manager can inject it as the
 * bridge's `scrubPayload` (same limits on both sides).
 */
export declare function sanitizeInteractionPayload(value: unknown, scrubText: (text: string) => string, state?: ScrubState, depth?: number, key?: string): unknown;
export declare class InteractionBridge implements QuestionResolutionPort {
    private readonly ctx;
    private hasRemoteClientFn;
    private readonly hasActiveCallFn;
    private readonly isVoiceTargetFn;
    private readonly announceQuestionFn;
    private readonly announceApprovalFn;
    private readonly notifyResolvedFn;
    private readonly onPendingChanged;
    private readonly onNewFn;
    private readonly lookupToolArgumentsFn;
    private readonly scrubTextFn;
    private readonly scrubPayloadFn;
    private readonly timeoutMs;
    private readonly randomUUID;
    private readonly now;
    private readonly timers;
    private readonly logger;
    private readonly pending;
    /** Every unsettled waterfall race, including ones whose remote branch expired (PC still pending). */
    private readonly waiting;
    private readonly disposers;
    private disposed;
    /** Whether the two waterfall listeners were installed (test/diagnostics). */
    registered: boolean;
    constructor(options?: InteractionBridgeOptions);
    /** Register both waterfalls with `{prepend:true}` (called once from the constructor). */
    private install;
    /** Replace the remote-client presence probe (the gateway calls this later). */
    setRemoteClientProbe(fn: () => boolean): void;
    /** True when an authenticated remote (phone) client is online right now. */
    hasRemoteClient(): boolean;
    /** True while a voice call is active (legacy fallback: hasRemoteClient). */
    hasActiveCall(): boolean;
    /** True only when the request's session is bound to the current voice target. */
    isVoiceTargetSession(sessionId: string): boolean;
    /** Binding re-check applied at every visibility / answer / async-push boundary (M8). */
    private isBound;
    private scrubStrict;
    private scrubThrow;
    private sanitizeQuestions;
    private preparePayload;
    handleQuestion(request: QuestionRequestLike, next: () => Promise<unknown>): Promise<unknown>;
    handleApproval(request: ApprovalRequestLike, next: () => Promise<unknown>): Promise<unknown>;
    private race;
    private announce;
    /**
     * Record that the concrete spoken notice for this request was accepted.
     * Only then may `hasAnnounceablePending` suppress the generic executor
     * waiting_user hint for this session.
     */
    private markAnnounced;
    private onLocalFulfilled;
    private onLocalRejected;
    private onRemoteTimeout;
    private onCancelled;
    /** Remote branch answered (phone RPC or MOSS tool). */
    private resolveRemote;
    /**
     * First answer wins: remove pending, abort the losing PC branch's signal
     * (native PC card closes via DSH's own cancel path), notify the other side
     * exactly once, resolve the waterfall promise.
     */
    private settle;
    /** No answer available anywhere: approval/request fails closed as 'unavailable', user-questions reject. */
    private settleFailure;
    private abortBranch;
    private cleanup;
    /** Resolved notice is emitted at most once, only when the request reaches a final state. */
    private emitResolved;
    private emitPendingChanged;
    private emitNew;
    private toUi;
    /**
     * Pending interactions visible to the foreground answer tool: only ordinary
     * questions that were actually announced to (and accepted by) MOSS.
     */
    pendingInteractions(): readonly PendingVoiceInteraction[];
    /**
     * Pending approval-class interactions exposed read-only (task view / answer
     * tool diagnostics). Approvals are NEVER answerable through MOSS: they stay
     * out of `pendingInteractions()`, `resolveQuestion()` rejects them, and this
     * method only reports the request id, tool name and scrubbed original
     * questions/options for records still bound to the live voice target.
     * `forwardedToMoss` is true only after the approval hint was really accepted.
     */
    pendingApprovals(): readonly PendingVoiceInteraction[];
    /**
     * Map answers validated against the scrubbed/clamped UI questions back onto
     * the ORIGINAL option labels by position. Custom text is passed through
     * unchanged (it is the user's answer, returned locally to DSH).
     */
    private mapUiAnswersToOriginal;
    /**
     * Resolve a still-pending, already-forwarded ordinary question with
     * schema-validated answers. False for unknown / not-forwarded / approval /
     * approval-class intent questions / already-settled / remote-expired requests.
     */
    resolveQuestion(requestId: string, answers: readonly QuestionAnswerItem[]): boolean;
    /**
     * All pending interactions (ordinary questions + approval-class requests +
     * legacy approvals) for the PC/phone UI, with scrubbed original payload.
     * A request whose call ended / target switched is hidden; a request whose
     * remote branch expired but whose PC branch is still pending stays listed
     * with `waitingForLocal: true` (it cannot be answered remotely any more).
     */
    pendingForUi(): UiPendingInteraction[];
    /**
     * True when the interaction bridge really announced a specific
     * approval/question notice for this session and that notice is still live:
     * the record is unsettled, not removed, scrubbed successfully, bound to the
     * live voice target, carries an interactive kind AND its own announcement
     * was accepted (`announced`, H1/L2) or is still being persisted
     * (`announcing`, L2: the concrete notice is in flight and must not be raced
     * by the generic hint). A record whose concrete notice was
     * never accepted (no active run, missing/failing announce callback, throw,
     * rejection) is NOT announceable, so the Host keeps the executor's generic
     * waiting_user hint as the fallback instead of suppressing it for a notice
     * the user never heard. A request whose remote branch expired but whose PC
     * branch is still pending remains announceable.
     */
    hasAnnounceablePending(sessionId: string): boolean;
    /**
     * True while this session still has any unsettled record in the bridge's
     * pending map. Unlike {@link pendingForUi} / {@link hasAnnounceablePending}
     * this applies NO binding, remote-state or scrub filter: after one approval
     * is answered, a second pending approval/question of the same session must
     * keep a waiting_user status; only an empty pending map allows the Host to
     * flip the active task back to running immediately.
     */
    hasPendingForSession(sessionId: string): boolean;
    /**
     * Answer a pending interaction from the phone/PC UI (`interaction.answer`).
     *  - ordinary questions need schema-valid `answers`;
     *  - legacy approval/request needs a closed `outcome` other than 'unavailable';
     *  - intent approvals / plan review accept ONLY fixed decisions:
     *    `{decision: 'approve'|'reject'|'remember-approve'|'remember-reject'}` or
     *    `{outcome: 'allowed-once'|'rejected', remember?: boolean}`. Generic
     *    `answers` (e.g. selecting the raw "Always allow" label) are rejected.
     * Returns `{accepted:false, reason}` for invalid/unbound/stale answers.
     */
    answer(requestId: string, payload: InteractionAnswerPayload): {
        accepted: boolean;
        reason?: string;
    };
    /** Number of pending waterfall races (tests/diagnostics). */
    pendingCount(): number;
    /** Requests whose remote branch expired but whose PC branch is still pending (diagnostics). */
    waitingForLocalCount(): number;
    dispose(): void;
}
export {};
