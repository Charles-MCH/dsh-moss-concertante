/**
 * Interaction bridge for the MOSS Concertante foreground.
 *
 * Registers two Cordis answerer waterfalls with `{prepend:true}` so the plugin
 * sits BEFORE DSH's Remote forwarder (api-remotes):
 *   - `user-questions/request` -> `{answers:[{id,selected,custom?}]}`
 *   - `approval/request`       -> 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
 *
 * Binding: only a request raised by the CURRENT voice target session while a
 * call is active is bridged; everything else is a pure pass-through
 * (`return next()`), so the normal DSH PC UI keeps working unchanged.
 *
 * Two classes of "user questions" exist in DSH:
 *   - ordinary questions: announced to MOSS (spoken original text + options)
 *     and answerable by the owner on PC, on the phone, or through the
 *     `dsh_answer_question` tool after the owner spoke the answer;
 *   - approval-class questions carrying `intent.kind === 'approval'` (CUA
 *     application-access consent, fixed approve/reject/remember labels) or
 *     `intent.kind === 'plan-review'` (approve the plan / decline it). These
 *     are NEVER announced as answerable ordinary questions, NEVER
 *     `forwardedToMoss`, NEVER listed by `pendingInteractions()` or accepted
 *     by `resolveQuestion()`. The phone/UI may only submit a fixed decision
 *     (`approve` / `reject` / `remember-approve` / `remember-reject`), which
 *     the Host maps onto the original option labels; the raw "Always allow"
 *     label can never be granted through a generic answers submission.
 * The legacy `approval/request` waterfall keeps its fixed outcome vocabulary.
 *
 * Failure semantics: an aborted request or a disposed bridge settles every
 * pending promise fail-closed (approval/request -> 'unavailable'/'cancelled',
 * user-questions -> rejected Error). A remote timeout only removes the remote
 * possibility: while the PC branch is still pending the entry stays listed as
 * `waitingForLocal` and is NOT reported resolved yet; the single resolved
 * notice fires only when the request reaches a final state.
 *
 * PC card dismissal (M8): DSH 0.3.0-rc.4 has no "withdraw by requestId" API on
 * the Host, but the Host->Client cancel path (cancelRemoteEvent) is driven by
 * the request's AbortSignal. The bridge therefore hands `next()` its own
 * branch signal (relaying the original signal) and aborts it when the phone or
 * MOSS wins, so the native PC card closes through its own abort path. This
 * relies on the borrowed request object exposing a writable `signal`; it is a
 * guarded compatibility layer (skipped when frozen) until DSH offers a formal
 * withdraw API.
 */
import { randomUUID } from 'node:crypto';
export const APPROVAL_OUTCOMES = ['allowed-once', 'rejected', 'cancelled', 'unavailable'];
/** Fixed decision vocabulary accepted from the phone/UI for intent approvals. */
export const INTENT_DECISIONS = ['approve', 'reject', 'remember-approve', 'remember-reject'];
export const DEFAULT_INTERACTION_TIMEOUT_MS = 300_000;
/**
 * Display limits for everything that leaves the Host towards MOSS or a remote
 * UI (applied after full scrubbing — never before). The payload budget is total.
 */
export const INTERACTION_LIMITS = {
    id: 256,
    question: 4000,
    optionLabel: 500,
    optionDescription: 2000,
    detail: 100_000,
    reason: 8000,
    generic: 100_000,
    toolArguments: 200_000,
    subject: 512,
    icon: 4096,
    maxQuestions: 64,
    maxOptions: 100,
    maxPayloadDepth: 8,
    maxPayloadKeys: 128,
    maxPayloadItems: 128,
    maxPayloadChars: 512_000,
};
const SCRUB_FAILED_TEXT = '[脱敏失败：内容已隐藏]';
const SCRUB_FAILED_PAYLOAD = Object.freeze({ unavailable: true, redacted: true });
/** Create the branch signal handed to `next()`; relays the original upstream signal. */
function ownBranchSignal(upstream) {
    const controller = new AbortController();
    const onUpstreamAbort = () => {
        try {
            if (!controller.signal.aborted)
                controller.abort(upstream?.reason);
        }
        catch {
            /* ignore */
        }
    };
    const usable = upstream !== undefined && upstream !== null
        && typeof upstream.addEventListener === 'function';
    if (usable) {
        if (upstream.aborted)
            onUpstreamAbort();
        else {
            try {
                upstream.addEventListener('abort', onUpstreamAbort, { once: true });
            }
            catch {
                /* relay unavailable: still hand out the owned signal */
            }
        }
    }
    return {
        signal: controller.signal,
        abort: (reason) => {
            if (controller.signal.aborted)
                return;
            try {
                controller.abort(reason);
            }
            catch {
                /* ignore */
            }
        },
        dispose: () => {
            if (!usable)
                return;
            try {
                upstream.removeEventListener('abort', onUpstreamAbort);
            }
            catch {
                /* ignore */
            }
        },
    };
}
/** Fail-closed error for rejected ordinary-question requests. */
export function makeUnavailableError(message = '交互通道不可用') {
    const error = new Error(message);
    error.name = 'InteractionUnavailableError';
    error.code = 'UNAVAILABLE';
    return error;
}
function abortError(signal, fallbackMessage) {
    if (signal && signal.reason !== undefined && signal.reason !== null)
        return signal.reason;
    const error = new Error(fallbackMessage);
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    return error;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function agentSessionId(agent) {
    if (!isRecord(agent))
        return '';
    const session = isRecord(agent.session) ? agent.session : undefined;
    const id = session?.id ?? session?.sessionId ?? agent.sessionId ?? agent.id;
    return typeof id === 'string' ? id : '';
}
function clampText(text, max) {
    if (typeof text !== 'string')
        return '';
    if (max <= 0)
        return '';
    if (text.length <= max)
        return text;
    return `${text.slice(0, Math.max(0, max - 1))}…`;
}
/** Deep-copy JSON-like untrusted data with bounded depth/size (no functions, no symbols). */
function clonePlain(value, depth = 0) {
    if (depth > INTERACTION_LIMITS.maxPayloadDepth)
        return undefined;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null)
        return value;
    if (Array.isArray(value)) {
        return value.slice(0, INTERACTION_LIMITS.maxPayloadItems).map((entry) => clonePlain(entry, depth + 1));
    }
    if (isRecord(value)) {
        const out = {};
        let count = 0;
        for (const [key, entry] of Object.entries(value)) {
            if (count >= INTERACTION_LIMITS.maxPayloadKeys)
                break;
            if (key === '__proto__' || key === 'constructor' || key === 'prototype')
                continue;
            count += 1;
            const copied = clonePlain(entry, depth + 1);
            if (copied !== undefined)
                out[key] = copied;
        }
        return out;
    }
    return undefined;
}
/** Normalize a raw `intent` declaration against the offered option labels (never invent labels). */
function normalizeIntent(raw, optionLabels) {
    if (!isRecord(raw))
        return undefined;
    if (raw.kind === 'approval') {
        const approve = typeof raw.approve === 'string' ? raw.approve : '';
        const reject = typeof raw.reject === 'string' ? raw.reject : '';
        const intent = {
            kind: 'approval',
            approve,
            reject,
            valid: false,
        };
        if (isRecord(raw.remember) && typeof raw.remember.approve === 'string' && typeof raw.remember.reject === 'string') {
            intent.remember = { approve: raw.remember.approve, reject: raw.remember.reject };
        }
        if (isRecord(raw.subject) && typeof raw.subject.name === 'string') {
            intent.subject = {
                name: raw.subject.name,
                ...(typeof raw.subject.icon === 'string' ? { icon: raw.subject.icon } : {}),
            };
        }
        if (raw.display !== undefined) {
            const display = clonePlain(raw.display);
            if (display !== undefined)
                intent.display = display;
        }
        const required = [approve, reject];
        if (intent.remember)
            required.push(intent.remember.approve, intent.remember.reject);
        const offered = required.every((label) => label.length > 0 && optionLabels.includes(label));
        const distinct = new Set(required).size === required.length;
        intent.valid = offered && distinct && optionLabels.length === required.length;
        return intent;
    }
    if (raw.kind === 'plan-review') {
        const approve = typeof raw.approve === 'string' ? raw.approve : '';
        const others = optionLabels.filter((label) => label !== approve);
        const reject = others.length > 0 ? others[0] : '';
        const intent = {
            kind: 'plan-review',
            approve,
            reject,
            valid: approve.length > 0 && reject.length > 0 && optionLabels.includes(approve),
        };
        if (typeof raw.callId === 'string')
            intent.callId = raw.callId;
        if (raw.display !== undefined) {
            const display = clonePlain(raw.display);
            if (display !== undefined)
                intent.display = display;
        }
        return intent;
    }
    return undefined;
}
/** Normalize the original `questions` payload into plain AskUserQuestionItem objects (never paraphrase it). */
function normalizeQuestions(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const entry of raw) {
        if (!isRecord(entry))
            continue;
        if (typeof entry.id !== 'string' || entry.id.length === 0)
            continue;
        if (typeof entry.question !== 'string')
            continue;
        const item = { id: entry.id, question: entry.question };
        if (typeof entry.detail === 'string')
            item.detail = entry.detail;
        if (typeof entry.header === 'string')
            item.header = entry.header;
        if (entry.multiSelect === true)
            item.multiSelect = true;
        const optionLabels = [];
        if (Array.isArray(entry.options)) {
            const options = [];
            for (const option of entry.options) {
                if (!isRecord(option) || typeof option.label !== 'string')
                    continue;
                optionLabels.push(option.label);
                options.push(typeof option.description === 'string'
                    ? { label: option.label, description: option.description }
                    : { label: option.label });
            }
            item.options = options;
        }
        const intent = normalizeIntent(entry.intent, optionLabels);
        if (intent !== undefined)
            item.intent = intent;
        out.push(item);
    }
    return out;
}
/**
 * Unified answer schema used for local DSH answers and remote answers (M10):
 * every question answered exactly once, no unknown/duplicate ids, `selected`
 * only existing string option labels (single-select <= 1), non-string options
 * rejected, empty answers rejected. For DSH timed waits (`allowSkip`) a
 * question explicitly skipped by the user (`selected: []` and no custom) is
 * legal and normalized to `{id, selected: []}`.
 */
