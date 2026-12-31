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
import { randomUUID } from 'node:crypto';
import { MOSS_LIMITS } from '../types.js';
import { clampAppendContent } from '../util.js';
import { createDisposedError, createTaskCancelledError, } from './ports.js';
export * from './ports.js';
/** Protocol limit for every append content: 2000 Unicode code points (probe P5b/P5c). */
export const APPEND_MAX_CHARS = MOSS_LIMITS.appendMaxChars;
/** Failed final content when there is no selected / whitelisted target. Pinned wording. */
export const NO_TARGET_MESSAGE = '未选择目标会话';
/** Failed final content when the waiting queue is already full. */
export const QUEUE_FULL_MESSAGE = '任务队列已满，请稍后重试。';
/** Final content fallbacks when the executor gives no usable text (empty content is never appended). */
export const COMPLETED_FALLBACK_MESSAGE = '任务已完成。';
export const FAILED_FALLBACK_MESSAGE = '任务执行失败。';
export const CANCELLED_FALLBACK_MESSAGE = '任务已取消。';
export const AMBIGUOUS_FALLBACK_MESSAGE = '任务结果不确定，请到目标会话查看。';
/** m-6: hard cap (Unicode code points) for a queued task's amended objective. */
export const QUEUED_AMEND_MAX_CODE_POINTS = 4000;
/** m-6: refusal text when a queued amendment would push the objective over the cap. */
export const QUEUED_AMEND_LIMIT_MESSAGE = '补充说明过多，任务目标已达上限；请等任务开始后再补充，或改派新任务';
/** H8: reason recorded when a task was still non-terminal in the store at process start. */
export const RESTORED_AMBIGUOUS_REASON = '进程已重启，执行结果不确定';
/** M6: failed final content when the persisted-task restore failed and a new delegation is refused. */
export const RESTORE_FAILED_MESSAGE = '任务恢复失败，无法安全受理新的委派。';
/** M7: reason recorded when a run exceeds the manager-level execution timeout. */
export const EXECUTION_TIMEOUT_REASON = '任务执行超时，执行结果不确定。';
/** M7: reason recorded when an aborted run ignores its abort past the cancel grace period. */
export const CANCEL_GRACE_REASON = '任务取消后执行器未在宽限期内结束，执行结果不确定。';
/** Low: reason recorded when drain() times out before the executor settles its active run. */
export const DRAIN_TIMEOUT_REASON = '关闭超时，执行器未在限定时间内结束，执行结果不确定。';
/** Low: a persisted frame is replayed at most this many times before being handed to needs-summary. */
export const MAX_FRAME_TRIES = 10;
/** M7: default manager-level hard limit for a single executor run (30 minutes). */
export const DEFAULT_EXECUTION_TIMEOUT_MS = 30 * 60 * 1000;
/** M7: default grace period after aborting a run before it is converged as ambiguous (5 seconds). */
export const DEFAULT_CANCEL_GRACE_MS = 5000;
/** M6: default number of attempts to restore the persisted task table. */
export const DEFAULT_RESTORE_MAX_ATTEMPTS = 3;
/** M6: default delay between restore attempts (ms); retries are immediate microtasks by default. */
export const DEFAULT_RESTORE_RETRY_DELAY_MS = 0;
/** M7: default attempts to persist a final frame before falling back to needs-summary. */
export const DEFAULT_FINAL_APPEND_ATTEMPTS = 3;
/**
 * P1: default minimum interval between two spoken progress frames of one run.
 * A `spoken:true` report inside the window is downgraded to a silent
 * `thinking` append (still persisted / recorded / delivered to MOSS).
 * `0` disables the budget.
 */
export const DEFAULT_MIN_SPOKEN_INTERVAL_MS = 2500;
/**
 * Bug2: default hold window (ms) for a spoken progress report before it is
 * actually appended as `commentary in_progress`. Inside the window a newer
 * spoken report replaces the pending one and a final result drops it
 * entirely, so the user hears the result once instead of progress-then-result.
 * `0` disables the buffer (spoken progress is sent immediately).
 */
export const DEFAULT_SPOKEN_PROGRESS_HOLD_MS = 1500;
/** M6: taskId prefix of the tombstone persisted for an immediately rejected delegation. */
export const TOMBSTONE_TASK_PREFIX = 'vt-tombstone-';
/** Dispatch-receipt fix: fixed prefix of the one-time spoken receipt for a really created task. */
export const TASK_CREATED_RECEIPT_PREFIX = '系统回执：任务已创建。';
/**
 * Text of the one-time system receipt appended to the delegation Outbox when
 * a runnable TaskRecord was really created. It always carries "任务已创建",
 * the target session title and the status observed right after `_pump()`
 * (`running` when promoted immediately, `queued` when it waits behind the
 * active run). Callers scrub and clamp it (<= 2000 code points).
 */
export function buildTaskCreatedReceipt(targetTitle, status) {
    const title = typeof targetTitle === 'string' && targetTitle.trim().length > 0 ? targetTitle.trim() : '未命名会话';
    // M2: facts only. This string is spoken verbatim as commentary; it must not
    // carry instructions addressed to the model ("现在可以告知用户任务已派出"),
    // and a queued task must never sound like it is already running/dispatched.
    // What the model may say after this authoritative receipt is governed by the
    // prompt (buildInstructions), not by the receipt text.
    return `${TASK_CREATED_RECEIPT_PREFIX}目标会话《${title}》，当前状态：${status === 'running' ? '运行中' : '排队中'}。`;
}
const TERMINAL_STATUSES = new Set([
    'completed',
    'failed',
    'cancelled',
    'ambiguous',
]);
const EXECUTOR_STATUSES = new Set([
    'completed',
    'failed',
    'cancelled',
    'ambiguous',
]);
function isTerminalStatus(status) {
    return TERMINAL_STATUSES.has(status);
}
/** A persisted tombstone marks an immediately rejected delegation for restart dedupe. */
function isTombstoneTask(task) {
    return (task.tombstone === true ||
        (typeof task.taskId === 'string' && task.taskId.startsWith(TOMBSTONE_TASK_PREFIX)));
}
/** M6: cancel dispatch counts as success unless the result is an explicit failure value. */
function isCancelDispatchSuccess(value) {
    if (value === true)
        return true;
    if (value === false || value === null || value === undefined)
        return false;
    if (typeof value === 'number')
        return Number.isFinite(value) && value !== 0;
    if (typeof value === 'bigint')
        return value !== 0n;
    if (typeof value === 'string')
        return value.length > 0;
    if (value instanceof Error)
        return false;
    if (isRecord(value)) {
        const flags = ['ok', 'success', 'sent', 'dispatched', 'accepted', 'delivered', 'handed', 'written'];
        for (const key of flags) {
            if (key in value && value[key] === false)
                return false;
        }
        if (typeof value.error === 'string' && value.error.length > 0)
            return false;
        if (isRecord(value.error))
            return false;
        for (const key of flags) {
            if (key in value)
                return value[key] === true;
        }
        return true;
    }
    return Boolean(value);
}
/**
 * Explicit omission marker for clamped non-final appends (progress frames and
 * the "任务已创建" receipt). It is reserved INSIDE the 2000-code-point budget via
 * `clampAppendContent`: the trailing `…` is the helper's own ellipsis and the
 * remaining `（已截断）` tail is reserved before calling it. The final receipt
 * does not use this marker; it carries a pointer hint instead (see
 * `buildFinalTruncationHint`).
 */
export const APPEND_TRUNCATION_MARKER = '…（已截断）';
/** Part of the marker not produced by `clampAppendContent` (its `…` is). */
const APPEND_TRUNCATION_MARKER_TAIL = '（已截断）';
/** The whole final-receipt pointer hint stays within this many code points. */
export const FINAL_TRUNCATION_HINT_MAX_CHARS = 40;
/** 24 fixed hint code points + 16 title code points = 40. */
export const FINAL_TRUNCATION_TITLE_MAX_CHARS = 16;
/** Hint used when neither a target title nor a session id is available. */
export const FINAL_TRUNCATION_GENERIC_HINT = '……（回执较长已截断，完整结果在目标会话里）';
/**
 * Clamp to at most 2000 Unicode code points (Array.from based, never splits
 * surrogate pairs). A truncated non-final append ends with the explicit
 * `…（已截断）` marker, counted inside the same budget so the total never
 * exceeds the protocol limit and a cut frame can never read as complete.
 */
function clampAppend(text) {
    if (typeof text !== 'string' || text.length === 0)
        return '';
    const chars = Array.from(text);
    if (chars.length <= APPEND_MAX_CHARS)
        return text;
    const tailChars = Array.from(APPEND_TRUNCATION_MARKER_TAIL).length;
    return clampAppendContent(text, APPEND_MAX_CHARS - tailChars) + APPEND_TRUNCATION_MARKER_TAIL;
}
/** Collapse whitespace/control chars and trim: only used to render a hint title. */
function normalizeHintTitle(value) {
    if (typeof value !== 'string')
        return '';
    return value.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
}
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
export function buildFinalTruncationHint(targetTitle, targetSessionId) {
    const rawTitle = normalizeHintTitle(targetTitle);
    let title = rawTitle;
    if (title.length === 0) {
        const id = normalizeHintTitle(targetSessionId);
        title = id.length > 0 ? Array.from(id).slice(0, 8).join('') : '';
    }
    if (title.length === 0)
        return FINAL_TRUNCATION_GENERIC_HINT;
    const clampedTitle = clampAppendContent(title, FINAL_TRUNCATION_TITLE_MAX_CHARS);
    return `……（回执较长已截断，完整结果在目标会话《${clampedTitle}》里）`;
}
/** Title cap for the summary pointer hint (fits comfortably with a <=1800 summary). */
export const SUMMARY_POINTER_TITLE_MAX_CHARS = 80;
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
export function buildSummaryPointerHint(targetTitle, targetSessionId) {
    const rawTitle = normalizeHintTitle(targetTitle);
    let title = rawTitle;
    if (title.length === 0) {
        const id = normalizeHintTitle(targetSessionId);
        title = id.length > 0 ? Array.from(id).slice(0, 8).join('') : '';
    }
    if (title.length === 0)
        return '（完整结果在目标会话里）';
    const clampedTitle = clampAppendContent(title, SUMMARY_POINTER_TITLE_MAX_CHARS);
    return `（完整结果在目标会话《${clampedTitle}》里）`;
}
/**
 * Single truncation retry for `content_too_long`: keep the first half of the
 * code points (strictly shorter, at least one). Returns '' when impossible.
 */
function truncateForTooLong(text) {
    const chars = Array.from(text);
    if (chars.length <= 1)
        return '';
    const keep = Math.max(1, Math.floor(chars.length / 2));
    return chars.slice(0, keep).join('').trim();
}
function errorMessage(error) {
    if (error instanceof Error)
        return error.message || error.name || '未知错误';
    if (typeof error === 'string')
        return error;
    try {
        const json = JSON.stringify(error);
        if (typeof json === 'string' && json.length > 0)
            return json;
    }
    catch {
        /* fall through */
    }
    return String(error);
}
/**
 * Text for the commentary final frame (never empty). A soft
 * `attributionWarning` is only honoured for `completed`: the warning is placed
 * BEFORE the original final result so MOSS reads both and the result is not
 * lost. `task.result` keeps the raw result (not polluted by the warning).
 */
function buildFinalContent(status, result, uncertainty, attributionWarning) {
    const r = typeof result === 'string' ? result.trim() : '';
    const u = typeof uncertainty === 'string' ? uncertainty.trim() : '';
    switch (status) {
        case 'completed': {
            const body = r.length > 0 ? r : COMPLETED_FALLBACK_MESSAGE;
            const w = typeof attributionWarning === 'string' ? attributionWarning.trim() : '';
            return w.length > 0 ? `${w}\n\n${body}` : body;
        }
        case 'failed':
            return r.length > 0 ? r : u.length > 0 ? u : FAILED_FALLBACK_MESSAGE;
        case 'cancelled':
            return r.length > 0 ? r : CANCELLED_FALLBACK_MESSAGE;
        case 'ambiguous':
            return u.length > 0 ? u : r.length > 0 ? r : AMBIGUOUS_FALLBACK_MESSAGE;
    }
}
function isRecord(value) {
    return typeof value === 'object' && value !== null;
}
/** Accept flat payloads, raw MOSS `data` objects and `{data: ...}` wrappers. */
function unwrapPayload(payload) {
    if (!isRecord(payload))
        return {};
    if (payload.delegation === undefined &&
        payload.delegationId === undefined &&
        payload.delegation_id === undefined &&
        isRecord(payload.data)) {
        return payload.data;
    }
    return payload;
}
function extractCreated(payload) {
    const p = unwrapPayload(payload);
    let id = '';
    if (typeof p.delegationId === 'string')
        id = p.delegationId;
    else if (typeof p.delegation_id === 'string')
        id = p.delegation_id;
    else if (isRecord(p.delegation) && typeof p.delegation.id === 'string')
        id = p.delegation.id;
    id = id.trim();
    if (id.length === 0)
        return null;
    const objective = typeof p.objective === 'string' ? p.objective : '';
    return { delegationId: id, objective };
}
function extractCancelled(payload) {
    const p = unwrapPayload(payload);
    let id = '';
    if (typeof p.delegation_id === 'string')
        id = p.delegation_id;
    else if (typeof p.delegationId === 'string')
        id = p.delegationId;
    else if (isRecord(p.delegation) && typeof p.delegation.id === 'string')
        id = p.delegation.id;
    id = id.trim();
    if (id.length === 0)
        return null;
    const reason = typeof p.reason === 'string' ? p.reason : '';
    return { delegationId: id, reason };
}
/** Breadth-first collection of the records that may wrap a raw MOSS event payload. */
function collectEventRecords(payload, maxDepth = 4) {
    const records = [];
    if (!isRecord(payload))
        return records;
    const seen = new Set();
    let frontier = [{ value: payload, depth: 0 }];
    while (frontier.length > 0) {
        const next = [];
        for (const { value, depth } of frontier) {
            if (seen.has(value))
                continue;
            seen.add(value);
            records.push(value);
            if (depth >= maxDepth)
                continue;
            for (const key of ['data', 'error', 'detail', 'payload', 'frame', 'result']) {
                const nested = value[key];
                if (isRecord(nested))
                    next.push({ value: nested, depth: depth + 1 });
            }
        }
        frontier = next;
    }
    return records;
}
/**
 * Accept normalized connection payloads ({eventId}) as well as raw MOSS frames
 * ({action, data:{client_event_id}}) and error frames
 * ({action:'error', data:{error:{code, client_event_id}}}).
 */
function extractEventId(payload) {
    if (typeof payload === 'string')
        return payload;
    const records = collectEventRecords(payload);
    for (const keys of [
        ['eventId', 'clientEventId', 'clientEventID', 'client_event_id'],
        ['event_id', 'eventID'],
    ]) {
        for (const record of records) {
            for (const key of keys) {
                const value = record[key];
                if (typeof value === 'string' && value.length > 0)
                    return value;
            }
        }
    }
    return '';
}
function extractCode(payload) {
    for (const record of collectEventRecords(payload)) {
        if (typeof record.code === 'string' && record.code.length > 0)
            return record.code;
    }
    return '';
}
function isExpiredFrame(frame) {
    return frame.expiredAt !== undefined;
}
/** Manager-side hard timeout for one `filter.decide()` call; a timeout sends the original. */
export const PREVOICE_DECIDE_TIMEOUT_MS = 8000;
/**
 * Defensive normalisation of an injected port's decision: anything unknown,
 * malformed or `shadow` means "send the original text". `rewrite` text is
 * kept verbatim here; the caller still clamps / truncates it.
 */
