/**
 * Delegation state machine + Outbox driver for dsh-moss-concertante.
 *
 * Responsibilities:
 *  - turn `delegation-created` into a TaskRecord bound to a snapshot of the
 *    currently selected target session (no target / not whitelisted -> failed
 *    final "未选择目标会话", never executed);
 *  - run tasks through the injected executor one at a time (global serial
 *    queue, maxQueue waiting tasks, extra arrivals are rejected with a failed
 *    final);
 *  - mirror progress/final receipts into the persistent outbox BEFORE calling
 *    `connection.sendAppend`; clamp every append to 2000 Unicode code points,
 *    never append empty content;
 *  - remove frames on `append-acked`, truncate-and-retry once on
 *    `content_too_long`, drop a delegation's undelivered frames on
 *    `delegation_terminal` / `unknown_delegation_id`, keep other rejected
 *    frames for replay;
 *  - on `reconnected {sameSession:true}` replay every unacked frame in
 *    `createdAt` order with its original `eventId` and `tries++`;
 *    on `sameSession:false` / `session-changed` NEVER replay old-delegation
 *    frames: keep them as pending receipts and emit `needs-summary {taskIds}`;
 *  - transport trouble never aborts the executor: DSH tasks keep running and
 *    their receipts land in the local outbox/tasks;
 *  - `delegation-cancelled` aborts the task's signal with `TASK_CANCELLED`;
 *    queued tasks are removed immediately and settled as cancelled (final
 *    cancelled frame is best-effort; the server may answer
 *    `delegation_terminal`, which is recorded locally and never fatal);
 *  - `dispose()` aborts active signals, settles + clears the queue, unsubscribes
 *    every connection listener and drops manager listeners.
 *
 * All dependencies are injected ports (see ./ports.ts); this file imports no
 * concrete store / connection / executor implementation.
 */
