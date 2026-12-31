import type { TaskRecord } from '../types.js';
import type { SessionEvent } from '../sessions/ports.js';
import type { ExecutorPort, ExecutorResult, ExecutorRunOptions, TaskExecutorDeps } from './ports.js';
import { VOICE_UPDATE_SOURCE_KIND } from './turn-tracker.js';
export declare const VOICE_PROGRESS_TOOL_NAME = "concertante_backend_report_progress";
export declare const VOICE_PROGRESS_DESCRIPTION = "\u5411\u8BED\u97F3\u7528\u6237\u4E0A\u62A5\u672C\u4EFB\u52A1\u5DF2\u786E\u8BA4\u7684\u9636\u6BB5\u6027\u8FDB\u5C55\u3002\u4EC5\u5F53\u524D\u7531\u8BED\u97F3\u6D3E\u53D1\u4E14\u6B63\u5728\u6267\u884C\u7684 turn \u53EF\u7528\uFF1B\u53EA\u62A5\u7B80\u77ED\u3001\u53EF\u64AD\u62A5\u7684\u9636\u6BB5\u6027\u8FDB\u5C55\uFF0C\u4E0D\u8981\u628A\u6700\u7EC8\u7ED3\u8BBA\u6216\u4EFB\u52A1\u7ED3\u679C\u901A\u8FC7\u672C\u5DE5\u5177\u64AD\u62A5\uFF08\u4EFB\u52A1\u5373\u5C06\u5B8C\u6210\u65F6\u76F4\u63A5\u8F93\u51FA\u6700\u7EC8\u7B54\u590D\uFF0C\u7CFB\u7EDF\u4F1A\u5355\u72EC\u64AD\u62A5\u4E00\u6B21\u6700\u7EC8\u7ED3\u679C\uFF09\uFF1B\u4E0D\u5305\u542B\u63A8\u7406\u8FC7\u7A0B\u3001\u5DE5\u5177\u65E5\u5FD7\u6216\u51ED\u636E\uFF1B\u6700\u7EC8\u7ED3\u679C\u4ECD\u7531\u4EFB\u52A1\u8FD4\u56DE\u3002";
/** First 8 Unicode code points of an id (same convention as util.shortId). */
export declare function shortRef(id: string): string;
/** `[会话:<标题·短id> · 任务:<短id>]` — source label added only by the Host. */
export declare function progressSourcePrefix(title: string, sessionId: string, taskId: string): string;
export declare const MAX_PROGRESS_BODY_CHARS = 600;
/** Clamp spoken progress body to a short, speakable length (Unicode code points). */
export declare function clampProgressBody(text: string): string;
/** The prompt submitted to the target session for one task. */
export declare function buildTaskPrompt(task: Pick<TaskRecord, 'objective'>): string;
/** Spoken waiting_user hint; explicitly says the task is NOT finished. */
export declare function buildWaitingUserNotice(task: Pick<TaskRecord, 'targetTitle' | 'targetSessionId' | 'taskId'>, pendingInput: readonly string[]): string;
/** Prefix of a mid-turn voice supplement delivered through `dsh_task_update`. */
export declare const VOICE_UPDATE_PREFIX = "\u3010\u7528\u6237\u8865\u5145\u3011";
/**
 * Build the DSH `UserMessage` for a mid-turn supplement.
 *
 * Mirrors `createUserMessage({content, source})` from the DSH llm package: at
 * runtime it only assigns a fresh id + `role:'user'` and freezes the plain
 * object; it does NOT validate `source.kind`. The durable session validator
 * only requires `source.kind` to be a non-empty string, and `MessageSourceMap`
 * is explicitly merge-extensible ("consumers fall through unknown kinds").
 * The dedicated source kind carries NO rpcId: reusing the task's rpcId would
 * be recorded as a second claim (`isConflicted` -> ambiguous), and a foreign
 * `{kind:'user', rpcId:<new>}` would be classified as foreign input.
 */
