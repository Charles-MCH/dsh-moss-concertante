/**
 * Dependency-injection ports for the target-task executor and its dynamic
 * `voice_report_progress` tool.
 *
 * The executor never imports another plugin module's implementation: the Host
 * adapts real DSH services (sessionController / workspaceRegistry /
 * sessionQuery / settings / agents / tools) to these structural contracts.
 */
import type { AgentHandle, SessionEvent } from '../sessions/ports.js';
import type { TaskRecord, TaskStatus } from '../types.js';

/* -------------------------------------------------------------------------- */
/* Executor contract                                                          */
/* -------------------------------------------------------------------------- */

export type ProgressNoticeKind = 'waiting_user' | 'approval' | 'question';

export interface ProgressReportOptions {
  /** true = commentary/播报; false/omitted = thinking. */
  readonly spoken?: boolean;
  /**
   * true = interactive notice (e.g. the waiting_user hint): spoken immediately
   * and exempt from the delegation layer's spoken-progress budget.
   */
  readonly priority?: boolean;
  /**
   * Structured identity of an interactive notice: the delegation layer emits
   * at most one priority spoken commentary per run for the same key even if
   * the texts differ. Only an actually emitted priority notice consumes it.
   */
  readonly noticeKey?: string;
  /**
   * Semantic category of the notice. The Host uses `waiting_user` to suppress
   * the generic executor hint while the interaction bridge owns (and speaks)
   * a specific approval/question notice for the same target session.
   */
  readonly noticeKind?: ProgressNoticeKind;
}

/**
 * Delegation layer progress sink. Returns true when accepted (and, for the
 * keyed priority path, persisted), false when dropped
 * (empty/duplicate/terminal/cancelled), or undefined when it did not accept
 * the report. Only a strict `true` counts as accepted. With the pre-voice
 * filter active the result may be a Promise of that boolean; callers that
 * need the outcome must await a thenable.
 */
export type ProgressReporter = (
  text: string,
  options?: ProgressReportOptions,
) => boolean | void | Promise<boolean | void>;

export interface ExecutorRunOptions {
  readonly signal: AbortSignal;
  readonly reportProgress: ProgressReporter;
  /**
   * Status sink owned by the delegation layer: called with 'waiting_user'
   * when the target session is blocked on a question/approval, and with
   * 'running' once the block clears. Final status is written by the caller.
   */
  readonly onStatus?: (status: TaskStatus, detail?: string) => void;
}

export type ExecutorFinalStatus = 'completed' | 'failed' | 'cancelled' | 'ambiguous';

export interface ExecutorResult {
  readonly status: ExecutorFinalStatus;
  readonly result?: string;
  readonly uncertainty?: string;
  /**
   * Soft warning for a `completed` result: the turn also saw input that does
   * not belong to this task. The result is still delivered, preceded by this
   * warning. Never set on failed/cancelled/ambiguous outcomes.
   */
  readonly attributionWarning?: string;
  /** Diagnostic labels of the foreign sources seen in the turn (never message bodies). */
  readonly attributionSources?: readonly string[];
}

export interface ExecutorPort {
  run(task: TaskRecord, options: ExecutorRunOptions): Promise<ExecutorResult>;
}

/* -------------------------------------------------------------------------- */
/* Agents (claim signal + turn boundary)                                      */
/* -------------------------------------------------------------------------- */

export interface AgentClaimMessage {
  readonly id?: string;
  readonly source?: { readonly rpcId?: string; readonly kind?: string } & Record<string, unknown>;
  readonly [key: string]: unknown;
}

/** Payload of DSH Cordis emit `agent/inbox/claimed` (not in observeEvent). */
export interface AgentClaimPayload {
  readonly agent: AgentHandle;
  readonly message: AgentClaimMessage;
  readonly turn: number;
}

/** Mirrors DSH `TurnBoundaryProjection` (0.3.0-rc.4). */
export interface TurnBoundary {
  readonly openTurnStartSeq: number | null;
  readonly lastStepStartSeq?: number | null;
  readonly lastStepBoundary?: { readonly kind: 'start' | 'end'; readonly seq: number } | null;
  /** Turn number of the latest `turn/start`; 0 before the first turn. */
  readonly lastTurn: number;
}

export interface AgentsPort {
  get(sessionId: string): AgentHandle | undefined;
  /**
   * DSH `agents.turnBoundaryOf(session)` reads a real `Session` object
   * (`agent.session`), never a sessionId string.
   */
  turnBoundaryOf(session: object): TurnBoundary;
  on(event: 'agent/inbox/claimed', handler: (payload: AgentClaimPayload) => void): (() => void) | void;
  /**
   * Optional synchronous Cordis `session/event` hook `(session, event)`.
   * DSH emits it in the same tick as the durable append, before the agent can
   * capture the next turn's tool step. Used to revoke `voice_report_progress`
   * on `turn/end` immediately; without it revocation falls back to the async
   * observeEvent pump.
   */
  onSessionEvent?(handler: (session: unknown, event: SessionEvent) => void): (() => void) | void;
}