import type { TaskControlCancelOutcome } from '../sessions/ports.js';
import type { DelegationId, TaskId, TaskRecord, TaskStatus } from '../types.js';
import { type ConnectionPort, type CurrentTargetProvider, type ExecutorPort, type LoggerPort, type ManagerEventMap, type OutboxPort, type PreVoiceFilterPort, type SummariesPort, type TargetSnapshot, type TasksPort } from './ports.js';
export * from './ports.js';
/** Protocol limit for every append content: 2000 Unicode code points (probe P5b/P5c). */
export declare const APPEND_MAX_CHARS: number;
/** Failed final content when there is no selected / whitelisted target. Pinned wording. */
export declare const NO_TARGET_MESSAGE = "\u672A\u9009\u62E9\u76EE\u6807\u4F1A\u8BDD";
/** Failed final content when the waiting queue is already full. */
export declare const QUEUE_FULL_MESSAGE = "\u4EFB\u52A1\u961F\u5217\u5DF2\u6EE1\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002";
/** Final content fallbacks when the executor gives no usable text (empty content is never appended). */
export declare const COMPLETED_FALLBACK_MESSAGE = "\u4EFB\u52A1\u5DF2\u5B8C\u6210\u3002";
export declare const FAILED_FALLBACK_MESSAGE = "\u4EFB\u52A1\u6267\u884C\u5931\u8D25\u3002";
export declare const CANCELLED_FALLBACK_MESSAGE = "\u4EFB\u52A1\u5DF2\u53D6\u6D88\u3002";
export declare const AMBIGUOUS_FALLBACK_MESSAGE = "\u4EFB\u52A1\u7ED3\u679C\u4E0D\u786E\u5B9A\uFF0C\u8BF7\u5230\u76EE\u6807\u4F1A\u8BDD\u67E5\u770B\u3002";
/** m-6: hard cap (Unicode code points) for a queued task's amended objective. */
export declare const QUEUED_AMEND_MAX_CODE_POINTS = 4000;
/** m-6: refusal text when a queued amendment would push the objective over the cap. */
export declare const QUEUED_AMEND_LIMIT_MESSAGE = "\u8865\u5145\u8BF4\u660E\u8FC7\u591A\uFF0C\u4EFB\u52A1\u76EE\u6807\u5DF2\u8FBE\u4E0A\u9650\uFF1B\u8BF7\u7B49\u4EFB\u52A1\u5F00\u59CB\u540E\u518D\u8865\u5145\uFF0C\u6216\u6539\u6D3E\u65B0\u4EFB\u52A1";
/** H8: reason recorded when a task was still non-terminal in the store at process start. */
export declare const RESTORED_AMBIGUOUS_REASON = "\u8FDB\u7A0B\u5DF2\u91CD\u542F\uFF0C\u6267\u884C\u7ED3\u679C\u4E0D\u786E\u5B9A";
/** M6: failed final content when the persisted-task restore failed and a new delegation is refused. */
export declare const RESTORE_FAILED_MESSAGE = "\u4EFB\u52A1\u6062\u590D\u5931\u8D25\uFF0C\u65E0\u6CD5\u5B89\u5168\u53D7\u7406\u65B0\u7684\u59D4\u6D3E\u3002";
/** M7: reason recorded when a run exceeds the manager-level execution timeout. */
export declare const EXECUTION_TIMEOUT_REASON = "\u4EFB\u52A1\u6267\u884C\u8D85\u65F6\uFF0C\u6267\u884C\u7ED3\u679C\u4E0D\u786E\u5B9A\u3002";
/** M7: reason recorded when an aborted run ignores its abort past the cancel grace period. */
export declare const CANCEL_GRACE_REASON = "\u4EFB\u52A1\u53D6\u6D88\u540E\u6267\u884C\u5668\u672A\u5728\u5BBD\u9650\u671F\u5185\u7ED3\u675F\uFF0C\u6267\u884C\u7ED3\u679C\u4E0D\u786E\u5B9A\u3002";
/** Low: reason recorded when drain() times out before the executor settles its active run. */
export declare const DRAIN_TIMEOUT_REASON = "\u5173\u95ED\u8D85\u65F6\uFF0C\u6267\u884C\u5668\u672A\u5728\u9650\u5B9A\u65F6\u95F4\u5185\u7ED3\u675F\uFF0C\u6267\u884C\u7ED3\u679C\u4E0D\u786E\u5B9A\u3002";
/** Low: a persisted frame is replayed at most this many times before being handed to needs-summary. */
export declare const MAX_FRAME_TRIES = 10;
/** M7: default manager-level hard limit for a single executor run (30 minutes). */
export declare const DEFAULT_EXECUTION_TIMEOUT_MS: number;
/** M7: default grace period after aborting a run before it is converged as ambiguous (5 seconds). */
export declare const DEFAULT_CANCEL_GRACE_MS = 5000;
/** M6: default number of attempts to restore the persisted task table. */
export declare const DEFAULT_RESTORE_MAX_ATTEMPTS = 3;
/** M6: default delay between restore attempts (ms); retries are immediate microtasks by default. */
export declare const DEFAULT_RESTORE_RETRY_DELAY_MS = 0;
/** M7: default attempts to persist a final frame before falling back to needs-summary. */
export declare const DEFAULT_FINAL_APPEND_ATTEMPTS = 3;
/**
 * P1: default minimum interval between two spoken progress frames of one run.
 * A `spoken:true` report inside the window is downgraded to a silent
 * `thinking` append (still persisted / recorded / delivered to MOSS).
 * `0` disables the budget.
 */
export declare const DEFAULT_MIN_SPOKEN_INTERVAL_MS = 2500;
/**
 * Bug2: default hold window (ms) for a spoken progress report before it is
 * actually appended as `commentary in_progress`. Inside the window a newer
 * spoken report replaces the pending one and a final result drops it
 * entirely, so the user hears the result once instead of progress-then-result.
 * `0` disables the buffer (spoken progress is sent immediately).
 */
export declare const DEFAULT_SPOKEN_PROGRESS_HOLD_MS = 1500;
/** M6: taskId prefix of the tombstone persisted for an immediately rejected delegation. */
export declare const TOMBSTONE_TASK_PREFIX = "vt-tombstone-";
/** Dispatch-receipt fix: fixed prefix of the one-time spoken receipt for a really created task. */
export declare const TASK_CREATED_RECEIPT_PREFIX = "\u7CFB\u7EDF\u56DE\u6267\uFF1A\u4EFB\u52A1\u5DF2\u521B\u5EFA\u3002";
/**
 * Text of the one-time system receipt appended to the delegation Outbox when
 * a runnable TaskRecord was really created. It always carries "任务已创建",
 * the target session title and the status observed right after `_pump()`
 * (`running` when promoted immediately, `queued` when it waits behind the
 * active run). Callers scrub and clamp it (<= 2000 code points).
 */
export declare function buildTaskCreatedReceipt(targetTitle: string, status: 'queued' | 'running'): string;
/** Injectable timer surface (Bug2 buffer; tests advance it deterministically). */
export interface DelegationTimers {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}
/**
 * Explicit omission marker for clamped non-final appends (progress frames and
 * the "任务已创建" receipt). It is reserved INSIDE the 2000-code-point budget via
 * `clampAppendContent`: the trailing `…` is the helper's own ellipsis and the
 * remaining `（已截断）` tail is reserved before calling it. The final receipt
 * does not use this marker; it carries a pointer hint instead (see
 * `buildFinalTruncationHint`).
 */
