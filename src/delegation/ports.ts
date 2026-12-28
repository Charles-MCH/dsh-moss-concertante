/**
 * Dependency-injection ports for the delegation state machine
 * (`DelegationStateManager`).
 *
 * The manager deliberately imports NOTHING from the concrete store,
 * connection or executor implementations: the lead wires those in. Every
 * method below accepts either a plain value or a Promise (the real JSON
 * store is async, simple fakes may be sync), and the manager always
 * `await`s / `Promise.resolve`s the result.
 *
 * Time is epoch milliseconds everywhere (`Date.now()` by default).
 */

import type {
  DelegationId,
  EventId,
  OutboxFrame,
  OutboxKind,
  TaskId,
  TaskRecord,
  TaskStatus,
} from '../types.js';

/** A port method may be synchronous or asynchronous. */
export type MaybePromise<T> = T | Promise<T>;

// ---------------------------------------------------------------------------
// Store ports (aligned with src/store.ts, dev-store final contract)
// ---------------------------------------------------------------------------

/**
 * Outbox persistence. Mirrors the store's outbox API:
 * `append / ackByEventId / pendingAll / pendingForDelegation / removeFrame`.
 *
 * - `append(frame)` upserts by `frame.id` (re-appending the same id replaces
 *   the stored frame in place, used to persist an incremented `tries` or a
 *   truncated `content`).
 * - `ackByEventId(eventId)` deletes every frame carrying that event id.
 * - `pendingAll()` / `pendingForDelegation(id)` return only unacked,
 *   unexpired frames. The manager sorts by `createdAt` itself and
 *   defensively skips frames carrying an `expiredAt` marker.
 * - `removeFrame(frame.id)` removes one frame by its own id.
 */
export interface OutboxPort {
  append(frame: OutboxFrame): MaybePromise<unknown>;
  ackByEventId(eventId: EventId): MaybePromise<unknown>;
  pendingAll(): MaybePromise<readonly OutboxFrame[]>;
  pendingForDelegation(delegationId: DelegationId): MaybePromise<readonly OutboxFrame[]>;
  removeFrame(id: string): MaybePromise<unknown>;
}

/** Task record persistence. Mirrors `store.upsert/get/list` for tasks. */
export interface TasksPort {
  upsert(task: TaskRecord): MaybePromise<unknown>;
  get(taskId: TaskId): MaybePromise<TaskRecord | undefined | null>;
  list(): MaybePromise<readonly TaskRecord[]>;
}

/**
 * Read-only view of the persisted old-receipt summaries, used by the
 * delegation manager at restore time (Bug3). A non-null `deliveredAt` means
 * the result was already handed to MOSS through `dsh_pending_receipts` in an
 * earlier process lifetime: old outbox frames of that delegation must not be
 * replayed and the task must not be handed to `needs-summary` again.
 */
export interface SummaryDeliveryRecord {
  delegationId: DelegationId;
  deliveredAt?: number | null;
  taskId?: TaskId;
}

export interface SummariesPort {
  listSummaries(): MaybePromise<readonly SummaryDeliveryRecord[]>;
}

// ---------------------------------------------------------------------------
// Connection port (src/moss/connection.ts, dev-moss)
// ---------------------------------------------------------------------------

/** One outbound MOSS append request (camelCase as agreed with the connection layer). */
export interface AppendRequest {
  /**
   * `thinking` -> `session.thinking.append`;
   * `commentary` / `final` -> `session.commentary.append`.
   * Final results produced by the manager use `kind: 'commentary'` with
   * `status: 'completed' | 'failed'` (the probe-verified MOSS shape).
   */
  kind: OutboxKind;
  delegationId: DelegationId;
  eventId: EventId;
  /** Already clamped to `MOSS_LIMITS.appendMaxChars` (2000) Unicode code points, never empty. */
  content: string;
  status: OutboxFrame['status'];
}

/** Payload of `delegation-created`. Both the raw MOSS `data` shape and a flat shape are accepted at runtime. */
export interface DelegationCreatedPayload {
  /** Flat form: `{delegationId, objective, ...}`. */
  delegationId?: string;
  /** Raw MOSS form: `{delegation: {id, target, type}, objective, ...}`. */
  delegation?: { id?: string; target?: string; type?: string } | null;
  delegation_id?: string;
  objective?: string;
  purpose?: string;
  eventId?: string;
  event_id?: string;
  /** Optional wrapper: `{action, data: {delegation: {...}, objective}}`. */
  data?: unknown;
  [key: string]: unknown;
}