/* -------------------------------------------------------------------------- */
/* Tool registry (AgentToolRegistry + ctx.tools guard/include)                 */
/* -------------------------------------------------------------------------- */

/** Execution identity handed to a DSH tool body (`ToolRunContext` subset). */
export interface ToolExec {
  readonly name: string;
  readonly arguments?: unknown;
  readonly callId?: string;
  readonly rootCallId?: string;
  /** Exact Agent on whose behalf the call runs; absent for agentless/programmatic calls. */
  readonly agent?: AgentHandle;
  readonly toolStep?: unknown;
  readonly parent?: unknown;
  readonly signal?: AbortSignal;
  readonly [key: string]: unknown;
}

export type ToolGuardResult = string | { readonly reason: string; readonly info?: unknown } | undefined;

/** DSH `ToolGuard`: receives the prepared execution before the tool body. */
export type ToolGuardFn = (exec: Readonly<ToolExec>) => ToolGuardResult;

/** DSH ToolDefinition-compatible shape for the dynamic progress tool. */
export interface ProgressToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): { readonly type: 'text'; readonly text: string }[];
  };
  execute(args: unknown, exec: ToolExec): Promise<ProgressToolValue>;
}

/** Result of one `voice_report_progress` call; only `accepted:true` means persisted. */
export interface ProgressToolValue {
  readonly accepted: boolean;
  readonly reason?: string;
}

/**
 * Adapter over one independent `AgentToolRegistry` plus the Host `ctx.tools`
 * inclusion/guard surface:
 * - `register(tool)`: register the tool in the independent registry.
 * - `include(registry)`: include that registry in `ctx.tools`; the executor
 *   passes this port itself as the opaque registry handle.
 * - `set(agent, names)`: per-Agent visible tool names (empty array revokes).
 * - `guard(fn)`: install the execution guard (defense in depth).
 */
export interface ToolRegistryPort {
  register(tool: ProgressToolDefinition): (() => void) | void;
  include(registry: unknown): (() => void) | void;
  set(agent: AgentHandle, names: readonly string[]): void;
  guard(fn: ToolGuardFn): (() => void) | void;
}

/* -------------------------------------------------------------------------- */
/* Host-side dependency bundle                                                */
/* -------------------------------------------------------------------------- */

export interface TaskExecutorDeps {
  readonly sessions: import('../sessions/ports.js').SessionControllerPort;
  readonly workspaces: import('../sessions/ports.js').WorkspaceRegistryPort;
  readonly titles: import('../sessions/ports.js').SessionQueryPort;
  readonly settings: import('../sessions/ports.js').SettingsPort;
  /** Optional dynamic-tool wiring; both must be present to install voice_report_progress. */
  readonly agents?: AgentsPort;
  readonly tools?: ToolRegistryPort;
  /** Optional fallback progress sink used when a run's reportProgress is unavailable. */
  readonly progress?: { report(taskId: string, text: string): unknown };
  /** Injectable id generator for deterministic tests. Default: crypto.randomUUID. */
  readonly randomUUID?: () => string;
  /** Injectable clock (epoch ms) for deterministic tests. */
  readonly now?: () => number;
  /** Injectable sleep (ms, signal) for deterministic tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Optional logger for best-effort diagnostics only (metadata: session id,
   * message id, error text — never message bodies). Queue cleanup failures are
   * debug-logged here and never surfaced as tool errors or probe results.
   */
  readonly logger?: { debug?(...args: unknown[]): void };
  /** clientTimeZone sent with prompt; defaults to the host's IANA zone or 'UTC'. */
  readonly clientTimeZone?: string;
  /** Per-wait timeout handed to sessionController.wait; default 30000ms. */
  readonly waitTimeoutMs?: number;
  /** maxMessages handed to sessionController.wait; default 50. */
  readonly maxMessages?: number;
  /** Default 1000ms: low-frequency re-check while waiting_user and backoff for idle races. */
  readonly pollIntervalMs?: number;
  /** Default 1500ms: how long an idle-but-unlocated prompt may take to be claimed. */
  readonly pickupGraceMs?: number;
  /** Default 1000ms: how long to wait for the event stream to catch up to state.cursor. */
  readonly catchUpTimeoutMs?: number;
  /** Default 5000ms: how long to wait for turn/end after cancel({sessionId}) was accepted. */
  readonly cancelGraceMs?: number;
  /** Default min(pollIntervalMs, 1000)ms: how often a pending cancellation gate re-reads state/turnBoundary. */
  readonly cancelGatePollMs?: number;
  /**
   * Default 300000ms since the gate was armed (not since the next task started
   * waiting): once elapsed, a still-blocked gate is NOT released — the new run
   * fails closed as ambiguous and the gate stays for manual handling.
   */
  readonly cancelGateMaxMs?: number;
  /** Whether a whitelisted blank target may execute its first turn. Default true (fresh dsh_session_create). */
  readonly allowBlankTargets?: boolean;
}

export type { AgentHandle, TaskRecord, TaskStatus };
