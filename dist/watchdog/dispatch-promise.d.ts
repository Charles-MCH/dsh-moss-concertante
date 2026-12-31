/**
 * Dispatch-promise watchdog (pure logic; never imports the manager).
 *
 * Problem it addresses: MOSS sometimes says "I'll hand this to the backend"
 * (or even "it is dispatched") and then emits no delegation at all. The user
 * then has to ask again before anything is actually enqueued.
 *
 * This module watches finalized assistant captions for a small set of Chinese
 * dispatch-promising / dispatch-claimed sentences. A hit arms a single
 * promise. If, 10 s after the promise (extended by any foreground tool call
 * that followed it), no `session.delegation.created` arrived, no tool call is
 * in flight, and the call is still attached and not paused, the watchdog
 * delivers ONE short text to the existing standalone commentary (spoken)
 * channel. The text states the fact first and then asks the model to create
 * the task for real (user-approved wording; see
 * `DISPATCH_PROMISE_REMINDER_TEXT`).
 *
 * Design constraints (deliberate):
 *  - Truth is judged by delegation/task facts, never by "a foreground tool
 *    ran". A read-only query (e.g. concertante_voice_tasks) before the
 *    sentence does not suppress anything; calls after it only extend the
 *    deadline. An in-flight call only delays the check.
 *  - Exception (broad commitment phrases such as 一起办 / 我来办 / 马上办):
 *    only when the same sentence also carries backend intent (后端/后台/
 *    任务/会话/派/交给/它/他) does it count as a dispatch promise. A broad
 *    commitment is NOT armed when a foreground tool call already ran earlier
 *    in the same turn (reason `tool-activity-in-turn`); any foreground tool
 *    call arriving after arming resolves it as `tool-activity` (no reminder),
 *    regardless of the call's timestamp. Explicit dispatch phrases
 *    (派/交给后端…) keep the original behaviour (tool calls only extend the
 *    deadline).
 *  - Multi-action promises: only an explicit task unit counts — a numeral
 *    (两/二/三/四/五/六/七/八/九/十 or 2-10, not preceded by a digit), an
 *    optional quantifier (个/件/项/份/条) and a task unit
 *    (任务|件事|事情|工作|活儿|活), e.g. 两条任务 / 两件事 / 两个任务 /
 *    三份工作; capped at 5. Loose item counts (这两个问题, 三步) and
 *    coordinated lists (结果和日志一起) do not count: N stays 1. An action is
 *    a delegation created (noteDelegationCreated) or a successful
 *    task-control tool call (noteTaskControlAction: cancel/update), counted
 *    in [promiseAt - 15 s, deadline]. Reaching N resolves; otherwise one
 *    reminder fires, with the count-aware text when 0 < count < N.
 *  - A delegation created AFTER the sentence resolves it. A delegation
 *    created at most 15 s BEFORE the sentence (same-turn "create, then
 *    speak") resolves it as `delegation-just-before`. The 15 s look-back is
 *    deliberately short; a longer window would silence a new promise to
 *    dispatch something else.
 *  - CLAIM mode ("已经派好了") additionally treats as truthful: a delegation
 *    created within 120 s before the sentence, a task created within 120 s,
 *    or a task that is still non-terminal. PROMISE mode ignores that long
 *    window.
 *  - A past-time marker (刚才/之前/上次/昨天/前天/那时) makes the sentence a
 *    CLAIM only when it sits within 8 code points BEFORE the matched explicit
 *    dispatch phrase with no punctuation/newline in between (so "刚才派出去
 *    的那个" is a claim but "刚才那条补不上，我重新派一条" is a promise). A
 *    completed aspect right after a promise-shaped phrase still makes it a
 *    CLAIM. "派出去没(有)" style questions are rejected outright.
 *  - The manager arms only on the authoritative `done` final transcript;
 *    interrupted/fallback captions never arm.
 *  - No per-call reminder cap. Every new promise sentence can arm again; two
 *    reminders are at least COOLDOWN_MS apart (the later one is deferred, not
 *    dropped). One promise is reminded at most once.
 *  - Verb-driven loose screening (switch WATCHDOG_LOOSE_VERBS_ENABLED, default
 *    OFF): in
 *    addition to the strict dispatch phrases above, a sentence that pairs a
 *    first-person/future marker with an action verb (within 6 code points
 *    before the verb) or a backend-pointing structure (让后端/交给后端/… or
 *    让…去/叫…去 + verb) is a LOOSE hit (broad=true). This is deliberately
 *    over-broad: it is only a coarse trigger and a later LLM pass reviews
 *    the reminder. It is off by default because MOSS platform built-in tools
 *    (reminders/timers, web search, memory, …) are executed by the platform
 *    itself and their calls never appear in the local action list; a loose
 *    verb hit on a sentence like “我这就设上” would remind even though the
 *    platform already handled it. Re-enable only after the LLM review pass is
 *    wired in. A loose hit with a foreground tool call earlier in the
 *    same turn is not armed; any foreground tool call after arming (any
 *    timestamp), a delegation created, or a successful cancel/update
 *    resolves it immediately. A verb hit followed by a completion aspect
 *    (了/过/好/完 within 4 code points) or immediately preceded by
 *    已/已经/刚才 is routed to CLAIM mode (120 s / non-terminal task
 *    window), unless a future adverb (这就/马上/立刻/… ) is adjacent to the
 *    verb. Strict dispatch phrases and the explicit task-unit count keep
 *    their original behaviour.
 *  - User-supplement dimension (switch WATCHDOG_SUPPLEMENT_ENABLED): the
 *    manager feeds the finalized USER caption to noteUserFinal(). When a
 *    non-terminal task exists (or a delegation was created within the
 *    look-back window) and the user sentence carries an action verb or a
 *    supplement/adjustment cue, one `supplement` promise is armed for the
 *    normal grace. Only a successful task update/cancel or a NEW delegation
 *    resolves it; a read-only tasks query or a direct tool call never does.
 *    A user negation/question sentence is skipped. Clock, timers, delivery
 *    and the in-flight probe remain injectable.
 *  - No protocol / wire / diagnostics-schema changes. Only metadata (times,
 *    kind, reason, delivered flag) is logged; never the transcript text.
 *  - Clock, timers, delivery and the in-flight probe are injectable so the
 *    state machine is unit-testable without real time.
 */