export function validateInteractionAnswers(questions, rawAnswers, options = {}) {
    if (!Array.isArray(rawAnswers)) {
        return { ok: false, reason: 'answers 必须是数组，每项形如 {id, selected?, custom?}。' };
    }
    if (!Array.isArray(questions) || questions.length === 0) {
        return { ok: false, reason: '待答问题数据无效：没有可作答的问题。' };
    }
    const byId = new Map();
    for (const question of questions) {
        if (!question || typeof question.id !== 'string' || question.id.length === 0) {
            return { ok: false, reason: '待答问题数据无效：问题缺少 id。' };
        }
        if (byId.has(question.id))
            return { ok: false, reason: `待答问题数据无效：问题 id“${question.id}”重复。` };
        byId.set(question.id, question);
    }
    const rawById = new Map();
    for (const item of rawAnswers) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
            return { ok: false, reason: 'answers 的每一项必须是对象，形如 {id, selected?, custom?}。' };
        }
        const record = item;
        const id = record.id;
        if (typeof id !== 'string' || id.length === 0) {
            return { ok: false, reason: 'answers 的每一项都必须包含非空字符串 id。' };
        }
        if (rawById.has(id))
            return { ok: false, reason: `问题“${id}”被回答了多次；每个问题必须恰好回答一次。` };
        if (!byId.has(id))
            return { ok: false, reason: `答案包含未知的问题 id“${id}”；只能回答原始问题中的问题。` };
        rawById.set(id, record);
    }
    const normalized = [];
    for (const question of questions) {
        const record = rawById.get(question.id);
        if (!record)
            return { ok: false, reason: `缺少问题“${question.id}”的答案；每个问题必须恰好回答一次。` };
        const rawSelected = record.selected === undefined || record.selected === null ? [] : record.selected;
        if (!Array.isArray(rawSelected)) {
            return { ok: false, reason: `问题“${question.id}”的 selected 必须是字符串数组。` };
        }
        const offered = Array.isArray(question.options) ? question.options : [];
        const labels = new Set();
        for (const option of offered) {
            if (option && typeof option.label === 'string')
                labels.add(option.label);
        }
        const selected = [];
        const seenSelected = new Set();
        for (const value of rawSelected) {
            if (typeof value !== 'string') {
                return { ok: false, reason: `问题“${question.id}”的 selected 只能包含字符串选项。` };
            }
            if (seenSelected.has(value)) {
                return { ok: false, reason: `问题“${question.id}”的选项“${value}”重复出现。` };
            }
            seenSelected.add(value);
            if (offered.length === 0) {
                return { ok: false, reason: `问题“${question.id}”没有选项，selected 必须为空，请用 custom 提供自由文本答案。` };
            }
            if (!labels.has(value)) {
                return {
                    ok: false,
                    reason: `问题“${question.id}”的选项“${value}”无效；可选选项：${[...labels].map((l) => `“${l}”`).join('、')}。`,
                };
            }
            selected.push(value);
        }
        if (question.multiSelect !== true && selected.length > 1) {
            return { ok: false, reason: `问题“${question.id}”是单选题，最多只能选择一个选项。` };
        }
        const rawCustom = record.custom;
        let custom = '';
        if (rawCustom !== undefined && rawCustom !== null) {
            if (typeof rawCustom !== 'string')
                return { ok: false, reason: `问题“${question.id}”的 custom 必须是字符串。` };
            custom = rawCustom.trim();
        }
        if (selected.length === 0 && custom.length === 0) {
            // DSH timed ask_user_question: an item with empty selected and no custom
            // is the user explicitly skipping that question. Only legal for timed waits.
            if (options.allowSkip === true) {
                normalized.push({ id: question.id, selected: [] });
                continue;
            }
            return {
                ok: false,
                reason: offered.length === 0
                    ? `问题“${question.id}”没有选项，必须提供非空的 custom 自由文本答案。`
                    : `问题“${question.id}”没有给出答案；请选择有效选项或提供 custom 文本。`,
            };
        }
        normalized.push({ id: question.id, selected, ...(custom.length > 0 ? { custom } : {}) });
    }
    return { ok: true, answers: normalized };
}
/* -------------------------------------------------------------------------- */
/* Payload scrubbing + clamping (M1/M10)                                      */
/* -------------------------------------------------------------------------- */
const LIMIT_BY_KEY = {
    id: INTERACTION_LIMITS.id,
    question: INTERACTION_LIMITS.question,
    header: INTERACTION_LIMITS.question,
    detail: INTERACTION_LIMITS.detail,
    label: INTERACTION_LIMITS.optionLabel,
    description: INTERACTION_LIMITS.optionDescription,
    reason: INTERACTION_LIMITS.reason,
    displayReason: INTERACTION_LIMITS.reason,
    toolArguments: INTERACTION_LIMITS.toolArguments,
    icon: INTERACTION_LIMITS.icon,
    name: INTERACTION_LIMITS.subject,
    approve: INTERACTION_LIMITS.optionLabel,
    reject: INTERACTION_LIMITS.optionLabel,
};
function limitForField(key, fallback) {
    if (key !== undefined && Object.prototype.hasOwnProperty.call(LIMIT_BY_KEY, key))
        return LIMIT_BY_KEY[key];
    return fallback;
}
/**
 * Recursively scrub + clamp a JSON-like payload. `scrubText` is called on
 * every string (full scrub BEFORE any truncation). If the scrubber throws the
 * raw text is never returned: the string becomes a fail-closed marker and
 * `state.failed` is set. Exported so the manager can inject it as the
 * bridge's `scrubPayload` (same limits on both sides).
 */
