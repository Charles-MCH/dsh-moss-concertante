/**
 * Independent MOSS direct-tools executor.
 *
 * One call = one frozen MOSS alias resolved by the manager to a real DSH tool
 * name, re-validated against a *fresh* catalog by real name, arguments
 * policed, executed against the dedicated Agent inside its own `runMaintenance`
 * (never the manager's foreground `toolChain`), then projected to plain
 * spoken text (text blocks only -> full-text scrub -> code-point truncation).
 *
 * Real DSH `runMaintenance` is per-Agent mutually exclusive, so direct calls
 * are serialized FIFO on this module's own queue (concurrency 1). The single
 * per-call deadline (`settings.timeoutMs`) covers queue wait + fresh catalog
 * (including lazy ensure / on-demand loader) + execution. When a call times
 * out or is cancelled and its underlying batch still has not settled after a
 * grace period (`max(3 s, 2 × timeoutMs)`), the dedicated Agent is judged
 * poisoned: the manager is told to evict it (guard deny-all first, bounded
 * `handle.dispose()` wait, state cleared so the next `ensure()` rebuilds) and
 * the queue slot is released. Late results of an abandoned batch are ignored.
 *
 * `invoke()` never throws: every failure is a fixed Chinese sentence that the
 * manager hands back to MOSS as `function_call_output`.
 */
import { randomUUID as nodeRandomUUID } from 'node:crypto';
import { findDirectToolByName, isDirectToolSendable } from './catalog.js';
import { readService } from './agent.js';
/** Direct calls are serialized per Agent (DSH runMaintenance is mutually exclusive). */
export const DIRECT_TOOLS_MAX_CONCURRENCY = 1;
/** Maximum serialized JSON argument length, in UTF-16 code units. */
export const DIRECT_TOOLS_MAX_ARGS_LENGTH = 16 * 1024;
/** Minimum grace before an un-settled timed-out/cancelled batch poisons the Agent. */
export const DIRECT_TOOLS_STUCK_GRACE_MIN_MS = 3000;
/** Top-level argument fields MOSS must never be able to inject. */
export const DIRECT_TOOLS_FORBIDDEN_ARG_FIELDS = Object.freeze([
    'sandbox_permissions',
    'run_in_background',
    'cwd',
    'workdir',
    'sessionId',
    'agentPreset',
    'approval',
    'timeoutMs',
    'signal',
    'agent',
    'toolStep',
    'log',
]);
export const DIRECT_TOOLS_TIMEOUT_TEXT = '已超时，未取得结果，不要假定成功';
export const DIRECT_TOOLS_APPROVAL_TEXT = '该操作需要审批，请改走后台委派';
export const DIRECT_TOOLS_CANCELLED_TEXT = '工具执行失败：调用已取消。';
export const DIRECT_TOOLS_NON_TEXT_TEXT = '（结果不是文本，无法语音播报）';
export const DIRECT_TOOLS_EMPTY_TEXT = '（工具没有返回文本内容）';
export const DIRECT_TOOLS_STALE_TEXT = '该工具已不再可用';
export const DIRECT_TOOLS_AGENT_BUSY_TEXT = '工具执行失败：直供专用 Agent 正忙，请稍后再试。';
export const DIRECT_TOOLS_AGENT_UNAVAILABLE_TEXT = '工具执行失败：直供专用 Agent 已不可用。';
export const DIRECT_TOOLS_SCRUB_FAILED_TEXT = '结果脱敏失败，未返回';
export const DIRECT_TOOLS_TRUNCATION_SUFFIX = '…（已截断）';
function errorMessage(error) {
    if (error instanceof Error && error.message)
        return error.message;
    if (typeof error === 'string')
        return error;
    try {
        const text = String(error);
        return text.length > 0 ? text : '未知错误';
    }
    catch {
        return '未知错误';
    }
}
function truncateCodePoints(text, max) {
    if (typeof text !== 'string')
        return '';
    const points = Array.from(text);
    if (points.length <= max)
        return text;
    return points.slice(0, Math.max(0, max)).join('');
}
function isAgentBusyError(message) {
    return /already has active work/i.test(message);
}
function isAgentUnavailableError(message) {
    if (/agent initiator scope is disposed/i.test(message))
        return true;
    if (/agent loop is not active/i.test(message))
        return true;
    if (/lifecycle disposed/i.test(message))
        return true;
    return /\bagent\b/i.test(message)
        && /(disposed|not active|does not exist|not found|no longer|destroyed|已销毁)/i.test(message);
}
function parseInvokeArguments(argsJson) {
    const raw = typeof argsJson === 'string' ? argsJson : '';
    const trimmed = raw.trim();
    let parsed;
    if (trimmed.length === 0) {
        parsed = {};
    }
    else {
        try {
            parsed = JSON.parse(trimmed);
        }
        catch {
            return { ok: false, reason: '工具参数不是合法的 JSON。' };
        }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, reason: '工具参数必须是 JSON 对象。' };
    }
    const record = parsed;
    const forbidden = DIRECT_TOOLS_FORBIDDEN_ARG_FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(record, field));
    if (forbidden.length > 0) {
        return { ok: false, reason: `不接受字段「${forbidden.join('」「')}」。` };
    }
    let serialized;
    try {
        serialized = JSON.stringify(record);
    }
    catch {
        return { ok: false, reason: '工具参数无法序列化。' };
    }
    if (typeof serialized !== 'string')
        return { ok: false, reason: '工具参数无法序列化。' };
    if (serialized.length > DIRECT_TOOLS_MAX_ARGS_LENGTH) {
        return { ok: false, reason: '参数过大（超过 16 KB）。' };
    }
    return { ok: true, value: record };
}
function resultErrorMessage(result) {
    const raw = result?.error?.message;
    if (typeof raw === 'string' && raw.length > 0)
        return raw;
    try {
        const blocks = Array.isArray(result?.content) ? result.content : [];
        const text = blocks
            .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
            .join('\n');
        if (text.length > 0)
            return text;
    }
    catch {
        /* ignore */
    }
    return '工具执行失败';
}
/**
 * Structured identities of a call stopped by DSH's permission layer. Auto
 * review (0.4.1+) denies a whole model response from its own `tools.guard` /
 * pre-execute listener: `AUTO_REVIEW_*` codes plus `AUTO_PRESET_UNAVAILABLE`
 * when a Session still selects Auto while the integration is not loaded.
 */