/** Payload of `delegation-cancelled` (snake_case per MOSS; camelCase also accepted at runtime). */
export interface DelegationCancelledPayload {
  delegation_id?: string;
  delegationId?: string;
  reason?: string;
  data?: unknown;
  [key: string]: unknown;
}

/** Event map the manager subscribes to on the connection. */
export interface ConnectionEventMap {
  /** A `session.thinking.appended` / `session.commentary.appended` ack matched to our event id. */
  'append-acked': { eventId: string };
  /** An error frame matched to our event id; `code` is e.g. `content_too_long`, `delegation_terminal`, `invalid_content`. */
  'append-rejected': { eventId: string; code: string };
  /** No ack arrived in time for this event id. */
  'append-timeout': { eventId: string };
  /** `session.delegation.created`. */
  'delegation-created': DelegationCreatedPayload;
  /** `session.delegation.cancelled`. */
  'delegation-cancelled': DelegationCancelledPayload & { delegation_id: string };
  /** Reattach finished; `sameSession: true` means the original MOSS session id was restored. */
  'reconnected': { sessionId?: string; sameSession: boolean };
  /**
   * Emitted on EVERY successful attach (first attach as well as reconnects).
   * `sameSession` is true only when the server restored the explicitly
   * requested MOSS session id.
   */
  'attached': { sessionId?: string; requestedSessionId?: string | null; sameSession: boolean };
  /** The connection moved to a different MOSS session. */
  'session-changed': unknown;
  /** Call-state notification (informational; the manager never gates execution on it). */
  'state': unknown;
}

export type ConnectionEventName = keyof ConnectionEventMap;

/**
 * Per-handler payload is intentionally `any`: the connection layer may emit
 * the flat shapes above or raw MOSS frames; the manager normalises them
 * defensively. The manager only relies on `on`/`off`/`sendAppend` and
 * `sendDelegationCancel`.
 */
export type ConnectionEventHandler = (payload: any) => void;

export interface ConnectionPort {
  /**
   * Send one append frame. Resolves once the frame was handed to the
   * transport ("发出即 resolve"); the ack/reject/timeout arrives later as an
   * event. A rejected Promise or synchronous throw means the frame was not
   * emitted; the manager keeps it persisted in the outbox for replay.
   */
  sendAppend(request: AppendRequest): MaybePromise<unknown>;
  /**
   * Ask MOSS to cancel a delegation (`session.delegation.cancel`). The server
   * echoes `delegation-cancelled`. Returning `false` (or rejecting/throwing)
   * means the request was NOT handed to the transport (e.g. not connected).
   * Any other explicit failure value is treated the same way: `null`,
   * `undefined`, `0`, `''`, an `Error`, or an object carrying `ok/success/
   * sent/dispatched/accepted: false` or an `error` field. Only a truthy
   * success value (`true`, a non-empty object without a failure marker, ...)
   * counts as dispatched.
   */
  sendDelegationCancel(delegationId: DelegationId): MaybePromise<unknown>;
  on(event: string, handler: ConnectionEventHandler): void;
  off(event: string, handler: ConnectionEventHandler): void;
}

// ---------------------------------------------------------------------------
// Executor port (src/sessions/... dev-sessions; wired by lead)
// ---------------------------------------------------------------------------

export type ExecutorFinalStatus = 'completed' | 'failed' | 'cancelled' | 'ambiguous';

export interface ExecutorOutcome {
  status: ExecutorFinalStatus;
  /** Final result text (for `completed`, or partial text for cancelled/failed). */
  result?: string;
  /** Why the result is uncertain (for `failed` / `ambiguous`). */
  uncertainty?: string;
  /**
   * Soft warning for a `completed` outcome: the task turn also saw foreign
   * input. The final commentary text is delivered as warning + result; the
   * task's `result` field keeps the raw result. Ignored for non-completed statuses.
   */
  attributionWarning?: string;
  /** Diagnostic labels of the foreign sources seen in the turn (never message bodies). */
  attributionSources?: readonly string[];
}