/**
 * A sentence that commits to dispatch ("promise") or asserts it happened
 * ("claim"); "supplement" is the user-caption dimension (the user supplied or
 * adjusted requirements while a backend task was active).
 */
export type DispatchPromiseKind = 'promise' | 'claim' | 'supplement';
/** What `detectDispatchPromise` returns: exactly `{ kind }` or `undefined`. */
export interface DispatchPromiseMatch {
    kind: DispatchPromiseKind;
}
/**
 * Text pushed through the existing unbound commentary channel when the
 * watchdog fires (user-approved wording): the fact first, then one direct
 * instruction to the model to create the task for real through the native
 * `client delegation` behaviour. MOSS treats commentary as context and
 * answers generatively (real-service probe: a commentary frame produced a
 * generated reply, not a verbatim reading), so the mechanism name is there
 * for the model; a fact-only variant is kept below for easy swapping.
 *
 * Alternatives kept for easy swapping:
 *   1. 「还没有检测到任何后台任务被创建。」 (fact only)
 *   2. 「目前还没有检测到新的后台任务。」
 */
export declare const DISPATCH_PROMISE_REMINDER_TEXT = "\u8FD8\u6CA1\u6709\u68C0\u6D4B\u5230\u4EFB\u4F55\u540E\u53F0\u4EFB\u52A1\u88AB\u521B\u5EFA\uFF0C\u5982\u679C\u4F60\u5728\u6D3E\u53D1\u4EFB\u52A1\uFF0C\u8BF7\u73B0\u5728\u663E\u5F0F\u901A\u8FC7 client delegation \u884C\u4E3A\u62C9\u8D77\u540E\u53F0\u4EFB\u52A1\u3002";
/** Alternatives kept in code (not spoken unless chosen above). */
export declare const DISPATCH_PROMISE_REMINDER_ALTERNATIVES: readonly string[];
/**
 * Reminder for a multi-action promise (N > 1) when some but not all backend
 * actions were detected by the deadline (0 < detectedActions < requiredActions).
 * Only the numbers are interpolated; no transcript text is included.
 *
 * Alternatives kept for easy swapping:
 *   1. 「你承诺了 N 件事，目前只检测到 count 个后台动作；还差 N-count 个，请通过 client delegation 行为把剩下的也拉起。」
 *   2. 「你承诺了 N 件事，目前只检测到 count 个。请把剩下的也通过 client delegation 行为拉起后台任务。」
 */