const AUTO_REVIEW_ERROR_NAMES = new Set([
    'AutoReviewDeniedError',
    'AutoReviewStoppedError',
    'AutoReviewUserRejectedError',
    'AutoReviewFailedError',
    'AutoPresetUnavailableError',
]);
/**
 * Model-facing texts of the same permission-layer stops, matched only when a
 * result carries no structured identity (or a gateway stripped it). They are
 * exact auto-review sentences; ordinary tool failures, network and argument
 * errors never match. The `Auto review ...` lines cover DSH 0.4.0 and older.
 */
const AUTO_REVIEW_MESSAGE_PATTERNS = [
    /the auto-permission reviewer (?:rejected|allowed) call \d+ of your response/i,
    /the auto-permission reviewer couldn't (?:review|find)/i,
    /^the user rejected call \d+ of your response after the auto-permission reviewer/i,
    /^auto mode is not available, so this call was not executed/i,
    /^auto review rejected tool "/i,
    /^auto review denied tool "/i,
    /^auto review of tool ".*" failed/i,
];
function isAutoReviewFailure(info) {
    if (typeof info.code === 'string'
        && (info.code.startsWith('AUTO_REVIEW_') || info.code === 'AUTO_PRESET_UNAVAILABLE'))
        return true;
    return typeof info.name === 'string' && AUTO_REVIEW_ERROR_NAMES.has(info.name);
}
function isApprovalFailure(result) {
    const info = result?.error?.info;
    if (info && typeof info === 'object') {
        if (info.name === 'ApprovalError')
            return true;
        if (typeof info.code === 'string' && info.code.startsWith('APPROVAL_'))
            return true;
        if (isAutoReviewFailure(info))
            return true;
    }
    const message = typeof result?.error?.message === 'string' ? result.error.message : '';
    return /approval\.request\(\) outside an open turn/i.test(message)
        || /requires approval/i.test(message)
        || /approval for tool/i.test(message)
        || /the user rejected tool/i.test(message)
        || /no approval channel/i.test(message)
        || AUTO_REVIEW_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}