/** Semantic category of an interactive progress notice. */
export type ProgressNoticeKind = 'waiting_user' | 'approval' | 'question';

export interface ProgressOptions {
  /** `true` -> commentary frame (spoken by MOSS); otherwise thinking. Default false. */
  spoken?: boolean;
  /**
   * P1: interactive notices (questions, approval hints, waiting_user notices)
   * are spoken immediately and bypass the minSpokenIntervalMs budget, even
   * inside the window. Final results never go through this path and are
   * always exempt. Default false.
   */
  priority?: boolean;
  /**
   * Structured identity of an interactive notice (for example
   * `interaction:approval:<requestId>`). Once a priority spoken commentary
   * has actually been emitted for this key on a run, further calls with the
   * same key are dropped for that run even when their texts differ. A new key
   * is never blocked by the same-text dedupe (H1): two different requests may
   * render identical text and must each be spoken. The key is consumed only
   * after its frame was durably persisted (an append failure releases it).
   * Plain spoken/thinking reports never consume a key and stay subject to the
   * same-text dedupe.
   */
  noticeKey?: string;
  /** Semantic category of an interactive notice (host routing/dedupe hint). */
  noticeKind?: ProgressNoticeKind;
  /**
   * Hard bypass of the pre-voice filter for callers whose contract is
   * synchronous (the Host's Timeline receipt: it relabels the recorded
   * progress entry and the Timeline tracker checks `=== true` right away).
   * Such a report keeps the synchronous boolean return path. Default false.
   */
  bypassPreVoice?: boolean;
}

/**
 * Report a progress line for the current task.
 *
 * Returns `true` when a frame was accepted (persisted; sent unless the MOSS
 * session was lost), `false` when dropped (empty text, duplicate text for
 * this task, task already terminal/cancelled/disposed). With the pre-voice
 * filter active (on/shadow) the filtered path may return a Promise resolving
 * to that boolean; callers that need the outcome must await a thenable
 * (off and unfiltered paths keep the synchronous boolean). Never throws and
 * never blocks; callers may ignore the return value.
 */
export type ReportProgress = (
  text: string,
  options?: ProgressOptions,
) => boolean | void | Promise<boolean | void>;

export interface ExecutorRunContext {
  /**
   * Aborted with {@link createTaskCancelledError} (`TASK_CANCELLED`) when
   * MOSS sends `session.delegation.cancelled`, or with
   * {@link createDisposedError} (`MANAGER_DISPOSED`) on `dispose()`.
   * Transport disconnects / session changes NEVER abort this signal.
   */
  signal: AbortSignal;
  reportProgress: ReportProgress;
  /**
   * Optional intermediate status callback for blocking interactions:
   * `onStatus('waiting_user')` when the target turn waits for a question or
   * approval, `onStatus('waiting_credential', ref)` while the target model
   * waits for the owner to save a credential (`voice_request_credential`),
   * and `onStatus('running')` once it resumes. The manager persists
   * `task.status` / `task.updatedAt` and emits `task-updated`. Neither
   * `waiting_user` nor `waiting_credential` is terminal: the queue is
   * unaffected, progress appends and eventual final results still flow.
   * Terminal statuses, `queued` and calls after the executor settled / was
   * cancelled / disposed are ignored.
   */
  onStatus?(status: TaskStatus, detail?: string): void;
}

export interface ExecutorPort {
  run(task: TaskRecord, context: ExecutorRunContext): MaybePromise<ExecutorOutcome>;
}

// ---------------------------------------------------------------------------
// Pre-voice filter port (LLM dedup/summarize before a frame is spoken)
// ---------------------------------------------------------------------------

/**
 * One outbound delegation-layer frame offered to the pre-voice filter BEFORE
 * the 2000-code-point clamp and BEFORE it is written to the Outbox. Approval
 * and question notices, the one-time "任务已创建" receipt and any standalone
 * (no delegationId) commentary never become a PreVoiceFrame.
 */
export interface PreVoiceFrame {
  kind: 'final' | 'progress' | 'waiting';
  status: string;
  delegationId: string;
  content: string;
  targetTitle?: string;
  targetSessionId?: string;
}