export declare const APPEND_TRUNCATION_MARKER = "\u2026\uFF08\u5DF2\u622A\u65AD\uFF09";
/** The whole final-receipt pointer hint stays within this many code points. */
export declare const FINAL_TRUNCATION_HINT_MAX_CHARS = 40;
/** 24 fixed hint code points + 16 title code points = 40. */
export declare const FINAL_TRUNCATION_TITLE_MAX_CHARS = 16;
/** Hint used when neither a target title nor a session id is available. */
export declare const FINAL_TRUNCATION_GENERIC_HINT = "\u2026\u2026\uFF08\u56DE\u6267\u8F83\u957F\u5DF2\u622A\u65AD\uFF0C\u5B8C\u6574\u7ED3\u679C\u5728\u76EE\u6807\u4F1A\u8BDD\u91CC\uFF09";
/**
 * Pointer appended INSIDE the 2000-code-point budget when a final receipt is
 * too long: `……（回执较长已截断，完整结果在目标会话《标题》里）`.
 *
 *  - the target session title is collapsed to one line and clamped to
 *    `FINAL_TRUNCATION_TITLE_MAX_CHARS` code points, so the whole hint is
 *    always <= `FINAL_TRUNCATION_HINT_MAX_CHARS` (40) code points;
 *  - no title -> the first 8 code points of the target session id;
 *  - neither -> the generic "目标会话" wording (no empty 《》).
 */
export declare function buildFinalTruncationHint(targetTitle?: string, targetSessionId?: string): string;
/** Title cap for the summary pointer hint (fits comfortably with a <=1800 summary). */
export declare const SUMMARY_POINTER_TITLE_MAX_CHARS = 80;
/**
 * Pointer sentence appended by the CODE after a pre-voice summary (summaries
 * are lossy; the complete result lives in the target DSH session):
 *   `（完整结果在目标会话《标题》里）`
 *
 *  - the title is normalized to one line and clamped to
 *    `SUMMARY_POINTER_TITLE_MAX_CHARS`;
 *  - no title -> the first 8 code points of the target session id;
 *  - neither -> `（完整结果在目标会话里）` (no empty 《》).
 */
