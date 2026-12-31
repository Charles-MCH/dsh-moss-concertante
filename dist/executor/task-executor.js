/**
 * Target-task executor: runs one voice task directly in the target DSH main
 * session through the official session-controller surface, attributes the
 * outcome strictly by event ownership, handles waiting_user and cancellation,
 * and dynamically exposes `voice_report_progress` to the bound Agent's turn.
 *
 * It never trusts `wait.output` as the result, never borrows another turn's
 * text, and never throws on cancellation: an aborted signal always settles as
 * `{status:'cancelled', ...}` (or `completed` if the turn finished first).
 * Foreign input in a normally completed turn is only downgraded: the outcome
 * is `completed` with the final text plus `attributionWarning`/`attributionSources`.
 */
import { randomUUID as nodeRandomUUID } from 'node:crypto';
import { describeError } from '../sessions/tools.js';
import { checkTargetEligible, loadSessionInventory, resolveSessionTitle, } from '../sessions/whitelist.js';
import { TurnTracker, VOICE_UPDATE_SOURCE_KIND, boundOutcome, classifyTurn } from './turn-tracker.js';
export const VOICE_PROGRESS_TOOL_NAME = 'concertante_backend_report_progress';
/** Bounded attempts for queue removal / cancel() when the controller rejects transiently. */
const CANCEL_RETRY_ATTEMPTS = 3;
export const VOICE_PROGRESS_DESCRIPTION = `向语音用户上报本任务已确认的阶段性进展。仅当前由语音派发且正在执行的 turn 可用；只报简短、可播报的阶段性进展，不要把最终结论或任务结果通过本工具播报（任务即将完成时直接输出最终答复，系统会单独播报一次最终结果）；不包含推理过程、工具日志或凭据；最终结果仍由任务返回。`;
/** First 8 Unicode code points of an id (same convention as util.shortId). */
export function shortRef(id) {
    if (typeof id !== 'string' || id.length === 0)
        return '';
    return Array.from(id).slice(0, 8).join('');
}
/** `[会话:<标题·短id> · 任务:<短id>]` — source label added only by the Host. */
export function progressSourcePrefix(title, sessionId, taskId) {
    const clean = Array.from((typeof title === 'string' ? title : '').replace(/\s+/g, ' ').trim());
    const clipped = clean.length > 40 ? `${clean.slice(0, 39).join('')}…` : clean.join('');
    const label = clipped.length > 0 ? clipped : '(未命名)';
    return `[会话:${label}·${shortRef(sessionId)} · 任务:${shortRef(taskId)}]`;
}
export const MAX_PROGRESS_BODY_CHARS = 600;
/** Clamp spoken progress body to a short, speakable length (Unicode code points). */
export function clampProgressBody(text) {
    const chars = Array.from(text);
    if (chars.length <= MAX_PROGRESS_BODY_CHARS)
        return text;
    return `${chars.slice(0, MAX_PROGRESS_BODY_CHARS - 1).join('')}…`;
}
/** The prompt submitted to the target session for one task. */
export function buildTaskPrompt(task) {
    return [
        task.objective.trim(),
        '',
        '[语音任务说明]',
        '以上是语音用户当前要完成的任务，请在本会话中直接完成并给出最终答复。',
        `若需要向语音用户播报已确认的阶段性进展，可调用 ${VOICE_PROGRESS_TOOL_NAME} 工具上报简短、可公开的进展（仅在本次语音任务执行期间可用；不要包含推理过程、工具日志、凭据或密码）。`,
        `${VOICE_PROGRESS_TOOL_NAME} 只用于阶段性进展：不要把最终结论或任务结果通过它播报；任务即将完成时直接输出最终答复，不要再用 ${VOICE_PROGRESS_TOOL_NAME} 复述结果。`,
        '最终结果由系统取你本轮最后一条完整回复并单独播报一次，请直接给出最终答复。',
        '汇报时请概括重点，保持简短，超过2000码点的内容将被截断。',
    ].join('\n');
}
const PENDING_LABELS = {
    approval: '权限审批',
    question: '提问回答',
    other: '待处理交互',
};
/** Spoken waiting_user hint; explicitly says the task is NOT finished. */
export function buildWaitingUserNotice(task, pendingInput) {
    const kinds = pendingInput.length > 0 ? pendingInput : ['other'];
    const labels = [...new Set(kinds.map((kind) => PENDING_LABELS[kind] ?? kind))];
    return `${progressSourcePrefix(task.targetTitle, task.targetSessionId, task.taskId)} 需要你处理（${labels.join('、')}）：目标会话正在等待你的回答或审批，任务尚未完成。请先在界面处理，完成后任务会自动继续。`;
}
function resolveClientTimeZone() {
    try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (typeof tz === 'string' && tz.length > 0)
            return tz;
    }
    catch {
        // ignore
    }
    return 'UTC';
}
function defaultSleep(ms, signal) {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        let timer;
        const onAbort = () => {
            if (timer !== undefined)
                clearTimeout(timer);
            resolve();
        };
        timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, Math.max(0, ms));
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
function errorCode(error) {
    if (error === null || typeof error !== 'object')
        return '';
    const e = error;
    if (typeof e.code === 'string')
        return e.code;
    if (typeof e.name === 'string')
        return e.name;
    return '';
}
function isQueueItemNotFound(error) {
    const code = errorCode(error);
    if (code === 'session/queue-item-not-found')
        return true;
    return /queue-item-not-found/.test(describeError(error));
}
function isTransientWaitError(error) {
    const code = errorCode(error);
    const message = describeError(error);
    return (code === 'session/wait-timeout' ||
        code === 'session/observation-ended' ||
        /session\/wait-timeout|session\/observation-ended/.test(message));
}
function isCanceledError(error) {
    const code = errorCode(error);
    if (code === 'ABORT_ERR' || code === 'ABORTED')
        return true;
    const name = error !== null && typeof error === 'object' ? error.name : undefined;
    return name === 'AbortError';
}
class RunAborted extends Error {
    constructor() {
        super('run aborted');
        this.name = 'RunAborted';
    }
}
/**
 * True when the run was aborted by the plugin Host disposing (not by MOSS
 * cancelling the delegation). On dispose the executor must NOT touch the
 * target session anymore (no state reads, no cancel, no queue removal).
 */
function isManagerDisposedReason(reason) {
    if (reason === null || typeof reason !== 'object')
        return false;
    const candidate = reason;
    return candidate.code === 'MANAGER_DISPOSED' || candidate.message === 'MANAGER_DISPOSED';
}
/** Prefix of a mid-turn voice supplement delivered through `dsh_task_update`. */
export const VOICE_UPDATE_PREFIX = '【用户补充】';
/**
 * Voice-supplement message ids created by THIS plugin process that could not
 * be removed from the target session's inbox at cancellation or run end,
 * keyed by sessionId. The next task's pre-submit sweep retries them by id (and
 * drops an entry once the id is gone). Cross-process / older leftovers are
 * discovered from the queue content instead (`placement:'context'` + prefix).
 */
const lingeringVoiceUpdateIds = new Map();
function recordLingeringVoiceUpdate(sessionId, messageId) {
    let ids = lingeringVoiceUpdateIds.get(sessionId);
    if (!ids) {
        ids = new Set();
        lingeringVoiceUpdateIds.set(sessionId, ids);
    }
    ids.add(messageId);
}
function clearLingeringVoiceUpdate(sessionId, messageId) {
    const ids = lingeringVoiceUpdateIds.get(sessionId);
    if (!ids)
        return;
    ids.delete(messageId);
    if (ids.size === 0)
        lingeringVoiceUpdateIds.delete(sessionId);
}
/**
 * True when a pending inbox item is one of this plugin's voice supplements.
 * DSH projects non-user next-step messages into `state().queue` with
 * `placement:'context'` (a user-source next-step message is `'steering'`), and
 * the plugin's own messages always carry the `【用户补充】` text prefix. Only
 * such `'context'` items may be retracted across process boundaries; user
 * `'queued'`/`'steering'` items are never touched.
 */
