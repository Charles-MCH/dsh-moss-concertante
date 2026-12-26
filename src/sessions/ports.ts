/**
 * Dependency-injection ports for the whitelist session tools.
 *
 * This module only declares structural contracts. It intentionally imports
 * nothing from the rest of the plugin besides shared value types, so the
 * tools can be unit-tested against `test/helpers/mock-dsh.mjs` and wired to
 * the real DSH services by the Host adapter.
 */
import type { SessionId, TaskRecord, TaskStatus } from '../types.js';

/* -------------------------------------------------------------------------- */
/* DSH session-controller surface (subset used by this plugin)                 */
/* -------------------------------------------------------------------------- */

export type SessionOrigin = 'subagent' | 'side' | 'rewind';

/** Only the title hint is consumed; other summary projections are opaque. */
export interface SessionProjectionHints {
  readonly values?: {
    readonly title?: string | null;
  } & Record<string, unknown>;
}

/** Mirrors DSH `SessionSummary` (0.3.0-rc.4): no title / workspace / archived. */
export interface SessionSummary {
  readonly agentAvailable: boolean;
  readonly formatStatus?: 'current' | 'migration-required';
  readonly sessionId: SessionId;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly blank: boolean;
  readonly parentSessionId?: SessionId;
  readonly origin?: SessionOrigin;
  readonly cwd?: string;
  readonly projections?: SessionProjectionHints;
}

export type SessionPendingInput = 'approval' | 'question' | 'other';

/** One pending live-Agent inbox item; `id` is the MessageId used by updateQueue. */
export interface SessionQueueItem {
  readonly id: string;
  readonly rpcId?: string;
  readonly placement: 'queued' | 'steering' | 'context';
  readonly content: readonly unknown[];
}

/** Passive session state; a cold session has `queue: null`. */
export interface SessionState {
  readonly cursor: number;
  readonly active: boolean;
  readonly running: boolean;
  readonly queue: readonly SessionQueueItem[] | null;
  readonly pendingInput: readonly SessionPendingInput[];
}

/** One durable session event as delivered by observeEvent. */
export interface SessionEvent {
  readonly type: string;
  readonly seq?: number;
  readonly time?: number;
  readonly data?: unknown;
  readonly [key: string]: unknown;
}

export type SessionObserveFrame =
  | { readonly type: 'ready' }
  | { readonly type: 'event'; readonly event: SessionEvent };

export type WaitReason = 'idle' | 'input-required' | 'timeout';

export interface WaitOutput {
  readonly records: readonly { readonly type: 'event'; readonly event: SessionEvent }[];
  readonly truncated: boolean;
}

export interface WaitResult {
  readonly reason: WaitReason;
  readonly state: SessionState;
  readonly output: WaitOutput;
}

export interface SessionPromptRequest {
  readonly requestId: string;
  readonly sessionId: SessionId;
  readonly mode: 'queue';
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly clientTimeZone?: string;
}

/** Opaque live Agent identity; only object identity is used by the plugin. */
export type AgentHandle = object;

export interface SessionCreateRequest {
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly agentPreset?: string;
}

export interface SessionCreateResult {
  readonly sessionId: SessionId;
  readonly agentPreset?: string;
}

/** One durable event record as returned by `sessionController.events()` (rc.4). */
export interface SessionHistoryRecord {
  readonly type: 'event';
  readonly event: SessionEvent;
}

/** Backwards history page request (subset of DSH `SessionPageRequest`). */
export interface SessionPageRequest {
  readonly address: { readonly kind: 'session'; readonly sessionId: SessionId };
  readonly throughSeq?: number;
  readonly beforeSeq?: number;
  readonly maxMessages?: number;
  readonly turnWindow?: { readonly minMessages: number; readonly minTurns: number };
}

/** Subset of DSH `SessionEventsPage` (rc.4). */
export interface SessionEventsPage {
  readonly records: readonly SessionHistoryRecord[];
  readonly hasMore: boolean;
  readonly cursor: number;
}