export declare function buildSummaryPointerHint(targetTitle?: string, targetSessionId?: string): string;
export interface DelegationStateManagerOptions {
    outbox: OutboxPort;
    tasks: TasksPort;
    connection: ConnectionPort;
    executor: ExecutorPort;
    /** Synchronously returns the currently selected target session (or null). Called once per delegation. */
    currentTargetProvider: CurrentTargetProvider;
    logger?: LoggerPort;
    /** Maximum number of waiting tasks behind the single running task. Default 8. 0 = no waiting allowed. */
    maxQueue?: number;
    /**
     * Optional whitelist re-check applied to the snapshotted target. Either a
     * static list, a getter, or a predicate. When omitted, a non-null target
     * from `currentTargetProvider` is trusted (the provider is expected to
     * enforce the whitelist itself). An explicitly empty list rejects every
     * target.
     */
    allowedSessionIds?: readonly string[] | (() => readonly string[]);
    isTargetAllowed?: (target: TargetSnapshot) => boolean;
    /**
     * Optional text scrubber applied to every progress line and final result
     * BEFORE it is recorded on the task or written into an Outbox frame (the
     * Host wires this to the manager's active-secret scrubber).
     */
    scrubText?: (text: string) => string;
    /** Injectable clock (epoch ms); defaults to Date.now. */
    now?: () => number;
    /**
     * M7: manager-level hard limit for one executor run. When exceeded the run is
     * converged as `ambiguous`, its signal is aborted and the single execution
     * slot is released for the next queued task. `0` disables the timer.
     * Default 30 minutes.
     */
    executionTimeoutMs?: number;
    /**
     * M7: grace period after aborting a run for cancellation / dispose / target
     * removal. When the executor still has not settled, the manager converges
     * the run as `ambiguous` and releases the slot. `0` disables the timer.
     * Default 5000 ms.
     */
    cancelGraceMs?: number;
    /** M6: attempts to restore persisted tasks before new delegations are refused. Default 3. */
    restoreMaxAttempts?: number;
    /** M6: delay between restore attempts (ms). Default 0 (immediate retry). */
    restoreRetryDelayMs?: number;
    /** Low: maximum replay attempts for one persisted outbox frame. Default 10. */
    maxFrameTries?: number;
    /** M7: attempts to persist a final frame before falling back to needs-summary. Default 3. */
    finalAppendMaxAttempts?: number;
    /**
     * P1: minimum interval (ms) between two spoken progress frames of the same
     * run. A `spoken:true` report inside the window is downgraded to a silent
     * `thinking` append (`priority:true` notices and final frames are exempt).
     * `0` disables the budget. Default 2500.
     */
    minSpokenIntervalMs?: number;
    /**
     * Bug2: hold window (ms) for spoken progress before it is sent as a
     * commentary frame. While pending, a newer spoken report replaces the
     * buffered one, a priority (interactive) notice clears it and sends
     * immediately, and the task's final result drops it before enqueueing the
     * single final commentary frame. `0` disables the buffer. Default 1500.
     */
    spokenProgressHoldMs?: number;
    /** Injectable timers for the hold window / run timers (tests). */
    timers?: DelegationTimers;
    /**
     * Bug3: persisted summaries (deliveredAt) read once at restore so a restart
     * never replays/re-summarizes an already delivered receipt.
     */
    summaries?: SummariesPort;
    /**
     * Dispatch-receipt fix: when `true` (default) every runnable TaskRecord
     * created by `delegation-created` produces exactly ONE spoken system
     * receipt ("任务已创建…") through the Outbox. Tombstones never do. Set to
     * `false` only for legacy unit harnesses that count every frame.
     */
    taskCreatedReceipt?: boolean;
    /**
     * Optional pre-voice dedup/summarize filter (LLM-backed, see
     * src/moss/prevoice.ts). When present it is consulted for delegation-layer
     * final / progress / waiting frames BEFORE the 2000-code-point clamp and
     * BEFORE the Outbox write. The one-time "任务已创建" receipt, approval /
     * question notices and frames without a delegationId never call it. A
     * missing port, a throw, an invalid shape or a timeout all fall back to
     * sending the original text unchanged.
     */
    preVoiceFilter?: PreVoiceFilterPort;
}
/** Manager-side hard timeout for one `filter.decide()` call; a timeout sends the original. */
export declare const PREVOICE_DECIDE_TIMEOUT_MS = 8000;
/**
 * Global delegation state machine. One instance per plugin host.
 *
 * Events emitted (subscribe with `on` / `off`):
 *  - `task-updated` (TaskRecord)
 *  - `needs-summary` ({ taskIds: TaskId[] })
 */