function isVoiceUpdateQueueItem(item) {
    if (!item || typeof item !== 'object')
        return false;
    if (item.placement !== 'context')
        return false;
    const content = Array.isArray(item.content) ? item.content : [];
    for (const part of content) {
        if (part === null || typeof part !== 'object')
            continue;
        const candidate = part;
        if (candidate.type === 'text' && typeof candidate.text === 'string' && candidate.text.startsWith(VOICE_UPDATE_PREFIX)) {
            return true;
        }
    }
    return false;
}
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
export function createVoiceUpdateMessage(text) {
    return {
        id: nodeRandomUUID(),
        role: 'user',
        content: [{ type: 'text', text: `${VOICE_UPDATE_PREFIX}${text}` }],
        source: { kind: VOICE_UPDATE_SOURCE_KIND },
    };
}
export class TaskExecutor {
    deps;
    active = new Map();
    /** Same-target queue gate: sessions with an unconfirmed cancellation still in flight. */
    cancelGates = new Map();
    toolDisposers = [];
    toolsInstalled = false;
    /** True once the Host began unloading the plugin: no further target writes/cancels. */
    disposed = false;
    /** Aborted by markDisposing()/dispose(); wakes in-flight waits and cleanup. */
    disposeController = new AbortController();
    constructor(deps) {
        this.deps = deps;
        if (deps.tools && deps.agents)
            this.installProgressTool();
    }
    get isDisposed() {
        return this.disposed;
    }
    /**
     * Begin Host unload without unregistering tools: reject new runs, wake all
     * in-flight waits and stop cancellation cleanup from touching the target
     * session after dispose. Safe to call multiple times.
     */
    markDisposing() {
        if (this.disposed)
            return;
        this.disposed = true;
        try {
            this.disposeController.abort(new Error('EXECUTOR_DISPOSED'));
        }
        catch {
            // ignore
        }
    }
    /** Unregister the dynamic tool, its guard and the registry inclusion (also begins disposing). */
    dispose() {
        this.markDisposing();
        for (const dispose of this.toolDisposers.splice(0).reverse()) {
            try {
                dispose();
            }
            catch {
                // ignore disposer failures
            }
        }
        this.toolsInstalled = false;
    }
    get progressToolInstalled() {
        return this.toolsInstalled;
    }
    /** Number of executor runs currently in flight (drain diagnostics/tests). */
    get activeRuns() {
        return this.active.size;
    }
    /** Sessions currently held behind an unconfirmed cancellation gate. */
    pendingCancelGates() {
        return [...this.cancelGates.keys()];
    }
    /** True while `sessionId` is gated (cancelling, waiting for the turn to actually end). */
    isTargetCancelling(sessionId) {
        return this.cancelGates.has(sessionId);
    }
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
    steerTaskUpdate(requestId, text) {
        if (this.disposed)
            return 'no-open-turn';
        if (typeof requestId !== 'string' || requestId.length === 0)
            return 'no-open-turn';
        if (typeof text !== 'string' || text.trim().length === 0)
            return 'no-open-turn';
        const run = this.active.get(requestId);
        if (!run)
            return 'no-open-turn';
        // M-1: a cancellation request (the run controller aborts synchronously) or
        // a run that is already winding down is NOT updatable. Steer on an aborted
        // DSH phase is re-targeted to next-turn + latched wake, i.e. a ghost turn.
        if (run.signal.aborted || run.state === 'cancelling' || run.state === 'finishing')
            return 'terminal';
        if (run.state !== 'active' && run.state !== 'submitting')
            return 'terminal';
        const tracker = run.tracker;
        if (!tracker)
            return 'no-open-turn';
        const turn = tracker.claimedTurn;
        if (turn === undefined)
            return 'no-open-turn';
        const turnState = tracker.turns.get(turn);
        if (!turnState || turnState.claimed !== true || turnState.ended === true || tracker.isEnded(turn)) {
            return 'no-open-turn';
        }
        const agents = this.deps.agents;
        if (!agents)
            return 'no-open-turn';
        let live;
        try {
            live = agents.get(run.sessionId);
        }
        catch {
            live = undefined;
        }
        if (live === undefined || live === null)
            return 'no-open-turn';
        // Only the Agent that claimed this task may receive the steer.
        if (run.agent !== undefined && run.agent !== live)
            return 'no-open-turn';
        if (!this.liveOwnTurnOpen(run, live, turn))
            return 'no-open-turn';
        const steer = live.steer;
        if (typeof steer !== 'function')
            return 'no-open-turn';
        const message = createVoiceUpdateMessage(text.trim());
        try {
            steer.call(live, message);
        }
        catch {
            // `steer` threw: the message never entered the inbox; nothing to record.
            return 'no-open-turn';
        }
        // A successful `steer()` means the message IS in DSH's inbox now, even if
        // the own turn closes in this same tick and the post-check below fails.
        // Record ownership first so every retraction sweep can find it by id.
        run.pendingVoiceUpdateIds.add(message.id);
        // Post-check: the live state may have changed while steering (e.g. a
        // reentrant cancel from an inbox observer, or the turn ending in the same
        // tick). Never claim delivery when the own turn is no longer open.
        if (!this.liveOwnTurnOpen(run, live, turn)) {
            // The own turn can no longer claim it: retract immediately (best effort,
            // never throws). A failure leaves the id recorded for the cancellation /
            // run-end / pre-submit sweeps.
            this.retractVoiceUpdateNow(run.sessionId, message.id, run.pendingVoiceUpdateIds);
            return 'no-open-turn';
        }
        return 'steered';
    }
    /** Optional debug logging; metadata only, never message bodies. */
    debug(message, meta) {
        try {
            this.deps.logger?.debug?.(message, meta);
        }
        catch {
            // logging must never break cleanup
        }
    }
    /**
     * Fire-and-forget retraction of one just-steered message by id.
     * `session/queue-item-not-found` counts as success (already claimed/removed:
     * nothing pending anymore). On a successful removal the id is dropped from
     * `ids`; any other outcome leaves it for the later sweeps and only logs at
     * debug (this method is synchronous and must never throw).
     */
    retractVoiceUpdateNow(sessionId, messageId, ids) {
        if (this.disposed)
            return;
        let request;
        try {
            request = this.deps.sessions.updateQueue({ sessionId, itemId: messageId, action: { kind: 'remove' } });
        }
        catch (error) {
            this.debug('dsh-moss-concertante: immediate voice-update retraction failed', {
                sessionId,
                messageId,
                error: describeError(error),
            });
            return;
        }
        void Promise.resolve(request).then(() => {
            ids.delete(messageId);
        }, (error) => {
            if (isQueueItemNotFound(error)) {
                ids.delete(messageId);
                this.debug('dsh-moss-concertante: voice-update already claimed or removed', { sessionId, messageId });
                return;
            }
            this.debug('dsh-moss-concertante: immediate voice-update retraction failed', {
                sessionId,
                messageId,
                error: describeError(error),
            });
        });
    }
    /**
     * Remove one pending inbox item by id with bounded retries (same bound as
     * the cancellation queue cleanup). `session/queue-item-not-found` means the
     * item is no longer pending (already claimed into append-only history, or
     * already removed) and is reported as `gone`, never as an error. Real rc.4
     * `updateQueue(request)` takes no AbortSignal.
     */
    async removeQueueItemById(sessionId, itemId, retryDelayMs, sleepFn, shouldStop) {
        let lastError;
        for (let attempt = 0; attempt < CANCEL_RETRY_ATTEMPTS; attempt++) {
            if (shouldStop())
                return { kind: 'stopped' };
            try {
                await this.deps.sessions.updateQueue({ sessionId, itemId, action: { kind: 'remove' } });
                return { kind: 'removed' };
            }
            catch (error) {
                if (isQueueItemNotFound(error))
                    return { kind: 'gone' };
                lastError = error;
                if (attempt < CANCEL_RETRY_ATTEMPTS - 1) {
                    try {
                        await sleepFn(retryDelayMs, this.disposeController.signal);
                    }
                    catch {
                        // abort/dispose: re-checked below
                    }
                    if (shouldStop())
                        return { kind: 'stopped' };
                }
            }
        }
        const error = lastError === undefined ? 'unknown' : describeError(lastError);
        this.debug('dsh-moss-concertante: voice-update queue removal failed', { sessionId, messageId: itemId, error });
        return { kind: 'failed', error };
    }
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
    liveOwnTurnOpen(run, live, turn) {
        if (this.disposed)
            return false;
        if (run.signal.aborted)
            return false;
        if (run.state !== 'active' && run.state !== 'submitting')
            return false;
        const tracker = run.tracker;
        if (!tracker || tracker.isEnded(turn))
            return false;
        if (live.status !== 'running')
            return false;
        let phase;
        try {
            phase = live.phase;
        }
        catch {
            return false;
        }
        if (phase !== undefined && phase !== null) {
            if (typeof phase !== 'object')
                return false;
            const p = phase;
            if (p.kind === 'maintenance')
                return false;
            if (p.kind !== undefined && p.kind !== 'idle' && p.abort?.signal?.aborted === true)
                return false;
        }
        return this.turnBoundaryStatus(turn, this.sessionObjectOf(live), run.sessionId) === 'open';
    }
    /**
     * Bounded wait until every in-flight run has settled (used by Host dispose
     * after the delegation layer aborted them and drained its persistence).
     */
    async drain(timeoutMs = 5000) {
        const budget = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000;
        const deadline = Date.now() + budget;
        while (this.active.size > 0) {
            if (Date.now() >= deadline)
                return false;
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 5);
                timer.unref?.();
            });
        }
        return true;
    }
    /** Result used whenever Host unload interrupts a run: no further target access. */
    disposedResult() {
        return { status: 'cancelled', uncertainty: '插件已卸载，语音任务已中止；未对目标会话执行取消或写入操作。' };
    }
    now() {
        return typeof this.deps.now === 'function' ? this.deps.now() : Date.now();
    }
    /* ---------------------------------------------------------------------- */
    /* Dynamic voice_report_progress                                           */
    /* ---------------------------------------------------------------------- */
    installProgressTool() {
        const tools = this.deps.tools;
        const agents = this.deps.agents;
        if (!tools || !agents)
            return;
        const tool = {
            name: VOICE_PROGRESS_TOOL_NAME,
            description: VOICE_PROGRESS_DESCRIPTION,
            parameters: {
                type: 'object',
                properties: {
                    text: {
                        type: 'string',
                        description: '要播报给语音用户的简短进展正文（不要包含来源标签，Host 会自动添加 [会话:… · 任务:…] 前缀）。',
                    },
                },
                required: ['text'],
                additionalProperties: false,
            },
            output: {
                schema: {
                    type: 'object',
                    properties: {
                        accepted: { type: 'boolean' },
                        reason: { type: 'string' },
                    },
                    required: ['accepted'],
                    additionalProperties: false,
                },
                render: (_args, value) => [{ type: 'text', text: JSON.stringify(value ?? { accepted: false, reason: '工具未返回结果' }) }],
            },
            execute: async (args, exec) => this.executeProgress(args, exec),
        };
        try {
            // Stage disposers locally and roll everything back if any step fails
            // (register/include/guard), leaving no half-installed tool behind.
            const staged = [];
            const rollback = () => {
                for (const dispose of staged.splice(0).reverse()) {
                    try {
                        dispose();
                    }
                    catch {
                        // ignore rollback failures
                    }
                }
            };
            try {
                const d1 = tools.register(tool);
                if (typeof d1 === 'function')
                    staged.push(d1);
                // The port itself is the opaque registry handle; the Host adapter maps
                // it to its AgentToolRegistry when including it in ctx.tools.
                const d2 = tools.include(tools);
                if (typeof d2 === 'function')
                    staged.push(d2);
                const d3 = tools.guard((exec) => this.guardProgress(exec));
                if (typeof d3 === 'function')
                    staged.push(d3);
                this.toolDisposers.push(...staged);
                this.toolsInstalled = true;
            }
            catch {
                rollback();
                this.toolsInstalled = false;
            }
        }
        catch {
            // Without a registry the executor still runs; attribution uses events only.
            this.toolsInstalled = false;
        }
    }
    guardProgress(exec) {
        if (!exec || exec.name !== VOICE_PROGRESS_TOOL_NAME)
            return undefined;
        const auth = this.authorizeProgress(exec);
        return auth.ok ? undefined : `concertante_backend_report_progress 被拒绝：${auth.reason}`;
    }
    authorizeProgress(exec) {
        const agent = exec?.agent;
        if (agent === null || agent === undefined || (typeof agent !== 'object' && typeof agent !== 'function')) {
            return { ok: false, reason: '调用没有绑定 Agent（不能由无 Agent 的编程调用上报语音进度）' };
        }
        const agents = this.deps.agents;
        if (!agents)
            return { ok: false, reason: 'Agent 注册表不可用' };
        let run;
        for (const candidate of this.active.values()) {
            // The claim may race with the prompt RPC response: a task whose voice turn was
            // already claimed is authorized while still finishing its submission.
            if ((candidate.state === 'active' || candidate.state === 'submitting') && candidate.agent === agent) {
                run = candidate;
                break;
            }
        }
        if (!run)
            return { ok: false, reason: '当前 Agent 没有正在执行的语音任务' };
        if (run.agent !== agent)
            return { ok: false, reason: '调用者不是本任务绑定的 Agent' };
        let live;
        try {
            live = agents.get(run.sessionId);
        }
        catch {
            live = undefined;
        }
        if (live !== agent)
            return { ok: false, reason: 'Agent 已不是目标会话当前的 live Agent' };
        if (run.turn === undefined)
            return { ok: false, reason: '尚未确认本任务的语音 turn' };
        // Real turnBoundaryOf reads a Session object (agent.session); never pass a
        // sessionId string fallback.
        const agentSession = agent.session;
        if (agentSession === undefined || agentSession === null || typeof agentSession !== 'object') {
            return { ok: false, reason: '无法读取当前 turn 边界' };
        }
        let boundary;
        try {
            boundary = agents.turnBoundaryOf(agentSession);
        }
        catch {
            return { ok: false, reason: '无法读取当前 turn 边界' };
        }
        if (!boundary || boundary.openTurnStartSeq === null || boundary.openTurnStartSeq === undefined) {
            return { ok: false, reason: '当前没有进行中的 turn' };
        }
        if (boundary.lastTurn !== run.turn)
            return { ok: false, reason: '当前 turn 不属于本语音任务' };
        return { ok: true, run };
    }
    async executeProgress(args, exec) {
        const auth = this.authorizeProgress(exec);
        if (!auth.ok)
            throw new Error(`concertante_backend_report_progress 被拒绝：${auth.reason}`);
        const rawArgs = args !== null && typeof args === 'object' ? args : undefined;
        const rawText = rawArgs?.text !== undefined
            ? rawArgs.text
            : exec?.arguments !== null && typeof exec?.arguments === 'object'
                ? exec.arguments.text
                : undefined;
        if (typeof rawText !== 'string' || rawText.trim().length === 0) {
            throw new Error('concertante_backend_report_progress.text 必须是非空字符串');
        }
        const run = auth.run;
        const body = clampProgressBody(rawText.trim());
        const prefixed = `${progressSourcePrefix(run.targetTitle, run.sessionId, run.taskId)} ${body}`;
        const reporter = typeof run.reportProgress === 'function' ? run.reportProgress : undefined;
        if (reporter) {
            // M17d: only a strict `true` means the delegation layer accepted and
            // persisted the report. `false`, `undefined` or a throw is reported back
            // as accepted:false with a bounded reason — never a fake accepted:true.
            // With the pre-voice filter active the reporter returns a thenable
            // (resolved after the filter's decide + accept); await it before
            // judging, while keeping the synchronous boolean path unchanged.
            let accepted = false;
            let thrown;
            try {
                const reported = reporter(prefixed, { spoken: true });
                if (reported !== null
                    && (typeof reported === 'object' || typeof reported === 'function')
                    && typeof reported.then === 'function') {
                    accepted = (await Promise.resolve(reported)) === true;
                }
                else {
                    accepted = reported === true;
                }
            }
            catch (error) {
                thrown = error;
                accepted = false;
            }
            if (!accepted) {
                const reason = thrown !== undefined
                    ? `进展上报失败：${describeError(thrown)}`
                    : '进展未被接受（可能重复、任务已终结或已取消）';
                return { accepted: false, reason: clampProgressBody(reason) };
            }
            run.lastProgressText = prefixed;
            run.progressCalls += 1;
            return { accepted: true };
        }
        if (typeof this.deps.progress?.report === 'function') {
            try {
                const result = await this.deps.progress.report(run.taskId, prefixed);
                if (result === false) {
                    return { accepted: false, reason: '进展未被接受（可能重复、任务已终结或已取消）' };
                }
            }
            catch (error) {
                return { accepted: false, reason: clampProgressBody(`进展上报失败：${describeError(error)}`) };
            }
            run.lastProgressText = prefixed;
            run.progressCalls += 1;
            return { accepted: true };
        }
        return { accepted: false, reason: '进展上报通道不可用' };
    }
    /* ---------------------------------------------------------------------- */
    /* run                                                                     */
    /* ---------------------------------------------------------------------- */
    async run(task, options) {
        const outcome = await this.execute(task, options);
        // M17e: every outcome is bounded in Unicode code points before it can be
        // persisted on the task record or returned over RPC.
        return boundOutcome(outcome);
    }
    async execute(task, options) {
        const deps = this.deps;
        const sessions = deps.sessions;
        const taskSignal = options?.signal;
        const reportProgress = typeof options?.reportProgress === 'function' ? options.reportProgress : () => false;
        const onStatus = typeof options?.onStatus === 'function' ? options.onStatus : undefined;
        // fix-c: 'waiting_credential' is reported through the manager credential
        // reminder chain (delegation.reportActiveStatus); the executor only passes
        // statuses through. After abort it never calls this sink (the terminal
        // status belongs to the delegation layer).
        const safeOnStatus = (status, detail) => {
            try {
                onStatus?.(status, detail);
            }
            catch {
                // status sink failures must not break the executor
            }
        };
        if (this.disposed)
            return this.disposedResult();
        if (!taskSignal)
            return { status: 'failed', uncertainty: '任务缺少取消信号（signal），无法安全执行。' };
        if (!task || typeof task !== 'object' || typeof task.targetSessionId !== 'string' || task.targetSessionId.length === 0) {
            return { status: 'failed', uncertainty: '任务缺少有效的目标会话。' };
        }
        if (typeof task.objective !== 'string' || task.objective.trim().length === 0) {
            return { status: 'failed', uncertainty: '任务目标为空，无法提交给目标会话。' };
        }
        if (taskSignal.aborted) {
            return { status: 'cancelled', uncertainty: '任务在提交前已取消，未向目标会话写入任何内容。' };
        }
        // M17f: also wake on Host unload, so no wait hangs past dispose.
        const signal = combineSignals(taskSignal, this.disposeController.signal);
        const preSubmitCancelled = () => ({
            status: 'cancelled',
            uncertainty: '任务在提交前已取消，未向目标会话写入任何内容。',
        });
        const sessionId = task.targetSessionId;
        // Same-target queue gate: a task for a session whose earlier cancellation
        // could not be confirmed waits here until the session is really quiescent.
        // H5: the bound is measured from gate.armedAt; reaching it NEVER releases
        // the gate — the new task fails closed (ambiguous) and the gate is kept.
        if (this.cancelGates.has(sessionId)) {
            const gateOutcome = await this.waitForCancelGate(sessionId, signal);
            if (this.disposed)
                return this.disposedResult();
            if (gateOutcome === 'timeout' && this.cancelGates.has(sessionId)) {
                const maxMs = this.cancelGateMaxMs();
                return {
                    status: 'ambiguous',
                    uncertainty: `目标会话上一任务的取消尚未确认：该会话的取消门禁自建立起已超过等待上限 ${maxMs}ms，但仍未确认目标 turn 已结束。为避免与可能仍在运行的 turn 并发，本次任务未提交；门禁已保留，需人工到目标会话确认后再处理。`,
                };
            }
            if (signal.aborted) {
                return this.disposed ? this.disposedResult() : preSubmitCancelled();
            }
        }
        const toolCtx = {
            sessions,
            workspaces: deps.workspaces,
            titles: deps.titles,
            settings: deps.settings,
            signal,
            ...(deps.now ? { now: deps.now } : {}),
        };
        /* 1. resolveAgent + re-validate whitelist/archived/origin/(blank optional) */
        let resolved;
        try {
            // Real rc.4 resolveAgent(sessionId) takes no AbortSignal.
            resolved = await sessions.resolveAgent(sessionId);
        }
        catch (error) {
            if (this.disposed)
                return this.disposedResult();
            if (signal.aborted || isCanceledError(error)) {
                return preSubmitCancelled();
            }
            return { status: 'failed', uncertainty: `无法解析目标会话的 Agent：${describeError(error)}` };
        }
        if (this.disposed)
            return this.disposedResult();
        if (signal.aborted)
            return preSubmitCancelled();
        if (!resolved || !('agent' in resolved) || resolved.agent === null || typeof resolved.agent !== 'object') {
            const detail = resolved && 'error' in resolved ? describeError(resolved.error) : '目标会话没有可用的 live Agent';
            return { status: 'failed', uncertainty: `无法在目标会话执行：${detail}` };
        }
        let inventory;
        try {
            inventory = await loadSessionInventory(toolCtx);
        }
        catch (error) {
            if (this.disposed)
                return this.disposedResult();
            if (signal.aborted || isCanceledError(error)) {
                return preSubmitCancelled();
            }
            return { status: 'failed', uncertainty: `无法校验目标会话权限：${describeError(error)}` };
        }
        if (this.disposed)
            return this.disposedResult();
        if (signal.aborted)
            return preSubmitCancelled();
        const eligibility = checkTargetEligible(inventory, sessionId, { allowBlank: deps.allowBlankTargets !== false });
        if (!eligibility.ok)
            return { status: 'failed', uncertainty: `无法在目标会话执行：${eligibility.reason}。` };
        const targetRow = eligibility.row;
        let targetTitle = typeof task.targetTitle === 'string' && task.targetTitle.trim().length > 0 ? task.targetTitle.trim() : '';
        if (targetTitle.length === 0) {
            try {
                targetTitle = await resolveSessionTitle({ ...toolCtx, signal }, targetRow);
            }
            catch (error) {
                // Never swallow AbortError: a cancelled title fallback aborts the run.
                if (this.disposed)
                    return this.disposedResult();
                if (signal.aborted || isCanceledError(error))
                    return preSubmitCancelled();
                targetTitle = '(未命名)';
            }
        }
        if (this.disposed)
            return this.disposedResult();
        if (signal.aborted)
            return preSubmitCancelled();
        // 5. Pre-submit sweep: before a new task is enqueued, retract this
        //    plugin's voice supplements that are still pending from an earlier
        //    (ended/cancelled) task. `sessionController.cancel()` keeps the inbox
        //    (`keepInbox:true`), and DSH's preStep claims the whole next-step
        //    batch ahead of a next-turn item, so a leftover supplement would become
        //    the first input of THIS task's turn. Only provably-owned voice
        //    supplements are removed (lingering ids from this process, or
        //    `placement:'context'` + `VOICE_UPDATE_PREFIX`); user `queued` /
        //    `steering` items are never touched. If one cannot be removed, fail
        //    closed and do NOT submit the new task.
        {
            const sweepSleep = deps.sleep ?? defaultSleep;
            const sweepRetryDelayMs = Math.max(0, Math.min(deps.pollIntervalMs ?? 1000, 100));
            const swept = await this.sweepStaleVoiceUpdates(sessionId, signal, sweepSleep, sweepRetryDelayMs);
            if (this.disposed)
                return this.disposedResult();
            if (signal.aborted)
                return preSubmitCancelled();
            if (swept === 'blocked') {
                return {
                    status: 'ambiguous',
                    uncertainty: '会话里残留一条属于已结束/已取消任务的补充说明，未能移除；为避免串台未启动本次任务，请稍后重试。',
                };
            }
        }
        const resolvedAgent = resolved.agent;
        void resolvedAgent; // identity is confirmed again by the claim signal / agents.get.
        /* 2. subscribe observeEvent before submitting, consume to ready */
        const makeRequestId = deps.randomUUID ?? nodeRandomUUID;
        const requestId = `voice-${makeRequestId()}`;
        const tracker = new TurnTracker(requestId);
        const activeRun = {
            rpcId: requestId,
            taskId: task.taskId,
            sessionId,
            targetTitle,
            state: 'submitting',
            signal,
            reportProgress,
            tracker,
            progressCalls: 0,
            pendingVoiceUpdateIds: new Set(),
        };
        this.active.set(requestId, activeRun);
        const watchAbort = new AbortController();
        let pumpError;
        let pump;
        let iterator;
        let claimDisposer;
        let sessionEventDisposer;
        let runStillActive = true;
        let ready = false;
        let resolveReady = () => { };
        const readyPromise = new Promise((resolve) => {
            resolveReady = resolve;
        });
        // The pump pauses after `ready` until the ready-time state and the open
        // turn's baseline history have been folded (M17c), so history events and
        // live frames are applied in a single consistent order.
        let releasePumpGate = () => { };
        const pumpGate = new Promise((resolve) => {
            releasePumpGate = resolve;
        });
        let pumpGateReleased = false;
        const releasePump = () => {
            if (pumpGateReleased)
                return;
            pumpGateReleased = true;
            releasePumpGate();
        };
        let submitted = false;
        let inWaiting = false;
        let waitingNoticeKey;
        const sleepFn = deps.sleep ?? defaultSleep;
        const pollMs = deps.pollIntervalMs ?? 1000;
        const pickupGraceMs = deps.pickupGraceMs ?? 1500;
        const catchUpMs = deps.catchUpTimeoutMs ?? 1000;
        const cancelGraceMs = deps.cancelGraceMs ?? 5000;
        try {
            let iterable;
            try {
                iterable = sessions.observeEvent({ address: { kind: 'session', sessionId } }, watchAbort.signal);
                iterator = iterable[Symbol.asyncIterator]();
            }
            catch (error) {
                return { status: 'failed', uncertainty: `无法订阅目标会话事件：${describeError(error)}` };
            }
            // M17a: synchronous `session/event` hook — revoke the progress tool on
            // turn/end in the same tick (before the next turn's ToolStep.capture),
            // not merely when the async observeEvent pump gets around to it.
            if (deps.agents && typeof deps.agents.onSessionEvent === 'function') {
                try {
                    const maybeDispose = deps.agents.onSessionEvent((session, event) => {
                        this.handleSessionEvent(session, event, activeRun);
                    });
                    if (typeof maybeDispose === 'function')
                        sessionEventDisposer = maybeDispose;
                }
                catch {
                    // Optional fast path; the pump below still revokes on turn/end.
                }
            }
            if (deps.agents) {
                try {
                    const maybeDispose = deps.agents.on('agent/inbox/claimed', (payload) => {
                        // A hook that could not be disposed must not act after the run ended.
                        if (!runStillActive)
                            return;
                        this.handleClaim(payload, activeRun, tracker, task);
                    });
                    if (typeof maybeDispose === 'function')
                        claimDisposer = maybeDispose;
                }
                catch {
                    // Optional dynamic-tool wiring; attribution also works via user/message rpcId.
                }
            }
            pump = (async () => {
                try {
                    while (true) {
                        const next = await iterator.next();
                        if (next.done)
                            break;
                        const frame = next.value;
                        if (!frame || typeof frame !== 'object')
                            continue;
                        if (frame.type === 'ready') {
                            ready = true;
                            resolveReady();
                            await pumpGate;
                            continue;
                        }
                        if (frame.type === 'event') {
                            tracker.handleEvent(frame.event);
                            // turn/end 立即回收动态工具（撤销对本 Agent 下一步生效）。
                            if (frame.event?.type === 'turn/end' && activeRun.turn !== undefined && activeRun.agent) {
                                const endedTurn = frame.event.data?.turn;
                                if (endedTurn === activeRun.turn)
                                    this.hideProgressTool(activeRun.agent);
                            }
                        }
                    }
                }
                catch (error) {
                    if (!watchAbort.signal.aborted)
                        pumpError = error;
                }
                finally {
                    releasePump();
                    if (!ready) {
                        ready = true;
                        resolveReady();
                    }
                    if (!watchAbort.signal.aborted && pumpError === undefined) {
                        pumpError = new Error('事件订阅意外结束');
                        tracker.notify();
                    }
                }
            })();
            const readyOk = await awaitReady(readyPromise, signal);
            if (!readyOk || signal.aborted)
                throw new RunAborted();
            if (pumpError !== undefined) {
                releasePump();
                return { status: 'ambiguous', uncertainty: `无法订阅目标会话事件，无法确认结果归属：${describeError(pumpError)}` };
            }
            /* baseline from state.cursor after ready, before prompt */
            let baseline = -1;
            let initialState;
            try {
                initialState = await sessions.state({ sessionId }, signal);
                baseline = typeof initialState?.cursor === 'number' ? initialState.cursor : -1;
            }
            catch (error) {
                if (signal.aborted || isCanceledError(error))
                    throw new RunAborted();
                throw new Error(`读取目标会话基线失败：${describeError(error)}`);
            }
            if (signal.aborted)
                throw new RunAborted();
            // M17c: observeEvent delivers only events after `ready`. A turn that was
            // already open at ready has its turn/start and early (possibly foreign)
            // inputs outside the stream; back-fill that open turn's durable history
            // before prompting. Failure to read it is not fatal: any own input later
            // landing in a turn whose start we never saw is flagged unverified and
            // fails closed as ambiguous in classifyTurn.
            const boundaryAtReady = this.turnBoundaryStatus(undefined, undefined, sessionId);
            const openAtReady = initialState?.running === true || boundaryAtReady === 'open';
            if (openAtReady) {
                try {
                    await this.foldOpenTurnBaseline(sessionId, baseline, tracker, signal);
                }
                catch (error) {
                    if (signal.aborted || isCanceledError(error))
                        throw new RunAborted();
                    // fall through: tracker's unverified-input flag is the safety net
                }
                if (signal.aborted)
                    throw new RunAborted();
            }
            releasePump();
            /* 3. prompt in queue mode only; accepted only means enqueued */
            task.rpcId = requestId;
            const clientTimeZone = deps.clientTimeZone ?? resolveClientTimeZone();
            const promptText = buildTaskPrompt(task);
            let promptResult;
            try {
                promptResult = await sessions.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }], clientTimeZone }, signal);
            }
            catch (error) {
                if (signal.aborted || isCanceledError(error))
                    throw new RunAborted();
                throw new Error(`提交任务失败：${describeError(error)}`);
            }
            // Once prompt() returned, the input may already sit in DSH's inbox even if the
            // signal aborted in the same tick: cancellation must still clean it up.
            submitted = true;
            if (signal.aborted)
                throw new RunAborted();
            if (!promptResult || promptResult.accepted !== true) {
                throw new Error('提交任务失败：DSH 未确认 accepted:true');
            }
            if (activeRun.state === 'submitting')
                activeRun.state = 'active';
            /* 4./5. wait loop */
            while (true) {
                if (signal.aborted)
                    throw new RunAborted();
                if (pumpError !== undefined) {
                    const ended = this.tryClassify(tracker, false);
                    if (ended)
                        return ended;
                    return { status: 'ambiguous', uncertainty: `会话事件订阅中断，无法确认结果归属：${describeError(pumpError)}` };
                }
                let res;
                try {
                    res = await sessions.wait({ sessionId, timeoutMs: deps.waitTimeoutMs ?? 30000, afterSeq: baseline, maxMessages: deps.maxMessages ?? 50 }, signal);
                }
                catch (error) {
                    if (signal.aborted || isCanceledError(error))
                        throw new RunAborted();
                    if (isTransientWaitError(error)) {
                        // wait-timeout / observation-ended: only the wait ended; the task did not.
                        // If we were waiting for a user, a timeout means re-arm; stay in waiting state.
                        continue;
                    }
                    throw new Error(`等待目标会话失败：${describeError(error)}`);
                }
                if (signal.aborted)
                    throw new RunAborted();
                if (!res || typeof res.reason !== 'string')
                    continue;
                const state = res.state;
                if (res.reason === 'input-required') {
                    const pending = Array.isArray(state?.pendingInput) ? state.pendingInput : [];
                    const kinds = pending.length > 0 ? pending.join(',') : 'other';
                    if (!inWaiting) {
                        inWaiting = true;
                        safeOnStatus('waiting_user', kinds);
                    }
                    else if (waitingNoticeKey !== kinds && waitingNoticeKey !== undefined) {
                        // pending category changed; let the delegation layer refresh the status detail.
                        safeOnStatus('waiting_user', kinds);
                    }
                    if (waitingNoticeKey !== kinds) {
                        waitingNoticeKey = kinds;
                        try {
                            reportProgress(buildWaitingUserNotice(task, pending.length > 0 ? pending : ['other']), {
                                spoken: true,
                                priority: true,
                                noticeKind: 'waiting_user',
                            });
                        }
                        catch {
                            // progress failures are the delegation layer's drop semantics, never fatal here.
                        }
                    }
                    // Wait for a resolving durable event or a low-frequency re-check, then re-arm wait.
                    await tracker.waitForEvent((event) => event.type === 'approval/decided' || event.type === 'tool/result', { timeoutMs: pollMs, signal });
                    if (signal.aborted)
                        throw new RunAborted();
                    continue;
                }
                if (res.reason === 'timeout') {
                    // A timeout only ends the wait. If the state still reports a pending
                    // approval/question, stay in waiting_user instead of flapping status.
                    const stillPending = Array.isArray(state?.pendingInput) && state.pendingInput.length > 0;
                    if (inWaiting && stillPending)
                        continue;
                    if (inWaiting) {
                        inWaiting = false;
                        waitingNoticeKey = undefined;
                        safeOnStatus('running');
                    }
                    continue;
                }
                // idle: any waiting_user block has cleared.
                if (inWaiting) {
                    inWaiting = false;
                    waitingNoticeKey = undefined;
                    safeOnStatus('running');
                }
                // res.reason === 'idle'
                const stateCursor = typeof state?.cursor === 'number' ? state.cursor : baseline;
                const caughtUp = await tracker.waitFor(() => tracker.lastSeq >= stateCursor, { timeoutMs: catchUpMs, signal });
                if (signal.aborted)
                    throw new RunAborted();
                if (pumpError !== undefined)
                    continue;
                const located = tracker.targetTurn();
                if (located !== undefined) {
                    const outcome = classifyTurn(tracker.facts(located), { cancelRequested: false });
                    if (outcome)
                        return outcome;
                    if (!caughtUp)
                        continue;
                    // Located but not ended although the session reports idle: brief backoff, then re-arm wait.
                    await sleepFn(pollMs, signal);
                    if (signal.aborted)
                        throw new RunAborted();
                    continue;
                }
                // H4: only `running` says a turn is active. A live Agent is always
                // `active:true`, even when idle (`{active:true, running:false}`).
                const running = state?.running === true;
                const queuedOwn = Array.isArray(state?.queue) && state.queue.some((item) => item && item.rpcId === requestId);
                if (running)
                    continue;
                if (queuedOwn) {
                    // Still in the inbox: give the Agent a moment to claim it (claim is a Cordis emit, not in the stream).
                    await tracker.waitFor(() => tracker.targetTurn() !== undefined, { timeoutMs: pickupGraceMs, signal });
                    if (signal.aborted)
                        throw new RunAborted();
                    if (tracker.targetTurn() !== undefined)
                        continue;
                    let again;
                    try {
                        again = await sessions.state({ sessionId }, signal);
                    }
                    catch (error) {
                        if (signal.aborted || isCanceledError(error))
                            throw new RunAborted();
                        again = undefined;
                    }
                    if (signal.aborted)
                        throw new RunAborted();
                    if (again?.running === true)
                        continue;
                    if (Array.isArray(again?.queue) && again.queue.some((item) => item && item.rpcId === requestId)) {
                        await sleepFn(Math.min(pollMs, 100), signal);
                        if (signal.aborted)
                            throw new RunAborted();
                        continue;
                    }
                    return { status: 'failed', uncertainty: '任务输入仍留在目标会话的队列中但会话处于空闲，任务未能开始执行。' };
                }
                // Idle, not queued and not yet located: prompt may not have been picked up yet.
                await tracker.waitFor(() => tracker.targetTurn() !== undefined, { timeoutMs: pickupGraceMs, signal });
                if (signal.aborted)
                    throw new RunAborted();
                if (tracker.targetTurn() !== undefined)
                    continue;
                if (pumpError !== undefined)
                    continue;
                let again;
                try {
                    again = await sessions.state({ sessionId }, signal);
                }
                catch (error) {
                    if (signal.aborted || isCanceledError(error))
                        throw new RunAborted();
                    again = undefined;
                }
                if (signal.aborted)
                    throw new RunAborted();
                if (again?.running === true)
                    continue;
                if (Array.isArray(again?.queue) && again.queue.some((item) => item && item.rpcId === requestId))
                    continue;
                if (tracker.targetTurn() !== undefined)
                    continue;
                return { status: 'failed', uncertainty: '任务输入未被目标会话接收或已被丢弃（未观察到归属于本任务的 turn）。' };
            }
        }
        catch (error) {
            if (error instanceof RunAborted || signal.aborted || isCanceledError(error)) {
                activeRun.state = 'cancelling';
                return await this.finishCancellation({
                    task,
                    sessionId,
                    signal,
                    tracker,
                    activeRun,
                    requestId,
                    submitted,
                    sleepFn,
                    pollMs,
                    pickupGraceMs,
                    catchUpMs,
                    cancelGraceMs,
                    safeOnStatus,
                });
            }
            const ended = this.tryClassify(tracker, false);
            if (ended)
                return ended;
            return { status: 'failed', uncertainty: `任务执行异常：${describeError(error)}` };
        }
        finally {
            activeRun.state = 'finishing';
            runStillActive = false;
            releasePump();
            try {
                sessionEventDisposer?.();
            }
            catch {
                // ignore
            }
            try {
                claimDisposer?.();
            }
            catch {
                // ignore
            }
            if (activeRun.agent)
                this.hideProgressTool(activeRun.agent);
            try {
                watchAbort.abort();
            }
            catch {
                // ignore
            }
            try {
                if (iterator && typeof iterator.return === 'function')
                    await iterator.return();
            }
            catch {
                // ignore
            }
            try {
                if (pump)
                    await pump;
            }
            catch {
                // ignore
            }
            // 4. Run-end sweep: on ANY terminal outcome (completed/failed/cancelled/
            //    ambiguous), retract the voice supplements this run steered whose ids
            //    are still recorded. Covers a supplement that arrived after the
            //    turn's last step without cancellation: otherwise DSH would
            //    auto-continue a ghost turn (inbox.hasPending) or a later task's turn
            //    would claim it. A message already claimed into history returns
            //    queue-item-not-found and is only debug-logged; unremovable ids stay
            //    in the module-level lingering map for the next pre-submit sweep.
            try {
                const shouldStop = () => this.disposed || isManagerDisposedReason(signal.reason);
                if (!shouldStop() && activeRun.pendingVoiceUpdateIds.size > 0) {
                    await this.sweepKnownVoiceUpdates({
                        sessionId,
                        ids: activeRun.pendingVoiceUpdateIds,
                        cleanup: this.disposeController.signal,
                        sleepFn,
                        retryDelayMs: Math.max(0, Math.min(pollMs, 100)),
                        shouldStop,
                        recordLingering: true,
                    });
                }
            }
            catch (error) {
                this.debug('dsh-moss-concertante: voice-update run-end sweep failed', { sessionId, error: describeError(error) });
            }
            this.active.delete(requestId);
        }
    }
    /* ---------------------------------------------------------------------- */
    /* helpers                                                                 */
    /* ---------------------------------------------------------------------- */
    hideProgressTool(agent) {
        try {
            this.deps.tools?.set(agent, []);
        }
        catch {
            // revocation is best effort here; the agents.get/turnBoundary guard still denies execution.
        }
    }
    /**
     * M17c: back-fill the durable history of the turn already open at `ready`.
     * `observeEvent` has no snapshot, so a turn opened before subscription would
     * otherwise miss its turn/start and early (possibly foreign) inputs. Reads
     * bounded `events()` pages backwards until the open turn's turn/start is
     * found, then folds from that turn/start onward into the tracker. Returns
     * true only when the open turn's start was found and folded.
     */
    async foldOpenTurnBaseline(sessionId, cursor, tracker, signal) {
        const sessions = this.deps.sessions;
        if (typeof sessions.events !== 'function')
            return false;
        const MAX_PAGES = 8;
        const MAX_RECORDS = 2000;
        const collected = [];
        let beforeSeq;
        let foundStart = false;
        for (let page = 0; page < MAX_PAGES && !foundStart; page++) {
            if (signal.aborted)
                return false;
            let res;
            try {
                res = await sessions.events.call(sessions, {
                    address: { kind: 'session', sessionId },
                    throughSeq: cursor,
                    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
                    maxMessages: 200,
                    ...(page === 0 ? { turnWindow: { minMessages: 1, minTurns: 1 } } : {}),
                }, signal);
            }
            catch (error) {
                if (signal.aborted || isCanceledError(error))
                    return false;
                return false;
            }
            if (signal.aborted)
                return false;
            const records = Array.isArray(res?.records) ? res.records : [];
            const pageEvents = [];
            for (const record of records) {
                if (!record || typeof record !== 'object')
                    continue;
                const r = record;
                const ev = r.type === 'event' ? r.event : undefined;
                if (ev && typeof ev === 'object' && typeof ev.type === 'string') {
                    pageEvents.push(ev);
                }
            }
            if (pageEvents.length === 0)
                break;
            collected.unshift(...pageEvents);
            if (collected.length > MAX_RECORDS)
                return false;
            if (collected.some((event) => event.type === 'turn/start')) {
                foundStart = true;
                break;
            }
            const seqs = pageEvents
                .map((event) => (typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : undefined))
                .filter((seq) => seq !== undefined);
            if (seqs.length === 0 || res?.hasMore !== true)
                break;
            const earliest = Math.min(...seqs);
            if (beforeSeq !== undefined && earliest >= beforeSeq)
                break;
            beforeSeq = earliest;
        }
        if (!foundStart)
            return false;
        // Stable chronological order by seq when available (records are already
        // chronological within each page; pages were prepended in order).
        const seqOf = (event) => (typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : -1);
        collected.sort((a, b) => seqOf(a) - seqOf(b));
        let lastTurnStart = -1;
        for (let index = collected.length - 1; index >= 0; index--) {
            if (collected[index].type === 'turn/start') {
                lastTurnStart = index;
                break;
            }
        }
        if (lastTurnStart < 0)
            return false;
        for (let index = lastTurnStart; index < collected.length; index++) {
            if (signal.aborted)
                return false;
            tracker.handleEvent(collected[index]);
        }
        return true;
    }
    /**
     * Synchronous `session/event` handler (M17a). `turn/end` of our claimed turn
     * — or the next `turn/start` of the same session — revokes the progress tool
     * immediately, so the following turn's ToolStep.capture never sees it.
     */
    handleSessionEvent(session, event, run) {
        if (!event || typeof event !== 'object')
            return;
        if (event.type !== 'turn/end' && event.type !== 'turn/start')
            return;
        const agent = run.agent;
        if (agent === undefined || agent === null || typeof agent !== 'object')
            return;
        if (this.disposed || run.state === 'finishing')
            return;
        if (!sessionMatchesAgent(session, agent, run.sessionId))
            return;
        const data = event.data !== null && typeof event.data === 'object' && !Array.isArray(event.data)
            ? event.data
            : {};
        const eventTurn = typeof data.turn === 'number' && Number.isFinite(data.turn) ? data.turn : undefined;
        if (event.type === 'turn/end') {
            if (run.turn !== undefined && eventTurn !== undefined && eventTurn !== run.turn)
                return;
            this.hideProgressTool(agent);
            return;
        }
        // A new turn opening for this session means our turn is over (even if its
        // turn/end frame was missed): hide before the new turn captures tools.
        if (run.turn !== undefined && (eventTurn === undefined || eventTurn !== run.turn)) {
            this.hideProgressTool(agent);
        }
    }
    /* ---------------------------------------------------------------------- */
    /* Cancellation gate (cancel accepted != turn ended)                       */
    /* ---------------------------------------------------------------------- */
    cancelGateMaxMs() {
        const raw = this.deps.cancelGateMaxMs ?? 300_000;
        return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 300_000;
    }
    /** Real `Session` object of a live Agent (never a sessionId string). */
    sessionObjectOf(agent) {
        if (agent === null || agent === undefined || typeof agent !== 'object')
            return undefined;
        const session = agent.session;
        return session !== null && session !== undefined && typeof session === 'object' ? session : undefined;
    }
    /**
     * State of the turn boundary for a gated/cancelled turn:
     *  - 'open': our turn (or, when turn is unknown, some turn) is still open;
     *  - 'closed': no turn is open, or the open turn is a different (newer) turn;
     *  - 'unknown': the boundary could not be read (read failure / no Session).
     * Callers fail safe on 'unknown' (keep the gate / treat as still active).
     */
    turnBoundaryStatus(turn, sessionHint, sessionId) {
        const agents = this.deps.agents;
        if (!agents)
            return 'closed';
        let session = sessionHint !== null && sessionHint !== undefined && typeof sessionHint === 'object'
            ? sessionHint
            : this.sessionObjectOf(agents.get(sessionId));
        if (session === undefined) {
            // No live Agent -> no live turn boundary exists.
            return 'closed';
        }
        let boundary;
        try {
            boundary = agents.turnBoundaryOf(session);
        }
        catch {
            return 'unknown';
        }
        if (!boundary || typeof boundary !== 'object')
            return 'unknown';
        const open = boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq !== undefined;
        if (!open)
            return 'closed';
        if (turn !== undefined && typeof boundary.lastTurn === 'number' && boundary.lastTurn !== turn)
            return 'closed';
        return 'open';
    }
    armCancelGate(sessionId, turn, agent, rpcId) {
        const agents = this.deps.agents;
        let liveAgent = agent;
        if ((liveAgent === undefined || liveAgent === null) && agents) {
            try {
                liveAgent = agents.get(sessionId);
            }
            catch {
                liveAgent = undefined;
            }
        }
        this.cancelGates.set(sessionId, {
            sessionId,
            turn,
            rpcId,
            session: this.sessionObjectOf(liveAgent),
            armedAt: this.now(),
            state: 'cancelling',
        });
    }
    /**
     * Re-read the live state and the turn boundary for a gated session.
     * H4: only `running` means a turn is active — a live Agent is always
     * `active:true` (idle live Agent is `{active:true, running:false}`).
     * The gate clears only when the session is NOT running, our own prompt is
     * NOT still pending in its queue, AND the turn boundary proves our cancelled
     * turn is closed. Any read failure keeps the gate (fail safe: never enqueue
     * work behind an unconfirmed cancel).
     */
    async refreshCancelGate(sessionId) {
        const gate = this.cancelGates.get(sessionId);
        if (!gate)
            return false;
        let stateBlocked = true;
        let ownStillQueued = false;
        try {
            const st = await this.deps.sessions.state({ sessionId }, this.disposeController.signal);
            if (st) {
                stateBlocked = st.running === true;
                ownStillQueued = Array.isArray(st.queue) && st.queue.some((item) => item && item.rpcId === gate.rpcId);
            }
        }
        catch {
            stateBlocked = true;
        }
        if (stateBlocked || ownStillQueued)
            return true;
        // 'open' or 'unknown' both keep the gate (read failures fail safe).
        const boundary = this.turnBoundaryStatus(gate.turn, gate.session, sessionId);
        if (boundary !== 'closed')
            return true;
        this.cancelGates.delete(sessionId);
        return false;
    }
    /**
     * Hold a new run on a gated session until the gate clears or the run is
     * aborted. H5: the safety bound is measured from `gate.armedAt` (when the
     * gate was created), NOT from when this next task started waiting. Reaching
     * it returns 'timeout' and NEVER deletes/releases the gate.
     */
    async waitForCancelGate(sessionId, signal) {
        const pollRaw = this.deps.cancelGatePollMs ?? Math.min(this.deps.pollIntervalMs ?? 1000, 1000);
        const pollMs = typeof pollRaw === 'number' && Number.isFinite(pollRaw) && pollRaw > 0 ? pollRaw : 10;
        const maxMs = this.cancelGateMaxMs();
        const sleepFn = this.deps.sleep ?? defaultSleep;
        while (true) {
            const gate = this.cancelGates.get(sessionId);
            if (!gate)
                return 'cleared';
            if (signal?.aborted || this.disposed)
                return 'aborted';
            const stillBlocked = await this.refreshCancelGate(sessionId);
            if (!this.cancelGates.has(sessionId))
                return 'cleared';
            if (!stillBlocked)
                return 'cleared';
            if (signal?.aborted || this.disposed)
                return 'aborted';
            const elapsed = this.now() - gate.armedAt;
            if (Number.isFinite(elapsed) && elapsed >= maxMs)
                return 'timeout';
            try {
                const remaining = Number.isFinite(elapsed) ? Math.max(1, maxMs - elapsed) : pollMs;
                await sleepFn(Math.min(pollMs, remaining), signal);
            }
            catch {
                return 'aborted';
            }
        }
    }
    handleClaim(payload, run, tracker, task) {
        if (!payload || typeof payload !== 'object')
            return;
        // A claim racing with cancellation must still be recorded (it locates the
        // turn the cancellation cleanup has to wait for); only a finished run or a
        // disposed executor ignores claims.
        if (run.state === 'finishing' || this.disposed)
            return;
        let record;
        try {
            record = tracker.recordClaim(payload);
        }
        catch {
            return;
        }
        if (!record.matched || record.turn === undefined)
            return;
        if (run.agent === undefined)
            run.agent = payload.agent;
        if (run.turn === undefined)
            run.turn = record.turn;
        if (task.turn === undefined)
            task.turn = record.turn;
        if (run.state === 'submitting' || run.state === 'active') {
            // Only the exact Agent claimed for this request sees the progress tool.
            if (run.agent === payload.agent) {
                try {
                    this.deps.tools?.set(payload.agent, [VOICE_PROGRESS_TOOL_NAME]);
                }
                catch {
                    // ignore: visibility best effort, execution still hard-guarded.
                }
            }
        }
    }
    tryClassify(tracker, cancelRequested) {
        const turn = tracker.targetTurn();
        if (turn === undefined)
            return undefined;
        const facts = tracker.facts(turn);
        return classifyTurn(facts, { cancelRequested });
    }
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
    async sweepKnownVoiceUpdates(input) {
        const { sessionId, ids, cleanup, sleepFn, retryDelayMs, shouldStop, recordLingering } = input;
        if (ids.size === 0)
            return { kind: 'done', stillQueued: [] };
        let st;
        try {
            st = await this.deps.sessions.state({ sessionId }, cleanup);
        }
        catch {
            st = undefined;
        }
        if (shouldStop())
            return { kind: 'stopped' };
        let targets;
        if (st === undefined) {
            // Cannot read the queue: try every recorded id by id.
            targets = [...ids];
        }
        else {
            const queue = Array.isArray(st.queue) ? st.queue : [];
            const present = new Set();
            for (const item of queue) {
                if (item && typeof item.id === 'string' && ids.has(item.id))
                    present.add(item.id);
            }
            // Ids no longer listed are already claimed (append-only history, not
            // retractable) or already removed: drop them from ownership.
            for (const id of [...ids]) {
                if (!present.has(id)) {
                    ids.delete(id);
                    this.debug('dsh-moss-concertante: voice-update no longer pending', { sessionId, messageId: id });
                }
            }
            targets = [...present];
        }
        const failed = [];
        for (const id of targets) {
            const outcome = await this.removeQueueItemById(sessionId, id, retryDelayMs, sleepFn, shouldStop);
            if (outcome.kind === 'stopped')
                return { kind: 'stopped' };
            if (outcome.kind === 'removed' || outcome.kind === 'gone') {
                ids.delete(id);
                if (outcome.kind === 'gone') {
                    this.debug('dsh-moss-concertante: voice-update already claimed or removed', { sessionId, messageId: id });
                }
            }
            else {
                failed.push(id);
            }
        }
        if (failed.length === 0)
            return { kind: 'done', stillQueued: [] };
        // A removal failed: re-read the queue to see whether the item is in fact
        // still pending. An unreadable queue cannot prove it is gone -> keep it.
        let after;
        try {
            after = await this.deps.sessions.state({ sessionId }, cleanup);
        }
        catch {
            after = undefined;
        }
        if (shouldStop())
            return { kind: 'stopped' };
        const stillQueued = [];
        if (after === undefined) {
            stillQueued.push(...failed);
        }
        else {
            const afterQueue = Array.isArray(after.queue) ? after.queue : [];
            for (const id of failed) {
                if (afterQueue.some((item) => item && item.id === id))
                    stillQueued.push(id);
                else {
                    ids.delete(id);
                    this.debug('dsh-moss-concertante: voice-update confirmed gone after failed removal', { sessionId, messageId: id });
                }
            }
        }
        if (recordLingering) {
            for (const id of stillQueued)
                recordLingeringVoiceUpdate(sessionId, id);
            for (const id of [...ids]) {
                if (!stillQueued.includes(id))
                    ids.delete(id);
            }
        }
        return { kind: 'done', stillQueued };
    }
    /**
     * After `cancel()` was accepted, re-read the inbox and retry removal of this
     * run's still-pending voice supplements. If one cannot be removed and is
     * still queued (or the queue cannot prove it is gone), the cancellation is
     * NOT reported as clean: arm the same-target gate and return `ambiguous`
     * (same shape as the other unconfirmed-cancel branches). Returns `undefined`
     * when the queue is provably free of this run's supplements.
     */
    async retractVoiceUpdatesAfterCancel(input) {
        const { sessionId, ids, cleanup, sleepFn, retryDelayMs, isUnloaded } = input;
        if (isUnloaded())
            return 'unloaded';
        const swept = await this.sweepKnownVoiceUpdates({
            sessionId,
            ids,
            cleanup,
            sleepFn,
            retryDelayMs,
            shouldStop: isUnloaded,
            recordLingering: false,
        });
        if (swept.kind === 'stopped' || isUnloaded())
            return 'unloaded';
        if (swept.stillQueued.length === 0)
            return undefined;
        for (const id of swept.stillQueued)
            recordLingeringVoiceUpdate(sessionId, id);
        this.armCancelGate(sessionId, input.turn, input.agent, input.rpcId);
        const text = '取消未被确认：本任务的一条补充说明未能从目标会话队列中移除，可能仍留在其收件箱中；它可能在后续 turn 中被认领执行，结果不确定，已暂缓发往该会话的下一任务并保留取消门禁，请到目标会话确认后再处理。';
        return input.partial !== undefined
            ? { status: 'ambiguous', result: input.partial, uncertainty: `${text}（仅保留已输出的部分内容。）` }
            : { status: 'ambiguous', uncertainty: text };
    }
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
    async sweepStaleVoiceUpdates(sessionId, signal, sleepFn, retryDelayMs) {
        const sessions = this.deps.sessions;
        let st;
        try {
            st = await sessions.state({ sessionId }, signal);
        }
        catch {
            // Not a queue error: the baseline state read right after this will fail
            // the run the same way (and cannot distinguish a leak anyway).
            return 'clean';
        }
        const stop = () => this.disposed || signal.aborted;
        if (stop())
            return 'stopped';
        const queue = Array.isArray(st.queue) ? st.queue : [];
        const lingering = lingeringVoiceUpdateIds.get(sessionId);
        if (lingering) {
            const inQueue = new Set();
            for (const item of queue) {
                if (item && typeof item.id === 'string')
                    inQueue.add(item.id);
            }
            // Ids no longer listed are claimed (append-only history) or removed.
            for (const id of [...lingering]) {
                if (!inQueue.has(id))
                    clearLingeringVoiceUpdate(sessionId, id);
            }
        }
        const candidateIds = new Set();
        for (const item of queue) {
            if (!item || typeof item.id !== 'string')
                continue;
            if (lingering?.has(item.id) === true || isVoiceUpdateQueueItem(item))
                candidateIds.add(item.id);
        }
        const failed = [];
        for (const id of candidateIds) {
            const outcome = await this.removeQueueItemById(sessionId, id, retryDelayMs, sleepFn, stop);
            if (outcome.kind === 'stopped')
                return 'stopped';
            if (outcome.kind === 'removed' || outcome.kind === 'gone') {
                clearLingeringVoiceUpdate(sessionId, id);
                if (outcome.kind === 'gone') {
                    this.debug('dsh-moss-concertante: stale voice-update already claimed or removed', { sessionId, messageId: id });
                }
            }
            else {
                failed.push(id);
            }
        }
        if (failed.length === 0)
            return 'clean';
        let after;
        try {
            after = await sessions.state({ sessionId }, signal);
        }
        catch {
            after = undefined;
        }
        if (stop())
            return 'stopped';
        if (after === undefined) {
            // Cannot prove the queue is clean -> fail closed.
            for (const id of failed)
                recordLingeringVoiceUpdate(sessionId, id);
            return 'blocked';
        }
        const afterQueue = Array.isArray(after.queue) ? after.queue : [];
        let blocked = false;
        for (const id of failed) {
            if (afterQueue.some((item) => item && item.id === id)) {
                blocked = true;
                recordLingeringVoiceUpdate(sessionId, id);
            }
            else {
                clearLingeringVoiceUpdate(sessionId, id);
            }
        }
        // Also fail closed if any other context-prefixed voice supplement is still
        // present after the sweep (e.g. one that appeared between the reads).
        for (const item of afterQueue) {
            if (!item || typeof item.id !== 'string')
                continue;
            if (!isVoiceUpdateQueueItem(item))
                continue;
            blocked = true;
            recordLingeringVoiceUpdate(sessionId, item.id);
        }
        return blocked ? 'blocked' : 'clean';
    }
    async finishCancellation(input) {
        const { tracker, sessionId, signal, requestId, submitted, pollMs, pickupGraceMs, catchUpMs, cancelGraceMs, activeRun, sleepFn } = input;
        // M17f: Host unload must stop all target access, even when the run was
        // first aborted by MOSS (the task signal reason is then not MANAGER_DISPOSED).
        const unloaded = () => this.disposed || isManagerDisposedReason(signal.reason);
        if (unloaded())
            return this.disposedResult();
        if (!submitted) {
            return { status: 'cancelled', uncertainty: '任务在提交前已取消，未向目标会话写入任何内容。' };
        }
        const sessions = this.deps.sessions;
        // Cleanup must survive the task signal (already aborted) but wake instantly
        // when the Host begins unloading the plugin.
        const cleanup = this.disposeController.signal;
        const retryDelayMs = Math.max(0, Math.min(pollMs, 100));
        let st;
        let stateError;
        try {
            st = await sessions.state({ sessionId }, cleanup);
        }
        catch (error) {
            stateError = error;
        }
        if (unloaded())
            return this.disposedResult();
        if (st && typeof st.cursor === 'number') {
            await tracker.waitFor(() => tracker.lastSeq >= st.cursor, { timeoutMs: catchUpMs, signal: cleanup });
        }
        if (unloaded())
            return this.disposedResult();
        // 1. Remove our own still-pending queue items by item.rpcId === requestId → item.id.
        //    H6: bounded retries; a persistent failure means the cancellation is
        //    UNCONFIRMED (our input may still run later) -> ambiguous + gate.
        let removedCount = 0;
        const removeErrors = [];
        let ownPendingSeen = 0;
        const queue = Array.isArray(st?.queue) ? st.queue : [];
        for (const item of queue) {
            if (!item || item.rpcId !== requestId)
                continue;
            ownPendingSeen += 1;
            let removed = false;
            let lastError;
            for (let attempt = 0; attempt < CANCEL_RETRY_ATTEMPTS; attempt++) {
                if (unloaded())
                    return this.disposedResult();
                try {
                    // Real rc.4 updateQueue(request) takes no AbortSignal.
                    await sessions.updateQueue({ sessionId, itemId: item.id, action: { kind: 'remove' } });
                    removed = true;
                    break;
                }
                catch (error) {
                    if (isQueueItemNotFound(error)) {
                        // Already claimed/removed: fall through to the active-turn check.
                        lastError = undefined;
                        break;
                    }
                    lastError = error;
                    if (attempt < CANCEL_RETRY_ATTEMPTS - 1) {
                        try {
                            await sleepFn(retryDelayMs, cleanup);
                        }
                        catch {
                            // abort/dispose: re-checked below
                        }
                        if (unloaded())
                            return this.disposedResult();
                    }
                }
            }
            if (removed)
                removedCount += 1;
            else if (lastError !== undefined)
                removeErrors.push(describeError(lastError));
        }
        if (unloaded())
            return this.disposedResult();
        // 1b. If a removal failed, re-read state to see whether our input is in
        //     fact still pending in the queue.
        let ownStillQueued = false;
        if (removeErrors.length > 0) {
            let queueStateAfter;
            try {
                queueStateAfter = await sessions.state({ sessionId }, cleanup);
            }
            catch {
                queueStateAfter = undefined;
            }
            if (unloaded())
                return this.disposedResult();
            if (queueStateAfter === undefined) {
                // Cannot prove the queue item is gone -> treat removal as failed.
                ownStillQueued = true;
            }
            else {
                st = queueStateAfter;
                ownStillQueued = Array.isArray(queueStateAfter.queue) && queueStateAfter.queue.some((item) => item && item.rpcId === requestId);
                if (!ownStillQueued)
                    removeErrors.length = 0;
            }
        }
        // 1c. Retract voice supplements (`dsh_task_update`) that this run steered
        //     into the inbox but that were never claimed. They carry no rpcId, so
        //     identify them by the message ids recorded after steering. Must run
        //     BEFORE `sessions.cancel()`: the controller cancel keeps the inbox
        //     (`keepInbox:true`), so a leftover next-step item would survive this
        //     cancellation and be claimed by the next turn (another task's prompt).
        //     Failures are not fatal here; the post-cancel sweep (item 3) and the
        //     run-end sweep retry them with fail-closed handling.
        {
            const sweptVoice = await this.sweepKnownVoiceUpdates({
                sessionId,
                ids: activeRun.pendingVoiceUpdateIds,
                cleanup,
                sleepFn,
                retryDelayMs,
                shouldStop: unloaded,
                recordLingering: false,
            });
            if (sweptVoice.kind === 'stopped' || unloaded())
                return this.disposedResult();
        }
        const removeNote = removeErrors.length > 0 ? `（移除排队输入时有错误：${removeErrors.join('；')}）` : '';
        const classifyOurTurn = (turn) => classifyTurn(tracker.facts(turn), { cancelRequested: true });
        // 2. Our turn already ended (possibly completed before the cancel took effect).
        let turn = tracker.targetTurn();
        if (turn !== undefined && tracker.isEnded(turn)) {
            const done = classifyOurTurn(turn);
            if (done)
                return done;
        }
        // H4: only `running` marks an active turn (`active` just means a live Agent exists).
        const activeNow = st !== undefined && st.running === true;
        // If no turn is attributed yet but the session is running, the claim may be racing with the abort.
        // Wait briefly for the claim/user message, unless we just proved our item was still queued and removed.
        let t = turn;
        if (t === undefined && activeNow && !(removedCount > 0 && ownPendingSeen > 0)) {
            await tracker.waitFor(() => tracker.targetTurn() !== undefined, { timeoutMs: pickupGraceMs, signal: cleanup });
            if (unloaded())
                return this.disposedResult();
            t = tracker.targetTurn();
            if (t !== undefined && tracker.isEnded(t)) {
                const done = classifyOurTurn(t);
                if (done)
                    return done;
            }
        }
        // 3. An open turn is ours → cancel the session (accepted is not completion; observe turn/end).
        if (t !== undefined) {
            let open = !tracker.isEnded(t);
            if (open) {
                // If the state snapshot says the session is already idle, give turn/end a brief moment to arrive.
                if (!activeNow) {
                    await tracker.waitFor(() => tracker.isEnded(t), { timeoutMs: Math.min(pollMs, 150), signal: cleanup });
                    if (unloaded())
                        return this.disposedResult();
                    open = !tracker.isEnded(t);
                }
                if (!open) {
                    const done = classifyOurTurn(t);
                    if (done)
                        return done;
                }
            }
            if (open) {
                // H6: bounded retries for a rejected/throwing cancel(); a rejection is
                // never treated as a confirmed cancellation by itself.
                let cancelError;
                let cancelAccepted = false;
                for (let attempt = 0; attempt < CANCEL_RETRY_ATTEMPTS && !cancelAccepted; attempt++) {
                    if (unloaded())
                        return this.disposedResult();
                    if (tracker.isEnded(t))
                        break;
                    try {
                        // Real rc.4 cancel(request) takes no AbortSignal.
                        await sessions.cancel({ sessionId });
                        cancelAccepted = true;
                        break;
                    }
                    catch (error) {
                        cancelError = error;
                        if (attempt < CANCEL_RETRY_ATTEMPTS - 1) {
                            try {
                                await sleepFn(retryDelayMs, cleanup);
                            }
                            catch {
                                // abort/dispose: re-checked below
                            }
                            if (unloaded())
                                return this.disposedResult();
                        }
                    }
                }
                if (unloaded())
                    return this.disposedResult();
                if (tracker.isEnded(t)) {
                    const done = classifyOurTurn(t);
                    if (done) {
                        // cancel() was accepted and turn/end already arrived while it was
                        // awaited: apply the post-cancel voice sweep before reporting done.
                        if (cancelAccepted) {
                            const partialAfter = tracker.facts(t).partialText;
                            const voiceAfter = await this.retractVoiceUpdatesAfterCancel({
                                sessionId,
                                ids: activeRun.pendingVoiceUpdateIds,
                                cleanup,
                                sleepFn,
                                retryDelayMs,
                                isUnloaded: unloaded,
                                turn: t,
                                agent: activeRun.agent,
                                rpcId: requestId,
                                ...(partialAfter !== undefined ? { partial: partialAfter } : {}),
                            });
                            if (voiceAfter === 'unloaded' || unloaded())
                                return this.disposedResult();
                            if (voiceAfter)
                                return voiceAfter;
                        }
                        return done;
                    }
                }
                if (cancelAccepted) {
                    await tracker.waitFor(() => tracker.isEnded(t), { timeoutMs: cancelGraceMs, signal: cleanup });
                    if (unloaded())
                        return this.disposedResult();
                    if (tracker.isEnded(t)) {
                        const done = classifyOurTurn(t);
                        if (done) {
                            // 3. Second sweep AFTER the cancel was accepted and the turn
                            //    ended: re-read the inbox and retry any still-pending voice
                            //    supplement. If one cannot be removed and is still queued,
                            //    do not silently report the task cancelled: arm the gate and
                            //    return ambiguous (a leftover supplement could otherwise be
                            //    claimed by a later turn).
                            const partialAfter = tracker.facts(t).partialText;
                            const voiceAfter = await this.retractVoiceUpdatesAfterCancel({
                                sessionId,
                                ids: activeRun.pendingVoiceUpdateIds,
                                cleanup,
                                sleepFn,
                                retryDelayMs,
                                isUnloaded: unloaded,
                                turn: t,
                                agent: activeRun.agent,
                                rpcId: requestId,
                                ...(partialAfter !== undefined ? { partial: partialAfter } : {}),
                            });
                            if (voiceAfter === 'unloaded' || unloaded())
                                return this.disposedResult();
                            if (voiceAfter)
                                return voiceAfter;
                            return done;
                        }
                    }
                    const facts = tracker.facts(t);
                    const partial = facts.partialText;
                    // Grace expired without turn/end. "accepted" is NOT completion:
                    // re-read state + turnBoundary and decide whether the turn is still
                    // running. If it is (or a read fails), keep the task explicitly in
                    // the cancelling state (ambiguous, never "cancelled/completed") and
                    // hold the same-target queue gate until the turn really ends.
                    let stateAfter;
                    try {
                        stateAfter = await sessions.state({ sessionId }, cleanup);
                    }
                    catch {
                        stateAfter = undefined;
                    }
                    if (unloaded())
                        return this.disposedResult();
                    const boundaryAfter = this.turnBoundaryStatus(t, this.sessionObjectOf(activeRun.agent), sessionId);
                    const stateActive = stateAfter === undefined ? true : stateAfter.running === true;
                    const pendingOwnAfter = stateAfter !== undefined
                        && Array.isArray(stateAfter.queue)
                        && stateAfter.queue.some((item) => item && item.rpcId === requestId);
                    const stillActive = stateActive || pendingOwnAfter || boundaryAfter !== 'closed';
                    if (stillActive) {
                        this.armCancelGate(sessionId, t, activeRun.agent, requestId);
                        const text = '已向目标会话发出取消请求且被接受，但宽限期满后该 turn 仍在运行（cancelling）或无法确认已终止；取消请求被接受不等于任务已终止，结果尚未确认，已暂缓发往该会话的下一任务，请到目标会话确认。';
                        return partial !== undefined
                            ? { status: 'ambiguous', result: partial, uncertainty: `${text}（仅保留已输出的部分内容。）` }
                            : { status: 'ambiguous', uncertainty: text };
                    }
                    // The turn is demonstrably over even though turn/end never arrived:
                    // apply the post-cancel voice sweep before reporting cancelled.
                    {
                        const voiceAfter = await this.retractVoiceUpdatesAfterCancel({
                            sessionId,
                            ids: activeRun.pendingVoiceUpdateIds,
                            cleanup,
                            sleepFn,
                            retryDelayMs,
                            isUnloaded: unloaded,
                            turn: t,
                            agent: activeRun.agent,
                            rpcId: requestId,
                            ...(partial !== undefined ? { partial } : {}),
                        });
                        if (voiceAfter === 'unloaded' || unloaded())
                            return this.disposedResult();
                        if (voiceAfter)
                            return voiceAfter;
                    }
                    return partial !== undefined
                        ? { status: 'cancelled', result: partial, uncertainty: '已请求取消；宽限期满后目标会话已不再运行本任务的 turn（未观察到 turn/end 事件），仅保留已输出的部分内容，结果可能不完整。' }
                        : { status: 'cancelled', uncertainty: '已请求取消；宽限期满后目标会话已不再运行本任务的 turn（未观察到 turn/end 事件），结果不确定。' };
                }
                // cancel() threw on every bounded attempt. Re-read state + boundary:
                // if the turn is demonstrably over, the cancellation is confirmed;
                // otherwise it is UNCONFIRMED -> ambiguous + gate (never "cancelled").
                const facts = tracker.facts(t);
                const partial = facts.partialText;
                let stateAfter;
                try {
                    stateAfter = await sessions.state({ sessionId }, cleanup);
                }
                catch {
                    stateAfter = undefined;
                }
                if (unloaded())
                    return this.disposedResult();
                const boundaryAfter = this.turnBoundaryStatus(t, this.sessionObjectOf(activeRun.agent), sessionId);
                const stateActive = stateAfter === undefined ? true : stateAfter.running === true;
                const pendingOwnAfter = stateAfter !== undefined
                    && Array.isArray(stateAfter.queue)
                    && stateAfter.queue.some((item) => item && item.rpcId === requestId);
                const stillActive = stateActive || pendingOwnAfter || boundaryAfter !== 'closed';
                const detail = `取消请求未被接受：${describeError(cancelError)}${removeNote}`;
                if (!stillActive) {
                    return partial !== undefined
                        ? { status: 'cancelled', result: partial, uncertainty: `${detail}；随后确认目标会话已不再运行本任务的 turn，任务已取消，仅保留已输出的部分内容。` }
                        : { status: 'cancelled', uncertainty: `${detail}；随后确认目标会话已不再运行本任务的 turn，任务已取消。` };
                }
                this.armCancelGate(sessionId, t, activeRun.agent, requestId);
                const text = `${detail}；取消未被确认，无法确认任务已终止，结果不确定，已暂缓发往该会话的下一任务并保留取消门禁，请到目标会话确认后再处理。`;
                return partial !== undefined
                    ? { status: 'ambiguous', result: partial, uncertainty: `${text}（仅保留已输出的部分内容。）` }
                    : { status: 'ambiguous', uncertainty: text };
            }
        }
        // 4. Active turn (if any) is not ours, or there is no open turn: never cancel a foreign turn.
        //    H6: if our own queued input is still pending (queue removal failed
        //    persistently), the cancellation is unconfirmed -> ambiguous + gate.
        if (ownStillQueued) {
            this.armCancelGate(sessionId, undefined, activeRun.agent, requestId);
            const text = `取消未被确认：移除本任务尚未开始的排队输入失败${removeNote}；本任务的输入可能仍留在目标会话队列中，结果不确定，已暂缓发往该会话的下一任务并保留取消门禁，请到目标会话确认后再处理。`;
            return { status: 'ambiguous', uncertainty: text };
        }
        let uncertainty;
        if (removedCount > 0) {
            uncertainty = `任务已取消：已移除本任务尚未开始的排队输入，未打断会话中其他来源的 turn。${removeNote}`;
        }
        else if (activeNow) {
            uncertainty = '任务已取消：当前活跃 turn 不属于本任务，未打断它。';
        }
        else if (stateError !== undefined || st === undefined) {
            // Could not read the session state and have no other confirmation: fail
            // closed rather than releasing the serial queue on an unconfirmed cancel.
            this.armCancelGate(sessionId, undefined, activeRun.agent, requestId);
            const reason = stateError !== undefined
                ? `读取会话状态失败（${describeError(stateError)}）`
                : '读取会话状态失败（无状态快照）';
            return {
                status: 'ambiguous',
                uncertainty: `取消未被确认：${reason}，且未观察到属于本任务的 turn 终态；已保留取消门禁，需人工到目标会话确认后再处理。`,
            };
        }
        else {
            uncertainty = '任务已取消：未发现本任务待执行或进行中的 turn。';
        }
        return { status: 'cancelled', uncertainty };
    }
}
/** Resolve true once ready is signalled, false when the signal aborts first. */
function awaitReady(ready, signal) {
    if (signal.aborted)
        return Promise.resolve(false);
    return new Promise((resolve) => {
        let settled = false;
        const done = (value) => {
            if (settled)
                return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        };
        const onAbort = () => done(false);
        signal.addEventListener('abort', onAbort, { once: true });
        ready.then(() => done(!signal.aborted));
    });
}
/** Combine two abort signals into one that aborts with the first reason. */
function combineSignals(primary, secondary) {
    if (primary.aborted)
        return primary;
    if (secondary.aborted)
        return secondary;
    const anyFn = AbortSignal.any;
    if (typeof anyFn === 'function') {
        try {
            return anyFn.call(AbortSignal, [primary, secondary]);
        }
        catch {
            // fall through to the manual combiner
        }
    }
    const controller = new AbortController();
    const cleanup = () => {
        primary.removeEventListener('abort', onPrimary);
        secondary.removeEventListener('abort', onSecondary);
    };
    const onPrimary = () => {
        cleanup();
        controller.abort(primary.reason);
    };
    const onSecondary = () => {
        cleanup();
        controller.abort(secondary.reason);
    };
    primary.addEventListener('abort', onPrimary, { once: true });
    secondary.addEventListener('abort', onSecondary, { once: true });
    return controller.signal;
}
/** True when a Cordis `session/event` Session object is the given Agent's session. */
function sessionMatchesAgent(session, agent, sessionId) {
    if (session === null || session === undefined || typeof session !== 'object')
        return false;
    const agentSession = agent.session;
    if (agentSession !== undefined && agentSession !== null && typeof agentSession === 'object' && session === agentSession) {
        return true;
    }
    const id = session.id;
    return typeof id === 'string' && id === sessionId;
}
/** Re-exported for tests that want to drive the tracker directly. */
export { TurnTracker, classifyTurn, RESULT_ATTRIBUTION_WARNING } from './turn-tracker.js';
//# sourceMappingURL=task-executor.js.map