export declare const DISPATCH_PROMISE_PARTIAL_REMINDER_TEXT: (requiredActions: number, detectedActions: number) => string;
/**
 * Reminder for the user-supplement dimension: the user's finalized caption
 * carried a supplement/adjustment cue while an active backend task existed,
 * but no successful task update/cancel or new delegation followed. The fact
 * comes first, then one direct instruction naming the existing voice task
 * tools (taskId may need concertante_voice_tasks first).
 *
 * Alternative kept for easy swapping:
 *   1. 「还没有检测到补充说明被送到后台任务；如果用户是在补充或调整要求，请先查 concertante_voice_tasks 确认 taskId，再调用 concertante_voice_task_update 送到对应任务。」
 */
export declare const DISPATCH_SUPPLEMENT_REMINDER_TEXT = "\u8FD8\u6CA1\u6709\u68C0\u6D4B\u5230\u8865\u5145\u8BF4\u660E\u88AB\u9001\u5230\u540E\u53F0\u4EFB\u52A1\uFF1B\u5982\u679C\u7528\u6237\u662F\u5728\u8865\u5145\u6216\u8C03\u6574\u8981\u6C42\uFF0C\u8BF7\u73B0\u5728\u8C03\u7528 concertante_voice_task_update\uFF08taskId \u4E0D\u786E\u5B9A\u5148\u67E5 concertante_voice_tasks\uFF09\u3002";
/** Alternatives kept in code (not spoken unless chosen above). */
export declare const DISPATCH_SUPPLEMENT_REMINDER_ALTERNATIVES: readonly string[];
/** Upper bound on promised actions recognized from an item count (default 1). */
export declare const DISPATCH_PROMISE_MAX_ACTIONS = 5;
/** Default observation window for "was a task created just before the claim?". */
export declare const DISPATCH_RECENT_TASK_WINDOW_MS = 120000;
/**
 * Short look-back for "the model created the delegation and then said it": a
 * delegation created at most 15 s BEFORE the sentence makes the sentence
 * already fulfilled. Kept short on purpose: a delegation 30 s ago must not
 * silence a NEW promise to dispatch something else.
 */
export declare const DISPATCH_DELEGATION_LOOKBACK_MS = 15000;
/** Default grace after a promise before the reminder is due. */
export declare const DISPATCH_PROMISE_GRACE_MS = 10000;
/** Minimum spacing between two reminders (a cooldown, never a cap). */
export declare const DISPATCH_REMINDER_COOLDOWN_MS = 30000;
/**
 * Module-level kill switch for the verb-driven loose screening of assistant
 * captions (first-person/future marker + action verb, or backend-pointing
 * structure + verb). Defaults to `false`: MOSS platform built-in tools
 * (reminders/timers, web search, memory, …) are executed by the platform and
 * their calls are invisible to the local action list, so a loose verb hit on
 * sentences like “我这就设上” would remind even though the platform already
 * handled it. `false` keeps the previous detection behaviour (strict dispatch
 * phrases + the original broad commitment words only). Turn it back on only
 * after the LLM review pass is wired in.
 */
export declare let WATCHDOG_LOOSE_VERBS_ENABLED: boolean;
/** Flip the module-level {@link WATCHDOG_LOOSE_VERBS_ENABLED} switch. */
export declare function setWatchdogLooseVerbsEnabled(enabled: boolean): void;
/**
 * Module-level kill switch for the user-supplement dimension
 * (noteUserFinal). `false` makes noteUserFinal inert (previous behaviour).
 */
export declare let WATCHDOG_SUPPLEMENT_ENABLED: boolean;
/** Flip the module-level {@link WATCHDOG_SUPPLEMENT_ENABLED} switch. */
export declare function setWatchdogSupplementEnabled(enabled: boolean): void;
/**
 * Detect whether an assistant utterance contains a dispatch promise/claim.
 * Returns the FIRST matching sentence's kind, or undefined.
 */
export declare function detectDispatchPromise(text: string): DispatchPromiseMatch | undefined;
/**
 * Number of backend actions promised by the first matching sentence (1..5).
 * Returns 1 when no sentence matches or no multi-action cue is recognized.
 */
export declare function detectDispatchPromiseCount(text: string): number;
/** Hard cap for the appended factLine (code points, after trim). */
export declare const WATCHDOG_REVIEW_FACT_LINE_MAX_CODE_POINTS = 120;
/**
 * Hard deadline for one review callback (covers the whole callback: input
 * assembly, store.list() and the model call). The MOSS client also receives
 * this value as its per-call timeoutMs.
 */