export function sanitizeInteractionPayload(value, scrubText, state = { remaining: INTERACTION_LIMITS.maxPayloadChars, failed: false }, depth = 0, key) {
    if (depth > INTERACTION_LIMITS.maxPayloadDepth)
        return '[内容层级过深已省略]';
    if (typeof value === 'string') {
        let scrubbed;
        try {
            const out = scrubText(value);
            if (typeof out !== 'string') {
                state.failed = true;
                return SCRUB_FAILED_TEXT;
            }
            scrubbed = out;
        }
        catch {
            state.failed = true;
            return SCRUB_FAILED_TEXT;
        }
        if (state.remaining <= 0)
            return '[内容过长已省略]';
        const limit = Math.min(limitForField(key, INTERACTION_LIMITS.generic), state.remaining);
        const clamped = clampText(scrubbed, limit);
        state.remaining -= clamped.length;
        return clamped;
    }
    if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined)
        return value;
    if (Array.isArray(value)) {
        const out = [];
        for (const entry of value.slice(0, INTERACTION_LIMITS.maxPayloadItems)) {
            out.push(sanitizeInteractionPayload(entry, scrubText, state, depth + 1, key));
        }
        return out;
    }
    if (isRecord(value)) {
        const out = {};
        let count = 0;
        for (const [entryKey, entry] of Object.entries(value)) {
            if (count >= INTERACTION_LIMITS.maxPayloadKeys)
                break;
            if (entryKey === '__proto__' || entryKey === 'constructor' || entryKey === 'prototype')
                continue;
            count += 1;
            const sanitized = sanitizeInteractionPayload(entry, scrubText, state, depth + 1, entryKey);
            if (sanitized !== undefined)
                out[entryKey] = sanitized;
        }
        return out;
    }
    return undefined;
}
function normalizeIntentDecision(payload) {
    if (!isRecord(payload))
        return null;
    if (payload.decision !== undefined) {
        if (typeof payload.decision !== 'string')
            return null;
        return INTENT_DECISIONS.includes(payload.decision)
            ? payload.decision
            : null;
    }
    if (payload.remember !== undefined && typeof payload.remember !== 'boolean')
        return null;
    const remember = payload.remember === true;
    if (payload.outcome === 'allowed-once')
        return remember ? 'remember-approve' : 'approve';
    if (payload.outcome === 'rejected')
        return remember ? 'remember-reject' : 'reject';
    return null;
}
export class InteractionBridge {
    ctx;
    hasRemoteClientFn;
    hasActiveCallFn;
    isVoiceTargetFn;
    announceQuestionFn;
    announceApprovalFn;
    notifyResolvedFn;
    onPendingChanged;
    onNewFn;
    lookupToolArgumentsFn;
    scrubTextFn;
    scrubPayloadFn;
    timeoutMs;
    randomUUID;
    now;
    timers;
    logger;
    pending = new Map();
    /** Every unsettled waterfall race, including ones whose remote branch expired (PC still pending). */
    waiting = new Set();
    disposers = [];
    disposed = false;
    /** Whether the two waterfall listeners were installed (test/diagnostics). */
    registered = false;
    constructor(options = {}) {
        if (options === null || typeof options !== 'object') {
            throw new TypeError('InteractionBridge requires an options object');
        }
        this.ctx = options.ctx;
        this.hasRemoteClientFn = typeof options.hasRemoteClient === 'function' ? options.hasRemoteClient : () => false;
        this.hasActiveCallFn = typeof options.hasActiveCall === 'function' ? options.hasActiveCall : undefined;
        this.isVoiceTargetFn = typeof options.isVoiceTarget === 'function' ? options.isVoiceTarget : undefined;
        this.announceQuestionFn = options.announceQuestion;
        this.announceApprovalFn = options.announceApproval;
        this.notifyResolvedFn = options.notifyResolved;
        this.onPendingChanged = options.onPendingChanged;
        this.onNewFn = options.onNew;
        this.lookupToolArgumentsFn = options.lookupToolArguments;
        this.scrubTextFn = typeof options.scrubText === 'function' ? options.scrubText : undefined;
        this.scrubPayloadFn = typeof options.scrubPayload === 'function' ? options.scrubPayload : undefined;
        const timeoutMs = options.timeoutMs ?? DEFAULT_INTERACTION_TIMEOUT_MS;
        this.timeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
        this.randomUUID = typeof options.randomUUID === 'function' ? options.randomUUID : randomUUID;
        this.now = typeof options.now === 'function' ? options.now : Date.now;
        this.timers = options.timers ?? {
            setTimeout: (fn, ms) => {
                const handle = setTimeout(fn, ms);
                handle.unref?.();
                return handle;
            },
            clearTimeout: (handle) => clearTimeout(handle),
        };
        this.logger = options.logger;
        this.install();
    }
    /** Register both waterfalls with `{prepend:true}` (called once from the constructor). */
    install() {
        const ctx = this.ctx;
        if (!ctx || typeof ctx.on !== 'function')
            return;
        try {
            const disposeQ = ctx.on('user-questions/request', (request, next) => this.handleQuestion(request, next), { prepend: true });
            if (typeof disposeQ === 'function')
                this.disposers.push(disposeQ);
            const disposeA = ctx.on('approval/request', (request, next) => this.handleApproval(request, next), { prepend: true });
            if (typeof disposeA === 'function')
                this.disposers.push(disposeA);
            this.registered = true;
        }
        catch (error) {
            this.logger?.warn?.('dsh-moss-concertante: registering interaction waterfalls failed', error);
            this.registered = false;
        }
    }
    /** Replace the remote-client presence probe (the gateway calls this later). */
    setRemoteClientProbe(fn) {
        if (typeof fn !== 'function')
            return;
        this.hasRemoteClientFn = fn;
    }
    /** True when an authenticated remote (phone) client is online right now. */
    hasRemoteClient() {
        if (this.disposed)
            return false;
        try {
            return this.hasRemoteClientFn() === true;
        }
        catch {
            return false;
        }
    }
    /** True while a voice call is active (legacy fallback: hasRemoteClient). */
    hasActiveCall() {
        if (this.disposed)
            return false;
        try {
            if (this.hasActiveCallFn)
                return this.hasActiveCallFn() === true;
            return this.hasRemoteClientFn() === true;
        }
        catch {
            return false;
        }
    }
    /** True only when the request's session is bound to the current voice target. */
    isVoiceTargetSession(sessionId) {
        if (this.disposed)
            return false;
        if (!this.isVoiceTargetFn)
            return true; // no binding configured (legacy direct use)
        try {
            return typeof sessionId === 'string' && sessionId.length > 0 && this.isVoiceTargetFn(sessionId) === true;
        }
        catch {
            return false;
        }
    }
    /** Binding re-check applied at every visibility / answer / async-push boundary (M8). */
    isBound(record) {
        if (this.disposed)
            return false;
        return this.isVoiceTargetSession(record.sessionId) && this.hasActiveCall();
    }
    /* ---------------------------------------------------------------------- */
    /* Scrubbing helpers                                                      */
    /* ---------------------------------------------------------------------- */
    scrubStrict(text) {
        if (typeof text !== 'string' || text.length === 0)
            return { text: typeof text === 'string' ? text : '', failed: false };
        const fn = this.scrubTextFn;
        if (!fn)
            return { text, failed: false };
        try {
            const out = fn(text);
            if (typeof out !== 'string')
                return { text: SCRUB_FAILED_TEXT, failed: true };
            return { text: out, failed: false };
        }
        catch {
            return { text: SCRUB_FAILED_TEXT, failed: true };
        }
    }
    scrubThrow(text) {
        const result = this.scrubStrict(text);
        if (result.failed)
            throw new Error('interaction scrub failed');
        return result.text;
    }
    sanitizeQuestions(questions) {
        let failed = false;
        const clean = (text, max) => {
            const result = this.scrubStrict(text);
            if (result.failed)
                failed = true;
            return clampText(result.text, max);
        };
        const cleanIntent = (intent) => {
            const out = {
                kind: intent.kind,
                approve: clean(intent.approve, INTERACTION_LIMITS.optionLabel),
                reject: clean(intent.reject, INTERACTION_LIMITS.optionLabel),
                valid: intent.valid,
            };
            if (intent.remember) {
                out.remember = {
                    approve: clean(intent.remember.approve, INTERACTION_LIMITS.optionLabel),
                    reject: clean(intent.remember.reject, INTERACTION_LIMITS.optionLabel),
                };
            }
            if (intent.subject) {
                out.subject = {
                    name: clean(intent.subject.name, INTERACTION_LIMITS.subject),
                    ...(intent.subject.icon !== undefined ? { icon: clean(intent.subject.icon, INTERACTION_LIMITS.icon) } : {}),
                };
            }
            if (intent.callId !== undefined)
                out.callId = clean(intent.callId, INTERACTION_LIMITS.id);
            if (intent.display !== undefined) {
                try {
                    const state = { remaining: INTERACTION_LIMITS.maxPayloadChars, failed: false };
                    out.display = sanitizeInteractionPayload(intent.display, (t) => this.scrubThrow(t), state);
                    if (state.failed)
                        failed = true;
                }
                catch {
                    failed = true;
                    out.display = SCRUB_FAILED_PAYLOAD;
                }
            }
            return out;
        };
        const out = [];
        for (const question of questions.slice(0, INTERACTION_LIMITS.maxQuestions)) {
            const item = {
                id: clean(question.id, INTERACTION_LIMITS.id),
                question: clean(question.question, INTERACTION_LIMITS.question),
            };
            if (question.detail !== undefined)
                item.detail = clean(question.detail, INTERACTION_LIMITS.detail);
            if (question.header !== undefined)
                item.header = clean(question.header, INTERACTION_LIMITS.question);
            if (question.multiSelect === true)
                item.multiSelect = true;
            if (Array.isArray(question.options)) {
                item.options = question.options.slice(0, INTERACTION_LIMITS.maxOptions).map((option) => ({
                    label: clean(option.label, INTERACTION_LIMITS.optionLabel),
                    ...(option.description !== undefined
                        ? { description: clean(option.description, INTERACTION_LIMITS.optionDescription) }
                        : {}),
                }));
            }
            if (question.intent)
                item.intent = cleanIntent(question.intent);
            out.push(item);
        }
        return { questions: out, failed };
    }
    preparePayload(raw) {
        try {
            let value = raw;
            if (this.scrubPayloadFn) {
                const injected = this.scrubPayloadFn(raw);
                if (injected === undefined || injected === null)
                    return { value: SCRUB_FAILED_PAYLOAD, failed: true };
                value = injected;
            }
            const state = { remaining: INTERACTION_LIMITS.maxPayloadChars, failed: false };
            const sanitized = sanitizeInteractionPayload(value, (text) => this.scrubThrow(text), state);
            if (state.failed)
                return { value: SCRUB_FAILED_PAYLOAD, failed: true };
            return { value: sanitized, failed: false };
        }
        catch {
            return { value: SCRUB_FAILED_PAYLOAD, failed: true };
        }
    }
    /* ---------------------------------------------------------------------- */
    /* Waterfall handlers                                                     */
    /* ---------------------------------------------------------------------- */
    async handleQuestion(request, next) {
        if (this.disposed)
            throw makeUnavailableError('交互通道已释放');
        if (typeof next !== 'function')
            throw new TypeError('user-questions/request handler requires next()');
        // Binding: only a question raised by the CURRENT voice target session while
        // a call is active is bridged. Everything else (other sessions, no call) is
        // a pure pass-through so the normal DSH PC UI keeps working unchanged.
        const sessionId = agentSessionId(request?.agent);
        if (!this.isVoiceTargetSession(sessionId) || !this.hasActiveCall())
            return next();
        return this.race('question', request, next);
    }
    async handleApproval(request, next) {
        if (this.disposed)
            return 'unavailable';
        if (typeof next !== 'function')
            throw new TypeError('approval/request handler requires next()');
        const sessionId = agentSessionId(request?.agent);
        if (!this.isVoiceTargetSession(sessionId) || !this.hasActiveCall())
            return next();
        return this.race('approval', request, next);
    }
    race(source, request, next) {
        return new Promise((resolve, reject) => {
            const agent = request?.agent;
            const sessionId = agentSessionId(agent);
            if (!this.isVoiceTargetSession(sessionId) || !this.hasActiveCall()) {
                // Binding changed between the handler check and here: pure pass-through.
                try {
                    Promise.resolve(next()).then(resolve, reject);
                }
                catch (error) {
                    reject(error);
                }
                return;
            }
            const rawQuestions = source === 'question' ? normalizeQuestions(request?.questions) : [];
            // C1: a user-questions request carrying an approval / plan-review intent is
            // approval-class, never an ordinary question answerable by MOSS or by
            // generic option selection.
            const intentQuestion = rawQuestions.find((question) => question.intent?.kind === 'approval' || question.intent?.kind === 'plan-review');
            const kind = source === 'approval' || intentQuestion !== undefined ? 'approval' : 'question';
            const requestId = `${source === 'question' ? 'q' : 'a'}_${this.randomUUID()}`;
            // M10: toolName is shown on the remote card and spoken in the approval
            // hint; scrub + clamp it before it is stored anywhere.
            const rawToolName = typeof request?.toolName === 'string' ? request.toolName : undefined;
            let toolName;
            let toolNameScrubFailed = false;
            if (rawToolName !== undefined) {
                const scrubbedName = this.scrubStrict(rawToolName);
                toolNameScrubFailed = scrubbedName.failed;
                toolName = clampText(scrubbedName.text, INTERACTION_LIMITS.subject);
            }
            const rawPayload = source === 'question'
                ? { questions: request?.questions ?? [], ...(request?.wait !== undefined ? { wait: request.wait } : {}) }
                : {
                    toolName: request?.toolName,
                    callId: request?.callId,
                    reason: request?.reason,
                    ...(request?.displayReason !== undefined ? { displayReason: request.displayReason } : {}),
                };
            const sanitizedQuestions = this.sanitizeQuestions(rawQuestions);
            const preparedPayload = this.preparePayload(rawPayload);
            const scrubFailed = sanitizedQuestions.failed || preparedPayload.failed || toolNameScrubFailed;
            // Scrubbed + clamped payload (approval argument lookup enriches it later via upsert).
            let uiPayload = preparedPayload.value;
            const timed = request?.wait !== undefined && isRecord(request.wait) && request.wait.timed === true;
            const record = {
                requestId,
                kind,
                source,
                sessionId,
                ...(toolName !== undefined ? { toolName } : {}),
                questions: rawQuestions,
                uiQuestions: sanitizedQuestions.questions,
                uiPayload,
                scrubFailed,
                createdAt: this.now(),
                timed,
                forwardedToMoss: false,
                announced: false,
                announcing: false,
                settled: false,
                removed: false,
                remoteState: 'pending',
                localRejected: false,
                revealed: false,
                resolvedNotified: false,
                resolve,
                reject,
            };
            if (kind === 'approval' && typeof request?.reason === 'string') {
                record.approvalOutcomeHint = request.reason;
            }
            this.pending.set(requestId, record);
            this.waiting.add(record);
            const needsArgLookup = kind === 'approval' && source === 'approval'
                && typeof request?.callId === 'string' && typeof this.lookupToolArgumentsFn === 'function';
            if (!needsArgLookup) {
                record.revealed = true;
                this.emitNew(record);
            }
            // FR-08: approvals must show the original tool parameters. DSH omits
            // arguments from the waterfall event (callId links the PC card), so look
            // them up asynchronously; the FIRST onNew is delayed until this settles
            // (success or failure) so clients never lose the enriched first frame.
            // If a snapshot already showed the entry, the revealed push is an upsert
            // with the same requestId and the complete payload.
            if (needsArgLookup) {
                const callId = request.callId;
                void (async () => {
                    let args;
                    try {
                        args = await this.lookupToolArgumentsFn(sessionId, callId);
                    }
                    catch (error) {
                        this.logger?.warn?.('dsh-moss-concertante: tool-argument lookup failed', error);
                    }
                    if (record.settled || record.removed)
                        return;
                    if (typeof args === 'string' && args.length > 0 && isRecord(record.uiPayload)) {
                        const scrub = this.scrubStrict(args);
                        if (scrub.failed) {
                            record.scrubFailed = true;
                        }
                        else {
                            const clampedArgs = clampText(scrub.text, INTERACTION_LIMITS.toolArguments);
                            record.uiPayload = { ...record.uiPayload, toolArguments: clampedArgs };
                        }
                    }
                    record.revealed = true;
                    // M8: async re-push only while the request is still bound to the live call.
                    if (this.isBound(record))
                        this.emitNew(record);
                    this.emitPendingChanged();
                })();
            }
            // --- local (DSH owner UI / Remote waterfall) branch; next() is called exactly once.
            // M8: hand next() an owned branch signal so a remote/MOSS win can abort the
            // native PC card through DSH's own cancel path. Patching the borrowed
            // request is guarded: frozen/non-writable objects fall back to no patch.
            const upstreamSignal = request?.signal;
            const branch = ownBranchSignal(upstreamSignal);
            record.abortBranch = (reason) => branch.abort(reason);
            record.disposeBranch = () => branch.dispose();
            try {
                if (request !== null && typeof request === 'object') {
                    const descriptor = Object.getOwnPropertyDescriptor(request, 'signal');
                    let canAssign = false;
                    if (descriptor === undefined)
                        canAssign = Object.isExtensible(request);
                    else if ('value' in descriptor)
                        canAssign = descriptor.writable === true;
                    else
                        canAssign = typeof descriptor.set === 'function';
                    if (canAssign) {
                        try {
                            request.signal = branch.signal;
                        }
                        catch {
                            /* fall back to unpatched request */
                        }
                    }
                }
            }
            catch {
                /* fall back to unpatched request */
            }
            let local;
            try {
                local = Promise.resolve(next());
            }
            catch (error) {
                local = Promise.reject(error);
            }
            local.then((value) => this.onLocalFulfilled(record, value), (error) => this.onLocalRejected(record, error));
            // --- signal lifetime (the original upstream signal drives cancellation)
            if (upstreamSignal && typeof upstreamSignal.addEventListener === 'function') {
                if (upstreamSignal.aborted) {
                    this.onCancelled(record, upstreamSignal.reason);
                    return;
                }
                const onAbort = () => this.onCancelled(record, upstreamSignal.reason);
                upstreamSignal.addEventListener('abort', onAbort, { once: true });
                record.detachSignal = () => upstreamSignal.removeEventListener('abort', onAbort);
            }
            // --- remote timeout
            if (this.timeoutMs > 0) {
                const handle = this.timers.setTimeout(() => this.onRemoteTimeout(record), this.timeoutMs);
                record.timer = handle;
            }
            // --- announce to MOSS (question: original text + options; approval: hint only)
            this.announce(record, request);
            this.emitPendingChanged();
        });
    }
    announce(record, request) {
        // Only announce for the still-bound current voice target (an external
        // session's request must never be spoken to MOSS).
        if (!this.isVoiceTargetSession(record.sessionId) || !this.hasActiveCall())
            return;
        // M1: scrub failure is fail-closed — never speak a partially scrubbed payload.
        if (record.scrubFailed)
            return;
        let result;
        try {
            if (record.kind === 'question') {
                const fn = this.announceQuestionFn;
                if (typeof fn !== 'function')
                    return;
                result = fn({
                    requestId: record.requestId,
                    sessionId: record.sessionId,
                    questions: record.uiQuestions,
                    ...(record.toolName !== undefined ? { toolName: record.toolName } : {}),
                });
            }
            else {
                const fn = this.announceApprovalFn;
                if (typeof fn !== 'function')
                    return;
                const payload = isRecord(record.uiPayload) ? record.uiPayload : undefined;
                const reason = payload !== undefined && typeof payload.reason === 'string' && payload.reason.length > 0
                    ? payload.reason
                    : (typeof request?.reason === 'string' && request.reason.length > 0 ? this.scrubStrict(request.reason).text.slice(0, INTERACTION_LIMITS.reason) : undefined);
                const intent = record.kind === 'approval' ? record.uiQuestions.find((q) => q.intent)?.intent : undefined;
                result = fn({
                    requestId: record.requestId,
                    sessionId: record.sessionId,
                    ...(record.toolName !== undefined ? { toolName: record.toolName } : {}),
                    ...(reason !== undefined ? { reason } : {}),
                    ...(intent !== undefined ? { intent: intent.kind } : {}),
                    ...(intent?.subject?.name !== undefined ? { subjectName: intent.subject.name } : {}),
                });
            }
        }
        catch (error) {
            this.logger?.warn?.('dsh-moss-concertante: announcing an interaction to MOSS failed', error);
            return;
        }
        // H1/L2: `announced` records that the concrete notice was really accepted
        // by the voice path. A synchronous `true` marks it immediately; a
        // Promise-returning callback (the Host's priority notice path resolves
        // only after the Outbox append succeeded, L2) is tracked through
        // `announcing` (still announceable while in flight) and only marks the
        // record announced once it resolves to exactly `true`. `false`,
        // `undefined`, a throw, a rejection or a Promise resolving non-true leave
        // the record NOT announced, which keeps the generic waiting_user hint /
        // the Host's replay as the fallback.
        if (result === true) {
            this.markAnnounced(record);
            return;
        }
        const pending = result;
        if (pending !== undefined && pending !== null && typeof pending.then === 'function') {
            record.announcing = true;
            // The record became announceable before the announce call (see
            // hasAnnounceablePending): let listeners observe that transition.
            this.emitPendingChanged();
            Promise.resolve(pending).then((accepted) => {
                record.announcing = false;
                if (accepted === true)
                    this.markAnnounced(record);
                // L2: notify listeners either way. On failure the Host can replay
                // the generic waiting_user hint it suppressed while this notice was
                // still in flight; on success the state refresh is harmless.
                this.emitPendingChanged();
            }, (error) => {
                record.announcing = false;
                this.logger?.warn?.('dsh-moss-concertante: announcing an interaction to MOSS failed', error);
                this.emitPendingChanged();
            });
        }
    }
    /**
     * Record that the concrete spoken notice for this request was accepted.
     * Only then may `hasAnnounceablePending` suppress the generic executor
     * waiting_user hint for this session.
     */
    markAnnounced(record) {
        record.announcing = false;
        record.announced = true;
        if (record.kind === 'question' && !record.settled && !record.removed && this.isBound(record)) {
            record.forwardedToMoss = true;
            this.emitPendingChanged();
        }
    }
    /* ---------------------------------------------------------------------- */
    /* Branch transitions                                                     */
    /* ---------------------------------------------------------------------- */
    onLocalFulfilled(record, value) {
        if (record.settled)
            return; // remote already won: late local answer is ignored
        if (record.source === 'approval') {
            // Legacy approval/request waterfall: closed outcome vocabulary.
            const outcome = typeof value === 'string' && APPROVAL_OUTCOMES.includes(value)
                ? value
                : 'unavailable';
            this.settle(record, 'local', outcome);
            return;
        }
        // user-questions waterfall (ordinary question or intent-based approval/plan review):
        // the value must be the DSH `{answers:[...]}` shape validated by the unified schema.
        const localAnswers = isRecord(value) ? value.answers : undefined;
        const normalized = validateInteractionAnswers(record.questions, localAnswers, { allowSkip: record.timed });
        if (!normalized.ok) {
            // A malformed local answer must not be submitted; treat like a local failure.
            this.onLocalRejected(record, new Error(`本地提问应答格式无效：${normalized.reason}`));
            return;
        }
        this.settle(record, 'local', { answers: normalized.answers });
    }
    onLocalRejected(record, error) {
        if (record.settled)
            return;
        record.localRejected = true;
        record.localRejectedError = error;
        if (record.remoteState === 'failed') {
            // Remote already expired: no branch can answer any more -> final fail-closed state.
            this.settleFailure(record, error, 'timeout');
        }
        // Otherwise the phone branch may still answer; keep waiting for it.
    }
    onRemoteTimeout(record) {
        if (record.settled || record.remoteState !== 'pending')
            return;
        record.timer = undefined;
        record.remoteState = 'failed';
        // M9: the remote can no longer answer, but while the PC branch is still
        // pending this is NOT a final state: keep the entry listed as
        // `waitingForLocal`, do not emit a resolved notice yet. Late phone/MOSS
        // answers are rejected because remoteState !== 'pending'.
        if (record.localRejected) {
            this.settleFailure(record, record.localRejectedError, 'timeout');
            return;
        }
        this.emitPendingChanged();
    }
    onCancelled(record, reason) {
        if (record.settled)
            return;
        record.settled = true;
        this.abortBranch(record, reason);
        this.cleanup(record);
        this.pending.delete(record.requestId);
        this.emitPendingChanged();
        this.emitResolved(record, 'cancelled');
        if (record.source === 'approval') {
            record.resolve('cancelled');
        }
        else {
            record.reject(reason !== undefined && reason !== null ? reason : abortError(undefined, '交互请求已取消'));
        }
    }
    /** Remote branch answered (phone RPC or MOSS tool). */
    resolveRemote(record, value, winner) {
        if (record.settled || record.remoteState !== 'pending')
            return false;
        record.remoteState = 'answered';
        this.settle(record, winner, value);
        return true;
    }
    /**
     * First answer wins: remove pending, abort the losing PC branch's signal
     * (native PC card closes via DSH's own cancel path), notify the other side
     * exactly once, resolve the waterfall promise.
     */
    settle(record, winner, value) {
        if (record.settled)
            return;
        record.settled = true;
        if (winner !== 'local') {
            this.abortBranch(record, new Error(winner === 'moss' ? 'handled by MOSS' : 'handled by phone'));
        }
        this.cleanup(record);
        this.pending.delete(record.requestId);
        this.emitPendingChanged();
        this.emitResolved(record, winner);
        record.resolve(value);
    }
    /** No answer available anywhere: approval/request fails closed as 'unavailable', user-questions reject. */
    settleFailure(record, error, winner = 'cancelled') {
        if (record.settled)
            return;
        record.settled = true;
        this.abortBranch(record, error);
        this.cleanup(record);
        this.pending.delete(record.requestId);
        this.emitPendingChanged();
        this.emitResolved(record, winner);
        if (record.source === 'approval') {
            record.resolve('unavailable');
        }
        else {
            record.reject(error instanceof Error ? error : makeUnavailableError('交互请求无法回答'));
        }
    }
    abortBranch(record, reason) {
        const abort = record.abortBranch;
        record.abortBranch = undefined;
        if (!abort)
            return;
        try {
            abort(reason);
        }
        catch {
            /* a branch abort failure must never affect the settled race */
        }
    }
    cleanup(record) {
        this.waiting.delete(record);
        if (record.timer !== undefined) {
            try {
                this.timers.clearTimeout(record.timer);
            }
            catch {
                /* ignore */
            }
            record.timer = undefined;
        }
        if (record.detachSignal) {
            try {
                record.detachSignal();
            }
            catch {
                /* ignore */
            }
            record.detachSignal = undefined;
        }
        const disposeBranch = record.disposeBranch;
        record.disposeBranch = undefined;
        if (disposeBranch) {
            try {
                disposeBranch();
            }
            catch {
                /* ignore */
            }
        }
    }
    /** Resolved notice is emitted at most once, only when the request reaches a final state. */
    emitResolved(record, winner) {
        if (record.resolvedNotified)
            return;
        record.resolvedNotified = true;
        if (!this.notifyResolvedFn)
            return;
        try {
            this.notifyResolvedFn({
                requestId: record.requestId,
                sessionId: record.sessionId,
                kind: record.kind,
                winner,
            });
        }
        catch (error) {
            this.logger?.warn?.('dsh-moss-concertante: notifyResolved callback failed', error);
        }
    }
    emitPendingChanged() {
        if (!this.onPendingChanged)
            return;
        try {
            this.onPendingChanged();
        }
        catch {
            /* listener failures never affect the bridge */
        }
    }
    emitNew(record) {
        if (!this.onNewFn)
            return;
        if (record.settled || record.removed || !record.revealed)
            return;
        // M8: never push a request to the phone after the target switched or the call ended.
        if (!this.isBound(record))
            return;
        try {
            this.onNewFn(this.toUi(record));
        }
        catch (error) {
            this.logger?.warn?.('dsh-moss-concertante: interaction-new callback failed', error);
        }
    }
    toUi(record) {
        const intent = record.kind === 'approval'
            ? record.uiQuestions.find((question) => question.intent !== undefined)?.intent
            : undefined;
        const entry = {
            requestId: record.requestId,
            kind: record.kind,
            sessionId: record.sessionId,
            payload: record.uiPayload,
            questions: record.uiQuestions,
            forwardedToMoss: record.forwardedToMoss,
            createdAt: record.createdAt,
        };
        if (record.toolName !== undefined)
            entry.toolName = record.toolName;
        if (intent !== undefined)
            entry.intent = intent;
        if (record.remoteState === 'failed')
            entry.waitingForLocal = true;
        return entry;
    }
    /* ---------------------------------------------------------------------- */
    /* QuestionResolutionPort + RPC answers                                   */
    /* ---------------------------------------------------------------------- */
    /**
     * Pending interactions visible to the foreground answer tool: only ordinary
     * questions that were actually announced to (and accepted by) MOSS.
     */
    pendingInteractions() {
        const out = [];
        for (const record of this.pending.values()) {
            if (record.kind !== 'question' || record.settled || record.removed)
                continue;
            if (record.forwardedToMoss !== true)
                continue;
            if (record.remoteState !== 'pending')
                continue;
            // Re-check the binding: a request whose session stopped being the voice
            // target is no longer answerable through MOSS.
            if (!this.isBound(record))
                continue;
            const entry = {
                requestId: record.requestId,
                kind: 'question',
                questions: record.uiQuestions,
                forwardedToMoss: true,
                createdAt: record.createdAt,
            };
            if (record.sessionId)
                entry.sessionId = record.sessionId;
            if (record.toolName !== undefined)
                entry.toolName = record.toolName;
            out.push(entry);
        }
        return out;
    }
    /**
     * Pending approval-class interactions exposed read-only (task view / answer
     * tool diagnostics). Approvals are NEVER answerable through MOSS: they stay
     * out of `pendingInteractions()`, `resolveQuestion()` rejects them, and this
     * method only reports the request id, tool name and scrubbed original
     * questions/options for records still bound to the live voice target.
     * `forwardedToMoss` is true only after the approval hint was really accepted.
     */
    pendingApprovals() {
        const out = [];
        for (const record of this.pending.values()) {
            if (record.kind !== 'approval' || record.settled || record.removed)
                continue;
            if (record.remoteState !== 'pending' && !(record.remoteState === 'failed' && !record.localRejected))
                continue;
            if (!this.isBound(record))
                continue;
            const entry = {
                requestId: record.requestId,
                kind: 'approval',
                questions: record.uiQuestions,
                forwardedToMoss: record.announced === true,
                createdAt: record.createdAt,
            };
            if (record.sessionId)
                entry.sessionId = record.sessionId;
            if (record.toolName !== undefined)
                entry.toolName = record.toolName;
            out.push(entry);
        }
        return out;
    }
    /**
     * Map answers validated against the scrubbed/clamped UI questions back onto
     * the ORIGINAL option labels by position. Custom text is passed through
     * unchanged (it is the user's answer, returned locally to DSH).
     */
    mapUiAnswersToOriginal(record, answers) {
        const indexById = new Map();
        record.uiQuestions.forEach((question, index) => indexById.set(question.id, index));
        const mapped = [];
        for (const answer of answers) {
            const index = indexById.get(answer.id);
            if (index === undefined)
                return null;
            const original = record.questions[index];
            const ui = record.uiQuestions[index];
            if (!original || !ui)
                return null;
            const uiLabels = (ui.options ?? []).map((option) => option.label);
            const originalLabels = (original.options ?? []).map((option) => option.label);
            const selected = [];
            for (const label of answer.selected) {
                const position = uiLabels.indexOf(label);
                if (position < 0)
                    return null;
                const originalLabel = originalLabels[position];
                if (typeof originalLabel !== 'string')
                    return null;
                selected.push(originalLabel);
            }
            mapped.push({
                id: original.id,
                selected,
                ...(answer.custom !== undefined ? { custom: answer.custom } : {}),
            });
        }
        return mapped;
    }
    /**
     * Resolve a still-pending, already-forwarded ordinary question with
     * schema-validated answers. False for unknown / not-forwarded / approval /
     * approval-class intent questions / already-settled / remote-expired requests.
     */
    resolveQuestion(requestId, answers) {
        if (this.disposed)
            return false;
        if (typeof requestId !== 'string' || requestId.length === 0)
            return false;
        const record = this.pending.get(requestId);
        if (!record || record.kind !== 'question' || record.settled || record.removed)
            return false;
        if (record.forwardedToMoss !== true)
            return false;
        if (record.remoteState !== 'pending')
            return false;
        // Second binding check at resolution time: the very same predicate (current
        // voice target + whitelisted + active call) must still hold.
        if (!this.isBound(record))
            return false;
        const validation = validateInteractionAnswers(record.uiQuestions, answers, { allowSkip: record.timed });
        if (!validation.ok)
            return false;
        const mapped = this.mapUiAnswersToOriginal(record, validation.answers);
        if (mapped === null)
            return false;
        return this.resolveRemote(record, { answers: mapped }, 'moss');
    }
    /**
     * All pending interactions (ordinary questions + approval-class requests +
     * legacy approvals) for the PC/phone UI, with scrubbed original payload.
     * A request whose call ended / target switched is hidden; a request whose
     * remote branch expired but whose PC branch is still pending stays listed
     * with `waitingForLocal: true` (it cannot be answered remotely any more).
     */
    pendingForUi() {
        const out = [];
        for (const record of this.pending.values()) {
            if (record.settled || record.removed)
                continue;
            if (!this.isBound(record))
                continue;
            if (record.remoteState === 'pending' || (record.remoteState === 'failed' && !record.localRejected)) {
                out.push(this.toUi(record));
            }
        }
        return out;
    }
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
    hasAnnounceablePending(sessionId) {
        if (this.disposed)
            return false;
        if (typeof sessionId !== 'string' || sessionId.length === 0)
            return false;
        for (const record of this.pending.values()) {
            if (record.settled || record.removed || record.scrubFailed)
                continue;
            if (record.sessionId !== sessionId)
                continue;
            if (record.kind !== 'approval' && record.kind !== 'question')
                continue;
            if (record.announced !== true && record.announcing !== true)
                continue;
            if (!this.isBound(record))
                continue;
            return true;
        }
        return false;
    }
    /**
     * True while this session still has any unsettled record in the bridge's
     * pending map. Unlike {@link pendingForUi} / {@link hasAnnounceablePending}
     * this applies NO binding, remote-state or scrub filter: after one approval
     * is answered, a second pending approval/question of the same session must
     * keep a waiting_user status; only an empty pending map allows the Host to
     * flip the active task back to running immediately.
     */
    hasPendingForSession(sessionId) {
        if (typeof sessionId !== 'string' || sessionId.length === 0)
            return false;
        for (const record of this.pending.values()) {
            if (record.settled || record.removed)
                continue;
            if (record.sessionId === sessionId)
                return true;
        }
        return false;
    }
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
    answer(requestId, payload) {
        if (this.disposed)
            return { accepted: false, reason: 'disposed' };
        if (typeof requestId !== 'string' || requestId.length === 0)
            return { accepted: false, reason: 'invalid-request-id' };
        const record = this.pending.get(requestId);
        if (!record || record.settled || record.removed)
            return { accepted: false, reason: 'not-pending' };
        if (record.remoteState !== 'pending')
            return { accepted: false, reason: 'not-pending' };
        // M8: target switched / call ended → old requests are not answerable remotely.
        if (!this.isBound(record))
            return { accepted: false, reason: 'unbound' };
        if (record.kind === 'question') {
            const validation = validateInteractionAnswers(record.uiQuestions, payload?.answers, { allowSkip: record.timed });
            if (!validation.ok)
                return { accepted: false, reason: validation.reason };
            const mapped = this.mapUiAnswersToOriginal(record, validation.answers);
            if (mapped === null)
                return { accepted: false, reason: 'invalid-answer' };
            const accepted = this.resolveRemote(record, { answers: mapped }, 'remote');
            return accepted ? { accepted: true } : { accepted: false, reason: 'not-pending' };
        }
        if (record.source === 'approval') {
            const outcome = payload?.outcome;
            if (outcome !== 'allowed-once' && outcome !== 'rejected' && outcome !== 'cancelled') {
                return { accepted: false, reason: 'invalid-outcome' };
            }
            const accepted = this.resolveRemote(record, outcome, 'remote');
            return accepted ? { accepted: true } : { accepted: false, reason: 'not-pending' };
        }
        // Intent-based approval / plan review: fixed semantics only, mapped to the
        // ORIGINAL option labels. A raw answers payload never grants anything.
        const decision = normalizeIntentDecision(payload);
        if (decision === null) {
            const onlyAnswers = isRecord(payload) && payload.answers !== undefined && payload.outcome === undefined && payload.decision === undefined;
            return { accepted: false, reason: onlyAnswers ? 'approval-required' : 'invalid-decision' };
        }
        const question = record.questions[0];
        const intent = question?.intent;
        if (record.questions.length !== 1 || !question || !intent || intent.valid !== true) {
            return { accepted: false, reason: 'invalid-intent' };
        }
        let label;
        if (decision === 'approve')
            label = intent.approve;
        else if (decision === 'reject')
            label = intent.reject;
        else if (decision === 'remember-approve')
            label = intent.remember?.approve;
        else if (decision === 'remember-reject')
            label = intent.remember?.reject;
        if (typeof label !== 'string' || label.length === 0)
            return { accepted: false, reason: 'invalid-decision' };
        const offered = (question.options ?? []).some((option) => option.label === label);
        if (!offered)
            return { accepted: false, reason: 'invalid-intent' };
        const value = { answers: [{ id: question.id, selected: [label] }] };
        const accepted = this.resolveRemote(record, value, 'remote');
        return accepted ? { accepted: true } : { accepted: false, reason: 'not-pending' };
    }
    /* ---------------------------------------------------------------------- */
    /* Lifecycle                                                              */
    /* ---------------------------------------------------------------------- */
    /** Number of pending waterfall races (tests/diagnostics). */
    pendingCount() {
        return this.pending.size;
    }
    /** Requests whose remote branch expired but whose PC branch is still pending (diagnostics). */
    waitingForLocalCount() {
        let count = 0;
        for (const record of this.pending.values()) {
            if (!record.settled && !record.removed && record.remoteState === 'failed')
                count += 1;
        }
        return count;
    }
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        for (const dispose of this.disposers.splice(0).reverse()) {
            try {
                dispose();
            }
            catch {
                /* ignore */
            }
        }
        this.registered = false;
        const records = [...this.waiting];
        this.pending.clear();
        this.waiting.clear();
        for (const record of records) {
            if (record.settled)
                continue;
            record.settled = true;
            const reason = makeUnavailableError('交互桥已释放，请求已取消');
            this.abortBranch(record, reason);
            this.cleanup(record);
            this.emitResolved(record, 'disposed');
            if (record.source === 'approval') {
                try {
                    record.resolve('unavailable');
                }
                catch {
                    /* ignore */
                }
            }
            else {
                try {
                    record.reject(reason);
                }
                catch {
                    /* ignore */
                }
            }
        }
        this.emitPendingChanged();
    }
}
//# sourceMappingURL=interaction.js.map