export class DirectToolsInvoker {
    ctx;
    getCatalog;
    getAgent;
    getSettings;
    scrub;
    onAgentStuck;
    onDiagnostic;
    logger;
    now;
    uuid;
    stuckGraceMsOption;
    slotBusy = false;
    queue = [];
    inFlight = new Set();
    disposed = false;
    constructor(options) {
        if (options === null || typeof options !== 'object')
            throw new TypeError('DirectToolsInvoker requires an options object');
        this.ctx = options.ctx;
        this.getCatalog = options.getCatalog;
        this.getAgent = options.getAgent;
        this.getSettings = options.getSettings;
        this.scrub = options.scrub;
        this.onAgentStuck = typeof options.onAgentStuck === 'function' ? options.onAgentStuck : undefined;
        this.onDiagnostic = typeof options.onDiagnostic === 'function' ? options.onDiagnostic : undefined;
        this.stuckGraceMsOption = typeof options.stuckGraceMs === 'number' && Number.isFinite(options.stuckGraceMs) && options.stuckGraceMs >= 0
            ? options.stuckGraceMs
            : undefined;
        this.logger = typeof options.logger === 'object' && options.logger !== null ? options.logger : {};
        this.now = typeof options.now === 'function' ? options.now : Date.now;
        this.uuid = typeof options.randomUUID === 'function' ? options.randomUUID : nodeRandomUUID;
    }
    /** Test seam: override the stuck grace period of this invoker instance. */
    setStuckGraceMs(ms) {
        if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0)
            this.stuckGraceMsValue = ms;
        else
            this.stuckGraceMsValue = undefined;
    }
    stuckGraceMsValue;
    get stuckGraceMs() {
        return this.stuckGraceMsValue !== undefined ? this.stuckGraceMsValue : this.stuckGraceMsOption;
    }
    /**
     * Execute one direct tool by its real DSH name (already resolved through the
     * frozen MOSS alias mapping by the manager). Never throws.
     */
    async invoke(realName, argsJson, callSignal, mossNameHint) {
        let startedAt = 0;
        try {
            startedAt = this.now();
        }
        catch {
            startedAt = Date.now();
        }
        const inputRealName = typeof realName === 'string' ? realName : String(realName ?? '');
        const hint = typeof mossNameHint === 'string' ? mossNameHint : '';
        let reportedReal = inputRealName;
        let reportedMoss = hint.length > 0 ? hint : inputRealName;
        if (this.disposed) {
            return this.record(reportedMoss, reportedReal, startedAt, 'disposed', '工具执行失败：直供执行器已卸载。');
        }
        const parsed = parseInvokeArguments(argsJson);
        if (!parsed.ok) {
            return this.record(reportedMoss, reportedReal, startedAt, 'invalid-arguments', `参数错误：${parsed.reason}`);
        }
        let timeoutMs = 2500;
        let maxOutputCodePoints = 800;
        try {
            const settings = this.getSettings();
            if (typeof settings?.timeoutMs === 'number' && Number.isFinite(settings.timeoutMs) && settings.timeoutMs > 0) {
                timeoutMs = Math.floor(settings.timeoutMs);
            }
            if (typeof settings?.maxOutputCodePoints === 'number' && Number.isFinite(settings.maxOutputCodePoints) && settings.maxOutputCodePoints > 0) {
                maxOutputCodePoints = Math.floor(settings.maxOutputCodePoints);
            }
        }
        catch {
            /* keep safe defaults */
        }
        // One deadline for queue wait + fresh catalog (ensure/loader) + execution.
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const controller = new AbortController();
        const active = { controller, mossName: reportedMoss, name: reportedReal };
        this.inFlight.add(active);
        const hasCallSignal = callSignal !== undefined && callSignal !== null && typeof callSignal.aborted === 'boolean';
        const effectiveCallSignal = hasCallSignal
            ? AbortSignal.any([callSignal, controller.signal])
            : controller.signal;
        const deadlineSignal = AbortSignal.any([effectiveCallSignal, timeoutSignal]);
        let releaseOnce = null;
        let slotHandedToJob = false;
        let graceTimer;
        try {
            const slot = await this.acquireSlot(deadlineSignal);
            if (slot === null) {
                if (timeoutSignal.aborted) {
                    return this.record(reportedMoss, reportedReal, startedAt, 'timeout', DIRECT_TOOLS_TIMEOUT_TEXT);
                }
                return this.record(reportedMoss, reportedReal, startedAt, 'cancelled', DIRECT_TOOLS_CANCELLED_TEXT);
            }
            {
                const rawRelease = slot;
                let released = false;
                releaseOnce = () => {
                    if (released)
                        return;
                    released = true;
                    rawRelease();
                };
            }
            let usedAgent = this.getAgent();
            let jobSettled = false;
            const job = async () => {
                try {
                    let catalog = null;
                    let catalogError;
                    try {
                        catalog = await this.getCatalog();
                    }
                    catch (error) {
                        catalog = null;
                        catalogError = error;
                    }
                    if (catalog === null || catalog.listerReady !== true) {
                        const reason = catalogError !== undefined
                            ? errorMessage(catalogError)
                            : (typeof catalog?.listerError === 'string' ? catalog.listerError : '');
                        if (isAgentBusyError(reason)) {
                            return { status: 'agent-busy', text: DIRECT_TOOLS_AGENT_BUSY_TEXT, mossName: reportedMoss, realName: reportedReal };
                        }
                        if (isAgentUnavailableError(reason)) {
                            return {
                                status: 'agent-unavailable',
                                text: DIRECT_TOOLS_AGENT_UNAVAILABLE_TEXT,
                                mossName: reportedMoss,
                                realName: reportedReal,
                            };
                        }
                    }
                    const entry = catalog !== null
                        && catalog.listerReady === true
                        ? findDirectToolByName(catalog, inputRealName)
                        : undefined;
                    if (entry !== undefined) {
                        reportedReal = entry.name;
                        reportedMoss = hint.length > 0 ? hint : entry.mossName;
                    }
                    else {
                        reportedReal = inputRealName;
                        reportedMoss = hint.length > 0 ? hint : inputRealName;
                    }
                    active.mossName = reportedMoss;
                    active.name = reportedReal;
                    if (entry === undefined || !isDirectToolSendable(entry)) {
                        return { status: 'stale', text: DIRECT_TOOLS_STALE_TEXT, mossName: reportedMoss, realName: reportedReal };
                    }
                    active.riskHint = entry.riskHint;
                    const agent = this.getAgent();
                    if (agent === undefined || agent === null) {
                        return {
                            status: 'agent-unavailable',
                            text: DIRECT_TOOLS_AGENT_UNAVAILABLE_TEXT,
                            mossName: reportedMoss,
                            realName: reportedReal,
                        };
                    }
                    usedAgent = agent;
                    const tools = readService(this.ctx, 'tools', this.logger);
                    if (!tools || typeof tools.execute !== 'function') {
                        return {
                            status: 'agent-unavailable',
                            text: DIRECT_TOOLS_AGENT_UNAVAILABLE_TEXT,
                            mossName: reportedMoss,
                            realName: reportedReal,
                        };
                    }
                    if (typeof tools.get === 'function' && tools.get(entry.name, agent) === undefined) {
                        return { status: 'stale', text: DIRECT_TOOLS_STALE_TEXT, mossName: reportedMoss, realName: reportedReal };
                    }
                    const agents = readService(this.ctx, 'agents', this.logger);
                    const toolName = entry.name;
                    const toolArguments = JSON.stringify(parsed.value);
                    const executeTask = async (maintenance) => {
                        const signals = [effectiveCallSignal, timeoutSignal];
                        if (maintenance !== undefined)
                            signals.push(maintenance);
                        const signal = AbortSignal.any(signals);
                        // Never pass `log`: we do not forge model events for a voice call.
                        const runInside = () => tools.execute({
                            calls: [{
                                    type: 'tool-call',
                                    id: `moss-direct-${this.uuid()}`,
                                    name: toolName,
                                    arguments: toolArguments,
                                }],
                            agent,
                            signal,
                        });
                        return typeof agents?.withInitiator === 'function'
                            ? agents.withInitiator(agent, runInside)
                            : runInside();
                    };
                    let execPromise;
                    try {
                        execPromise = typeof agent.runMaintenance === 'function'
                            ? agent.runMaintenance(async (maintenance) => executeTask(maintenance))
                            : executeTask(undefined);
                    }
                    catch (error) {
                        return this.thrownJobResult(error, reportedMoss, reportedReal);
                    }
                    let batch;
                    try {
                        batch = await execPromise;
                    }
                    catch (error) {
                        if (timeoutSignal.aborted) {
                            return { status: 'timeout', text: DIRECT_TOOLS_TIMEOUT_TEXT, mossName: reportedMoss, realName: reportedReal };
                        }
                        if (effectiveCallSignal.aborted) {
                            return { status: 'cancelled', text: DIRECT_TOOLS_CANCELLED_TEXT, mossName: reportedMoss, realName: reportedReal };
                        }
                        return this.thrownJobResult(error, reportedMoss, reportedReal);
                    }
                    if (timeoutSignal.aborted) {
                        return { status: 'timeout', text: DIRECT_TOOLS_TIMEOUT_TEXT, mossName: reportedMoss, realName: reportedReal };
                    }
                    if (effectiveCallSignal.aborted) {
                        return { status: 'cancelled', text: DIRECT_TOOLS_CANCELLED_TEXT, mossName: reportedMoss, realName: reportedReal };
                    }
                    const result = batch?.results?.[0]?.result;
                    if (result === undefined || result === null) {
                        return { status: 'error', text: '工具执行失败：工具未返回结果。', mossName: reportedMoss, realName: reportedReal };
                    }
                    if (result.isError === true) {
                        if (isApprovalFailure(result)) {
                            return { status: 'approval-required', text: DIRECT_TOOLS_APPROVAL_TEXT, mossName: reportedMoss, realName: reportedReal };
                        }
                        // M-1: scrub the COMPLETE error message first, then truncate to 120 code points.
                        const scrubbed = this.scrubForResult(resultErrorMessage(result));
                        if (!scrubbed.ok) {
                            return { status: 'scrub-failed', text: DIRECT_TOOLS_SCRUB_FAILED_TEXT, mossName: reportedMoss, realName: reportedReal };
                        }
                        return {
                            status: 'tool-error',
                            text: `工具执行失败：${truncateCodePoints(scrubbed.text, 120)}`,
                            mossName: reportedMoss,
                            realName: reportedReal,
                        };
                    }
                    const blocks = Array.isArray(result?.content) ? result.content : [];
                    const texts = [];
                    for (const block of blocks) {
                        if (block && block.type === 'text' && typeof block.text === 'string')
                            texts.push(block.text);
                    }
                    if (texts.length === 0) {
                        return { status: 'ok', text: DIRECT_TOOLS_NON_TEXT_TEXT, mossName: reportedMoss, realName: reportedReal };
                    }
                    const joined = texts.join('\n');
                    if (joined.length === 0) {
                        // L-1: a successful but empty text result is not a scrub failure.
                        return { status: 'ok', text: DIRECT_TOOLS_EMPTY_TEXT, mossName: reportedMoss, realName: reportedReal };
                    }
                    // M-1: scrub the COMPLETE text first, then truncate by code points and append the suffix.
                    const scrubbed = this.scrubForResult(joined);
                    if (!scrubbed.ok) {
                        return { status: 'scrub-failed', text: DIRECT_TOOLS_SCRUB_FAILED_TEXT, mossName: reportedMoss, realName: reportedReal };
                    }
                    const cleaned = scrubbed.text;
                    const points = Array.from(cleaned);
                    const text = points.length <= maxOutputCodePoints
                        ? cleaned
                        : `${points.slice(0, Math.max(0, maxOutputCodePoints)).join('')}${DIRECT_TOOLS_TRUNCATION_SUFFIX}`;
                    return { status: 'ok', text, mossName: reportedMoss, realName: reportedReal };
                }
                catch (error) {
                    return this.thrownJobResult(error, reportedMoss, reportedReal);
                }
            };
            const jobPromise = job();
            slotHandedToJob = true;
            jobPromise.then((result) => {
                jobSettled = true;
                if (graceTimer !== undefined)
                    clearTimeout(graceTimer);
                releaseOnce?.();
                return result;
            }, () => {
                jobSettled = true;
                if (graceTimer !== undefined)
                    clearTimeout(graceTimer);
                releaseOnce?.();
            });
            const raced = await this.awaitOutcome(jobPromise, deadlineSignal);
            if (raced.kind === 'settled') {
                const result = raced.value;
                return this.record(result.mossName, result.realName, startedAt, result.status, result.text);
            }
            const timedOut = timeoutSignal.aborted;
            const status = timedOut ? 'timeout' : 'cancelled';
            const text = timedOut ? DIRECT_TOOLS_TIMEOUT_TEXT : DIRECT_TOOLS_CANCELLED_TEXT;
            const override = this.stuckGraceMs;
            const graceMs = override !== undefined && Number.isFinite(override) && override >= 0
                ? override
                : Math.max(DIRECT_TOOLS_STUCK_GRACE_MIN_MS, timeoutMs * 2);
            graceTimer = setTimeout(() => {
                if (jobSettled)
                    return;
                try {
                    this.onAgentStuck?.(usedAgent);
                }
                catch {
                    /* poison callback must not affect the caller */
                }
                // Abandonment: release the serial queue slot now.
                releaseOnce?.();
            }, graceMs);
            try {
                graceTimer.unref?.();
            }
            catch {
                /* ignore */
            }
            return this.record(reportedMoss, reportedReal, startedAt, status, text);
        }
        catch (error) {
            const result = this.thrownJobResult(error, reportedMoss, reportedReal);
            return this.record(result.mossName, result.realName, startedAt, result.status, result.text);
        }
        finally {
            if (releaseOnce !== null && !slotHandedToJob) {
                try {
                    releaseOnce();
                }
                catch {
                    /* ignore */
                }
            }
            this.inFlight.delete(active);
        }
    }
    /** Abort every tracked call (hang-up / stop / unload), queued ones included. */
    cancelAll(reason = 'cancelled') {
        for (const invocation of [...this.inFlight]) {
            try {
                invocation.controller.abort(new Error(typeof reason === 'string' ? reason : 'cancelled'));
            }
            catch {
                try {
                    invocation.controller.abort();
                }
                catch {
                    /* ignore */
                }
            }
        }
    }
    /** Abort only in-flight calls whose fresh catalog `riskHint` is `'read'` (heuristic). */
    cancelReads() {
        for (const invocation of [...this.inFlight]) {
            if (invocation.riskHint !== 'read')
                continue;
            try {
                invocation.controller.abort(new Error('interrupted'));
            }
            catch {
                /* ignore */
            }
        }
    }
    /** Number of calls currently tracked (queued or executing; diagnostics/tests). */
    activeCount() {
        return this.inFlight.size;
    }
    /** Cancel everything and refuse later calls. Idempotent; never throws. */
    async dispose() {
        this.disposed = true;
        this.cancelAll('dispose');
        for (const waiter of this.queue.splice(0)) {
            try {
                waiter.signal.removeEventListener('abort', waiter.onAbort);
                waiter.resolve(null);
            }
            catch {
                /* ignore */
            }
        }
    }
    /** FIFO serial slot; waiting is aborted by the call's total deadline/cancel signal. */
    acquireSlot(signal) {
        if (signal.aborted)
            return Promise.resolve(null);
        if (!this.slotBusy) {
            this.slotBusy = true;
            return Promise.resolve(this.makeRelease());
        }
        return new Promise((resolve) => {
            let done = false;
            const waiter = {
                signal,
                resolve: (release) => {
                    if (done)
                        return;
                    done = true;
                    signal.removeEventListener('abort', waiter.onAbort);
                    resolve(release);
                },
                onAbort: () => {
                    if (done)
                        return;
                    done = true;
                    const index = this.queue.indexOf(waiter);
                    if (index >= 0)
                        this.queue.splice(index, 1);
                    resolve(null);
                },
            };
            signal.addEventListener('abort', waiter.onAbort, { once: true });
            this.queue.push(waiter);
        });
    }
    makeRelease() {
        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            while (this.queue.length > 0) {
                const waiter = this.queue.shift();
                if (waiter === undefined)
                    break;
                if (waiter.signal.aborted) {
                    waiter.resolve(null);
                    continue;
                }
                // Transfer the slot directly to the next FIFO waiter.
                waiter.resolve(this.makeRelease());
                return;
            }
            this.slotBusy = false;
        };
    }
    awaitOutcome(promise, signal) {
        return new Promise((resolve) => {
            let done = false;
            const finish = (outcome) => {
                if (done)
                    return;
                done = true;
                signal.removeEventListener('abort', onAbort);
                resolve(outcome);
            };
            const onAbort = () => finish({ kind: 'aborted' });
            if (signal.aborted) {
                onAbort();
            }
            else {
                signal.addEventListener('abort', onAbort, { once: true });
            }
            promise.then((value) => finish({ kind: 'settled', value }), () => finish({ kind: 'aborted' }));
        });
    }
    /** Scrub a complete text; fail closed if the scrubber throws or returns empty. */
    scrubForResult(text) {
        try {
            const cleaned = this.scrub(text);
            if (typeof cleaned !== 'string' || cleaned.length === 0)
                return { ok: false };
            return { ok: true, text: cleaned };
        }
        catch {
            return { ok: false };
        }
    }
    thrownJobResult(error, mossName, realName) {
        const message = errorMessage(error);
        if (isAgentBusyError(message)) {
            return { status: 'agent-busy', text: DIRECT_TOOLS_AGENT_BUSY_TEXT, mossName, realName };
        }
        if (isAgentUnavailableError(message)) {
            return { status: 'agent-unavailable', text: DIRECT_TOOLS_AGENT_UNAVAILABLE_TEXT, mossName, realName };
        }
        const scrubbed = this.scrubForResult(message);
        if (!scrubbed.ok) {
            return { status: 'scrub-failed', text: DIRECT_TOOLS_SCRUB_FAILED_TEXT, mossName, realName };
        }
        return {
            status: 'error',
            text: `工具执行失败：${truncateCodePoints(scrubbed.text, 120)}`,
            mossName,
            realName,
        };
    }
    /** Diagnostics: metadata only — never arguments, never output text. */
    record(mossName, realName, startedAt, status, text) {
        // L-4: mossName comes from the MCP tool-call name; scrub it and bound to 64 code points.
        let safeMossName = '';
        try {
            try {
                const scrubbed = this.scrub(typeof mossName === 'string' ? mossName : String(mossName ?? ''));
                safeMossName = typeof scrubbed === 'string' ? scrubbed : '';
            }
            catch {
                safeMossName = '';
            }
            safeMossName = truncateCodePoints(safeMossName, 64);
        }
        catch {
            safeMossName = '';
        }
        // Timed and measured once; the debug record and the observer share these values.
        let durationMs = 0;
        try {
            durationMs = Math.max(0, this.now() - startedAt);
        }
        catch {
            durationMs = 0;
        }
        let outputCodePoints = 0;
        try {
            outputCodePoints = Array.from(text).length;
        }
        catch {
            outputCodePoints = 0;
        }
        const safeRealName = typeof realName === 'string' ? realName : '';
        try {
            this.logger.debug?.('dsh-moss-concertante: direct tool call', {
                mossName: safeMossName,
                name: safeRealName,
                durationMs,
                status,
                outputCodePoints,
            });
        }
        catch {
            /* diagnostics must never affect the call */
        }
        try {
            this.onDiagnostic?.({
                mossName: safeMossName,
                realName: safeRealName,
                durationMs,
                status,
                outputCodePoints,
            });
        }
        catch {
            /* observer must never affect the call */
        }
        return text;
    }
}
//# sourceMappingURL=invoker.js.map