function normalizePreVoiceDecision(value) {
    if (!isRecord(value))
        return { action: 'pass' };
    if (value.action === 'drop') {
        const reasonCode = typeof value.reasonCode === 'string' && value.reasonCode.length > 0
            ? value.reasonCode
            : 'unspecified';
        return { action: 'drop', reasonCode };
    }
    if (value.action === 'rewrite') {
        if (typeof value.content !== 'string' || value.content.trim().length === 0)
            return { action: 'pass' };
        return { action: 'rewrite', content: value.content, summarized: true };
    }
    // 'pass', 'shadow' and anything unknown: the caller sends the original.
    return { action: 'pass' };
}
/**
 * Global delegation state machine. One instance per plugin host.
 *
 * Events emitted (subscribe with `on` / `off`):
 *  - `task-updated` (TaskRecord)
 *  - `needs-summary` ({ taskIds: TaskId[] })
 */
export class DelegationStateManager {
    outbox;
    tasks;
    connection;
    executor;
    currentTargetProvider;
    logger;
    maxQueue;
    allowedSessionIds;
    isTargetAllowed;
    scrubText;
    now;
    executionTimeoutMs;
    cancelGraceMs;
    restoreMaxAttempts;
    restoreRetryDelayMs;
    maxFrameTries;
    finalAppendMaxAttempts;
    minSpokenIntervalMs;
    spokenProgressHoldMs;
    timers;
    summaries;
    taskCreatedReceipt;
    preVoiceFilter;
    disposed = false;
    /** Set by drain(): a final emitted while draining skips the model and passes synchronously. */
    draining = false;
    /** Set by the Host after drain(): no further task/outbox writes may reach disk. */
    persistenceClosed = false;
    /** Serialised tail for every persistence / transport side effect. Never rejects. */
    chain = Promise.resolve();
    /** Restored dedupe/tracking state from the task store; resolves once. */
    restored = false;
    /** M6: true after every restore attempt failed; new delegations are refused (never fail-open). */
    restoreFailed = false;
    restorePromise;
    /** Waiters resolved when the active executor run has fully settled. */
    idleWaiters = [];
    listeners = new Map();
    connectionSubscriptions = [];
    /** Tasks created (or observed) by this manager, keyed by taskId. */
    tasksById = new Map();
    taskIdByDelegation = new Map();
    /** Every delegation id ever surfaced to this manager (for session-boundary bookkeeping). */
    knownDelegations = new Set();
    /** Delegations the server declared terminal (`delegation_terminal`): never send again. */
    serverTerminal = new Set();
    /** Delegations of an abandoned MOSS session: persist only, never send; delivered via summary. */
    abandoned = new Set();
    /** Delegations whose target was removed from the whitelist: never send, never summarize. */
    suppressed = new Set();
    /**
     * Replay barrier for a same-session reattach: while armed, no outbox frame
     * is sent (new or old) until the Host calls releaseReplay() after the MOSS
     * session has been re-configured successfully.
     */
    holdReplay = false;
    /** M6: set synchronously when a session boundary arrives; blocks sends until it is applied. */
    boundaryPending = false;
    /** M6: number of inbound lifecycle events queued behind the persisted-task restore. */
    inboundBacklog = 0;
    /** True between an 'attached' event and the paired 'reconnected' event. */
    attachedEventJustSeen = false;
    /** A final (commentary completed/failed) frame was already produced for this delegation. */
    finalEmitted = new Set();
    /** M6: abort controllers for in-flight final-frame pre-voice decisions (drain/dispose cancels). */
    finalDecideControllers = new Set();
    /** M7: final frame emitted but not yet durably persisted (or currently being persisted). */
    finalPending = new Set();
    /** Task ids already reported through `needs-summary`. */
    summaryNotified = new Set();
    /**
     * Bug3: delegations whose result was already delivered through the summary
     * tool (receipt marked delivered) — or, after a restart, whose persisted
     * summary carries deliveredAt. Retired: never replayed, never re-summarized,
     * no new/late frames persisted.
     */
    summaryDelivered = new Set();
    /** Task ids for which the one-time "任务已创建" receipt was already scheduled (dedupe by taskId). */
    taskCreatedReceiptScheduled = new Set();
    frames = new Map();
    /** FIFO of queued taskIds (does not include the running task). */
    queue = [];
    active = null;
    lastState = undefined;
    constructor(options) {
        if (options === null || typeof options !== 'object') {
            throw new TypeError('DelegationStateManager requires an options object');
        }
        const { outbox, tasks, connection, executor, currentTargetProvider } = options;
        if (!outbox || typeof outbox !== 'object')
            throw new TypeError('outbox port is required');
        if (!tasks || typeof tasks !== 'object')
            throw new TypeError('tasks port is required');
        if (!connection || typeof connection !== 'object')
            throw new TypeError('connection port is required');
        if (!executor || typeof executor !== 'object' || typeof executor.run !== 'function') {
            throw new TypeError('executor port with run() is required');
        }
        if (typeof currentTargetProvider !== 'function') {
            throw new TypeError('currentTargetProvider must be a function');
        }
        const maxQueue = options.maxQueue ?? 8;
        if (typeof maxQueue !== 'number' || !Number.isInteger(maxQueue) || maxQueue < 0) {
            throw new RangeError('maxQueue must be a non-negative integer');
        }
        if (options.now !== undefined && typeof options.now !== 'function') {
            throw new TypeError('now must be a function');
        }
        this.outbox = outbox;
        this.tasks = tasks;
        this.connection = connection;
        this.executor = executor;
        this.currentTargetProvider = currentTargetProvider;
        this.logger = options.logger;
        this.maxQueue = maxQueue;
        this.allowedSessionIds = options.allowedSessionIds;
        this.isTargetAllowed = options.isTargetAllowed;
        this.scrubText = typeof options.scrubText === 'function' ? options.scrubText : undefined;
        this.now = options.now ?? Date.now;
        const readDuration = (value, fallback, name) => {
            if (value === undefined)
                return fallback;
            if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
                throw new RangeError(`${name} must be a non-negative finite number`);
            }
            return value;
        };
        const readAttempts = (value, fallback, name) => {
            if (value === undefined)
                return fallback;
            if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
                throw new RangeError(`${name} must be a positive integer`);
            }
            return value;
        };
        this.executionTimeoutMs = readDuration(options.executionTimeoutMs, DEFAULT_EXECUTION_TIMEOUT_MS, 'executionTimeoutMs');
        this.cancelGraceMs = readDuration(options.cancelGraceMs, DEFAULT_CANCEL_GRACE_MS, 'cancelGraceMs');
        this.restoreMaxAttempts = readAttempts(options.restoreMaxAttempts, DEFAULT_RESTORE_MAX_ATTEMPTS, 'restoreMaxAttempts');
        this.restoreRetryDelayMs = readDuration(options.restoreRetryDelayMs, DEFAULT_RESTORE_RETRY_DELAY_MS, 'restoreRetryDelayMs');
        this.maxFrameTries = readAttempts(options.maxFrameTries, MAX_FRAME_TRIES, 'maxFrameTries');
        this.finalAppendMaxAttempts = readAttempts(options.finalAppendMaxAttempts, DEFAULT_FINAL_APPEND_ATTEMPTS, 'finalAppendMaxAttempts');
        this.minSpokenIntervalMs = readDuration(options.minSpokenIntervalMs, DEFAULT_MIN_SPOKEN_INTERVAL_MS, 'minSpokenIntervalMs');
        this.spokenProgressHoldMs = readDuration(options.spokenProgressHoldMs, DEFAULT_SPOKEN_PROGRESS_HOLD_MS, 'spokenProgressHoldMs');
        if (options.timers !== undefined) {
            const candidate = options.timers;
            if (!candidate || typeof candidate !== 'object' || typeof candidate.setTimeout !== 'function' || typeof candidate.clearTimeout !== 'function') {
                throw new TypeError('timers must provide setTimeout() and clearTimeout()');
            }
            this.timers = candidate;
        }
        else {
            this.timers = {
                setTimeout: (fn, ms) => {
                    const handle = setTimeout(fn, ms);
                    handle.unref?.();
                    return handle;
                },
                clearTimeout: (handle) => clearTimeout(handle),
            };
        }
        this.summaries = options.summaries;
        this.taskCreatedReceipt = options.taskCreatedReceipt !== false;
        const candidateFilter = options.preVoiceFilter;
        this.preVoiceFilter = isRecord(candidateFilter)
            && typeof candidateFilter.decide === 'function'
            && typeof candidateFilter.record === 'function'
            ? candidateFilter
            : undefined;
        const subscriptions = [
            ['append-acked', this.handleAppendAcked],
            ['append-rejected', this.handleAppendRejected],
            ['append-timeout', this.handleAppendTimeout],
            ['delegation-created', this.handleDelegationCreated],
            ['delegation-cancelled', this.handleDelegationCancelled],
            ['attached', this.handleAttached],
            ['reconnected', this.handleReconnected],
            ['session-changed', this.handleSessionChanged],
            ['state', this.handleState],
        ];
        for (const [event, handler] of subscriptions) {
            this.connection.on(event, handler);
            this.connectionSubscriptions.push({ event, handler });
        }
        // Restore dedupe/tracking state from persisted tasks so a process restart
        // never re-creates (or re-prompts) a delegation that was already accepted.
        this.restorePromise = this._restoreFromStore();
    }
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
    async _restoreFromStore() {
        const ok = await this._retryRestore();
        if (!ok) {
            this._log('error', 'restoring delegation tracking from persisted tasks failed permanently; new delegations will be refused');
        }
    }
    async _retryRestore() {
        for (let attempt = 1; attempt <= this.restoreMaxAttempts; attempt += 1) {
            try {
                await this._restoreOnce();
                this.restored = true;
                this.restoreFailed = false;
                return true;
            }
            catch (err) {
                this.restoreFailed = true;
                this._log('warn', `restoring delegation tracking from persisted tasks failed (attempt ${attempt}/${this.restoreMaxAttempts})`, err);
                if (attempt < this.restoreMaxAttempts && this.restoreRetryDelayMs > 0) {
                    await new Promise((resolve) => {
                        setTimeout(resolve, this.restoreRetryDelayMs);
                    });
                }
            }
        }
        this.restored = false;
        this.restoreFailed = true;
        return false;
    }
    async _restoreOnce() {
        const stored = (await this.tasks.list()) ?? [];
        const loaded = [];
        for (const task of stored) {
            if (!task || typeof task !== 'object')
                continue;
            if (typeof task.delegationId !== 'string' || task.delegationId.length === 0)
                continue;
            if (typeof task.taskId !== 'string' || task.taskId.length === 0)
                continue;
            loaded.push(task);
        }
        // Converge + persist non-terminal tasks BEFORE registering them, so a
        // failed upsert retries the whole restore and never leaves a half-restored
        // manager that could accept delegations as if restore had succeeded.
        const converged = [];
        for (const task of loaded) {
            if (isTombstoneTask(task))
                continue;
            if (isTerminalStatus(task.status))
                continue;
            task.status = 'ambiguous';
            task.updatedAt = this.now();
            task.result = RESTORED_AMBIGUOUS_REASON;
            task.uncertainty = RESTORED_AMBIGUOUS_REASON;
            // A soft attribution warning only belongs to a completed result; it must
            // never survive on a task converged to ambiguous after a restart.
            delete task.attributionWarning;
            delete task.attributionSources;
            await this.tasks.upsert(task);
            converged.push(task);
        }
        // Bug3: rebuild the "already delivered" set from persisted summaries so a
        // restart never replays old frames or re-summarizes a delivered result.
        const delivered = new Set();
        if (this.summaries && typeof this.summaries.listSummaries === 'function') {
            try {
                const records = (await this.summaries.listSummaries()) ?? [];
                for (const record of records) {
                    if (!record || typeof record.delegationId !== 'string' || record.delegationId.length === 0)
                        continue;
                    if (typeof record.deliveredAt === 'number' && Number.isFinite(record.deliveredAt))
                        delivered.add(record.delegationId);
                }
            }
            catch (err) {
                this._log('warn', 'summaries.listSummaries failed during restore; delivered receipts may be summarized again', err);
            }
        }
        for (const delegationId of delivered)
            this.summaryDelivered.add(delegationId);
        for (const task of loaded) {
            this.knownDelegations.add(task.delegationId);
            if (isTombstoneTask(task))
                continue; // dedupe only: never a runnable/summarizable task
            if (!this.taskIdByDelegation.has(task.delegationId))
                this.taskIdByDelegation.set(task.delegationId, task.taskId);
            this.tasksById.set(task.taskId, task);
            if (this.summaryDelivered.has(task.delegationId) && isTerminalStatus(task.status)) {
                // Delivered in an earlier lifetime: never notify needs-summary again and
                // clear any residual outbox frames of this delegation.
                this.summaryNotified.add(task.taskId);
                try {
                    const pending = (await this.outbox.pendingForDelegation(task.delegationId)) ?? [];
                    for (const frame of pending) {
                        try {
                            await this.outbox.removeFrame(frame.id);
                        }
                        catch (err) {
                            this._log('warn', `outbox.removeFrame failed for delivered delegation ${task.delegationId} during restore`, err);
                        }
                    }
                }
                catch (err) {
                    this._log('warn', `outbox.pendingForDelegation failed for delivered delegation ${task.delegationId} during restore`, err);
                }
            }
        }
        if (converged.length > 0) {
            this._log('warn', `converged ${converged.length} non-terminal task(s) to ambiguous after process restart`);
            this._notifySummary(converged.map((task) => task.taskId));
        }
    }
    // -------------------------------------------------------------------------
    // Public API
    // -------------------------------------------------------------------------
    /** Subscribe to a manager event ('task-updated' | 'needs-summary'). */
    on(event, handler) {
        let set = this.listeners.get(event);
        if (!set) {
            set = new Set();
            this.listeners.set(event, set);
        }
        set.add(handler);
    }
    off(event, handler) {
        const set = this.listeners.get(event);
        if (!set)
            return;
        set.delete(handler);
        if (set.size === 0)
            this.listeners.delete(event);
    }
    /**
     * Wait until every queued persistence / transport operation has settled.
     * Intended for tests and graceful shutdown; safe to call at any time.
     */
    async flush() {
        for (;;) {
            const current = this.chain;
            await current;
            if (current === this.chain)
                return;
        }
    }
    /**
     * Replay barrier release: called by the Host only AFTER the MOSS session was
     * (re-)configured successfully. While a same-session reattach is pending,
     * every outbox send (new frames and persisted pending ones) is held back;
     * releasing replays the persisted pending frames in createdAt order.
     */
    releaseReplay() {
        if (this.disposed || !this.holdReplay || this.boundaryPending)
            return;
        this.holdReplay = false;
        this._log('debug', 'MOSS session configured; releasing outbox replay');
        this._enqueue(async () => {
            await this._resendPending();
        });
    }
    /** True while a same-session reattach is waiting for configuration/releaseReplay(). */
    replayHeld() {
        return this.holdReplay === true;
    }
    /**
     * Bounded drain used by Host dispose: abort the active executor run (reason
     * `MANAGER_DISPOSED`), wait up to `timeoutMs` for it to settle and persist
     * its terminal record, then flush every queued persistence operation.
     * Returns whether the active run settled within the budget.
     */
    async drain(timeoutMs = 5000) {
        const budget = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000;
        const deadline = Date.now() + budget;
        this.draining = true;
        // M6: a final frame waiting for the review model must not delay the drain;
        // cancel its decision immediately (it falls back to the original text).
        this._cancelFinalPreVoiceDecisions();
        const active = this.active;
        if (active)
            this._discardPendingSpoken(active);
        if (active && !active.controller.signal.aborted) {
            try {
                active.controller.abort(createDisposedError());
            }
            catch (err) {
                this._log('warn', 'abort during drain failed', err);
            }
            this._armCancelGrace(active);
        }
        let idle = this.active === null;
        if (!idle) {
            idle = await new Promise((resolve) => {
                let done = false;
                const finish = (value) => {
                    if (done)
                        return;
                    done = true;
                    clearTimeout(timer);
                    const index = this.idleWaiters.indexOf(onIdle);
                    if (index >= 0)
                        this.idleWaiters.splice(index, 1);
                    resolve(value);
                };
                const onIdle = () => finish(true);
                this.idleWaiters.push(onIdle);
                const timer = setTimeout(() => finish(this.active === null), Math.max(0, deadline - Date.now()));
                timer.unref?.();
                if (this.active === null)
                    finish(true);
            });
        }
        // Low: if the executor ignored the abort for the whole budget, still
        // converge the hung run to a persisted terminal record BEFORE the Host
        // calls closePersistence(); otherwise the task stays "running" forever.
        const hung = this.active;
        if (hung && !hung.finalized) {
            this._log('warn', `drain timed out with active task ${hung.task.taskId}; converging to ambiguous before closing persistence`);
            try {
                this._convergeForDrain(hung, DRAIN_TIMEOUT_REASON);
            }
            catch (err) {
                this._log('error', 'drain fallback convergence failed', err);
                this._forceReleaseRun(hung);
            }
        }
        await this.flush();
        // Return whether the run settled within the budget (a forced terminal
        // convergence after the timeout is still reported as "not settled").
        return idle;
    }
    /**
     * Close the persistence gate: after this returns, late executor settlements
     * and progress/outbox operations never write to the task/outbox store again
     * (used by the Host right after the bounded drain, before store.dispose()).
     */
    closePersistence() {
        this.persistenceClosed = true;
    }
    /** True when writes are closed (diagnostics/tests). */
    isPersistenceClosed() {
        return this.persistenceClosed;
    }
    /**
     * Whitelist removal: cancel every active/queued task whose target is
     * `sessionId`. The active run is aborted locally with `TASK_CANCELLED`, the
     * server is asked to cancel the delegation (best effort via `cancelTask`),
     * queued tasks are settled as cancelled and the delegations are suppressed
     * (their frames are never sent or summarized again). Returns the cancelled
     * task ids.
     */
    async cancelTasksForTarget(sessionId) {
        if (this.disposed)
            return [];
        if (typeof sessionId !== 'string' || sessionId.length === 0)
            return [];
        const cancelled = [];
        const active = this.active;
        if (active && active.task.targetSessionId === sessionId) {
            const taskId = active.task.taskId;
            cancelled.push(taskId);
            this.suppressed.add(active.task.delegationId);
            active.cancelRequested = true;
            active.cancelReason = 'target_removed';
            this._discardPendingSpoken(active);
            if (!active.controller.signal.aborted) {
                try {
                    active.controller.abort(createTaskCancelledError('target_removed'));
                }
                catch (err) {
                    this._log('warn', 'aborting the active run of a removed target failed', err);
                }
                this._armCancelGrace(active);
            }
            try {
                await this.cancelTask(taskId);
            }
            catch {
                /* best effort: the local abort already settled the run */
            }
        }
        const queued = this.queue.splice(0, this.queue.length);
        for (const taskId of queued) {
            const task = this.tasksById.get(taskId);
            if (!task || task.targetSessionId !== sessionId) {
                this.queue.push(taskId);
                continue;
            }
            cancelled.push(taskId);
            this.suppressed.add(task.delegationId);
            // Ask the server to cancel while the task is still non-terminal (cancelTask
            // refuses terminal tasks), then settle locally even if the transport is down.
            try {
                await this.cancelTask(taskId);
            }
            catch {
                /* best effort */
            }
            if (!isTerminalStatus(task.status))
                this._settleCancelledWithoutRun(task, 'target_removed');
        }
        if (cancelled.length > 0)
            this._log('info', `whitelist removal cancelled ${cancelled.length} task(s) of a removed target`);
        return cancelled;
    }
    /** True when a delegation's target is still allowed by the live whitelist. */
    _isDelegationTargetAllowed(delegationId) {
        if (this.suppressed.has(delegationId))
            return false;
        const taskId = this.taskIdByDelegation.get(delegationId);
        const task = taskId !== undefined ? this.tasksById.get(taskId) : undefined;
        if (!task)
            return true;
        return this._isTargetAllowedNow(task.targetSessionId);
    }
    /** Live whitelist check (the getter is re-read on every call; throws = denied). */
    _isTargetAllowedNow(sessionId) {
        try {
            const allow = typeof this.allowedSessionIds === 'function' ? this.allowedSessionIds() : this.allowedSessionIds;
            if (allow === undefined)
                return true;
            return allow.includes(sessionId);
        }
        catch {
            return false;
        }
    }
    /**
     * User-initiated cancellation: asks the connection to send
     * `session.delegation.cancel` for the task's delegation. The local task is
     * aborted / settled when the server echoes `delegation-cancelled`.
     * Resolves true when the cancel request was handed to the connection.
     */
    async cancelTask(taskId) {
        if (this.disposed)
            return false;
        if (typeof taskId !== 'string' || taskId.length === 0)
            return false;
        let task = this.tasksById.get(taskId);
        if (!task) {
            try {
                task = (await this.tasks.get(taskId)) ?? undefined;
            }
            catch (err) {
                this._log('warn', `tasks.get failed in cancelTask(${taskId})`, err);
                return false;
            }
        }
        if (!task)
            return false;
        if (isTerminalStatus(task.status))
            return false;
        const cancel = this.connection.sendDelegationCancel;
        if (typeof cancel !== 'function') {
            this._log('warn', 'connection.sendDelegationCancel is not available');
            return false;
        }
        try {
            const dispatched = await cancel.call(this.connection, task.delegationId);
            if (!isCancelDispatchSuccess(dispatched)) {
                this._log('warn', `sendDelegationCancel was refused for ${task.delegationId}`);
                return false;
            }
            return true;
        }
        catch (err) {
            this._log('warn', `sendDelegationCancel failed for ${task.delegationId}`, err);
            return false;
        }
    }
    /**
     * Live in-memory TaskRecord for `taskId` (never a persisted clone). Used by
     * the Host task-control adapter to classify the CURRENT status of tasks
     * created in this lifetime. Returns undefined for unknown ids.
     */
    getTask(taskId) {
        if (typeof taskId !== 'string' || taskId.length === 0)
            return undefined;
        return this.tasksById.get(taskId);
    }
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
    async cancelTaskLocally(taskId, reason) {
        if (this.disposed)
            return 'not-found';
        if (typeof taskId !== 'string' || taskId.length === 0)
            return 'not-found';
        // m-4: only a task this manager instance actually owns (live in memory)
        // may be cancelled locally. Never fall back to a persisted clone: an old
        // record from a previous lifetime is not ours to settle or notify MOSS
        // about, so report `ambiguous` and let the tool ask the user to confirm.
        let task = this.tasksById.get(taskId);
        if (!task && this.active !== null && this.active.task.taskId === taskId) {
            task = this.active.task;
        }
        if (!task)
            return 'ambiguous';
        if (isTerminalStatus(task.status))
            return task.status === 'ambiguous' ? 'ambiguous' : 'terminal';
        const effectiveReason = typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : 'voice';
        // For a queued task, initiate the MOSS cancel notification while the task
        // is still non-terminal (`cancelTask` refuses terminal tasks). The send is
        // started synchronously and awaited only AFTER the local removal/settle,
        // so cancellation never waits on the transport.
        const queued = this.queue.includes(task.taskId);
        const queuedNotify = queued ? this.cancelTask(taskId) : undefined;
        const outcome = this._applyLocalCancellation(task, effectiveReason, 'voice');
        let notify = queuedNotify;
        if (outcome === 'cancelled-active') {
            // The active task is still non-terminal here: the executor settles it
            // asynchronously, so `cancelTask` accepts the best-effort notification.
            notify = this.cancelTask(taskId);
        }
        if (notify) {
            try {
                await notify;
            }
            catch (err) {
                this._log('warn', `best-effort MOSS cancel notification failed for task ${taskId}`, err);
            }
        }
        return outcome;
    }
    /**
     * Poll until the persisted task reaches a terminal status; false on timeout
     * or abort. Reads through the tasks port (the same view the foreground
     * tools use) so a `true` here is directly observable by the caller.
     */
    async waitForTerminal(taskId, timeoutMs, signal) {
        if (typeof taskId !== 'string' || taskId.length === 0)
            return false;
        const budget = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
        const clock = () => {
            try {
                return this.now();
            }
            catch {
                return Date.now();
            }
        };
        const deadline = clock() + budget;
        const terminalInMemory = () => {
            const task = this.tasksById.get(taskId);
            if (task !== undefined && isTerminalStatus(task.status))
                return true;
            const activeTask = this.active?.task;
            if (activeTask !== undefined && activeTask.taskId === taskId && isTerminalStatus(activeTask.status))
                return true;
            // Queue entries are taskIds only; their records live in tasksById above.
            return false;
        };
        if (signal?.aborted)
            return false;
        if (terminalInMemory())
            return true;
        let terminalNotified = false;
        let wake = null;
        const onTaskUpdated = (updated) => {
            if (!updated || updated.taskId !== taskId)
                return;
            if (!isTerminalStatus(updated.status))
                return;
            terminalNotified = true;
            const resolve = wake;
            wake = null;
            resolve?.();
        };
        this.on('task-updated', onTaskUpdated);
        try {
            while (true) {
                if (signal?.aborted)
                    return false;
                if (terminalInMemory() || terminalNotified)
                    return true;
                try {
                    const stored = await this.tasks.get(taskId);
                    if (stored && isTerminalStatus(stored.status))
                        return true;
                }
                catch {
                    // Transient read failure: keep waiting until the budget runs out.
                }
                if (signal?.aborted)
                    return false;
                if (terminalInMemory() || terminalNotified)
                    return true;
                const remaining = deadline - clock();
                if (remaining <= 0)
                    return false;
                await new Promise((resolve) => {
                    let settled = false;
                    let timer;
                    const finish = () => {
                        if (settled)
                            return;
                        settled = true;
                        if (timer !== undefined)
                            this.timers.clearTimeout(timer);
                        signal?.removeEventListener('abort', finish);
                        if (wake === finish)
                            wake = null;
                        resolve();
                    };
                    wake = finish;
                    timer = this.timers.setTimeout(finish, Math.min(100, Math.max(1, remaining)));
                    signal?.addEventListener('abort', finish, { once: true });
                    if (signal?.aborted || terminalInMemory() || terminalNotified)
                        finish();
                });
            }
        }
        finally {
            this.off('task-updated', onTaskUpdated);
            wake = null;
        }
    }
    /**
     * Foreground `dsh_task_update` for a task that is still waiting in the
     * queue: append `\n\n【用户补充】<message>` to its objective and persist it.
     * The executor builds the prompt from the CURRENT task.objective when the
     * task starts (same TaskRecord object handed to `executor.run`), so the
     * amendment takes effect at start. Returns `'not-queued'` for anything that
     * is not a queued task in the waiting FIFO (active, terminal, unknown).
     */
    amendQueuedTask(taskId, message) {
        if (this.disposed)
            return 'not-queued';
        if (typeof taskId !== 'string' || taskId.length === 0)
            return 'not-queued';
        if (typeof message !== 'string' || message.trim().length === 0)
            return 'not-queued';
        const task = this.tasksById.get(taskId);
        if (!task)
            return 'not-queued';
        if (task.status !== 'queued')
            return 'not-queued';
        if (this.active !== null && this.active.task === task)
            return 'not-queued';
        if (!this.queue.includes(taskId))
            return 'not-queued';
        if (this.suppressed.has(task.delegationId) ||
            this.serverTerminal.has(task.delegationId) ||
            this.summaryDelivered.has(task.delegationId)) {
            return 'not-queued';
        }
        const clean = this._scrub(message.trim());
        if (clean.length === 0)
            return 'not-queued';
        const nextObjective = `${task.objective}\n\n【用户补充】${clean}`;
        if (Array.from(nextObjective).length > QUEUED_AMEND_MAX_CODE_POINTS) {
            this._log('info', `refusing queued amendment for ${taskId}: objective would exceed ${QUEUED_AMEND_MAX_CODE_POINTS} code points`);
            throw new Error(QUEUED_AMEND_LIMIT_MESSAGE);
        }
        // `objective` is readonly in the public shape; this is the manager's own
        // mutable task record and the prompt is built from it when the task starts.
        task.objective = nextObjective;
        task.updatedAt = this.now();
        this._enqueue(async () => {
            if (this.persistenceClosed)
                return;
            try {
                await this.tasks.upsert(task);
            }
            catch (err) {
                this._log('warn', `tasks.upsert failed for amended queued task ${task.taskId}`, err);
            }
        });
        this._emit('task-updated', task);
        return 'queued-amended';
    }
    /**
     * Intermediate-status bridge for Host callers that cannot reach the
     * executor's `onStatus` callback directly (e.g. the credential reminder
     * chain mapping the global `voice_request_credential` tool or a saved
     * credential to the current task): apply `waiting_credential` /
     * `waiting_user` / `running` to the active run. Returns false when there is
     * no active, non-finalizing, non-cancelled run or the status is unsupported.
     */
    reportActiveStatus(status, detail) {
        if (this.disposed)
            return false;
        const run = this.active;
        if (!run || run.finalized || run.cancelRequested)
            return false;
        if (status !== 'running' && status !== 'waiting_user' && status !== 'waiting_credential')
            return false;
        this._onExecutorStatus(run, status, detail);
        return true;
    }
    /**
     * P2: injected-clock timestamp of the last spoken progress frame of the
     * active run when that run belongs to `taskId`. Any spoken frame counts:
     * agent `voice_report_progress`, interactive priority notices, and earlier
     * automatic receipts that were actually sent as commentary (a spoken report
     * downgraded to thinking by the minSpokenIntervalMs budget does NOT update
     * the timestamp). Returns `undefined` when the task is not the active run or
     * the run has not produced a spoken frame yet.
     */
    lastSpokenProgressAt(taskId) {
        if (this.disposed)
            return undefined;
        const run = this.active;
        if (!run || run.task.taskId !== taskId)
            return undefined;
        return run.lastSpokenProgressAt;
    }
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
    async retireDelegationAfterSummaryDelivery(delegationId) {
        if (this.disposed)
            return;
        if (typeof delegationId !== 'string' || delegationId.length === 0)
            return;
        const taskId = this.taskIdByDelegation.get(delegationId);
        const task = taskId !== undefined ? this.tasksById.get(taskId) : undefined;
        if (!task || !isTerminalStatus(task.status))
            return;
        this.summaryDelivered.add(delegationId);
        this.summaryNotified.add(task.taskId);
        this._enqueue(async () => {
            for (const [eventId, tracked] of [...this.frames]) {
                if (tracked.frame.delegationId !== delegationId)
                    continue;
                tracked.parked = true;
                this.frames.delete(eventId);
            }
            let pending = [];
            try {
                pending = (await this.outbox.pendingForDelegation(delegationId)) ?? [];
            }
            catch (err) {
                this._log('warn', `outbox.pendingForDelegation failed while retiring delivered delegation ${delegationId}`, err);
                return;
            }
            for (const frame of pending) {
                const tracked = this.frames.get(frame.eventId);
                if (tracked) {
                    tracked.parked = true;
                    this.frames.delete(frame.eventId);
                }
                try {
                    await this.outbox.removeFrame(frame.id);
                }
                catch (err) {
                    this._log('warn', `outbox.removeFrame failed while retiring delivered delegation ${delegationId}`, err);
                }
            }
            this._log('info', `delegation ${delegationId} retired after summary delivery; pending outbox frames cleared`);
        });
    }
    /**
     * Abort active signals (reason `MANAGER_DISPOSED`), settle + clear queued
     * tasks as cancelled, unsubscribe every connection listener and drop
     * manager listeners. Pending outbox frames / task records are kept locally
     * for the next call or summary. Idempotent.
     */
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        this._cancelFinalPreVoiceDecisions();
        this.holdReplay = false;
        for (const { event, handler } of this.connectionSubscriptions) {
            try {
                this.connection.off(event, handler);
            }
            catch (err) {
                this._log('warn', `connection.off(${event}) failed during dispose`, err);
            }
        }
        this.connectionSubscriptions.length = 0;
        const active = this.active;
        if (active)
            this._discardPendingSpoken(active);
        if (active && !active.controller.signal.aborted) {
            try {
                active.controller.abort(createDisposedError());
            }
            catch (err) {
                this._log('warn', 'abort during dispose failed', err);
            }
            this._armCancelGrace(active);
        }
        this.boundaryPending = false;
        const queued = this.queue.splice(0, this.queue.length);
        const now = this.now();
        for (const taskId of queued) {
            const task = this.tasksById.get(taskId);
            if (!task || isTerminalStatus(task.status))
                continue;
            task.status = 'cancelled';
            task.updatedAt = now;
            task.result = CANCELLED_FALLBACK_MESSAGE;
            this._enqueue(async () => {
                if (this.persistenceClosed)
                    return;
                try {
                    await this.tasks.upsert(task);
                }
                catch (err) {
                    this._log('warn', 'tasks.upsert failed for queued task during dispose', err);
                }
            });
            // Last task-updated before manager listeners are dropped.
            this._emit('task-updated', task);
        }
        this.listeners.clear();
    }
    // -------------------------------------------------------------------------
    // Connection event handlers (synchronous; all side effects go through the chain)
    // -------------------------------------------------------------------------
    handleAppendAcked = (payload) => {
        if (this.disposed)
            return;
        try {
            this._onAppendAcked(payload);
        }
        catch (err) {
            this._log('warn', 'append-acked handler failed', err);
        }
    };
    handleAppendRejected = (payload) => {
        if (this.disposed)
            return;
        try {
            this._onAppendRejected(payload);
        }
        catch (err) {
            this._log('warn', 'append-rejected handler failed', err);
        }
    };
    handleAppendTimeout = (payload) => {
        if (this.disposed)
            return;
        try {
            this._onAppendTimeout(payload);
        }
        catch (err) {
            this._log('warn', 'append-timeout handler failed', err);
        }
    };
    handleDelegationCreated = (payload) => {
        if (this.disposed)
            return;
        try {
            this._dispatchInbound('created', payload);
        }
        catch (err) {
            this._log('error', 'delegation-created handler failed', err);
        }
    };
    handleDelegationCancelled = (payload) => {
        if (this.disposed)
            return;
        try {
            this._dispatchInbound('cancelled', payload);
        }
        catch (err) {
            this._log('warn', 'delegation-cancelled handler failed', err);
        }
    };
    handleReconnected = (payload) => {
        if (this.disposed)
            return;
        // A real MossConnection emits 'attached' immediately before 'reconnected'
        // for the same attach; the 'attached' handler already armed the replay
        // barrier / boundary, so do not handle this reconnect twice.
        if (this.attachedEventJustSeen) {
            this.attachedEventJustSeen = false;
            return;
        }
        try {
            const sameSession = isRecord(payload) && (payload.sameSession === true || payload.same_session === true);
            if (!sameSession)
                this.boundaryPending = true;
            this._dispatchInbound('reconnected', payload);
        }
        catch (err) {
            this._log('warn', 'reconnected handler failed', err);
        }
    };
    handleAttached = (payload) => {
        if (this.disposed)
            return;
        try {
            // The paired 'reconnected' (if this is a reconnect) is emitted synchronously.
            this.attachedEventJustSeen = true;
            queueMicrotask(() => {
                this.attachedEventJustSeen = false;
            });
            const sameSession = isRecord(payload) && payload.sameSession === true;
            // A successful (re)attach always means a fresh socket. Any frame still
            // flagged inFlight was sent on the previous socket and can no longer be
            // acknowledged there, so clear the flag: once the replay barrier is
            // released, _resendPending() must replay such frames. Frames that are
            // sent by their own path AFTER this attach set inFlight again and are
            // skipped by _resendPending() (no duplicate event_id).
            for (const tracked of this.frames.values())
                tracked.inFlight = false;
            if (sameSession) {
                // Arm the replay barrier synchronously so nothing can be sent while
                // the attach is waiting for the restore + Host configure.
                this.holdReplay = true;
            }
            else {
                this.boundaryPending = true;
            }
            this._dispatchInbound('attached', payload);
        }
        catch (err) {
            this._log('warn', 'attached handler failed', err);
        }
    };
    /**
     * Every successful attach (first attach and reconnects alike):
     *  - same MOSS session restored → arm the replay barrier; NOTHING is sent
     *    until the Host confirms the session was re-configured (releaseReplay);
     *  - a different/new session → old delegations are abandoned and reported
     *    through needs-summary (never replayed into the new session).
     */
    _onAttached(payload) {
        const sameSession = isRecord(payload) && payload.sameSession === true;
        if (sameSession) {
            this.holdReplay = true;
            this._log('debug', 'attached to the same MOSS session; outbox replay waits for configuration');
            return;
        }
        this.holdReplay = false;
        this._onSessionBoundary(payload);
    }
    handleSessionChanged = (payload) => {
        if (this.disposed)
            return;
        try {
            this.boundaryPending = true;
            this._dispatchInbound('session-boundary', payload);
        }
        catch (err) {
            this._log('warn', 'session-changed handler failed', err);
        }
    };
    /**
     * M6: single inbound dispatcher. Every lifecycle event that reads or
     * mutates restored delegation/task tracking (created / cancelled / attached /
     * reconnected / session-changed) waits for the persisted-task restore first
     * and is applied in arrival order. A failed restore never fails open: new
     * delegations are refused; other events are ignored until a retry succeeds.
     */
    _dispatchInbound(kind, payload) {
        // Once the persisted state is restored and no earlier inbound event is
        // still waiting behind the restore, apply synchronously (keeps the
        // historical synchronous abort / barrier semantics of the handlers).
        if (this.restored && this.inboundBacklog === 0) {
            this._applyInbound(kind, payload);
            return;
        }
        this.inboundBacklog += 1;
        this._enqueue(async () => {
            try {
                if (this.disposed)
                    return;
                await this.restorePromise;
                if (this.disposed)
                    return;
                if (!this.restored) {
                    if (kind === 'created') {
                        // M6: retry the restore on a fresh delegation; refuse it if the
                        // store is still unreadable instead of silently failing open.
                        const ok = await this._retryRestore();
                        if (this.disposed)
                            return;
                        if (ok) {
                            this._onDelegationCreated(payload);
                        }
                        else {
                            this._onDelegationCreatedUnrestored(payload);
                        }
                    }
                    else {
                        this.boundaryPending = false;
                        this._log('warn', `ignoring inbound ${kind} event because persisted-task restore failed`);
                    }
                    return;
                }
                this._applyInbound(kind, payload);
            }
            finally {
                this.inboundBacklog -= 1;
            }
        });
    }
    _applyInbound(kind, payload) {
        switch (kind) {
            case 'created':
                this._onDelegationCreated(payload);
                break;
            case 'cancelled':
                this._onDelegationCancelled(payload);
                break;
            case 'attached':
                this._onAttached(payload);
                break;
            case 'reconnected':
                this._onReconnected(payload);
                break;
            case 'session-boundary':
                this._onSessionBoundary(payload);
                break;
        }
    }
    handleState = (payload) => {
        if (this.disposed)
            return;
        this.lastState = payload;
    };
    // -------------------------------------------------------------------------
    // delegation-created: target snapshot, queue admission, execution start
    // -------------------------------------------------------------------------
    _snapshotTarget() {
        let raw;
        try {
            raw = this.currentTargetProvider();
        }
        catch (err) {
            this._log('warn', 'currentTargetProvider threw; treating as no target', err);
            return null;
        }
        if (!isRecord(raw))
            return null;
        if (typeof raw.sessionId !== 'string' || raw.sessionId.trim().length === 0)
            return null;
        const sessionId = raw.sessionId;
        const title = typeof raw.title === 'string' ? raw.title : '';
        try {
            const allow = typeof this.allowedSessionIds === 'function' ? this.allowedSessionIds() : this.allowedSessionIds;
            if (allow !== undefined && !allow.includes(sessionId))
                return null;
            if (typeof this.isTargetAllowed === 'function' && !this.isTargetAllowed({ sessionId, title })) {
                return null;
            }
        }
        catch (err) {
            this._log('warn', 'target allowlist check threw; treating as no target', err);
            return null;
        }
        // Copy so later mutation of the provider's object cannot rewrite the snapshot.
        return { sessionId, title };
    }
    _onDelegationCreated(payload) {
        const info = extractCreated(payload);
        if (!info) {
            this._log('warn', 'ignoring delegation-created without a delegation id', payload);
            return;
        }
        const { delegationId, objective } = info;
        if (this.knownDelegations.has(delegationId)) {
            this._log('warn', `ignoring duplicate delegation-created for ${delegationId}`);
            return;
        }
        this.knownDelegations.add(delegationId);
        const target = this._snapshotTarget();
        if (!target) {
            this._failImmediately(delegationId, NO_TARGET_MESSAGE, null);
            return;
        }
        if (this.active !== null && this.queue.length >= this.maxQueue) {
            this._failImmediately(delegationId, QUEUE_FULL_MESSAGE, target);
            return;
        }
        const createdAt = this.now();
        const task = {
            taskId: `vt-${randomUUID()}`,
            delegationId,
            targetSessionId: target.sessionId,
            // A3: scrub BEFORE the record is created so the persisted task, the
            // in-memory record, every emit/summary and the prompt sent to the target
            // session never carry a saved credential value (e.g. objective or title
            // echoing a password from the user's utterance).
            targetTitle: this._scrub(target.title),
            objective: this._scrub(objective),
            status: 'queued',
            createdAt,
            updatedAt: createdAt,
            progress: [],
        };
        this.tasksById.set(task.taskId, task);
        this.taskIdByDelegation.set(delegationId, task.taskId);
        this.queue.push(task.taskId);
        this._enqueue(async () => {
            try {
                await this.tasks.upsert(task);
            }
            catch (err) {
                this._log('warn', `tasks.upsert failed for queued task ${task.taskId}`, err);
            }
        });
        this._emit('task-updated', task);
        // Dispatch-receipt fix: queue the one-time "任务已创建" receipt BEFORE
        // _pump() so it precedes any progress/final frame in the Outbox chain. The
        // label is captured synchronously right after _pump() (see below) because
        // the enqueued op may run later — after a slow Outbox upsert and even after
        // a very fast executor already settled the task.
        const receiptStatus = { value: 'queued' };
        this._scheduleTaskCreatedReceipt(task, receiptStatus);
        this._pump();
        receiptStatus.value = task.status === 'running' ? 'running' : 'queued';
        // Runnable TaskRecord exists: notify the Host once (diagnostics). Kept
        // after _pump() so `task.status` is the real initial status.
        this._emit('task-created', task);
    }
    /**
     * M6: persisted-task restore failed permanently. The delegation is refused
     * (no executor run, no fail-open dedupe): answer with a failed final and a
     * tombstone so a redelivery after restart can never duplicate it.
     */
    _onDelegationCreatedUnrestored(payload) {
        const info = extractCreated(payload);
        if (!info) {
            this._log('warn', 'ignoring delegation-created without a delegation id', payload);
            return;
        }
        const { delegationId } = info;
        if (this.knownDelegations.has(delegationId)) {
            this._log('warn', `ignoring duplicate delegation-created for ${delegationId}`);
            return;
        }
        this.knownDelegations.add(delegationId);
        this._log('error', `refusing delegation ${delegationId}: persisted task restore failed`);
        this._failImmediately(delegationId, RESTORE_FAILED_MESSAGE, null);
    }
    /**
     * Immediate failed final (no target / queue full / restore failed): never
     * executed and no runnable TaskRecord. A tombstone record is persisted so a
     * process restart can rebuild dedupe and never duplicate the failed final.
     */
    _failImmediately(delegationId, content, target) {
        this._persistTombstone(delegationId, content, target);
        this._emitFinalFrame(delegationId, content, 'failed');
    }
    _persistTombstone(delegationId, content, target) {
        if (this.disposed || this.persistenceClosed)
            return;
        const now = this.now();
        const tombstone = {
            taskId: `${TOMBSTONE_TASK_PREFIX}${randomUUID()}`,
            delegationId,
            targetSessionId: target?.sessionId ?? '',
            targetTitle: this._scrub(target?.title ?? ''),
            objective: '',
            status: 'failed',
            createdAt: now,
            updatedAt: now,
            result: content,
            progress: [],
            tombstone: true,
        };
        this._enqueue(async () => {
            if (this.persistenceClosed)
                return;
            try {
                await this.tasks.upsert(tombstone);
            }
            catch (err) {
                this._log('warn', `tasks.upsert failed for immediate-failure tombstone of ${delegationId}`, err);
            }
        });
    }
    _pump() {
        if (this.disposed || this.active !== null)
            return;
        while (this.queue.length > 0) {
            const taskId = this.queue.shift();
            const task = this.tasksById.get(taskId);
            if (!task)
                continue;
            if (task.status !== 'queued')
                continue;
            const run = {
                task,
                controller: new AbortController(),
                progressTexts: new Set(),
                spokenNoticeKeys: new Set(),
                finalized: false,
                cancelRequested: false,
                preVoiceTail: Promise.resolve(),
                preVoiceEpoch: 0,
            };
            this.active = run;
            task.status = 'running';
            task.updatedAt = this.now();
            this._enqueue(async () => {
                try {
                    await this.tasks.upsert(task);
                }
                catch (err) {
                    this._log('warn', `tasks.upsert failed for running task ${task.taskId}`, err);
                }
            });
            this._emit('task-updated', task);
            // L2: a priority spoken notice carrying a noticeKey returns a Promise
            // that resolves with the REAL persistence outcome (outbox.append
            // succeeded -> true, failed/parked -> false). The public ReportProgress
            // type stays boolean for the executor's fire-and-forget call sites; the
            // Host's wrapped reporter detects the thenable at runtime.
            const reportProgress = (text, opts) => this._reportProgress(run, text, opts);
            const onStatus = (status, detail) => {
                this._onExecutorStatus(run, status, detail);
            };
            if (this.executionTimeoutMs > 0) {
                run.executionTimer = this._setUnrefTimer(() => {
                    this._onExecutionTimeout(run);
                }, this.executionTimeoutMs);
            }
            this._launchExecutor(run, reportProgress, onStatus);
            return; // maxConcurrency = 1
        }
    }
    _setUnrefTimer(fn, ms) {
        const handle = this.timers.setTimeout(() => {
            try {
                fn();
            }
            catch (err) {
                this._log('error', 'delegation manager timer callback failed', err);
            }
        }, ms);
        return handle;
    }
    /** Bug2: clear a buffered spoken progress timer and drop the unsent text. */
    _discardPendingSpoken(run) {
        const pending = run.pendingSpoken;
        if (!pending)
            return;
        run.pendingSpoken = undefined;
        try {
            this.timers.clearTimeout(pending.timer);
        }
        catch {
            /* ignore */
        }
    }
    _clearRunTimers(run) {
        if (run.executionTimer !== undefined) {
            this.timers.clearTimeout(run.executionTimer);
            run.executionTimer = undefined;
        }
        if (run.cancelGraceTimer !== undefined) {
            this.timers.clearTimeout(run.cancelGraceTimer);
            run.cancelGraceTimer = undefined;
        }
        // Bug2: the final result (or a forced termination) drops any buffered spoken progress.
        this._discardPendingSpoken(run);
    }
    /** M6: abort every in-flight final-frame pre-voice decision (falls back to pass). */
    _cancelFinalPreVoiceDecisions() {
        for (const controller of [...this.finalDecideControllers]) {
            try {
                controller.abort();
            }
            catch {
                /* ignore */
            }
        }
        this.finalDecideControllers.clear();
    }
    /** Arm the cancel-grace timer (only once per run; requires an already-aborted signal). */
    _armCancelGrace(run) {
        if (this.cancelGraceMs <= 0)
            return;
        if (run.finalized || run.cancelGraceTimer !== undefined)
            return;
        run.cancelGraceTimer = this._setUnrefTimer(() => {
            run.cancelGraceTimer = undefined;
            this._onCancelGraceExpired(run);
        }, this.cancelGraceMs);
    }
    /**
     * M7: execution timeout. The executor ignored its own limits: abort its
     * signal, converge the task as ambiguous and release the single execution
     * slot so the queue keeps moving. A late settle is ignored (run.finalized).
     */
    _onExecutionTimeout(run) {
        run.executionTimer = undefined;
        if (this.disposed || run.finalized || this.active !== run)
            return;
        this._log('warn', `task ${run.task.taskId} exceeded the execution timeout (${this.executionTimeoutMs}ms); converging as ambiguous`);
        if (!run.controller.signal.aborted) {
            try {
                run.controller.abort(createTaskCancelledError('execution_timeout'));
            }
            catch (err) {
                this._log('warn', 'aborting a timed-out run failed', err);
            }
        }
        try {
            this._finishRun(run, {
                ok: true,
                outcome: { status: 'ambiguous', result: EXECUTION_TIMEOUT_REASON, uncertainty: EXECUTION_TIMEOUT_REASON },
            });
        }
        catch (err) {
            this._log('error', 'converging a timed-out run failed', err);
            this._forceReleaseRun(run);
        }
    }
    /**
     * M7: a cancelled / disposed run ignored its abort past the grace period.
     * Converge it as ambiguous so it can never occupy the single slot forever.
     */
    _onCancelGraceExpired(run) {
        if (run.finalized || this.active !== run)
            return;
        this._log('warn', `task ${run.task.taskId} did not settle within the cancel grace (${this.cancelGraceMs}ms); converging as ambiguous`);
        try {
            this._finishRun(run, {
                ok: true,
                outcome: { status: 'ambiguous', result: CANCEL_GRACE_REASON, uncertainty: CANCEL_GRACE_REASON },
            });
        }
        catch (err) {
            this._log('error', 'converging a run after the cancel grace failed', err);
            this._forceReleaseRun(run);
        }
    }
    /** Defensive: always release the active slot and keep the queue moving. */
    _forceReleaseRun(run) {
        try {
            this._clearRunTimers(run);
        }
        catch {
            /* ignore */
        }
        run.finalized = true;
        try {
            if (this.active === run) {
                this.active = null;
                this._notifyIdle();
            }
        }
        catch (err) {
            this._log('warn', 'releasing the active run slot failed', err);
        }
        try {
            if (!this.disposed)
                this._pump();
        }
        catch (err) {
            this._log('error', 'pumping the delegation queue after a finish failure failed', err);
        }
    }
    /**
     * Low: drain() timed out. Persist a terminal ambiguous record (and clear the
     * active slot) without emitting a final frame or starting the next task.
     */
    _convergeForDrain(run, reason) {
        if (run.finalized)
            return;
        run.finalized = true;
        this._clearRunTimers(run);
        const task = run.task;
        let now;
        try {
            now = this.now();
        }
        catch {
            now = Date.now();
        }
        task.status = 'ambiguous';
        task.updatedAt = now;
        task.result = reason;
        task.uncertainty = reason;
        this._enqueue(async () => {
            try {
                if (!this.persistenceClosed) {
                    try {
                        await this.tasks.upsert(task);
                    }
                    catch (err) {
                        this._log('warn', `tasks.upsert failed for drain-converged task ${task.taskId}`, err);
                    }
                }
                if (!this.disposed) {
                    try {
                        this._emit('task-updated', task);
                    }
                    catch (err) {
                        this._log('warn', 'task-updated listener failed for drain-converged task', err);
                    }
                }
            }
            finally {
                if (this.active === run) {
                    this.active = null;
                    this._notifyIdle();
                }
            }
        });
    }
    _launchExecutor(run, reportProgress, onStatus) {
        let pending;
        try {
            pending = this.executor.run(run.task, { signal: run.controller.signal, reportProgress, onStatus });
        }
        catch (err) {
            pending = Promise.reject(err);
        }
        Promise.resolve(pending)
            .then((outcome) => ({ ok: true, outcome }), (error) => ({ ok: false, error }))
            .then((settle) => {
            try {
                this._finishRun(run, settle);
            }
            catch (err) {
                this._log('error', 'delegation finish handler failed', err);
                this._forceReleaseRun(run);
            }
        })
            .catch((err) => {
            this._log('error', 'delegation finish handler failed', err);
            this._forceReleaseRun(run);
        });
    }
    // -------------------------------------------------------------------------
    // Progress reporting
    // -------------------------------------------------------------------------
    /** Synchronous enable probe for the pre-voice filter; missing/throwing means off. */
    _preVoiceFilterEnabled(filter) {
        if (filter === undefined || typeof filter.enabled !== 'function')
            return false;
        try {
            return filter.enabled() === true;
        }
        catch {
            return false;
        }
    }
    _reportProgress(run, text, options) {
        if (this.disposed)
            return false;
        if (run.finalized || run.cancelRequested || this.active !== run)
            return false;
        const task = run.task;
        if (this.suppressed.has(task.delegationId))
            return false;
        if (isTerminalStatus(task.status))
            return false;
        if (this.serverTerminal.has(task.delegationId))
            return false;
        if (this.summaryDelivered.has(task.delegationId))
            return false;
        if (typeof text !== 'string')
            return false;
        const scrubbed = this._scrub(text);
        if (scrubbed.length === 0)
            return false; // empty content would be invalid_content
        const filter = this.preVoiceFilter;
        const filterActive = this._preVoiceFilterEnabled(filter);
        // M1: with the filter active, a priority frame supersedes any buffered
        // spoken progress and bumps the run's preemption epoch synchronously,
        // before any await. In-flight non-priority decisions that started earlier
        // see the changed epoch and drop their result instead of racing the
        // priority notice into the Outbox. With the filter off there are no
        // in-flight decisions and the original synchronous path is untouched.
        const priority = options?.priority === true;
        const entryEpoch = run.preVoiceEpoch;
        if (priority && filterActive) {
            this._discardPendingSpoken(run);
            run.preVoiceEpoch += 1;
        }
        // Hard bypass: approval / question notices, frames without a delegationId
        // and any host whose filter is disabled (mode off / no enable probe) never
        // reach the pre-voice port and keep the synchronous boolean path. Callers
        // that need the synchronous boolean contract (Timeline receipts) opt out
        // explicitly, because the filtered path resolves asynchronously.
        const bypassFilter = filter === undefined
            || !filterActive
            || typeof task.delegationId !== 'string'
            || task.delegationId.length === 0
            || options?.noticeKind === 'approval'
            || options?.noticeKind === 'question'
            || options?.bypassPreVoice === true;
        if (bypassFilter) {
            return this._acceptProgress(run, scrubbed, options);
        }
        const kind = options?.noticeKind === 'waiting_user' ? 'waiting' : 'progress';
        const preFrame = {
            kind,
            status: task.status,
            delegationId: task.delegationId,
            content: scrubbed,
            ...(typeof task.targetTitle === 'string' && task.targetTitle.length > 0 ? { targetTitle: task.targetTitle } : {}),
            ...(typeof task.targetSessionId === 'string' && task.targetSessionId.length > 0
                ? { targetSessionId: task.targetSessionId }
                : {}),
        };
        // M1: serialize decide + accept per run. Each new filtered frame waits for
        // the previous frame's whole decision/accept, so a slow decide can never
        // land after a faster one. The caller still receives its own frame's
        // promise (the tail itself never rejects).
        const accepted = run.preVoiceTail.then(async () => {
            if (this.disposed)
                return false;
            if (run.finalized || run.cancelRequested || this.active !== run)
                return false;
            if (!priority && run.preVoiceEpoch !== entryEpoch) {
                this._log('debug', `prevoice ${kind} frame preempted by a priority notice`, {
                    delegationId: task.delegationId,
                    kind,
                });
                return false;
            }
            let decision = { action: 'pass' };
            try {
                decision = await this._decidePreVoice(preFrame);
            }
            catch {
                decision = { action: 'pass' };
            }
            if (this.disposed)
                return false;
            if (!priority && run.preVoiceEpoch !== entryEpoch) {
                this._log('debug', `prevoice ${kind} frame preempted by a priority notice`, {
                    delegationId: task.delegationId,
                    kind,
                });
                return false;
            }
            if (decision.action === 'drop') {
                this._log('debug', `prevoice dropped ${kind} frame`, {
                    delegationId: task.delegationId,
                    kind,
                    reasonCode: decision.reasonCode,
                });
                return false;
            }
            const chosen = decision.action === 'rewrite' && typeof decision.content === 'string'
                ? this._scrub(decision.content)
                : scrubbed;
            return this._acceptProgress(run, chosen, options, { filter, frame: preFrame });
        });
        run.preVoiceTail = accepted.then(() => undefined, () => undefined);
        return accepted;
    }
    /**
     * Shared tail of a progress/waiting report: clamp, spoken budget, hold
     * buffer, dedupe and frame persistence. `content` is already scrubbed (and,
     * for a pre-voice rewrite, replaced by the validated summary text). When
     * `record` is present the accepted text is reported to the pre-voice
     * history once it is really sent.
     */
    _acceptProgress(run, content, options, record) {
        if (this.disposed)
            return false;
        if (run.finalized || run.cancelRequested || this.active !== run)
            return false;
        const task = run.task;
        if (this.suppressed.has(task.delegationId))
            return false;
        if (isTerminalStatus(task.status))
            return false;
        if (this.serverTerminal.has(task.delegationId))
            return false;
        if (this.summaryDelivered.has(task.delegationId))
            return false;
        if (typeof content !== 'string')
            return false;
        const clamped = clampAppend(content);
        if (clamped.length === 0)
            return false; // empty content would be invalid_content
        const now = this.now();
        // P1: spoken-progress budget. `voice_report_progress` is model-paced and can
        // fire far faster than a listener can follow; inside the window a spoken
        // report is downgraded to a silent thinking append (still persisted,
        // recorded in task.progress and delivered to MOSS). Interactive notices
        // (priority:true) and final results (never routed through here) are exempt.
        const wantsSpoken = options?.spoken === true;
        const priority = options?.priority === true;
        // H1: structured interactive notice = a priority spoken notice that carries
        // its own requestId-level identity. Such a notice is deduped by its key
        // ONLY, never by its rendered text: two different approval requests of the
        // same run can render identical text (same tool, same/absent reason) and
        // must each be spoken. Text dedupe below stays in force for ordinary
        // progress (spoken or silent) and for keyless priority notices.
        const noticeKey = priority && wantsSpoken && typeof options?.noticeKey === 'string' && options.noticeKey.length > 0
            ? options.noticeKey
            : undefined;
        if (noticeKey === undefined && run.progressTexts.has(clamped))
            return false; // same task, same text: dedupe
        let spoken = wantsSpoken;
        if (wantsSpoken &&
            !priority &&
            this.minSpokenIntervalMs > 0 &&
            run.lastSpokenProgressAt !== undefined &&
            now - run.lastSpokenProgressAt < this.minSpokenIntervalMs) {
            spoken = false;
        }
        // Structured interactive-notice dedupe (requestId level): a priority
        // notice that is about to be emitted immediately as spoken commentary is
        // recorded by its noticeKey. A repeated announcement of the same request
        // (even with different wording) is dropped before it can touch the budget
        // timestamp, the outbox or task.progress. Plain spoken reports that may be
        // downgraded or held never consume a noticeKey.
        if (noticeKey !== undefined && run.spokenNoticeKeys.has(noticeKey))
            return false;
        // Only an accepted report claims its text: a noticeKey duplicate that was
        // dropped above must not block a later genuinely new report with that text.
        run.progressTexts.add(clamped);
        if (spoken)
            run.lastSpokenProgressAt = now;
        // Bug2: hold non-priority spoken progress for a short window. The progress
        // entry is recorded immediately, but the commentary frame is appended only
        // if the run is still active when the window elapses. A newer spoken
        // report replaces the pending one; the final result (or a priority
        // notice / dispose / cancel / timeout) drops it, so "progress says the
        // result, then final says it again" can no longer happen for the common
        // progress-then-finish sequence.
        if (spoken && !priority && this.spokenProgressHoldMs > 0) {
            this._holdSpokenProgress(run, clamped, now, record);
            return true;
        }
        // A priority interactive notice is never buffered: it is spoken
        // immediately and supersedes any buffered progress that has not been sent.
        if (priority)
            this._discardPendingSpoken(run);
        const frame = {
            id: `ob_${randomUUID()}`,
            eventId: `evt_${randomUUID()}`,
            delegationId: task.delegationId,
            kind: spoken ? 'commentary' : 'thinking',
            content: clamped,
            status: 'in_progress',
            createdAt: now,
            tries: 1,
        };
        const tracked = this._track(frame);
        // m1: the pre-voice history entry is attached to the frame and only
        // recorded once outbox.append succeeded (_persistAndSendNow).
        if (record !== undefined)
            tracked.preVoiceRecord = record;
        // L1: claim the structured notice key synchronously (so a same-tick repeat
        // is rejected) but only consume it for good once the frame is persisted
        // (_persistAndSend / _persistAndSendNow marks noticeKeyCommitted; an
        // append failure releases the claim).
        if (noticeKey !== undefined) {
            run.spokenNoticeKeys.add(noticeKey);
            tracked.noticeKey = noticeKey;
            tracked.noticeRun = run;
        }
        task.progress.push({ at: now, text: clamped, source: 'backend-tool' });
        task.updatedAt = now;
        const operation = this._enqueue(async () => {
            if (this.persistenceClosed)
                return;
            try {
                await this.tasks.upsert(task);
            }
            catch (err) {
                this._log('warn', `tasks.upsert failed for progress of ${task.taskId}`, err);
            }
            await this._persistAndSend(tracked);
        });
        this._emit('task-updated', task);
        if (noticeKey !== undefined) {
            // L2: the notice must not be reported as "announced" merely because it
            // was handed to the serialised persistence queue. Resolve with the real
            // outcome: true only after outbox.append succeeded for this exact frame
            // (noticeKeyCommitted is set right after the successful append), false
            // when the append failed, the frame was parked or dropped before
            // persistence, or the manager disposed/closed persistence first. On
            // false the InteractionBridge keeps the record NOT announced, so the
            // generic waiting_user hint (or the Host's replay) still speaks.
            return operation.then(() => tracked.noticeKeyCommitted === true);
        }
        return true;
    }
    /**
     * Bug2: record a spoken progress line now and schedule the commentary frame
     * after the hold window. A newer spoken report replaces the buffered text
     * (its timer is cleared); the previous text stays in `task.progress` only.
     */
    _holdSpokenProgress(run, text, now, record) {
        const task = run.task;
        this._discardPendingSpoken(run);
        task.progress.push({ at: now, text, source: 'backend-tool' });
        task.updatedAt = now;
        const pending = {
            text,
            timer: undefined,
            ...(record !== undefined ? { record } : {}),
        };
        run.pendingSpoken = pending;
        pending.timer = this._setUnrefTimer(() => {
            if (run.pendingSpoken !== pending)
                return;
            run.pendingSpoken = undefined;
            this._flushHeldSpokenProgress(run, pending.text, pending.record);
        }, this.spokenProgressHoldMs);
        this._enqueue(async () => {
            if (this.persistenceClosed)
                return;
            try {
                await this.tasks.upsert(task);
            }
            catch (err) {
                this._log('warn', `tasks.upsert failed for held progress of ${task.taskId}`, err);
            }
        });
        this._emit('task-updated', task);
    }
    /**
     * Bug2: hold window elapsed. Only an active, non-finalized, non-cancelled run
     * that is still allowed to speak emits the commentary in_progress frame;
     * everything else (final already queued, cancelled, disposed, server
     * terminal, target removed, summary delivered) drops it silently.
     */
    _flushHeldSpokenProgress(run, text, record) {
        if (this.disposed || run.finalized || run.cancelRequested || this.active !== run)
            return;
        const task = run.task;
        if (this.suppressed.has(task.delegationId))
            return;
        if (isTerminalStatus(task.status))
            return;
        if (this.serverTerminal.has(task.delegationId) || this.summaryDelivered.has(task.delegationId))
            return;
        const frame = {
            id: `ob_${randomUUID()}`,
            eventId: `evt_${randomUUID()}`,
            delegationId: task.delegationId,
            kind: 'commentary',
            content: text,
            status: 'in_progress',
            createdAt: this.now(),
            tries: 1,
        };
        const tracked = this._track(frame);
        if (record !== undefined)
            tracked.preVoiceRecord = record;
        this._enqueue(async () => {
            if (this.persistenceClosed)
                return;
            await this._persistAndSend(tracked);
        });
    }
    // -------------------------------------------------------------------------
    // Executor-reported intermediate status (waiting_user / running)
    // -------------------------------------------------------------------------
    /**
     * `onStatus` from the executor: persist an intermediate, non-terminal
     * status (waiting_user / waiting_credential / running). It never touches
     * the queue or the transport; terminal transitions remain owned by the
     * executor's returned outcome. `queued`, terminal statuses and calls after
     * settlement/cancellation/dispose are ignored.
     */
    _onExecutorStatus(run, status, detail) {
        if (this.disposed)
            return;
        if (run.finalized || run.cancelRequested || this.active !== run)
            return;
        if (status !== 'running' && status !== 'waiting_user' && status !== 'waiting_credential')
            return;
        const task = run.task;
        if (isTerminalStatus(task.status) || task.status === status) {
            if (task.status === status && typeof detail === 'string' && detail.length > 0) {
                this._log('debug', `task ${task.taskId} status ${status}: ${detail}`);
            }
            return;
        }
        const previous = task.status;
        task.status = status;
        task.updatedAt = this.now();
        this._log('debug', `task ${task.taskId} status ${previous} -> ${status}${typeof detail === 'string' && detail ? ` (${detail})` : ''}`);
        this._enqueue(async () => {
            if (this.persistenceClosed)
                return;
            try {
                await this.tasks.upsert(task);
            }
            catch (err) {
                this._log('warn', `tasks.upsert failed for status ${status} of ${task.taskId}`, err);
            }
        });
        this._emit('task-updated', task);
    }
    // -------------------------------------------------------------------------
    // Executor settlement -> terminal record + final frame
    // -------------------------------------------------------------------------
    _finishRun(run, settle) {
        if (run.finalized)
            return;
        run.finalized = true;
        this._clearRunTimers(run);
        const task = run.task;
        let released = false;
        const releaseSlot = () => {
            if (released)
                return;
            released = true;
            try {
                if (this.active === run) {
                    this.active = null;
                    this._notifyIdle();
                }
            }
            catch (err) {
                this._log('warn', 'releasing the active run slot failed', err);
            }
            try {
                this._pump();
            }
            catch (err) {
                this._log('error', 'pumping the delegation queue failed', err);
            }
        };
        try {
            const signal = run.controller.signal;
            let status;
            let result;
            let uncertainty;
            let attributionWarning;
            let attributionSources;
            if (!settle.ok) {
                if (signal.aborted) {
                    // Cancelled by MOSS (TASK_CANCELLED) or by dispose(): the executor
                    // rejected because its signal was aborted.
                    status = 'cancelled';
                }
                else {
                    status = 'failed';
                    uncertainty = errorMessage(settle.error);
                }
            }
            else {
                const outcome = settle.outcome;
                if (isRecord(outcome) && EXECUTOR_STATUSES.has(outcome.status)) {
                    const valid = outcome;
                    status = valid.status;
                    if (typeof valid.result === 'string')
                        result = valid.result;
                    if (typeof valid.uncertainty === 'string')
                        uncertainty = valid.uncertainty;
                    if (typeof valid.attributionWarning === 'string')
                        attributionWarning = valid.attributionWarning;
                    if (Array.isArray(valid.attributionSources)) {
                        attributionSources = valid.attributionSources
                            .filter((source) => typeof source === 'string' && source.length > 0)
                            .slice(0, 64);
                    }
                }
                else if (signal.aborted) {
                    status = 'cancelled';
                }
                else {
                    status = 'failed';
                    uncertainty = '执行器返回了无效结果';
                }
            }
            // Defense in depth: scrub the outcome text before it is recorded on the
            // task (result / uncertainty) or reaches the final Outbox frame.
            if (result !== undefined)
                result = this._scrub(result);
            if (uncertainty !== undefined)
                uncertainty = this._scrub(uncertainty);
            if (attributionWarning !== undefined)
                attributionWarning = this._scrub(attributionWarning);
            if (attributionSources !== undefined)
                attributionSources = attributionSources.map((source) => this._scrub(source));
            // Soft attribution warning: only a normally completed outcome may carry
            // one. A warning on a failed/cancelled/ambiguous outcome is ignored.
            const warning = status === 'completed' && typeof attributionWarning === 'string' && attributionWarning.trim().length > 0
                ? attributionWarning.trim()
                : undefined;
            const now = this.now();
            task.status = status;
            task.updatedAt = now;
            if (result !== undefined)
                task.result = result;
            if (uncertainty !== undefined)
                task.uncertainty = uncertainty;
            if (warning !== undefined) {
                task.attributionWarning = warning;
                if (attributionSources !== undefined && attributionSources.length > 0)
                    task.attributionSources = attributionSources;
            }
            if (status === 'cancelled' && task.result === undefined)
                task.result = CANCELLED_FALLBACK_MESSAGE;
            const finalContent = buildFinalContent(status, result, uncertainty, warning);
            const frameStatus = status === 'completed' ? 'completed' : 'failed';
            this._enqueue(async () => {
                try {
                    // During dispose the terminal record is still persisted (the Host
                    // waits for it in drain()); after closePersistence() no further write happens.
                    if (!this.persistenceClosed) {
                        try {
                            await this.tasks.upsert(task);
                        }
                        catch (err) {
                            this._log('warn', `tasks.upsert failed for terminal task ${task.taskId}`, err);
                        }
                    }
                    if (!this.disposed) {
                        try {
                            this._emit('task-updated', task);
                            this._emitFinalFrame(task.delegationId, finalContent, frameStatus);
                            // P0-3: the final frame is never produced for an abandoned session
                            // or a delegation the server already declared terminal (including
                            // unknown_delegation_id). Once the local task is terminal its
                            // result must still reach the summary path exactly once here —
                            // never earlier while the task is still running.
                            if (this.abandoned.has(task.delegationId) || this.serverTerminal.has(task.delegationId)) {
                                this._notifySummaryForDelegation(task.delegationId);
                            }
                        }
                        catch (err) {
                            this._log('error', `finalising task ${task.taskId} failed`, err);
                        }
                    }
                }
                finally {
                    releaseSlot();
                }
            });
        }
        catch (err) {
            // Low: a throw anywhere in the finish path must never leave `active`
            // set (the single execution slot would be wedged forever).
            this._log('error', `finishing task ${task.taskId} failed; releasing execution slot`, err);
            try {
                if (!isTerminalStatus(task.status)) {
                    task.status = 'failed';
                    task.updatedAt = Date.now();
                    task.uncertainty = '任务收尾处理异常';
                    delete task.attributionWarning;
                    delete task.attributionSources;
                    this._enqueue(async () => {
                        try {
                            if (!this.persistenceClosed) {
                                try {
                                    await this.tasks.upsert(task);
                                }
                                catch (upsertErr) {
                                    this._log('warn', `tasks.upsert failed for terminal fallback of ${task.taskId}`, upsertErr);
                                }
                            }
                            if (!this.disposed) {
                                try {
                                    this._emit('task-updated', task);
                                }
                                catch {
                                    /* listener errors are already contained by _emit */
                                }
                            }
                        }
                        finally {
                            releaseSlot();
                        }
                    });
                }
                else {
                    releaseSlot();
                }
            }
            catch {
                releaseSlot();
            }
        }
    }
    _notifyIdle() {
        for (const waiter of this.idleWaiters.splice(0)) {
            try {
                waiter();
            }
            catch {
                /* ignore */
            }
        }
    }
    /** Apply the injected Host scrubber (never throws; falls back to the raw text). */
    _scrub(text) {
        if (typeof text !== 'string')
            return '';
        if (!this.scrubText)
            return text;
        try {
            const cleaned = this.scrubText(text);
            return typeof cleaned === 'string' ? cleaned : text;
        }
        catch {
            return text;
        }
    }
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
    _scheduleTaskCreatedReceipt(task, initialStatus) {
        if (!this.taskCreatedReceipt)
            return;
        if (this.taskCreatedReceiptScheduled.has(task.taskId))
            return;
        this.taskCreatedReceiptScheduled.add(task.taskId);
        this._enqueue(async () => {
            if (this.disposed || this.persistenceClosed)
                return;
            // Initial status captured synchronously right after _pump(): never
            // re-derived from task.status here (it may already be terminal).
            const content = clampAppend(this._scrub(buildTaskCreatedReceipt(task.targetTitle, initialStatus.value)));
            if (content.length === 0)
                return;
            const frame = {
                id: `ob_${randomUUID()}`,
                eventId: `evt_${randomUUID()}`,
                delegationId: task.delegationId,
                kind: 'commentary',
                content,
                status: 'in_progress',
                createdAt: this.now(),
                tries: 1,
            };
            const tracked = this._track(frame);
            await this._persistAndSend(tracked);
        });
    }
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
    _emitFinalFrame(delegationId, content, status) {
        if (this.disposed)
            return;
        if (this.suppressed.has(delegationId)) {
            this._log('info', `delegation ${delegationId} belongs to a removed target; final frame not produced`);
            return;
        }
        if (this.serverTerminal.has(delegationId)) {
            this._log('info', `delegation ${delegationId} is terminal on the server; final frame not produced`);
            return;
        }
        if (this.finalEmitted.has(delegationId)) {
            this._log('warn', `final frame already emitted for delegation ${delegationId}`);
            return;
        }
        if (this.finalPending.has(delegationId)) {
            this._log('warn', `final frame already pending persistence for delegation ${delegationId}`);
            return;
        }
        if (typeof content !== 'string')
            return;
        const filter = this.preVoiceFilter;
        if (filter === undefined || !this._preVoiceFilterEnabled(filter) || this.draining) {
            // Legacy path: no filter port configured or filter disabled (mode off);
            // build + enqueue synchronously.
            const tracked = this._buildFinalTracked(delegationId, content, status);
            if (tracked === undefined)
                return;
            this._enqueue(async () => {
                await this._persistAndSend(tracked);
            });
            return;
        }
        const scrubbed = this._scrub(content);
        const task = this._taskForDelegation(delegationId);
        const preFrame = {
            kind: 'final',
            status,
            delegationId,
            content: scrubbed,
            ...(task !== undefined && typeof task.targetTitle === 'string' && task.targetTitle.length > 0
                ? { targetTitle: task.targetTitle }
                : {}),
            ...(task !== undefined && typeof task.targetSessionId === 'string' && task.targetSessionId.length > 0
                ? { targetSessionId: task.targetSessionId }
                : {}),
        };
        // Reserve the single final slot synchronously while the decision is
        // pending so two terminal paths can never race two finals.
        this.finalPending.add(delegationId);
        // M6: the final's decide starts OUTSIDE the serialised persistence chain
        // so waiting on the review model never blocks other frames' persistence.
        // drain()/dispose() abort this controller: the decision immediately falls
        // back to pass (drain persists the original; dispose keeps its no-write
        // semantics).
        const controller = new AbortController();
        this.finalDecideControllers.add(controller);
        const finish = (decision) => {
            this._enqueue(async () => {
                let handedToPersist = false;
                try {
                    if (this.disposed
                        || this.persistenceClosed
                        || this.suppressed.has(delegationId)
                        || this.serverTerminal.has(delegationId)
                        || this.finalEmitted.has(delegationId)) {
                        return;
                    }
                    let text = scrubbed;
                    if (decision.action === 'drop') {
                        // m2: the delegation layer never drops a final frame. A drop
                        // decision from the port is treated as pass (send the original).
                        // Metadata only: never log the receipt body.
                        this._log('debug', 'prevoice filter returned drop for a final frame; sending original', {
                            delegationId,
                            kind: 'final',
                            reasonCode: decision.reasonCode,
                            fallback: false,
                        });
                    }
                    else if (decision.action === 'rewrite') {
                        // Summaries are lossy: the code always appends the pointer sentence
                        // to the target session. The tail still goes through the existing
                        // 2000-code-point protection below.
                        text = `${this._scrub(decision.content)}${buildSummaryPointerHint(task?.targetTitle, task?.targetSessionId)}`;
                    }
                    const tracked = this._buildFinalTracked(delegationId, text, status, { filter, frame: preFrame });
                    if (tracked === undefined)
                        return;
                    handedToPersist = true;
                    await this._persistAndSend(tracked);
                }
                finally {
                    if (!handedToPersist && this.finalPending.has(delegationId)) {
                        this.finalPending.delete(delegationId);
                    }
                }
            });
        };
        // Never throws / never rejects: pass on missing port, throw, timeout or abort.
        void this._decidePreVoice(preFrame, controller.signal).then((decision) => {
            this.finalDecideControllers.delete(controller);
            finish(decision);
        }, () => {
            this.finalDecideControllers.delete(controller);
            finish({ action: 'pass' });
        });
    }
    /**
     * Build the single final Outbox frame from already-scrubbed text (applies
     * the 2000-code-point truncation + pointer hint), remember the text that is
     * actually sent in the pre-voice history and reserve the final slot.
     * Returns undefined when nothing appendable remains.
     */
    _buildFinalTracked(delegationId, content, status, record) {
        const scrubbed = this._scrub(content);
        const originalChars = Array.from(scrubbed).length;
        let clamped;
        if (originalChars <= APPEND_MAX_CHARS) {
            clamped = scrubbed;
        }
        else {
            // Long final receipt: keep as much body prefix as fits and append the
            // pointer hint whose own code points are subtracted from the budget.
            const task = this._taskForDelegation(delegationId);
            const hint = buildFinalTruncationHint(task?.targetTitle, task?.targetSessionId);
            const bodyBudget = Math.max(0, APPEND_MAX_CHARS - Array.from(hint).length);
            clamped = Array.from(scrubbed).slice(0, bodyBudget).join('') + hint;
            // Metadata only: task id and code-point counts; never the receipt body.
            this._log('warn', 'final receipt truncated', {
                taskId: task?.taskId ?? delegationId,
                originalChars,
                finalChars: Array.from(clamped).length,
            });
        }
        if (clamped.length === 0) {
            this._log('warn', `refusing to append empty final for delegation ${delegationId}`);
            return undefined;
        }
        // M7: finalEmitted is set ONLY after outbox.append succeeded (see
        // _persistAndSendNow). finalPending reserves the single final slot while
        // persistence is in flight so two terminal paths cannot race two finals.
        const frame = {
            id: `ob_${randomUUID()}`,
            eventId: `evt_${randomUUID()}`,
            delegationId,
            kind: 'commentary',
            content: clamped,
            status,
            createdAt: this.now(),
            tries: 1,
        };
        const tracked = this._track(frame, true);
        // m1: history is recorded only after the frame is durably persisted.
        if (record !== undefined)
            tracked.preVoiceRecord = record;
        this.finalPending.add(delegationId);
        return tracked;
    }
    /**
     * Ask the pre-voice filter about one frame. Never rejects: a missing port,
     * a throw, an invalid shape or the manager-side hard timeout all resolve to
     * `{ action: 'pass' }` so the caller sends the original text.
     */
    async _decidePreVoice(frame, signal) {
        const filter = this.preVoiceFilter;
        if (filter === undefined)
            return { action: 'pass' };
        if (signal?.aborted === true)
            return { action: 'pass' };
        let timer;
        let onAbort;
        try {
            const timeout = new Promise((resolve) => {
                timer = setTimeout(() => resolve({ action: 'pass' }), PREVOICE_DECIDE_TIMEOUT_MS);
                try {
                    timer.unref?.();
                }
                catch {
                    /* ignore */
                }
            });
            const decided = Promise.resolve()
                .then(() => filter.decide(frame))
                .then((value) => normalizePreVoiceDecision(value))
                .catch(() => {
                this._log('debug', 'prevoice filter decide failed; sending original', {
                    delegationId: frame.delegationId,
                    kind: frame.kind,
                });
                return { action: 'pass' };
            });
            if (signal === undefined) {
                return await Promise.race([decided, timeout]);
            }
            const aborted = new Promise((resolve) => {
                onAbort = () => resolve({ action: 'pass' });
                if (signal.aborted) {
                    resolve({ action: 'pass' });
                    return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
            });
            return await Promise.race([decided, timeout, aborted]);
        }
        catch {
            return { action: 'pass' };
        }
        finally {
            if (timer !== undefined)
                clearTimeout(timer);
            if (signal !== undefined && onAbort !== undefined) {
                try {
                    signal.removeEventListener('abort', onAbort);
                }
                catch {
                    /* ignore */
                }
            }
        }
    }
    /** Report the text that was actually sent to the filter's per-task history (never throws). */
    _recordPreVoice(record, sentText) {
        if (record === undefined)
            return;
        try {
            record.filter.record(record.frame, sentText);
        }
        catch {
            this._log('debug', 'prevoice filter record failed', {
                delegationId: record.frame.delegationId,
                kind: record.frame.kind,
            });
        }
    }
    /** Task record of a delegation, used only to render the final-receipt pointer hint. */
    _taskForDelegation(delegationId) {
        const taskId = this.taskIdByDelegation.get(delegationId);
        return taskId !== undefined ? this.tasksById.get(taskId) : undefined;
    }
    // -------------------------------------------------------------------------
    // Outbox persistence + send primitives
    // -------------------------------------------------------------------------
    _track(frame, isFinal = false) {
        const tracked = {
            frame,
            acked: false,
            parked: false,
            tooLongRetried: false,
            inFlight: false,
            timedOut: false,
        };
        if (isFinal)
            tracked.isFinal = true;
        this.frames.set(frame.eventId, tracked);
        return tracked;
    }
    _adoptFrame(frame) {
        const isFinal = frame.kind === 'commentary' && (frame.status === 'completed' || frame.status === 'failed');
        return this._track(frame, isFinal);
    }
    /** Outbox first, connection second. Always runs inside the serialised chain. */
    async _persistAndSend(tracked) {
        try {
            await this._persistAndSendNow(tracked);
        }
        finally {
            // The in-flight final reservation is cleared on every exit path; on
            // success finalEmitted is set, on failure the tracked frame stays in
            // memory with appendFailed=true for a later retry.
            if (tracked.isFinal === true)
                this.finalPending.delete(tracked.frame.delegationId);
            // L1: a structured notice key is consumed only when its frame was
            // durably persisted. Append failure / early park leaves the claim
            // unconsumed so a retry of the same requestId is not treated as a
            // duplicate of a notice that never reached the Outbox.
            if (tracked.noticeKey !== undefined && tracked.noticeKeyCommitted !== true)
                this._releaseNoticeKey(tracked);
        }
    }
    /** L1: drop an unconsumed noticeKey claim (the notice was never persisted). */
    _releaseNoticeKey(tracked) {
        const key = tracked.noticeKey;
        const run = tracked.noticeRun;
        if (key === undefined || run === undefined)
            return;
        run.spokenNoticeKeys.delete(key);
        tracked.noticeKey = undefined;
        tracked.noticeRun = undefined;
    }
    async _persistAndSendNow(tracked) {
        const frame = tracked.frame;
        if (tracked.acked || tracked.parked)
            return;
        const delegationId = frame.delegationId;
        if (this.disposed || this.persistenceClosed)
            return; // no writes/sends after dispose
        if (this.suppressed.has(delegationId)) {
            // Target was removed from the whitelist: never send (or keep) its frames.
            tracked.parked = true;
            this.frames.delete(frame.eventId);
            return;
        }
        if (this.serverTerminal.has(delegationId)) {
            tracked.parked = true;
            this.frames.delete(frame.eventId);
            return;
        }
        if (this.summaryDelivered.has(delegationId)) {
            // Bug3: the result was already delivered as a summary receipt; a late
            // progress/final frame must never be persisted or sent again.
            tracked.parked = true;
            this.frames.delete(frame.eventId);
            return;
        }
        if (typeof frame.content !== 'string' || frame.content.length === 0) {
            // Never append empty content (server answers invalid_content).
            tracked.parked = true;
            this.frames.delete(frame.eventId);
            return;
        }
        const isFinal = tracked.isFinal === true;
        const maxAttempts = isFinal ? Math.max(1, this.finalAppendMaxAttempts) : 1;
        let persisted = false;
        let lastError;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            if (tracked.acked || tracked.parked)
                break;
            try {
                await this.outbox.append(frame);
                persisted = true;
                break;
            }
            catch (err) {
                lastError = err;
                if (attempt < maxAttempts) {
                    this._log('warn', `outbox.append failed for ${frame.eventId} (attempt ${attempt}/${maxAttempts}); retrying`, err);
                }
            }
        }
        if (!persisted) {
            if (tracked.acked || tracked.parked)
                return;
            if (isFinal) {
                if (this.disposed || this.persistenceClosed)
                    return;
                // M7: never lose the final result. Keep tracked (appendFailed) so a
                // later reconnect retries persistence, and hand the result to the
                // summary path right away (the terminal TaskRecord already holds it).
                tracked.appendFailed = true;
                this._log('error', `outbox.append failed for final frame ${frame.eventId} after ${maxAttempts} attempt(s); keeping tracked for retry and handing to needs-summary`, lastError);
                this._notifySummaryForDelegation(delegationId);
                return;
            }
            this._log('error', `outbox.append failed for ${frame.eventId}; frame will not be sent`, lastError);
            tracked.parked = true;
            this.frames.delete(frame.eventId);
            return;
        }
        tracked.appendFailed = false;
        // L1: the notice is now durably persisted: its structured key stays
        // consumed for this run even if the transport send is deferred/replayed.
        if (tracked.noticeKey !== undefined)
            tracked.noticeKeyCommitted = true;
        // M7: only a durably persisted final closes the final slot.
        if (isFinal)
            this.finalEmitted.add(delegationId);
        if (tracked.acked || tracked.parked)
            return;
        if (this.disposed || this.persistenceClosed)
            return; // persisted; the next call/summary will pick it up
        if (this.summaryDelivered.has(delegationId)) {
            // Bug3: delivery retired this delegation while the frame was being persisted.
            tracked.parked = true;
            this.frames.delete(frame.eventId);
            try {
                await this.outbox.removeFrame(frame.id);
            }
            catch (err) {
                this._log('warn', `outbox.removeFrame failed for retired delegation frame ${frame.id}`, err);
            }
            return;
        }
        if (this.serverTerminal.has(delegationId)) {
            tracked.parked = true;
            this.frames.delete(frame.eventId);
            try {
                await this.outbox.removeFrame(frame.id);
            }
            catch (err) {
                this._log('warn', `outbox.removeFrame failed for ${frame.id}`, err);
            }
            return;
        }
        if (this.abandoned.has(delegationId)) {
            // Old MOSS session: never send old-delegation frames to the new session.
            // The frame stays persisted in the outbox as an undelivered receipt.
            this._notifySummaryForDelegation(delegationId);
            return;
        }
        // m1: history records the actually persisted text only after outbox.append
        // succeeded. Parked / dropped / append-failed frames never reach here.
        if (tracked.preVoiceRecord !== undefined && tracked.preVoiceRecorded !== true) {
            tracked.preVoiceRecorded = true;
            this._recordPreVoice(tracked.preVoiceRecord, frame.content);
        }
        if (!this._isDelegationTargetAllowed(delegationId)) {
            // Live whitelist gate: the target was removed, keep the frame persisted
            // but never send it while the target stays out of scope.
            this._log('debug', `outbox send held: target of delegation ${delegationId} is no longer whitelisted`);
            return;
        }
        // Replay barrier (wait for releaseReplay() after configure) or a pending
        // session boundary (apply boundary before sending anything).
        if (this.holdReplay || this.boundaryPending)
            return;
        await this._sendTracked(tracked);
    }
    async _sendTracked(tracked) {
        const frame = tracked.frame;
        if (tracked.acked || tracked.parked || this.disposed || this.persistenceClosed)
            return;
        if (this.serverTerminal.has(frame.delegationId) || this.abandoned.has(frame.delegationId))
            return;
        if (this.summaryDelivered.has(frame.delegationId))
            return;
        if (this.suppressed.has(frame.delegationId))
            return;
        if (this.holdReplay || this.boundaryPending)
            return;
        if (!this._isDelegationTargetAllowed(frame.delegationId))
            return;
        if (typeof frame.content !== 'string' || frame.content.length === 0)
            return;
        tracked.inFlight = true;
        tracked.timedOut = false;
        try {
            const request = {
                kind: frame.kind,
                delegationId: frame.delegationId,
                eventId: frame.eventId,
                content: frame.content,
                status: frame.status,
            };
            await this.connection.sendAppend(request);
        }
        catch (err) {
            tracked.inFlight = false;
            this._log('warn', `connection.sendAppend failed for ${frame.eventId}; frame kept in outbox for replay`, err);
        }
    }
    // -------------------------------------------------------------------------
    // Ack / reject / timeout
    // -------------------------------------------------------------------------
    /**
     * H14: locate the tracked frame for an ack. Besides the current event id, an
     * ack for an event id superseded by a content_too_long retry still applies
     * to the replacement frame (old ack wins; it is never cleared back).
     */
    _findTrackedForAck(eventId) {
        const direct = this.frames.get(eventId);
        if (direct)
            return direct;
        for (const tracked of this.frames.values()) {
            if (tracked.previousEventIds?.has(eventId))
                return tracked;
        }
        return undefined;
    }
    _onAppendAcked(payload) {
        const eventId = extractEventId(payload);
        if (eventId.length === 0)
            return;
        const tracked = this._findTrackedForAck(eventId);
        if (tracked) {
            if (tracked.acked)
                return;
            tracked.acked = true;
            tracked.inFlight = false;
        }
        // Even for an untracked event id (e.g. a frame left by an earlier process)
        // the ack must delete the persisted frame.
        this._enqueue(async () => {
            try {
                await this.outbox.ackByEventId(eventId);
            }
            catch (err) {
                this._log('warn', `outbox.ackByEventId failed for ${eventId}`, err);
            }
            const current = this._findTrackedForAck(eventId);
            if (current) {
                current.parked = true;
                if (this.frames.get(current.frame.eventId) === current)
                    this.frames.delete(current.frame.eventId);
                for (const previous of current.previousEventIds ?? []) {
                    if (this.frames.get(previous) === current)
                        this.frames.delete(previous);
                }
                if (current.frame.eventId !== eventId) {
                    // A late ack for a superseded event: ackByEventId(oldEventId) cannot
                    // match the replacement frame (new eventId, same frame id), so
                    // remove the replacement explicitly.
                    try {
                        await this.outbox.removeFrame(current.frame.id);
                    }
                    catch (err) {
                        this._log('warn', `outbox.removeFrame failed for acked replacement ${current.frame.id}`, err);
                    }
                }
            }
            const direct = this.frames.get(eventId);
            if (direct) {
                direct.parked = true;
                this.frames.delete(eventId);
            }
        });
    }
    _onAppendRejected(payload) {
        const eventId = extractEventId(payload);
        if (eventId.length === 0)
            return;
        const code = extractCode(payload) || 'unknown';
        this._enqueue(async () => {
            await this._opRejected(eventId, code);
        });
    }
    async _opRejected(eventId, code) {
        if (this.disposed)
            return;
        let tracked = this.frames.get(eventId);
        if (!tracked) {
            // A frame persisted by an earlier process: look it up in the outbox.
            let pending = [];
            try {
                pending = (await this.outbox.pendingAll()) ?? [];
            }
            catch (err) {
                this._log('warn', 'outbox.pendingAll failed while resolving append-rejected', err);
                return;
            }
            const frame = pending.find((entry) => entry.eventId === eventId && !isExpiredFrame(entry));
            if (!frame)
                return;
            tracked = this._adoptFrame(frame);
        }
        if (tracked.acked || tracked.parked)
            return;
        tracked.inFlight = false;
        const delegationId = tracked.frame.delegationId;
        // P0-2: `unknown_delegation_id` (the delegation is unknown/expired on the
        // server) is just as terminal as `delegation_terminal`: stop sending to it,
        // drop its pending frames and let the local task's result reach summary.
        if (code === 'delegation_terminal' || code === 'unknown_delegation_id') {
            await this._opDelegationTerminal(delegationId, code);
            return;
        }
        if (code === 'content_too_long') {
            await this._opRetryTooLong(tracked);
            return;
        }
        // Any other rejection: keep the frame persisted and wait for a reconnect.
        this._log('warn', `append rejected for ${eventId} (${code}); frame kept in outbox for reconnect`);
    }
    async _opRetryTooLong(tracked) {
        const old = tracked.frame;
        const oldEventId = old.eventId;
        if (tracked.acked || tracked.parked)
            return;
        if (tracked.tooLongRetried) {
            this._log('warn', `content_too_long again for ${oldEventId} after one truncation retry; dropping frame ${old.id}`);
            const wasFinal = tracked.isFinal === true;
            tracked.parked = true;
            if (this.frames.get(oldEventId) === tracked)
                this.frames.delete(oldEventId);
            for (const previous of tracked.previousEventIds ?? []) {
                if (this.frames.get(previous) === tracked)
                    this.frames.delete(previous);
            }
            try {
                await this.outbox.removeFrame(old.id);
            }
            catch (err) {
                this._log('warn', `outbox.removeFrame failed for ${old.id}`, err);
            }
            if (wasFinal)
                this._notifySummaryForDelegation(old.delegationId);
            return;
        }
        const shorter = truncateForTooLong(old.content);
        if (shorter.length === 0) {
            this._log('warn', `content_too_long on unsplittable content for ${oldEventId}; dropping frame ${old.id}`);
            const wasFinal = tracked.isFinal === true;
            tracked.parked = true;
            if (this.frames.get(oldEventId) === tracked)
                this.frames.delete(oldEventId);
            try {
                await this.outbox.removeFrame(old.id);
            }
            catch (err) {
                this._log('warn', `outbox.removeFrame failed for ${old.id}`, err);
            }
            if (wasFinal)
                this._notifySummaryForDelegation(old.delegationId);
            return;
        }
        // Same frame id (outbox.append upserts by id) + a fresh event id for the
        // truncated retry, so a duplicate rejection of the old event id can never
        // be mistaken for a rejection of the retry.
        const replacement = {
            id: old.id,
            eventId: `evt_${randomUUID()}`,
            delegationId: old.delegationId,
            kind: old.kind,
            content: shorter,
            status: old.status,
            createdAt: old.createdAt,
            tries: (Number.isFinite(old.tries) ? old.tries : 1) + 1,
        };
        try {
            // Persist the truncated retry BEFORE sending it.
            await this.outbox.append(replacement);
        }
        catch (err) {
            if (tracked.acked || tracked.parked) {
                // H14: an ack arrived while the append was yielding. Never revive the
                // frame; make sure no replacement row is left behind.
                tracked.parked = true;
                if (this.frames.get(oldEventId) === tracked)
                    this.frames.delete(oldEventId);
                this.frames.delete(replacement.eventId);
                try {
                    await this.outbox.removeFrame(replacement.id);
                }
                catch (removeErr) {
                    this._log('warn', `outbox.removeFrame failed for acked retry ${replacement.id}`, removeErr);
                }
                return;
            }
            this._log('warn', `failed to persist truncated retry for ${oldEventId}; keeping original frame`, err);
            return;
        }
        // H14: the old ack can arrive while outbox.append is yielding. Once
        // tracked.acked is set it is NEVER reset: discard the just-persisted
        // replacement (same frame id, new event id) and do not send it.
        if (tracked.acked || tracked.parked) {
            tracked.parked = true;
            if (this.frames.get(oldEventId) === tracked)
                this.frames.delete(oldEventId);
            this.frames.delete(replacement.eventId);
            try {
                await this.outbox.removeFrame(replacement.id);
            }
            catch (removeErr) {
                this._log('warn', `outbox.removeFrame failed for acked retry ${replacement.id}`, removeErr);
            }
            this._log('info', `ack arrived for ${oldEventId} while persisting its truncated retry; replacement discarded`);
            return;
        }
        if (this.frames.get(oldEventId) === tracked)
            this.frames.delete(oldEventId);
        tracked.frame = replacement;
        tracked.tooLongRetried = true;
        // Keep previousEventIds so a LATE ack of the superseded event still
        // clears the replacement frame (old ack always wins).
        if (!tracked.previousEventIds)
            tracked.previousEventIds = new Set();
        tracked.previousEventIds.add(oldEventId);
        tracked.inFlight = false;
        tracked.timedOut = false;
        this.frames.set(replacement.eventId, tracked);
        if (this.disposed || tracked.parked || tracked.acked)
            return;
        if (this.abandoned.has(replacement.delegationId) || this.serverTerminal.has(replacement.delegationId) || this.suppressed.has(replacement.delegationId)) {
            return;
        }
        await this._sendTracked(tracked);
    }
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
    async _opDelegationTerminal(delegationId, code = 'delegation_terminal') {
        this.serverTerminal.add(delegationId);
        for (const [eventId, tracked] of [...this.frames]) {
            if (tracked.frame.delegationId === delegationId) {
                tracked.parked = true;
                this.frames.delete(eventId);
            }
        }
        let pending = [];
        try {
            pending = (await this.outbox.pendingForDelegation(delegationId)) ?? [];
        }
        catch (err) {
            this._log('warn', `outbox.pendingForDelegation failed for ${delegationId}`, err);
        }
        for (const frame of pending) {
            const tracked = this.frames.get(frame.eventId);
            if (tracked) {
                tracked.parked = true;
                this.frames.delete(frame.eventId);
            }
            try {
                await this.outbox.removeFrame(frame.id);
            }
            catch (err) {
                this._log('warn', `outbox.removeFrame failed for ${frame.id}`, err);
                break;
            }
        }
        const taskId = this.taskIdByDelegation.get(delegationId);
        const task = taskId !== undefined ? this.tasksById.get(taskId) : undefined;
        const localTerminal = task !== undefined && isTerminalStatus(task.status);
        const summaryWanted = localTerminal || this.finalEmitted.has(delegationId) || this.finalPending.has(delegationId);
        this._log('info', `delegation ${delegationId} reported terminal (${code}); no further frames will be sent`);
        if (summaryWanted)
            this._notifySummaryForDelegation(delegationId);
    }
    _onAppendTimeout(payload) {
        const eventId = extractEventId(payload);
        if (eventId.length === 0)
            return;
        this._enqueue(async () => {
            const tracked = this.frames.get(eventId);
            if (!tracked || tracked.acked || tracked.parked)
                return;
            tracked.inFlight = false;
            tracked.timedOut = true;
            // Degrade gracefully: keep the frame persisted for the next reconnect.
            this._log('warn', `append ack timed out for ${eventId}; frame kept in outbox for replay`);
        });
    }
    // -------------------------------------------------------------------------
    // Reconnect / session boundary
    // -------------------------------------------------------------------------
    _onReconnected(payload) {
        const sameSession = isRecord(payload) && (payload.sameSession === true || payload.same_session === true);
        if (sameSession) {
            // Compatibility path for connections that report only 'reconnected'
            // (no paired 'attached'): the socket that carried any inFlight frame is
            // gone, so clear the flag and make those frames replayable below. Any
            // frame sent by its own path after this point sets inFlight again and is
            // skipped by _resendPending().
            for (const tracked of this.frames.values())
                tracked.inFlight = false;
            this._enqueue(async () => {
                await this._resendPending();
            });
        }
        else {
            // A new MOSS session (server assigned another id): never replay old frames.
            this._onSessionBoundary(payload);
        }
    }
    /**
     * The old MOSS session is gone. Every delegation known so far becomes
     * "abandoned": its frames are never (re)sent; pending receipts stay in the
     * outbox and the affected tasks are reported through `needs-summary`.
     */
    _onSessionBoundary(_payload) {
        this.holdReplay = false;
        this.boundaryPending = false;
        for (const delegationId of this.knownDelegations)
            this.abandoned.add(delegationId);
        this._enqueue(async () => {
            await this._opSummaryForBoundary();
        });
    }
    async _opSummaryForBoundary() {
        let pending = [];
        try {
            pending = (await this.outbox.pendingAll()) ?? [];
        }
        catch (err) {
            this._log('warn', 'outbox.pendingAll failed during session boundary', err);
        }
        for (const frame of pending)
            this.abandoned.add(frame.delegationId);
        let stored = [];
        try {
            stored = (await this.tasks.list()) ?? [];
        }
        catch (err) {
            this._log('warn', 'tasks.list failed during session boundary', err);
        }
        const byDelegation = new Map();
        for (const task of stored) {
            if (isTombstoneTask(task))
                continue; // tombstones are dedupe markers, never summarized
            byDelegation.set(task.delegationId, task);
        }
        // Live records win over persisted snapshots.
        for (const task of this.tasksById.values())
            byDelegation.set(task.delegationId, task);
        const ids = new Set();
        for (const frame of pending) {
            if (this.abandoned.has(frame.delegationId) && !this.suppressed.has(frame.delegationId) && !this.summaryDelivered.has(frame.delegationId)) {
                const task = byDelegation.get(frame.delegationId);
                if (task)
                    ids.add(task.taskId);
            }
        }
        for (const task of byDelegation.values()) {
            if (this.suppressed.has(task.delegationId))
                continue;
            if (this.summaryDelivered.has(task.delegationId))
                continue;
            if (this.abandoned.has(task.delegationId) && !isTerminalStatus(task.status))
                ids.add(task.taskId);
        }
        this._notifySummary(ids);
    }
    /** Replay every unacked, unexpired frame in createdAt order with its original eventId. */
    async _resendPending() {
        if (this.disposed || this.holdReplay || this.persistenceClosed || this.boundaryPending)
            return;
        let pending = [];
        try {
            pending = (await this.outbox.pendingAll()) ?? [];
        }
        catch (err) {
            this._log('warn', 'outbox.pendingAll failed on reconnect; nothing replayed', err);
            return;
        }
        const ordered = pending
            .filter((frame) => !isExpiredFrame(frame) && typeof frame.content === 'string' && frame.content.length > 0)
            .slice()
            .sort((a, b) => a.createdAt - b.createdAt);
        for (const frame of ordered) {
            if (this.disposed || this.holdReplay || this.boundaryPending)
                return;
            if (this.abandoned.has(frame.delegationId) || this.serverTerminal.has(frame.delegationId) || this.suppressed.has(frame.delegationId))
                continue;
            // Bug3: already delivered through the summary tool (this lifetime or a
            // restored deliveredAt): never replay — checked BEFORE the tries limit so
            // an exhausted old frame can never trigger needs-summary again.
            if (this.summaryDelivered.has(frame.delegationId))
                continue;
            if (!this._isDelegationTargetAllowed(frame.delegationId))
                continue;
            // Low: bounded replay attempts. A frame that already used up its tries
            // is never replayed again; its result is handed to the summary path.
            const priorTries = Number.isFinite(frame.tries) ? frame.tries : 0;
            if (priorTries >= this.maxFrameTries) {
                const taskId = this.taskIdByDelegation.get(frame.delegationId);
                this._log('warn', `outbox frame ${frame.eventId} reached the replay limit (${priorTries}/${this.maxFrameTries}); not replaying`);
                if (taskId === undefined)
                    continue; // nothing to summarize: keep the receipt persisted, never resend
                const known = this.frames.get(frame.eventId);
                if (known) {
                    known.parked = true;
                    this.frames.delete(frame.eventId);
                }
                try {
                    await this.outbox.removeFrame(frame.id);
                }
                catch (err) {
                    this._log('warn', `outbox.removeFrame failed for tries-exhausted frame ${frame.id}`, err);
                }
                this._notifySummaryForDelegation(frame.delegationId);
                continue;
            }
            let tracked = this.frames.get(frame.eventId);
            if (!tracked)
                tracked = this._adoptFrame(frame);
            else {
                // Already sent by its own _persistAndSendNow() path after the barrier
                // was released and still waiting for its ack: resending the same
                // event_id here would duplicate the frame (tries 1→2). Frames from
                // the previous socket had inFlight cleared on attach and are replayed.
                if (tracked.inFlight)
                    continue;
                tracked.frame = frame;
            }
            if (tracked.acked || tracked.parked)
                continue;
            const retried = { ...frame, tries: (Number.isFinite(frame.tries) ? frame.tries : 0) + 1 };
            try {
                // Persist the incremented tries before sending (same frame id -> upsert).
                await this.outbox.append(retried);
            }
            catch (err) {
                this._log('warn', `failed to persist retry count for ${frame.eventId}; skipping replay`, err);
                continue;
            }
            tracked.frame = retried;
            if (tracked.acked || tracked.parked)
                continue; // ack arrived while persisting; ack op deletes it
            if (this.disposed || this.holdReplay || this.boundaryPending)
                return;
            if (this.abandoned.has(retried.delegationId) || this.serverTerminal.has(retried.delegationId) || this.suppressed.has(retried.delegationId))
                continue;
            if (!this._isDelegationTargetAllowed(retried.delegationId))
                continue;
            await this._sendTracked(tracked);
        }
        // M7: retry finals whose outbox.append failed earlier (they are tracked in
        // memory with appendFailed=true and were never persisted/replayed above).
        for (const tracked of [...this.frames.values()]) {
            if (this.disposed || this.holdReplay || this.persistenceClosed || this.boundaryPending)
                return;
            if (tracked.isFinal !== true || tracked.appendFailed !== true || tracked.acked || tracked.parked)
                continue;
            if (this.summaryDelivered.has(tracked.frame.delegationId))
                continue;
            await this._persistAndSend(tracked);
        }
    }
    // -------------------------------------------------------------------------
    // Cancellation
    // -------------------------------------------------------------------------
    _onDelegationCancelled(payload) {
        const info = extractCancelled(payload);
        if (!info) {
            this._log('warn', 'ignoring delegation-cancelled without a delegation id', payload);
            return;
        }
        const { delegationId, reason } = info;
        const taskId = this.taskIdByDelegation.get(delegationId);
        const task = taskId !== undefined ? this.tasksById.get(taskId) : undefined;
        if (!task) {
            // Possibly a record persisted by an earlier process: settle it locally.
            this._enqueue(async () => {
                await this._opCancelStoredUnknown(delegationId);
            });
            return;
        }
        this._applyLocalCancellation(task, reason, 'moss');
    }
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
    _applyLocalCancellation(task, reason, source) {
        if (isTerminalStatus(task.status)) {
            this._log('debug', `ignoring cancellation for terminal task ${task.taskId}`);
            return task.status === 'ambiguous' ? 'ambiguous' : 'terminal';
        }
        if (this.active !== null && this.active.task === task) {
            const run = this.active;
            run.cancelRequested = true;
            run.cancelReason = source === 'voice' ? 'voice' : reason;
            this._discardPendingSpoken(run);
            if (!run.controller.signal.aborted) {
                run.controller.abort(createTaskCancelledError(reason));
                this._armCancelGrace(run);
            }
            this._log('info', `cancelled running task ${task.taskId} (${reason || 'no reason'})`);
            return 'cancelled-active'; // terminal state + final frame are produced when the executor settles
        }
        const queuedIndex = this.queue.indexOf(task.taskId);
        if (queuedIndex >= 0) {
            this.queue.splice(queuedIndex, 1);
            this._settleCancelledWithoutRun(task, reason);
            return 'cancelled-queued';
        }
        // Non-terminal but not currently running or queued (defensive): settle locally.
        this._settleCancelledWithoutRun(task, reason);
        return 'cancelled-queued';
    }
    /** A task that never (or no longer) runs: mark cancelled locally + best-effort final cancelled frame. */
    _settleCancelledWithoutRun(task, reason) {
        const now = this.now();
        task.status = 'cancelled';
        task.updatedAt = now;
        task.result = CANCELLED_FALLBACK_MESSAGE;
        this._enqueue(async () => {
            try {
                await this.tasks.upsert(task);
            }
            catch (err) {
                this._log('warn', `tasks.upsert failed for cancelled task ${task.taskId}`, err);
            }
        });
        this._emit('task-updated', task);
        this._log('info', `cancelled queued task ${task.taskId} (${reason || 'no reason'})`);
        // Best effort: the delegation may already be terminal on the server, in
        // which case the rejection removes this frame and is recorded locally.
        this._emitFinalFrame(task.delegationId, CANCELLED_FALLBACK_MESSAGE, 'failed');
        // No-op while another task is running; keeps the queue moving defensively
        // if the cancelled task was the only thing between the queue and an idle slot.
        this._pump();
    }
    async _opCancelStoredUnknown(delegationId) {
        if (this.disposed)
            return;
        let stored = [];
        try {
            stored = (await this.tasks.list()) ?? [];
        }
        catch (err) {
            this._log('warn', 'tasks.list failed while settling a cancellation', err);
            return;
        }
        const task = stored.find((entry) => entry.delegationId === delegationId);
        if (!task || isTerminalStatus(task.status))
            return;
        task.status = 'cancelled';
        task.updatedAt = this.now();
        task.result = CANCELLED_FALLBACK_MESSAGE;
        try {
            await this.tasks.upsert(task);
        }
        catch (err) {
            this._log('warn', `tasks.upsert failed for stored cancelled task ${task.taskId}`, err);
        }
        this._emit('task-updated', task);
    }
    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------
    /** Append an operation to the serialised chain. Errors are logged, never propagated. */
    _enqueue(op) {
        const run = async () => {
            try {
                await op();
            }
            catch (err) {
                this._log('warn', 'delegation manager background operation failed', err);
            }
        };
        this.chain = this.chain.then(run, run);
        return this.chain;
    }
    _emit(event, payload) {
        const set = this.listeners.get(event);
        if (!set || set.size === 0)
            return;
        for (const handler of [...set]) {
            try {
                handler(payload);
            }
            catch (err) {
                this._log('warn', `listener for ${String(event)} threw`, err);
            }
        }
    }
    _notifySummary(taskIds) {
        const fresh = [];
        for (const taskId of taskIds) {
            if (this.summaryNotified.has(taskId))
                continue;
            const task = this.tasksById.get(taskId);
            if (task && this.summaryDelivered.has(task.delegationId)) {
                // Bug3: already delivered (this lifetime or restored from deliveredAt).
                this.summaryNotified.add(taskId);
                continue;
            }
            this.summaryNotified.add(taskId);
            fresh.push(taskId);
        }
        if (fresh.length > 0)
            this._emit('needs-summary', { taskIds: fresh });
    }
    _notifySummaryForDelegation(delegationId) {
        const taskId = this.taskIdByDelegation.get(delegationId);
        if (taskId !== undefined)
            this._notifySummary([taskId]);
    }
    /**
     * Low: raw payloads, status details and error objects can echo secrets
     * (credential refs, objective text, configure errors). With a Host scrubber
     * wired in, every string/Error/object argument is scrubbed BEFORE it reaches
     * the logger; nested object/array string fields are scrubbed recursively.
     */
    _scrubLogArg(value, depth = 0, seen = new Set()) {
        if (!this.scrubText)
            return value;
        if (typeof value === 'string')
            return this._scrub(value);
        if (value instanceof Error) {
            const safe = new Error(this._scrub(value.message || value.name || 'Error'));
            safe.name = value.name;
            return safe;
        }
        if (typeof value === 'object' && value !== null) {
            if (depth >= 5) {
                try {
                    return this._scrub(String(value));
                }
                catch {
                    return '[unserializable log argument]';
                }
            }
            try {
                if (seen.has(value))
                    return '[circular]';
                seen.add(value);
                if (Array.isArray(value)) {
                    return value.map((item) => this._scrubLogArg(item, depth + 1, seen));
                }
                const out = {};
                for (const [key, nested] of Object.entries(value)) {
                    out[key] = this._scrubLogArg(nested, depth + 1, seen);
                }
                return out;
            }
            catch {
                try {
                    return this._scrub(String(value));
                }
                catch {
                    return '[unserializable log argument]';
                }
            }
        }
        return value;
    }
    _log(level, ...args) {
        const logger = this.logger;
        if (!logger)
            return;
        const fn = logger[level];
        if (typeof fn !== 'function')
            return;
        try {
            fn.apply(logger, args.map((arg) => this._scrubLogArg(arg)));
        }
        catch {
            /* a broken logger must never break the state machine */
        }
    }
}
//# sourceMappingURL=manager.js.map