export declare const WATCHDOG_REVIEW_TIMEOUT_MS = 6000;
export type DispatchReminderTrigger = 'deadline' | 'cooldown-elapsed' | 'tool-in-flight-cleared';
export type DispatchResolveReason = 'delegation-created' | 'delegation-just-before' | 'existing-task' | 'superseded' | 'reset' | 'disposed' | 'tool-activity' | 'task-control-action' | 'review-veto';
/**
 * Candidate handed to the optional LLM review pass right before a reminder is
 * about to be delivered (all deterministic gates already passed). `strict` is
 * true when the sentence hit an explicit dispatch phrase or an explicit task
 * count; supplement promises are never strict.
 */
export interface WatchdogReviewCandidate {
    kind: 'dispatch' | 'supplement';
    triggerText: string;
    at: number;
    strict: boolean;
    requiredCount: number;
    detectedCount: number;
}
/**
 * Verdict returned by the review callback. The code validates enum
 * combinations, the strict/loose threshold and the factLine again; anything
 * unusable falls back to the deterministic rule path.
 */
export interface WatchdogReviewVerdict {
    remind: boolean;
    reasonCode: string;
    factLine?: string;
    /**
     * Internal grounding snapshot: serialized `actions` JSON of the review input,
     * attached by the caller so the code can re-check numbers / 《title》s in the
     * factLine. Never sent to the model and never logged.
     */
    actionsJson?: string;
}
/** Metadata passed to `deliver` and to the logger (never the transcript text). */
export interface DispatchReminderInfo {
    kind: DispatchPromiseKind;
    promiseAt: number;
    deadlineAt: number;
    triggeredAt: number;
    triggerReason: DispatchReminderTrigger;
    /** 1-based reminder ordinal within the current call generation (no cap). */
    reminderIndex: number;
    graceMs: number;
    cooldownMs: number;
    /** Number of backend actions the promise sentence required (1..5). */
    requiredActions: number;
    /** Backend actions (delegation / task-control) detected before the reminder. */
    detectedActions: number;
    /** True only when a valid model verdict decided this reminder (absent without review). */
    reviewed?: boolean;
    /** Model reasonCode when a valid verdict was applied (metadata only). */
    reviewReasonCode?: string;
    /** Time spent awaiting the review callback in ms (metadata only). */
    reviewLatencyMs?: number;
}
export interface DispatchWatchdogLogger {
    debug?(message: string, meta?: Record<string, unknown>): void;
    info?(message: string, meta?: Record<string, unknown>): void;
    warn?(message: string, meta?: Record<string, unknown>): void;
}
export type DispatchTimerSet = (callback: () => void, delayMs: number) => unknown;
export type DispatchTimerClear = (handle: unknown) => void;
export interface DispatchWatchdogOptions {
    /** Clock (defaults to Date.now). */
    now?: () => number;
    /** Grace between a promise and its reminder (default 10 s). */
    graceMs?: number;
    /** Minimum spacing between reminders; deferral, never a cap (default 30 s). */
    cooldownMs?: number;
    /** "Recently created task" window for claim mode (default 120 s). */
    recentTaskWindowMs?: number;
    /** "Delegation created just before the sentence" look-back (default 15 s). */
    delegationLookbackMs?: number;
    /** Injectable timer functions (default global setTimeout/clearTimeout, unref'ed). */
    setTimer?: DispatchTimerSet;
    clearTimer?: DispatchTimerClear;
    /**
     * Deliver the spoken reminder. Returns false when the live call refused the
     * frame (the promise is still marked reminded: one attempt per promise).
     */
    deliver?: (text: string, info: DispatchReminderInfo) => boolean | void;
    /** Extra in-flight probe (e.g. the manager's pendingToolCalls.size > 0). */
    hasInFlightTools?: () => boolean;
    /** Metadata logger. Must never receive transcript text. */
    logger?: DispatchWatchdogLogger;
    /** Initial call state for standalone use. The manager passes false. */
    initiallyAttached?: boolean;
    /**
     * Optional LLM review pass called right before a reminder is delivered.
     * `undefined`, a throw or an unusable verdict falls back to the
     * deterministic rule path. The caller controls any timeout.
     */
    review?: (candidate: WatchdogReviewCandidate) => Promise<WatchdogReviewVerdict | undefined>;
    /** Hard deadline for one review callback (default 6000 ms; tests may shorten it). */
    reviewTimeoutMs?: number;
    /**
     * Instance-level override for the module-level loose-verbs switch. When
     * omitted the module switch (WATCHDOG_LOOSE_VERBS_ENABLED) is used.
     */
    looseVerbsEnabled?: boolean;
}
/** Result of feeding one finalized assistant caption (undefined = no promise). */
export interface DispatchArmDecision {
    kind: DispatchPromiseKind;
    armed: boolean;
    reason: 'armed' | 'duplicate-sentence' | 'delegation-just-before' | 'existing-task' | 'actions-already-done' | 'tool-activity-in-turn' | 'no-active-task';
}
export declare class DispatchPromiseWatchdog {
    private readonly nowFn;
    private readonly graceMs;
    private readonly cooldownMs;
    private readonly recentTaskWindowMs;
    private readonly delegationLookbackMs;
    private readonly setTimerFn;
    private readonly clearTimerFn;
    private readonly deliverFn;
    private readonly hasInFlightToolsFn;
    private readonly logger;
    private readonly reviewFn;
    private readonly reviewTimeoutMs;
    /** Instance-level loose-verbs override (undefined = follow the module switch). */
    private looseVerbsEnabledOverride;
    /** True while an async review callback is running (guards double evaluation). */
    private reviewing;
    /** B1: a schedule() call arrived while reviewing; re-arm once the review ends. */
    private reviewReschedulePending;
    private disposed;
    private attached;
    private paused;
    /** The single currently armed promise (if any). */
    private armed;
    /** Sentences already armed once in this call generation. */
    private readonly seenSentences;
    /** Foreground calls seen since the last finalized assistant caption. */
    private turnHadToolCall;
    /** Call ids currently in flight (mirrored from onFunctionCall/settlement). */
    private readonly inFlight;
    /** Task creation evidence: createdAt -> currently non-terminal. Survives reset(). */
    private readonly tasks;
    /** Latest inbound delegation-created time in this call generation. */
    private lastDelegationCreatedAt;
    /**
     * Backend-action timestamps in this call generation: inbound delegation
     * creations and task-control tool calls (cancel/update). Used to count
     * actions toward a multi-action promise in [promiseAt - 15 s, deadline].
     */
    private readonly actionRecords;
    private lastReminderAt;
    private reminderCount;
    private timerHandle;
    private timerActive;
    private timerVersion;
    constructor(options?: DispatchWatchdogOptions);
    /**
     * Override the module-level loose-verbs switch for this instance (the
     * manager mirrors `settings.llmReview.watchdog === 'on'`). `undefined`
     * returns to the module-level switch.
     */
    setLooseVerbsEnabled(enabled: boolean | undefined): void;
    private looseVerbsActive;
    /**
     * Feed one finalized assistant caption. Matching sentences arm (or resolve)
     * the watchdog. A sentence already seen in this call generation only arms
     * once. Returns the decision for tests/logging, or undefined when no
     * dispatch promise/claim was detected.
     */
    noteAssistantFinal(text: string, at?: number): DispatchArmDecision | undefined;
    /**
     * Feed one finalized USER caption (only `input.transcript.done` /
     * `input.transcript.revised` text, never a live draft). Arms a single
     * `supplement` promise when (a) there is active-task evidence (a
     * non-terminal task from noteExistingTask, or a delegation created within
     * the look-back window) and (b) the sentence carries an action verb or a
     * supplement/adjustment cue and is not a negation/question. The deadline
     * is the normal grace. A successful task-control call (update/cancel) or a
     * NEW delegation created after the sentence resolves it; a read-only tasks
     * query or a direct tool call never does. The assistant past/claim logic
     * does not apply here. Returns the decision for tests/logging, or undefined
     * when no supplement cue was detected.
     */
    noteUserFinal(text: string, at?: number): DispatchArmDecision | undefined;
    /**
     * A foreground function call started. Marks the turn as having used a tool;
     * when a promise is pending and this call came after it, the deadline is
     * extended to max(current deadline, at + graceMs). When `callId` is given
     * the call also counts as in flight until noteToolSettled(callId).
     *
     * Broad commitment phrases (一起办 / 我来办 / 马上办 …) are different: any
     * foreground tool call arriving after arming means the model is already
     * handling it, so the promise resolves as `tool-activity` instead of
     * reminding — regardless of the call's timestamp relative to the sentence
     * (a function_call frame can arrive out of order). Explicit dispatch phrases
     * keep the original extend-only behaviour.
     */
    noteToolCall(at?: number, callId?: string): void;
    /**
     * A foreground call settled (its output submission finished / it failed).
     * Releases the in-flight marker and re-evaluates an already-due promise.
     */
    noteToolSettled(at?: number, callId?: string): void;
    /** Inbound `session.delegation.created`: a promise made earlier is fulfilled (one action). */
    noteDelegationCreated(at?: number): void;
    /**
     * Task-control tool call (`concertante_voice_task_cancel` /
     * `concertante_voice_task_update`) at `at`. Counts as one backend action
     * toward a multi-action promise. Recorded even when no promise is armed so
     * an action in the 15 s BEFORE the promise is counted once it arms.
     */
    noteTaskControlAction(at?: number, kind?: 'cancel' | 'update'): void;
    /**
     * Task existence evidence. `at` is the task's creation time; `active` is
     * whether it is currently non-terminal. Called by the manager for
     * task-created / task-updated events; optional for standalone users.
     */
    noteExistingTask(at?: number, active?: boolean): void;
    /** Call attached (or re-attached after reconnect). Resumes a pending check. */
    noteCallAttached(at?: number): void;
    /** Call paused: no trigger while paused; the pending timer is suspended. */
    noteCallPaused(at?: number): void;
    /** Call detached/ended: no trigger while detached; timer cleared. */
    noteCallDetached(at?: number): void;
    /**
     * Clear the per-call reminder state (armed promise, seen sentences, per-turn
     * tool flag, in-flight markers, delegation timestamp, cooldown history).
     * Called on call end, pause, reconnect and at a fresh call start.
     *
     * Task-existence evidence is NOT cleared here: backend tasks outlive a call,
     * so a task that is still non-terminal stays evidence for a later claim.
     * dispose() clears everything.
     */
    reset(): void;
    /** Release every timer and all state. Idempotent; the watchdog stays inert afterwards. */
    dispose(): void;
    /** Read-only metadata snapshot (tests / debugging; never includes transcript text). */
    snapshot(): {
        disposed: boolean;
        attached: boolean;
        paused: boolean;
        armed: {
            kind: DispatchPromiseKind;
            promiseAt: number;
            deadlineAt: number;
            status: string;
            broad: boolean;
            requiredActions: number;
        } | null;
        inFlightTools: number;
        reminderCount: number;
        lastReminderAt: number | null;
        timerScheduled: boolean;
    };
    private at;
    private rememberSentence;
    private recordAction;
    /** Count delegation + task-control actions with from <= at <= to. */
    private countActionsInWindow;
    /** Delegation created at most delegationLookbackMs before the sentence. */
    private hasJustBeforeDelegation;
    /** CLAIM-mode long-window evidence (120 s delegation/task, or non-terminal task). */
    private hasExistingTaskEvidence;
    /**
     * Active-task evidence for the user-supplement dimension: any currently
     * non-terminal task from noteExistingTask, or a delegation created within
     * the look-back window (default 15 s).
     */
    private hasActiveTaskEvidence;
    private resolveArmed;
    private isToolBusy;
    private triggerReasonFor;
    /** Schedule (or cancel) the single wake-up for the armed promise. */
    private schedule;
    private clearTimer;
    /** Deadline evaluation: deliver once if all gates pass. */
    private evaluate;
    /**
     * Race one review callback against the full-callback deadline
     * (WATCHDOG_REVIEW_TIMEOUT_MS). Never rejects: a throw, a rejection or a
     * timeout all resolve to `undefined` (fallback to the rule path), and a late
     * settlement of the losing promise is always observed so it can never become
     * an unhandled rejection.
     */
    private awaitReviewWithTimeout;
    /**
     * Apply one (possibly undefined) review verdict to the currently armed
     * promise: re-validate state, apply the strict/loose threshold and either
     * deliver, veto, or fall back to the deterministic rule path.
     */
    private applyReviewVerdict;
    /**
     * Call the optional review callback (with the full-callback timeout),
     * re-validate state after the await, and either deliver (with the validated
     * factLine), veto, or fall back to the deterministic rule path. Every
     * failure path falls back to the rule path; `finally` always clears
     * `reviewing` and re-arms the timer for whatever promise is still armed
     * (including a promise that superseded the one under review, B1).
     */
    private runReview;
    /** Mark the armed promise reminded, build the text and call `deliver`. */
    private deliverReminder;
    private log;
}
/** Alias kept short for callers that prefer the module's name. */
export { DispatchPromiseWatchdog as DispatchWatchdog };