export interface SessionControllerPort {
  list(request?: { readonly cursor?: string }, signal?: AbortSignal): Promise<{ readonly items: readonly SessionSummary[] }>;
  /** Real rc.4 signature: `create(request)` — no signal parameter. */
  create(request: SessionCreateRequest): Promise<SessionCreateResult>;
  /** Real rc.4 signature: `resolveAgent(sessionId)` — no signal parameter. */
  resolveAgent(sessionId: SessionId): Promise<{ readonly agent: AgentHandle } | { readonly error: unknown }>;
  prompt(request: SessionPromptRequest, signal?: AbortSignal): Promise<{ readonly accepted: true }>;
  state(request: { readonly sessionId: SessionId }, signal?: AbortSignal): Promise<SessionState>;
  /** Real rc.4 signature: `updateQueue(request)` — no signal parameter. */
  updateQueue(
    request: { readonly sessionId: SessionId; readonly itemId: string; readonly action: { readonly kind: 'remove' } },
  ): Promise<{ readonly accepted: true }>;
  /** Real rc.4 signature: `cancel(request)` — no signal parameter. */
  cancel(request: { readonly sessionId: SessionId }): Promise<{ readonly accepted: true }>;
  wait(
    request: { readonly sessionId: SessionId; readonly timeoutMs: number; readonly afterSeq: number; readonly maxMessages: number },
    signal?: AbortSignal,
  ): Promise<WaitResult>;
  observeEvent(
    request: { readonly address: { readonly kind: 'session'; readonly sessionId: SessionId } },
    signal?: AbortSignal,
  ): AsyncIterable<SessionObserveFrame>;
  /**
   * Optional cold-safe chronological history page (real `events(request, signal)`).
   * Used after `ready` to back-fill an already-open turn whose `turn/start` and
   * early inputs predate the observeEvent subscription.
   */
  events?(request: SessionPageRequest, signal?: AbortSignal): Promise<SessionEventsPage>;
  /** Optional: used only as a diagnostic fallback, never required by the executor. */
  projections?(request: { readonly sessionId: SessionId }, signal?: AbortSignal): Promise<unknown>;
}

/* -------------------------------------------------------------------------- */
/* Workspaces, titles, settings                                               */
/* -------------------------------------------------------------------------- */

export interface Workspace {
  readonly id: string;
  readonly path: string;
  readonly title?: string;
  readonly sessionIds: readonly string[];
}

export interface WorkspaceRegistryPort {
  list(): readonly Workspace[] | Promise<readonly Workspace[]>;
  readonly archivedSessionIds: readonly string[];
}

export type TitleSnapshotResult =
  | { readonly sessionId: string; readonly status: 'fulfilled'; readonly value: { readonly title?: { readonly title: string } } }
  | { readonly sessionId: string; readonly status: 'rejected'; readonly reason?: unknown };

export interface SessionQueryPort {
  readTitleSnapshots(ids: readonly string[], signal?: AbortSignal): Promise<readonly TitleSnapshotResult[]>;
}