export declare class DelegationStateManager {
    private readonly outbox;
    private readonly tasks;
    private readonly connection;
    private readonly executor;
    private readonly currentTargetProvider;
    private readonly logger;
    private readonly maxQueue;
    private readonly allowedSessionIds;
    private readonly isTargetAllowed;
    private readonly scrubText;
    private readonly now;
    private readonly executionTimeoutMs;
    private readonly cancelGraceMs;
    private readonly restoreMaxAttempts;
    private readonly restoreRetryDelayMs;
    private readonly maxFrameTries;
    private readonly finalAppendMaxAttempts;
    private readonly minSpokenIntervalMs;
    private readonly spokenProgressHoldMs;
    private readonly timers;
    private readonly summaries;
    private readonly taskCreatedReceipt;
    private readonly preVoiceFilter;
    private disposed;
    /** Set by drain(): a final emitted while draining skips the model and passes synchronously. */
    private draining;
    /** Set by the Host after drain(): no further task/outbox writes may reach disk. */
    private persistenceClosed;
    /** Serialised tail for every persistence / transport side effect. Never rejects. */
    private chain;
    /** Restored dedupe/tracking state from the task store; resolves once. */
    private restored;
    /** M6: true after every restore attempt failed; new delegations are refused (never fail-open). */
    private restoreFailed;
    private readonly restorePromise;
    /** Waiters resolved when the active executor run has fully settled. */
    private readonly idleWaiters;
    private readonly listeners;
    private readonly connectionSubscriptions;
    /** Tasks created (or observed) by this manager, keyed by taskId. */
    private readonly tasksById;
    private readonly taskIdByDelegation;
    /** Every delegation id ever surfaced to this manager (for session-boundary bookkeeping). */
    private readonly knownDelegations;
    /** Delegations the server declared terminal (`delegation_terminal`): never send again. */
    private readonly serverTerminal;
    /** Delegations of an abandoned MOSS session: persist only, never send; delivered via summary. */
    private readonly abandoned;
    /** Delegations whose target was removed from the whitelist: never send, never summarize. */
    private readonly suppressed;
    /**
     * Replay barrier for a same-session reattach: while armed, no outbox frame
     * is sent (new or old) until the Host calls releaseReplay() after the MOSS
     * session has been re-configured successfully.
     */
    private holdReplay;
    /** M6: set synchronously when a session boundary arrives; blocks sends until it is applied. */
    private boundaryPending;
    /** M6: number of inbound lifecycle events queued behind the persisted-task restore. */
    private inboundBacklog;
    /** True between an 'attached' event and the paired 'reconnected' event. */
    private attachedEventJustSeen;
    /** A final (commentary completed/failed) frame was already produced for this delegation. */
    private readonly finalEmitted;
    /** M6: abort controllers for in-flight final-frame pre-voice decisions (drain/dispose cancels). */
    private readonly finalDecideControllers;
    /** M7: final frame emitted but not yet durably persisted (or currently being persisted). */
    private readonly finalPending;
    /** Task ids already reported through `needs-summary`. */
    private readonly summaryNotified;
    /**
     * Bug3: delegations whose result was already delivered through the summary
     * tool (receipt marked delivered) — or, after a restart, whose persisted
     * summary carries deliveredAt. Retired: never replayed, never re-summarized,
     * no new/late frames persisted.
     */
    private readonly summaryDelivered;
    /** Task ids for which the one-time "任务已创建" receipt was already scheduled (dedupe by taskId). */
    private readonly taskCreatedReceiptScheduled;
    private readonly frames;
    /** FIFO of queued taskIds (does not include the running task). */
    private queue;
    private active;
    private lastState;
    constructor(options: DelegationStateManagerOptions);
    /**
     * H8 + M6. Load every persisted task once. Non-terminal tasks (queued /
     * running / waiting_user / waiting_credential) cannot be resumed safely
     * after a process restart: the executor prompt is NEVER replayed; the task
     * is converged to `ambiguous` with the pinned reason, persisted, and handed
     * to the summary path. Tombstones only rebuild delegation dedupe.
     *
     * A failed read/write is retried (bounded) and never marks the manager as
     * restored; callers observe `restored` / `restoreFailed` instead of
     * silently failing open.
     */
    private _restoreFromStore;
    private _retryRestore;
    private _restoreOnce;
    /** Subscribe to a manager event ('task-updated' | 'needs-summary'). */
    on<E extends keyof ManagerEventMap>(event: E, handler: (payload: ManagerEventMap[E]) => void): void;
    off<E extends keyof ManagerEventMap>(event: E, handler: (payload: ManagerEventMap[E]) => void): void;
    /**
     * Wait until every queued persistence / transport operation has settled.
     * Intended for tests and graceful shutdown; safe to call at any time.
     */
    flush(): Promise<void>;
    /**
     * Replay barrier release: called by the Host only AFTER the MOSS session was
     * (re-)configured successfully. While a same-session reattach is pending,
     * every outbox send (new frames and persisted pending ones) is held back;
     * releasing replays the persisted pending frames in createdAt order.
     */
    releaseReplay(): void;
    /** True while a same-session reattach is waiting for configuration/releaseReplay(). */
    replayHeld(): boolean;
    /**
     * Bounded drain used by Host dispose: abort the active executor run (reason
     * `MANAGER_DISPOSED`), wait up to `timeoutMs` for it to settle and persist
     * its terminal record, then flush every queued persistence operation.
     * Returns whether the active run settled within the budget.
     */
    drain(timeoutMs?: number): Promise<boolean>;
    /**
     * Close the persistence gate: after this returns, late executor settlements
     * and progress/outbox operations never write to the task/outbox store again
     * (used by the Host right after the bounded drain, before store.dispose()).
     */
    closePersistence(): void;
    /** True when writes are closed (diagnostics/tests). */
    isPersistenceClosed(): boolean;
    /**
     * Whitelist removal: cancel every active/queued task whose target is
     * `sessionId`. The active run is aborted locally with `TASK_CANCELLED`, the
     * server is asked to cancel the delegation (best effort via `cancelTask`),
     * queued tasks are settled as cancelled and the delegations are suppressed
     * (their frames are never sent or summarized again). Returns the cancelled
     * task ids.
     */
    cancelTasksForTarget(sessionId: string): Promise<string[]>;
    /** True when a delegation's target is still allowed by the live whitelist. */
    private _isDelegationTargetAllowed;
    /** Live whitelist check (the getter is re-read on every call; throws = denied). */
    private _isTargetAllowedNow;
    /**
     * User-initiated cancellation: asks the connection to send
     * `session.delegation.cancel` for the task's delegation. The local task is
     * aborted / settled when the server echoes `delegation-cancelled`.
     * Resolves true when the cancel request was handed to the connection.
     */
    cancelTask(taskId: TaskId): Promise<boolean>;
    /**
     * Live in-memory TaskRecord for `taskId` (never a persisted clone). Used by
     * the Host task-control adapter to classify the CURRENT status of tasks
     * created in this lifetime. Returns undefined for unknown ids.
     */
    getTask(taskId: TaskId): TaskRecord | undefined;
    /**
     * Foreground `dsh_task_cancel`: cancel a task locally IMMEDIATELY, without
     * waiting for the MOSS `delegation-cancelled` echo or for other tasks.
     * Active runs get `cancelRequested` + an aborted signal (the executor's
     * `finishCancellation` remains the single owner of the DSH-side cancel);
     * queued tasks are removed from the queue and settled as cancelled; terminal
     * tasks are left untouched. After the local transition the existing
     * `cancelTask()` is called best-effort to tell MOSS about the cancellation
     * (failures only log and never change the local result). The delegation is
     * NOT suppressed: its final "任务已取消" receipt must still be delivered.
     *
     * Returns the local classification of what happened.
     */
    cancelTaskLocally(taskId: TaskId, reason?: string): Promise<TaskControlCancelOutcome>;
    /**
     * Poll until the persisted task reaches a terminal status; false on timeout
     * or abort. Reads through the tasks port (the same view the foreground
     * tools use) so a `true` here is directly observable by the caller.
     */
    waitForTerminal(taskId: TaskId, timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
    /**
     * Foreground `dsh_task_update` for a task that is still waiting in the
     * queue: append `\n\n【用户补充】<message>` to its objective and persist it.
     * The executor builds the prompt from the CURRENT task.objective when the
     * task starts (same TaskRecord object handed to `executor.run`), so the
     * amendment takes effect at start. Returns `'not-queued'` for anything that
     * is not a queued task in the waiting FIFO (active, terminal, unknown).
     */
    amendQueuedTask(taskId: TaskId, message: string): 'queued-amended' | 'not-queued';
    /**
     * Intermediate-status bridge for Host callers that cannot reach the
     * executor's `onStatus` callback directly (e.g. the credential reminder
     * chain mapping the global `voice_request_credential` tool or a saved
     * credential to the current task): apply `waiting_credential` /
     * `waiting_user` / `running` to the active run. Returns false when there is
     * no active, non-finalizing, non-cancelled run or the status is unsupported.
     */
    reportActiveStatus(status: TaskStatus, detail?: string): boolean;
    /**
     * P2: injected-clock timestamp of the last spoken progress frame of the
     * active run when that run belongs to `taskId`. Any spoken frame counts:
     * agent `voice_report_progress`, interactive priority notices, and earlier
     * automatic receipts that were actually sent as commentary (a spoken report
     * downgraded to thinking by the minSpokenIntervalMs budget does NOT update
     * the timestamp). Returns `undefined` when the task is not the active run or
     * the run has not produced a spoken frame yet.
     */
    lastSpokenProgressAt(taskId: TaskId): number | undefined;
    /**
     * Bug3: a receipt summary was successfully delivered to MOSS (the
     * `dsh_pending_receipts` function_call_output was accepted and the summary
     * marked delivered). Retire the delegation permanently:
     *  - only a task that is already terminal retires (a still-running task
     *    keeps its normal progress/final path);
     *  - `summaryDelivered` + `summaryNotified` are set so no `needs-summary`,
     *    reconnect replay or session boundary can touch it again;
     *  - its tracked/persisted outbox frames (non-final AND final) are parked
     *    and removed so old frames can never be replayed and the outbox can
     *    never re-trigger a summary for the same result.
     */
    retireDelegationAfterSummaryDelivery(delegationId: DelegationId): Promise<void>;
    /**
     * Abort active signals (reason `MANAGER_DISPOSED`), settle + clear queued
     * tasks as cancelled, unsubscribe every connection listener and drop
     * manager listeners. Pending outbox frames / task records are kept locally
     * for the next call or summary. Idempotent.
     */
    dispose(): void;
    private readonly handleAppendAcked;
    private readonly handleAppendRejected;
    private readonly handleAppendTimeout;
    private readonly handleDelegationCreated;
    private readonly handleDelegationCancelled;
    private readonly handleReconnected;
    private readonly handleAttached;
    /**
     * Every successful attach (first attach and reconnects alike):
     *  - same MOSS session restored → arm the replay barrier; NOTHING is sent
     *    until the Host confirms the session was re-configured (releaseReplay);
     *  - a different/new session → old delegations are abandoned and reported
     *    through needs-summary (never replayed into the new session).
     */
    private _onAttached;
    private readonly handleSessionChanged;
    /**
     * M6: single inbound dispatcher. Every lifecycle event that reads or
     * mutates restored delegation/task tracking (created / cancelled / attached /
     * reconnected / session-changed) waits for the persisted-task restore first
     * and is applied in arrival order. A failed restore never fails open: new
     * delegations are refused; other events are ignored until a retry succeeds.
     */
    private _dispatchInbound;
    private _applyInbound;
    private readonly handleState;
    private _snapshotTarget;
    private _onDelegationCreated;
    /**
     * M6: persisted-task restore failed permanently. The delegation is refused
     * (no executor run, no fail-open dedupe): answer with a failed final and a
     * tombstone so a redelivery after restart can never duplicate it.
     */
    private _onDelegationCreatedUnrestored;
    /**
     * Immediate failed final (no target / queue full / restore failed): never
     * executed and no runnable TaskRecord. A tombstone record is persisted so a
     * process restart can rebuild dedupe and never duplicate the failed final.
     */
    private _failImmediately;
    private _persistTombstone;
    private _pump;
    private _setUnrefTimer;
    /** Bug2: clear a buffered spoken progress timer and drop the unsent text. */
    private _discardPendingSpoken;
    private _clearRunTimers;
    /** M6: abort every in-flight final-frame pre-voice decision (falls back to pass). */
    private _cancelFinalPreVoiceDecisions;
    /** Arm the cancel-grace timer (only once per run; requires an already-aborted signal). */
    private _armCancelGrace;
    /**
     * M7: execution timeout. The executor ignored its own limits: abort its
     * signal, converge the task as ambiguous and release the single execution
     * slot so the queue keeps moving. A late settle is ignored (run.finalized).
     */
    private _onExecutionTimeout;
    /**
     * M7: a cancelled / disposed run ignored its abort past the grace period.
     * Converge it as ambiguous so it can never occupy the single slot forever.
     */
    private _onCancelGraceExpired;
    /** Defensive: always release the active slot and keep the queue moving. */
    private _forceReleaseRun;
    /**
     * Low: drain() timed out. Persist a terminal ambiguous record (and clear the
     * active slot) without emitting a final frame or starting the next task.
     */
    private _convergeForDrain;
    private _launchExecutor;
    /** Synchronous enable probe for the pre-voice filter; missing/throwing means off. */
    private _preVoiceFilterEnabled;
    private _reportProgress;
    /**
     * Shared tail of a progress/waiting report: clamp, spoken budget, hold
     * buffer, dedupe and frame persistence. `content` is already scrubbed (and,
     * for a pre-voice rewrite, replaced by the validated summary text). When
     * `record` is present the accepted text is reported to the pre-voice
     * history once it is really sent.
     */
    private _acceptProgress;
    /**
     * Bug2: record a spoken progress line now and schedule the commentary frame
     * after the hold window. A newer spoken report replaces the buffered text
     * (its timer is cleared); the previous text stays in `task.progress` only.
     */
    private _holdSpokenProgress;
    /**
     * Bug2: hold window elapsed. Only an active, non-finalized, non-cancelled run
     * that is still allowed to speak emits the commentary in_progress frame;
     * everything else (final already queued, cancelled, disposed, server
     * terminal, target removed, summary delivered) drops it silently.
     */
    private _flushHeldSpokenProgress;
    /**
     * `onStatus` from the executor: persist an intermediate, non-terminal
     * status (waiting_user / waiting_credential / running). It never touches
     * the queue or the transport; terminal transitions remain owned by the
     * executor's returned outcome. `queued`, terminal statuses and calls after
     * settlement/cancellation/dispose are ignored.
     */
    private _onExecutorStatus;
    private _finishRun;
    private _notifyIdle;
    /** Apply the injected Host scrubber (never throws; falls back to the raw text). */
    private _scrub;
    /**
     * Dispatch-receipt fix: enqueue the one-time spoken "任务已创建" receipt for
     * a runnable TaskRecord. It is an independent path, NOT reportProgress:
     *  - bypasses the spoken-progress hold buffer (a later spoken progress can
     *    never replace it and a final result never drops it);
     *  - does not touch run.lastSpokenProgressAt (the agent's next spoken
     *    progress is not downgraded and the Timeline receipt fallback is not
     *    silenced);
     *  - is not `priority`, so it does not cancel a buffered spoken progress;
     *  - is a regular Outbox frame (kind commentary, status in_progress) bound
     *    to the task's delegationId: persisted before sending, removed on ack,
     *    replayed with its original eventId on same-session reconnect, and
     *    never regenerated after a process restart (once per taskId).
     */
    private _scheduleTaskCreatedReceipt;
    /**
     * Persist + send the single final commentary frame for a delegation. The
     * frame is kept in the outbox for replay when the transport is down, and is
     * still persisted (but never sent) for delegations of an abandoned session.
     *
     * A final receipt that fits in 2000 Unicode code points is sent unchanged.
     * When it is longer, the tail is replaced by a pointer hint
     * (`buildFinalTruncationHint`) reserved INSIDE the same budget, so the whole
     * frame never exceeds 2000 code points. The hint names the target DSH
     * session where the complete result lives; `task.result` is never modified
     * here. Anything `buildFinalContent` prepended (the soft attributionWarning)
     * stays at the very front because only the tail is cut.
     */
    private _emitFinalFrame;
    /**
     * Build the single final Outbox frame from already-scrubbed text (applies
     * the 2000-code-point truncation + pointer hint), remember the text that is
     * actually sent in the pre-voice history and reserve the final slot.
     * Returns undefined when nothing appendable remains.
     */
    private _buildFinalTracked;
    /**
     * Ask the pre-voice filter about one frame. Never rejects: a missing port,
     * a throw, an invalid shape or the manager-side hard timeout all resolve to
     * `{ action: 'pass' }` so the caller sends the original text.
     */
    private _decidePreVoice;
    /** Report the text that was actually sent to the filter's per-task history (never throws). */
    private _recordPreVoice;
    /** Task record of a delegation, used only to render the final-receipt pointer hint. */
    private _taskForDelegation;
    private _track;
    private _adoptFrame;
    /** Outbox first, connection second. Always runs inside the serialised chain. */
    private _persistAndSend;
    /** L1: drop an unconsumed noticeKey claim (the notice was never persisted). */
    private _releaseNoticeKey;
    private _persistAndSendNow;
    private _sendTracked;
    /**
     * H14: locate the tracked frame for an ack. Besides the current event id, an
     * ack for an event id superseded by a content_too_long retry still applies
     * to the replacement frame (old ack wins; it is never cleared back).
     */
    private _findTrackedForAck;
    private _onAppendAcked;
    private _onAppendRejected;
    private _opRejected;
    private _opRetryTooLong;
    /**
     * `delegation_terminal` / `unknown_delegation_id`: the server ended this
     * delegation (or no longer knows it). Mark it transport-terminal, drop every
     * pending frame of the delegation and never send to it again. A locally
     * running executor is NOT aborted (its outcome is still recorded in tasks
     * locally); late progress frames are dropped.
     *
     * P0-3: once the local task is terminal, or its final frame was already
     * emitted / is pending, the result can no longer be delivered as a final
     * append, so it is handed to the summary path. While the task is still
     * running nothing is notified here: `_finishRun` notifies when it settles.
     */
    private _opDelegationTerminal;
    private _onAppendTimeout;
    private _onReconnected;
    /**
     * The old MOSS session is gone. Every delegation known so far becomes
     * "abandoned": its frames are never (re)sent; pending receipts stay in the
     * outbox and the affected tasks are reported through `needs-summary`.
     */
    private _onSessionBoundary;
    private _opSummaryForBoundary;
    /** Replay every unacked, unexpired frame in createdAt order with its original eventId. */
    private _resendPending;
    private _onDelegationCancelled;
    /**
     * Shared LOCAL cancellation transition used by both the MOSS
     * `delegation-cancelled` echo and the foreground `dsh_task_cancel` tool
     * (via `cancelTaskLocally`). It never touches the DSH session controller:
     * `TaskExecutor.finishCancellation` is the single owner of the DSH-side
     * cancel, so no duplicate `sessionController.cancel`/`agent.cancel` is ever
     * issued here.
     *
     * `source` selects the categorical `cancelReason`: `'moss'` keeps the raw
     * server reason (previous `_onDelegationCancelled` behaviour), `'voice'`
     * records the new local reason string `'voice'`.
     */
    private _applyLocalCancellation;
    /** A task that never (or no longer) runs: mark cancelled locally + best-effort final cancelled frame. */
    private _settleCancelledWithoutRun;
    private _opCancelStoredUnknown;
    /** Append an operation to the serialised chain. Errors are logged, never propagated. */
    private _enqueue;
    private _emit;
    private _notifySummary;
    private _notifySummaryForDelegation;
    /**
     * Low: raw payloads, status details and error objects can echo secrets
     * (credential refs, objective text, configure errors). With a Host scrubber
     * wired in, every string/Error/object argument is scrubbed BEFORE it reaches
     * the logger; nested object/array string fields are scrubbed recursively.
     */
    private _scrubLogArg;
    private _log;
}