export type PreVoiceDecision =
  | { action: 'pass' }
  | { action: 'drop'; reasonCode: string }
  | { action: 'rewrite'; content: string; summarized: true }
  | { action: 'shadow'; would: 'drop' | 'rewrite'; reasonCode: string };

export interface PreVoiceFilterPort {
  decide(frame: PreVoiceFrame): Promise<PreVoiceDecision>;
  /** Record what was actually sent, so later decisions can see this task's spoken history. */
  record(frame: PreVoiceFrame, sentText: string): void;
  /**
   * Synchronous enable probe. `true` only for the `on` / `shadow` modes; a
   * missing probe (or a throwing getMode) counts as disabled. When this is
   * not strictly `true` the delegation layer keeps the original synchronous
   * boolean progress path (no Promise is ever created).
   */
  enabled?: () => boolean;
}

// ---------------------------------------------------------------------------
// Logger + target selection
// ---------------------------------------------------------------------------

export interface LoggerPort {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

/** Snapshot of the currently selected target DSH session. */
export interface TargetSnapshot {
  sessionId: string;
  title: string;
}

/** Returns the currently selected, whitelisted target, or null when there is none. Called synchronously. */
export type CurrentTargetProvider = () =>
  | { sessionId: string; title?: string }
  | null
  | undefined;

// ---------------------------------------------------------------------------
// Events emitted by the manager
// ---------------------------------------------------------------------------

export interface ManagerEventMap {
  /** Payload is the updated TaskRecord (same object the manager persists). Emitted on queued/running/progress/terminal/queued-cancel. */
  'task-updated': TaskRecord;
  /**
   * Emitted exactly once when a runnable TaskRecord was really created for an
   * inbound delegation (queued, or promoted to running by the same
   * synchronous `_pump()`). Tombstones (no target / queue full / restore
   * failed) never emit it. Host diagnostics subscribe to this event; the
   * spoken "任务已创建" receipt is driven independently by the delegation
   * Outbox.
   */
  'task-created': TaskRecord;
  /**
   * Undelivered receipts of old delegations that must be fetched through the
   * local pending-receipts summary tool on the new MOSS session. Each taskId
   * is reported once per manager lifetime.
   */
  'needs-summary': { taskIds: TaskId[] };
}

// ---------------------------------------------------------------------------
// Abort reasons
// ---------------------------------------------------------------------------

export const TASK_CANCELLED_CODE = 'TASK_CANCELLED' as const;
export const MANAGER_DISPOSED_CODE = 'MANAGER_DISPOSED' as const;

/** Error used as `signal.reason` when MOSS cancels the delegation. Mirrors the official SDK's LiveError. */
export interface TaskCancelledError extends Error {
  name: 'LiveError';
  code: typeof TASK_CANCELLED_CODE;
  /** Raw `reason` from `session.delegation.cancelled`, e.g. `cancelled_by_user`. */
  reason?: string;
}

/** Error used as `signal.reason` when the manager is disposed. */
export interface ManagerDisposedError extends Error {
  name: 'LiveError';
  code: typeof MANAGER_DISPOSED_CODE;
}

export function createTaskCancelledError(reason?: string): TaskCancelledError {
  const error = new Error(TASK_CANCELLED_CODE) as TaskCancelledError;
  error.name = 'LiveError';
  error.code = TASK_CANCELLED_CODE;
  if (typeof reason === 'string' && reason.length > 0) error.reason = reason;
  return error;
}

export function createDisposedError(): ManagerDisposedError {
  const error = new Error(MANAGER_DISPOSED_CODE) as ManagerDisposedError;
  error.name = 'LiveError';
  error.code = MANAGER_DISPOSED_CODE;
  return error;
}

/** True for `TASK_CANCELLED` (code, name or message) thrown/rejected by an executor. */
export function isTaskCancelledError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; name?: unknown; message?: unknown };
  return (
    candidate.code === TASK_CANCELLED_CODE ||
    candidate.name === TASK_CANCELLED_CODE ||
    candidate.message === TASK_CANCELLED_CODE
  );
}

export function isManagerDisposedError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return candidate.code === MANAGER_DISPOSED_CODE || candidate.message === MANAGER_DISPOSED_CODE;
}