export declare function createVoiceUpdateMessage(text: string): {
    readonly id: string;
    readonly role: 'user';
    readonly content: readonly {
        readonly type: 'text';
        readonly text: string;
    }[];
    readonly source: {
        readonly kind: typeof VOICE_UPDATE_SOURCE_KIND;
    };
};
export declare class TaskExecutor implements ExecutorPort {
    private readonly deps;
    private readonly active;
    /** Same-target queue gate: sessions with an unconfirmed cancellation still in flight. */
    private readonly cancelGates;
    private readonly toolDisposers;
    private toolsInstalled;
    /** True once the Host began unloading the plugin: no further target writes/cancels. */
    private disposed;
    /** Aborted by markDisposing()/dispose(); wakes in-flight waits and cleanup. */
    private readonly disposeController;
    constructor(deps: TaskExecutorDeps);
    get isDisposed(): boolean;
    /**
     * Begin Host unload without unregistering tools: reject new runs, wake all
     * in-flight waits and stop cancellation cleanup from touching the target
     * session after dispose. Safe to call multiple times.
     */
    markDisposing(): void;
    /** Unregister the dynamic tool, its guard and the registry inclusion (also begins disposing). */
    dispose(): void;
    get progressToolInstalled(): boolean;
    /** Number of executor runs currently in flight (drain diagnostics/tests). */
    get activeRuns(): number;
    /** Sessions currently held behind an unconfirmed cancellation gate. */
    pendingCancelGates(): string[];
    /** True while `sessionId` is gated (cancelling, waiting for the turn to actually end). */
    isTargetCancelling(sessionId: string): boolean;
    /**
     * Foreground `dsh_task_update`: deliver a user supplement into THIS task's
     * still-open turn. The message is inserted with `agent.steer()` (DSH
     * `send(msg, 'next-step', true)` → the Agent's `next-step` inbox) and is
     * normally claimed at the next step boundary of the same turn.
     *
     * That is NOT a guarantee that the own turn consumes it:
     *   - DSH's `preStep` claims the whole `next-step` batch before one
     *     `next-turn` item. A supplement that lands after the turn's last step
     *     stays in the inbox across `turn/end`; DSH then auto-continues a fresh
     *     turn while `inbox.hasPending`, or — if another task's prompt is
     *     already queued in `next-turn` — merges the supplement into that
     *     task's turn.
     *   - `sessionController.cancel()` calls `agent.cancel(cause, {keepInbox:true})`:
     *     cancelling the task does NOT clear the inbox, so a leftover supplement
     *     is still there for the NEXT turn (e.g. another task's prompt) to claim.
     *   - Once claimed and appended to durable history (`user/message`, an
     *     append-only log), a supplement CANNOT be retracted anymore.
     * So the fix retracts the message by id through
     * `sessionController.updateQueue({action:{kind:'remove'}})` (which locates
     * items in BOTH `next-turn` and `next-step`) whenever it is still pending:
     * immediately when the post-steer live check fails, on cancellation (before
     * and after `cancel()`), when the run reaches any terminal state, and in
     * the next task's pre-submit sweep. Removing it appends
     * `agent/inbox/spliced {target:'next-step', removedCount:1, outcome:'canceled'}`
     * and never a `user/message`; `session/queue-item-not-found` means the
     * message was already claimed/removed (nothing left to retract, debug only).
     *
     * M-1: the decision is taken on LIVE evidence only, never on the lagging
     * event tracker alone. In DSH `agent.steer()` is `send(msg, 'next-step',
     * true)`: an idle Agent opens a brand-new turn, and a running phase whose
     * abort signal is already aborted re-targets the message to `next-turn` and
     * latches `wakeRequested`, so the driver opens a fresh turn after winding
     * down. Either way that turn belongs to no TaskRecord: it cannot be
     * cancelled, has no final receipt and its result is never announced.
     * Therefore steering is refused unless:
     *   - the run was not aborted (cancellation requested) and is still in an
     *     active state (`submitting`/`active`; not `cancelling`/`finishing`),
     *   - the tracker proves this task's claimed turn is still open,
     *   - the live Agent is the one that claimed the task, `live.status ===
     *     'running'` (DSH `Agent.status`: idle/maintenance report 'idle'), and
     *   - the live turn boundary of `live.session` proves the claimed turn is
     *     still 'open' (`'unknown'`/read failure fails closed).
     * The same live check is repeated AFTER `steer()`; if the turn is no longer
     * open the supplement is reported as not delivered (never `'steered'`).
     * Because the message is already in the inbox once `steer()` returned, its
     * id is recorded in `run.pendingVoiceUpdateIds` BEFORE that post-check and
     * the failed delivery also triggers a best-effort immediate removal (the
     * later cancellation / run-end / pre-submit sweeps retry it if that fails).
     *
     * Outcomes (all existing `TaskControlUpdateOutcome` values, no new port
     * outcome was added):
     *   - `'steered'`: the supplement is in the next-step inbox of the own turn.
     *   - `'terminal'`: the tracked run for this request is ending or ended
     *     (cancel requested / `cancelling` / `finishing`): the task is no longer
     *     updatable — callers report "已结束/不可补充", never "wait until it
     *     starts".
     *   - `'no-open-turn'`: no own open turn could be proven on the live Agent,
     *     or the run is unknown/already settled.
     *
     * The supplement uses the dedicated `concertante-voice-update` source kind (no
     * rpcId), which the TurnTracker treats as own-task context — neither
     * foreign input nor a second claim.
     */
    steerTaskUpdate(requestId: string, text: string): 'steered' | 'no-open-turn' | 'terminal';
    /** Optional debug logging; metadata only, never message bodies. */
    private debug;
    /**
     * Fire-and-forget retraction of one just-steered message by id.
     * `session/queue-item-not-found` counts as success (already claimed/removed:
     * nothing pending anymore). On a successful removal the id is dropped from
     * `ids`; any other outcome leaves it for the later sweeps and only logs at
     * debug (this method is synchronous and must never throw).
     */
    private retractVoiceUpdateNow;
    /**
     * Remove one pending inbox item by id with bounded retries (same bound as
     * the cancellation queue cleanup). `session/queue-item-not-found` means the
     * item is no longer pending (already claimed into append-only history, or
     * already removed) and is reported as `gone`, never as an error. Real rc.4
     * `updateQueue(request)` takes no AbortSignal.
     */
    private removeQueueItemById;
    /**
     * M-1: real-time proof that this task's own turn is still open on the LIVE
     * Agent — independent of the asynchronous tracker/observe pump.
     *   - the run was aborted (cancellation requested) or is no longer active;
     *   - the tracker no longer proves the claimed turn open;
     *   - `live.status !== 'running'` (DSH: idle and maintenance both report
     *     'idle'; a missing/unknown status fails closed);
     *   - the live Agent's running phase was already aborted (DSH would route
     *     `steer()` to `next-turn` and latch a wake that opens a ghost turn).
     *     `phase` is an internal field of the DSH ReactLoopAgent; when it is not
     *     observable the status + boundary checks below still apply;
     *   - `turnBoundaryStatus(claimedTurn, live.session, sessionId)` is not
     *     'open' — `'closed'` and `'unknown'` both fail closed.
     */
    private liveOwnTurnOpen;
    /**
     * Bounded wait until every in-flight run has settled (used by Host dispose
     * after the delegation layer aborted them and drained its persistence).
     */
    drain(timeoutMs?: number): Promise<boolean>;
    /** Result used whenever Host unload interrupts a run: no further target access. */
    private disposedResult;
    private now;
    private installProgressTool;
    private guardProgress;
    private authorizeProgress;
    private executeProgress;
    run(task: TaskRecord, options: ExecutorRunOptions): Promise<ExecutorResult>;
    private execute;
    private hideProgressTool;
    /**
     * M17c: back-fill the durable history of the turn already open at `ready`.
     * `observeEvent` has no snapshot, so a turn opened before subscription would
     * otherwise miss its turn/start and early (possibly foreign) inputs. Reads
     * bounded `events()` pages backwards until the open turn's turn/start is
     * found, then folds from that turn/start onward into the tracker. Returns
     * true only when the open turn's start was found and folded.
     */
    private foldOpenTurnBaseline;
    /**
     * Synchronous `session/event` handler (M17a). `turn/end` of our claimed turn
     * — or the next `turn/start` of the same session — revokes the progress tool
     * immediately, so the following turn's ToolStep.capture never sees it.
     */
    private handleSessionEvent;
    private cancelGateMaxMs;
    /** Real `Session` object of a live Agent (never a sessionId string). */
    private sessionObjectOf;
    /**
     * State of the turn boundary for a gated/cancelled turn:
     *  - 'open': our turn (or, when turn is unknown, some turn) is still open;
     *  - 'closed': no turn is open, or the open turn is a different (newer) turn;
     *  - 'unknown': the boundary could not be read (read failure / no Session).
     * Callers fail safe on 'unknown' (keep the gate / treat as still active).
     */
    private turnBoundaryStatus;
    private armCancelGate;
    /**
     * Re-read the live state and the turn boundary for a gated session.
     * H4: only `running` means a turn is active — a live Agent is always
     * `active:true` (idle live Agent is `{active:true, running:false}`).
     * The gate clears only when the session is NOT running, our own prompt is
     * NOT still pending in its queue, AND the turn boundary proves our cancelled
     * turn is closed. Any read failure keeps the gate (fail safe: never enqueue
     * work behind an unconfirmed cancel).
     */
    private refreshCancelGate;
    /**
     * Hold a new run on a gated session until the gate clears or the run is
     * aborted. H5: the safety bound is measured from `gate.armedAt` (when the
     * gate was created), NOT from when this next task started waiting. Reaching
     * it returns 'timeout' and NEVER deletes/releases the gate.
     */
    private waitForCancelGate;
    private handleClaim;
    private tryClassify;
    /**
     * Retract this run's still-pending voice supplements by id: read the live
     * inbox, remove every recorded id that is still present (bounded retries),
     * drop ids confirmed gone (`removed` or `queue-item-not-found` = already
     * claimed/removed), and report the ids that are still (or cannot be proven
     * not) queued. A failed state read is not treated as "clean": removal is
     * attempted for every recorded id and any failure is reported as still
     * queued (fail closed). When `recordLingering` is set, unremovable ids are
     * remembered in the module-level map for the next task's pre-submit sweep.
     */
    private sweepKnownVoiceUpdates;
    /**
     * After `cancel()` was accepted, re-read the inbox and retry removal of this
     * run's still-pending voice supplements. If one cannot be removed and is
     * still queued (or the queue cannot prove it is gone), the cancellation is
     * NOT reported as clean: arm the same-target gate and return `ambiguous`
     * (same shape as the other unconfirmed-cancel branches). Returns `undefined`
     * when the queue is provably free of this run's supplements.
     */
    private retractVoiceUpdatesAfterCancel;
    /**
     * Pre-submit sweep (before `sessions.prompt` of a new task): retract this
     * plugin's voice supplements that are still pending from an earlier task.
     * Only two kinds are candidates, and BOTH are provably this plugin's:
     *   1. ids recorded in the module-level lingering map for this session
     *      (created by this process when a cancel/end sweep failed), and
     *   2. any `placement:'context'` inbox item whose text starts with
     *      `VOICE_UPDATE_PREFIX` (cross-process / older data).
     * User-queued (`queued`) and user-steered (`steering`) items are NEVER
     * touched. Returns `blocked` when an owned supplement still remains in the
     * queue after the bounded retries (or the queue cannot prove it is gone);
     * the caller must then NOT submit the task (fail closed, no cross-talk).
     */
    private sweepStaleVoiceUpdates;
    private finishCancellation;
}
/** Re-exported for tests that want to drive the tracker directly. */
export { TurnTracker, classifyTurn, RESULT_ATTRIBUTION_WARNING } from './turn-tracker.js';
export type { SessionEvent };