export interface SettingsPort {
  getAllowedSessionIds(): readonly string[] | Promise<readonly string[]>;
  addAllowedSession(id: string): void | Promise<void>;
  getCurrentTarget(): string | null | undefined | Promise<string | null | undefined>;
  setCurrentTarget(id: string | null): void | Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* Local task table, pending receipt summaries, pending questions             */
/* -------------------------------------------------------------------------- */

/** Implemented by the store's task table (`list()` / `get(taskId)`). */
export interface TasksPort {
  list(): readonly TaskRecord[] | Promise<readonly TaskRecord[]>;
  get(taskId: string): TaskRecord | undefined | Promise<TaskRecord | undefined>;
}

/** Structurally identical to the store's `ReceiptSummaryRecord`. */
export interface ReceiptSummary {
  readonly delegationId: string;
  readonly taskId: string;
  readonly targetTitle: string;
  readonly status: TaskStatus;
  readonly result?: string;
  readonly summary: string;
  readonly createdAt: number;
  readonly deliveredAt?: number;
}

/** Implemented by the store's summaries section. */
export interface ReceiptsPort {
  pendingSummaries(): readonly ReceiptSummary[] | Promise<readonly ReceiptSummary[]>;
  markSummaryDelivered(delegationId: string, deliveredAt?: number): unknown;
}

/* -------------------------------------------------------------------------- */
/* Task control port (dsh_task_cancel / dsh_task_update)                       */
/* -------------------------------------------------------------------------- */

/** Local result classification of a cancellation request. */
export type TaskControlCancelOutcome = 'cancelled-active' | 'cancelled-queued' | 'terminal' | 'ambiguous' | 'not-found';

/** Result classification of a supplement delivery request. */
export type TaskControlUpdateOutcome =
  | 'steered'
  | 'no-open-turn'
  | 'queued-amended'
  | 'terminal'
  | 'ambiguous'
  | 'not-found';

/**
 * Host-side task control actions behind the two foreground control tools.
 * The tools themselves own lookup/whitelist/terminal/ambiguous wording; this
 * port only performs the action and classifies what happened locally.
 */
export interface TaskControlPort {
  cancel(taskId: string, reason: string | undefined, signal?: AbortSignal): Promise<TaskControlCancelOutcome>;
  /** 'steered' | 'no-open-turn' | 'queued-amended' | 'terminal' | 'ambiguous' | 'not-found' */
  update(taskId: string, message: string, signal?: AbortSignal): Promise<TaskControlUpdateOutcome>;
  /** Poll until the task reaches a terminal status; false on timeout. */
  waitForTerminal?(taskId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
}

/** Mirrors DSH `AskUserQuestionItem` (original payload, never a MOSS paraphrase). */
export interface AskUserQuestionOption {
  readonly label: string;
  readonly description?: string;
}

export interface AskUserQuestionItem {
  readonly id: string;
  readonly question: string;
  readonly detail?: string;
  readonly header?: string;
  readonly options?: readonly AskUserQuestionOption[];
  readonly multiSelect?: boolean;
  /** Optional presentation intent (DSH rc.4); opaque to this plugin. */
  readonly intent?: unknown;
}

/** One answer item in the DSH `user-questions/request` answer schema. */
export interface QuestionAnswerItem {
  readonly id: string;
  readonly selected: readonly string[];
  readonly custom?: string;
}

/**
 * One pending interaction as seen by the foreground answer tool.
 *
 * The Host interaction bridge is the only producer: it lists a request here
 * only after the request has actually been announced to MOSS (forwarded), and
 * removes it as soon as any side (PC UI, phone, MOSS) answers or the request
 * is cancelled/expired. `resolveQuestion` must re-check pending state so a
 * late or duplicate MOSS answer can never resolve a stale Promise.
 */
export interface PendingVoiceInteraction {
  readonly requestId: string;
  readonly kind: 'question' | 'approval';
  readonly sessionId?: string;
  readonly toolName?: string;
  /** Original questions from `user-questions/request.payload.questions`. */
  readonly questions: readonly AskUserQuestionItem[];
  /** True only when this request was actually forwarded to and announced by MOSS. */
  readonly forwardedToMoss: boolean;
  /**
   * True when DSH's timed `ask_user_question` schema issued this request: a
   * submitted answer item `{id, selected: []}` without `custom` then means the
   * user explicitly skipped that question (unlike the blocking schema).
   */
  readonly timed?: boolean;
  readonly createdAt?: number;
}

export interface QuestionResolutionPort {
  pendingInteractions(): readonly PendingVoiceInteraction[] | Promise<readonly PendingVoiceInteraction[]>;
  /**
   * Resolve the still-pending question Promise with validated answers.
   * Returns false when the request is no longer pending (answered elsewhere,
   * cancelled, expired or never forwarded).
   */
  resolveQuestion(requestId: string, answers: readonly QuestionAnswerItem[]): boolean | Promise<boolean>;
}

/* -------------------------------------------------------------------------- */
/* Tool execution context and generic MOSS function tool shape                */
/* -------------------------------------------------------------------------- */

export interface SessionToolContext {
  readonly sessions: SessionControllerPort;
  readonly workspaces: WorkspaceRegistryPort;
  readonly titles: SessionQueryPort;
  readonly settings: SettingsPort;
  readonly tasks?: TasksPort;
  readonly summaries?: ReceiptsPort;
  readonly questions?: QuestionResolutionPort;
  /** Immediate local task cancellation / in-flight supplement delivery. */
  readonly taskControl?: TaskControlPort;
  /** Per-call cancellation; forwarded to DSH controller calls. */
  readonly signal?: AbortSignal;
  /** Injectable clock for deterministic tests; epoch ms. */
  readonly now?: () => number;
}

/**
 * Foreground MOSS function tool: `{name, description, parameters}` is sent to
 * MOSS via `session.update.tools`; `execute` returns the function_call_output
 * string. Failures are returned as clear Chinese text, never thrown.
 */
export interface MossFunctionTool<Args = Record<string, unknown>> {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  execute(args: Args, ctx: SessionToolContext): Promise<string>;
}

export type { SessionId, TaskRecord, TaskStatus };
