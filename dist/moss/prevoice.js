/**
 * Pre-voice filter: LLM-backed dedup / summarize for delegation-layer frames
 * (final / progress / waiting) BEFORE they are clamped and written to the
 * Outbox.
 *
 * Pure logic + dependency injection: this module imports only the prompt
 * constants, the review-model parser/types and the delegation port types. It
 * never imports the manager, the store or the connection.
 *
 * Guarantees:
 *   - `decide()` never throws. Missing model, timeout, network failure, parse
 *     failure or ANY failed code check falls back to `{ action: 'pass' }`
 *     (the caller sends the original text via its existing deterministic path).
 *   - Only the model's compressed TEXT can ever become `rewrite.content`; the
 *     model's reasoning never reaches a decision or a log.
 *   - Logs carry metadata only (decision, reason code, latency, input/output
 *     code-point counts, the first 8 hex chars of the content hash, fallback
 *     flag). Never the frame text, never the summary text, never a key.
 *   - The code, not the model, decides whether a drop / summarize is allowed
 *     (hard validation below).
 */
import { createHash } from 'node:crypto';
import { PREVOICE_SYSTEM_PROMPT } from './prompts.js';
import { parseReviewJson } from './review-model.js';
export const DEFAULT_PREVOICE_BUDGET_CHARS = 1800;
export const DEFAULT_PREVOICE_SUMMARIZE_THRESHOLD = 2000;
export const DEFAULT_PREVOICE_TIMEOUT_MS = 6000;
export const DEFAULT_PREVOICE_MAX_CALLS_PER_CALL = 12;
export const DEFAULT_PREVOICE_HISTORY_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_PREVOICE_MAX_INPUT_CHARS = 12000;
export const DEFAULT_PREVOICE_MAX_NEW_TEXT_CHARS = 8000;
export const PREVOICE_MAX_HISTORY_PER_DELEGATION = 20;
export const PREVOICE_MAX_HISTORY_TEXT_CHARS = 2000;
export const PREVOICE_MAX_DELEGATIONS = 256;
export const PREVOICE_RECENT_SPOKEN_LIMIT = 6;
export const PREVOICE_CONSECUTIVE_FAILURE_LIMIT = 3;
export const PREVOICE_SIMILARITY_THRESHOLD = 0.8;
export const PREVOICE_MODEL_MAX_TOKENS = 1024;
function isRecord(value) {
    return typeof value === 'object' && value !== null;
}
function codePointLength(text) {
    return Array.from(text).length;
}
function sliceCodePoints(text, max) {
    const chars = Array.from(text);
    return chars.length <= max ? text : chars.slice(0, max).join('');
}
function safePositiveInt(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}
function safeNonNegativeNumber(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}
/** Collapse whitespace runs and trim (used for dedup / similarity only). */
export function normalizePreVoiceText(text) {
    return text.replace(/\s+/gu, ' ').trim();
}
/**
 * The executor prefixes backend progress with a fixed source tag
 * (`[会话:… · 任务:…] `). It is useful for the spoken frame and stored in the
 * history verbatim, but it must not inflate similarity comparisons between
 * two progress bodies. Stripped for comparison only.
 */
const PREVOICE_SOURCE_PREFIX_RE = /^\[[^\]]{0,80}\]\s*/u;
export function stripPreVoiceSourcePrefix(text) {
    return typeof text === 'string' ? text.replace(PREVOICE_SOURCE_PREFIX_RE, '') : '';
}
function bigramSet(chars) {
    if (chars.length === 0)
        return new Set();
    if (chars.length === 1)
        return new Set([chars[0]]);
    const grams = new Set();
    for (let i = 0; i + 1 < chars.length; i += 1)
        grams.add(`${chars[i]}${chars[i + 1]}`);
    return grams;
}
/** Default similarity: character-bigram Jaccard over code points (0..1). */
export function preVoiceSimilarity(a, b) {
    const na = normalizePreVoiceText(stripPreVoiceSourcePrefix(typeof a === 'string' ? a : ''));
    const nb = normalizePreVoiceText(stripPreVoiceSourcePrefix(typeof b === 'string' ? b : ''));
    if (na === nb)
        return 1;
    if (na.length === 0 || nb.length === 0)
        return 0;
    const setA = bigramSet(Array.from(na));
    const setB = bigramSet(Array.from(nb));
    if (setA.size === 0 || setB.size === 0)
        return 0;
    let intersection = 0;
    for (const gram of setA)
        if (setB.has(gram))
            intersection += 1;
    const union = setA.size + setB.size - intersection;
    return union <= 0 ? 0 : intersection / union;
}
function isSimilarText(a, b, similarity, threshold) {
    const na = normalizePreVoiceText(stripPreVoiceSourcePrefix(typeof a === 'string' ? a : ''));
    const nb = normalizePreVoiceText(stripPreVoiceSourcePrefix(typeof b === 'string' ? b : ''));
    if (na.length === 0 || nb.length === 0)
        return na.length === 0 && nb.length === 0;
    if (na === nb)
        return true;
    if (na.includes(nb) || nb.includes(na))
        return true;
    let score = 0;
    try {
        score = similarity(na, nb);
    }
    catch {
        score = 0;
    }
    return typeof score === 'number' && Number.isFinite(score) && score >= threshold;
}
/** Full SHA-256 hex of the content (decision cache key; never logged). */
function preVoiceFullContentHash(text) {
    try {
        return createHash('sha256').update(typeof text === 'string' ? text : '').digest('hex');
    }
    catch {
        return '';
    }
}
/** First 8 hex chars of the SHA-256 of the content (metadata-only logging). */
export function preVoiceContentHash(text) {
    try {
        return createHash('sha256').update(typeof text === 'string' ? text : '').digest('hex').slice(0, 8);
    }
    catch {
        return '00000000';
    }
}
function isoTime(at) {
    if (typeof at === 'number' && Number.isFinite(at)) {
        try {
            return new Date(at).toISOString();
        }
        catch {
            return '';
        }
    }
    return '';
}
/**
 * Numeric tokens in a summary must be grounded in the source:
 *  - a token with a leading sign (+ / - / −) or a trailing percent (% / ％)
 *    must appear in the source verbatim (50 -> 50% and 5 -> -5 are rejected);
 *  - a token carrying thousands commas may match after removing the commas
 *    (10,000 ≡ 10000), and only then;
 *  - any other token (dates/times/decimals joined by . : / -) must appear
 *    verbatim in the source.
 */
function summaryNumbersGrounded(output, source) {
    const re = /[+\-−]?[\p{Nd}]+(?:[.,:：/／\-][\p{Nd}]+)*(?:[%％])?/gu;
    for (const match of output.matchAll(re)) {
        const token = match[0];
        const hasSign = /^[+\-−]/u.test(token);
        const hasPercent = /[%％]$/u.test(token);
        if (hasSign || hasPercent) {
            if (!source.includes(token))
                return false;
            continue;
        }
        if (token.includes(',')) {
            if (!source.includes(token) && !source.includes(token.replace(/,/gu, '')))
                return false;
            continue;
        }
        if (!source.includes(token))
            return false;
    }
    return true;
}
/**
 * >= 90% of the output characters (punctuation/whitespace removed) must be in
 * the source (multiset). ASCII digits, signs, percent signs and commas are
 * meaningful characters, NOT punctuation to strip: changing 50 to 50% or 5 to
 * -5 must cost characters. Thousands-grouping commas are normalized on both
 * sides so the accepted 10,000 ≡ 10000 equivalence also holds here.
 */
function summaryCharsGrounded(output, source) {
    const strip = (value) => Array.from(value
        .replace(/[\s\p{P}\p{Z}]/gu, (ch) => (/[0-9+\-−%％,]/u.test(ch) ? ch : ''))
        .replace(/(?<=\d),(?=\d{3}(?!\d))/gu, ''));
    const outChars = strip(output);
    if (outChars.length === 0)
        return false;
    const sourceCounts = new Map();
    for (const ch of strip(source))
        sourceCounts.set(ch, (sourceCounts.get(ch) ?? 0) + 1);
    let matched = 0;
    for (const ch of outChars) {
        const available = sourceCounts.get(ch) ?? 0;
        if (available > 0) {
            matched += 1;
            sourceCounts.set(ch, available - 1);
        }
    }
    return matched / outChars.length >= 0.9;
}
/** Any 《…》 in the output must match targetTitle verbatim; unpaired brackets fail. */
function summaryTitlesGrounded(output, targetTitle) {
    let depth = 0;
    for (const ch of output) {
        if (ch === '《') {
            depth += 1;
            if (depth > 1)
                return false;
        }
        else if (ch === '》') {
            depth -= 1;
            if (depth < 0)
                return false;
        }
    }
    if (depth !== 0)
        return false;
    const re = /《([^《》]*)》/gu;
    for (const match of output.matchAll(re)) {
        if (typeof targetTitle !== 'string' || match[1] !== targetTitle)
            return false;
    }
    return true;
}
function validateModelOutput(parsed, ctx) {
    if (!isRecord(parsed))
        return { ok: false, reasonCode: 'parse-failed' };
    const decision = parsed.decision;
    const rawReason = typeof parsed.reasonCode === 'string' && parsed.reasonCode.trim().length > 0
        ? parsed.reasonCode.trim()
        : '';
    if (decision === 'pass')
        return { ok: true, decision: { kind: 'pass' } };
    if (decision === 'dedup') {
        const reasonCode = rawReason.length > 0 ? rawReason : 'duplicate';
        const sameKind = ctx.history.filter((entry) => entry.kind === ctx.frame.kind);
        const normalizedNew = normalizePreVoiceText(ctx.content);
        const exact = sameKind.some((entry) => normalizePreVoiceText(entry.text) === normalizedNew);
        if (ctx.frame.kind === 'final') {
            // A final receipt may only be dropped when this task already spoke an
            // identical final receipt in full. Similarity is NOT enough.
            if (!exact)
                return { ok: false, reasonCode: 'dedup-unverified' };
            return { ok: true, decision: { kind: 'drop', reasonCode } };
        }
        if (exact)
            return { ok: true, decision: { kind: 'drop', reasonCode } };
        if (reasonCode === 'no_new_info') {
            const near = sameKind.some((entry) => isSimilarText(entry.text, ctx.content, ctx.similarity, PREVOICE_SIMILARITY_THRESHOLD));
            if (near)
                return { ok: true, decision: { kind: 'drop', reasonCode } };
        }
        return { ok: false, reasonCode: 'dedup-unverified' };
    }
    if (decision === 'summarize') {
        if (ctx.inputChars <= ctx.threshold)
            return { ok: false, reasonCode: 'summarize-not-needed' };
        const text = parsed.text;
        if (typeof text !== 'string' || text.trim().length === 0)
            return { ok: false, reasonCode: 'summary-empty' };
        if (codePointLength(text) > ctx.budgetChars)
            return { ok: false, reasonCode: 'summary-over-budget' };
        if (!summaryNumbersGrounded(text, ctx.content))
            return { ok: false, reasonCode: 'summary-new-number' };
        if (!summaryCharsGrounded(text, ctx.content))
            return { ok: false, reasonCode: 'summary-new-chars' };
        if (!summaryTitlesGrounded(text, ctx.frame.targetTitle))
            return { ok: false, reasonCode: 'summary-title-mismatch' };
        return { ok: true, decision: { kind: 'rewrite', content: text, reasonCode: rawReason.length > 0 ? rawReason : 'too_long' } };
    }
    return { ok: false, reasonCode: 'invalid-decision' };
}
function mapSemanticDecision(decision, mode) {
    if (decision.kind === 'pass')
        return { action: 'pass' };
    if (mode === 'shadow') {
        return {
            action: 'shadow',
            would: decision.kind === 'drop' ? 'drop' : 'rewrite',
            reasonCode: decision.reasonCode,
        };
    }
    if (decision.kind === 'drop')
        return { action: 'drop', reasonCode: decision.reasonCode };
    return { action: 'rewrite', content: decision.content, summarized: true };
}
function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            reject(new Error('prevoice-timeout'));
        }, ms);
        try {
            timer.unref?.();
        }
        catch {
            /* ignore */
        }
        promise.then((value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        }, (error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
    });
}
export function createPreVoiceFilter(deps) {
    if (deps === null || typeof deps !== 'object') {
        throw new TypeError('createPreVoiceFilter requires a deps object');
    }
    if (typeof deps.getMode !== 'function')
        throw new TypeError('deps.getMode must be a function');
    if (typeof deps.getReviewModel !== 'function')
        throw new TypeError('deps.getReviewModel must be a function');
    if (typeof deps.getRecentSpoken !== 'function')
        throw new TypeError('deps.getRecentSpoken must be a function');
    const budgetChars = safePositiveInt(deps.budgetChars, DEFAULT_PREVOICE_BUDGET_CHARS);
    const summarizeThreshold = safePositiveInt(deps.summarizeThreshold, DEFAULT_PREVOICE_SUMMARIZE_THRESHOLD);
    const timeoutMs = safePositiveInt(deps.timeoutMs, DEFAULT_PREVOICE_TIMEOUT_MS);
    const maxCallsPerCall = safePositiveInt(deps.maxCallsPerCall, DEFAULT_PREVOICE_MAX_CALLS_PER_CALL);
    const historyTtlMs = safeNonNegativeNumber(deps.historyTtlMs, DEFAULT_PREVOICE_HISTORY_TTL_MS);
    const maxInputChars = safePositiveInt(deps.maxInputChars, DEFAULT_PREVOICE_MAX_INPUT_CHARS);
    const maxNewTextChars = safePositiveInt(deps.maxNewTextChars, DEFAULT_PREVOICE_MAX_NEW_TEXT_CHARS);
    const similarity = typeof deps.similarity === 'function' ? deps.similarity : preVoiceSimilarity;
    const logger = deps.logger;
    let disposed = false;
    /** Spoken history per delegation; only the actually persisted text is stored. */
    const histories = new Map();
    /** Bumped on every history mutation so cached decisions never outlive their history. */
    const historyVersions = new Map();
    /** delegationId + kind + full content hash + history version -> validated decision (per call). */
    const decisionCache = new Map();
    const callState = { initialized: false, callId: undefined, calls: 0, failures: 0 };
    let lastDecisionMetadata;
    function safeNow() {
        try {
            const value = deps.now?.();
            return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
        }
        catch {
            return Date.now();
        }
    }
    function resetCall() {
        callState.calls = 0;
        callState.failures = 0;
        decisionCache.clear();
    }
    function currentMode() {
        try {
            const rawMode = deps.getMode();
            if (rawMode === 'on' || rawMode === 'shadow')
                return rawMode;
        }
        catch {
            /* a failing getMode means off */
        }
        return 'off';
    }
    function readCallId() {
        if (typeof deps.getCallId !== 'function')
            return { available: false, id: undefined };
        try {
            return { available: true, id: deps.getCallId() };
        }
        catch {
            return { available: false, id: undefined };
        }
    }
    function syncCallContext() {
        const current = readCallId();
        if (!current.available)
            return current;
        if (!callState.initialized || current.id !== callState.callId) {
            callState.initialized = true;
            callState.callId = current.id;
            resetCall();
        }
        return current;
    }
    function bumpHistoryVersion(delegationId) {
        historyVersions.set(delegationId, (historyVersions.get(delegationId) ?? 0) + 1);
    }
    function log(level, message, meta) {
        lastDecisionMetadata = meta;
        try {
            const fn = logger?.[level];
            if (typeof fn === 'function')
                fn.call(logger, `prevoice: ${message}`, meta);
        }
        catch {
            /* logging must never affect a decision */
        }
    }
    function pruneHistory(delegationId) {
        const list = histories.get(delegationId);
        if (list === undefined)
            return [];
        if (historyTtlMs <= 0)
            return list;
        const cutoff = safeNow() - historyTtlMs;
        const kept = list.filter((entry) => entry.at >= cutoff);
        if (kept.length !== list.length) {
            bumpHistoryVersion(delegationId);
            if (kept.length === 0)
                histories.delete(delegationId);
            else
                histories.set(delegationId, kept);
        }
        return kept;
    }
    function evictOldDelegationsIfNeeded() {
        if (histories.size <= PREVOICE_MAX_DELEGATIONS)
            return;
        const oldest = [];
        for (const [id, list] of histories) {
            const last = list.length > 0 ? list[list.length - 1] : undefined;
            oldest.push({ id, at: last?.at ?? 0 });
        }
        oldest.sort((a, b) => a.at - b.at);
        for (let i = 0; i < oldest.length && histories.size > PREVOICE_MAX_DELEGATIONS; i += 1) {
            const victim = oldest[i].id;
            histories.delete(victim);
            bumpHistoryVersion(victim);
        }
    }
    function readRecentSpoken() {
        let raw;
        try {
            raw = deps.getRecentSpoken();
        }
        catch {
            return [];
        }
        if (!Array.isArray(raw))
            return [];
        const entries = [];
        for (const item of raw) {
            if (!isRecord(item))
                continue;
            if (typeof item.text !== 'string' || item.text.length === 0)
                continue;
            entries.push({
                at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
                text: sliceCodePoints(item.text, PREVOICE_MAX_HISTORY_TEXT_CHARS),
            });
        }
        return entries.slice(-PREVOICE_RECENT_SPOKEN_LIMIT);
    }
    async function decide(frame) {
        const PASS = { action: 'pass' };
        try {
            if (disposed)
                return PASS;
            if (!isRecord(frame))
                return PASS;
            if (typeof frame.delegationId !== 'string' || frame.delegationId.length === 0)
                return PASS;
            if (typeof frame.content !== 'string' || frame.content.length === 0)
                return PASS;
            if (frame.kind !== 'final' && frame.kind !== 'progress' && frame.kind !== 'waiting')
                return PASS;
            const mode = currentMode();
            if (mode === 'off')
                return PASS;
            const callAtStart = syncCallContext();
            const content = frame.content;
            const inputChars = codePointLength(content);
            const contentHash = preVoiceContentHash(content);
            const baseMeta = {
                delegationId: frame.delegationId,
                kind: frame.kind,
                mode,
                inputChars,
                hash: contentHash,
            };
            // m7: a single frame text larger than the cap is never sent to the model.
            if (inputChars > maxNewTextChars) {
                log('debug', 'frame too long for review model; passing original', {
                    ...baseMeta,
                    action: 'pass',
                    reasonCode: 'input-too-long',
                    fallback: true,
                });
                return PASS;
            }
            const history = pruneHistory(frame.delegationId);
            const overThreshold = inputChars > summarizeThreshold;
            const similarInHistory = history.some((entry) => entry.kind === frame.kind
                && isSimilarText(entry.text, content, similarity, PREVOICE_SIMILARITY_THRESHOLD));
            // Cheap pre-screen: only a too-long frame or one similar to something
            // already spoken for THIS task is worth a model call.
            if (!overThreshold && !similarInHistory) {
                return PASS;
            }
            if (callState.failures >= PREVOICE_CONSECUTIVE_FAILURE_LIMIT) {
                log('debug', 'circuit open; passing original', {
                    ...baseMeta,
                    action: 'pass',
                    reasonCode: 'circuit-open',
                    fallback: true,
                });
                return PASS;
            }
            const cacheKey = `${frame.delegationId}\u0000${frame.kind}\u0000${preVoiceFullContentHash(content)}\u0000${historyVersions.get(frame.delegationId) ?? 0}`;
            const cached = decisionCache.get(cacheKey);
            if (cached !== undefined) {
                const mapped = mapSemanticDecision(cached, mode);
                log('debug', 'cached decision', {
                    ...baseMeta,
                    action: mapped.action,
                    reasonCode: cached.kind === 'pass' ? 'ok' : cached.reasonCode,
                    outputChars: cached.kind === 'rewrite' ? codePointLength(cached.content) : 0,
                    fallback: false,
                    cached: true,
                });
                return mapped;
            }
            if (callState.calls >= maxCallsPerCall) {
                log('warn', 'per-call model call budget exhausted; passing original', {
                    ...baseMeta,
                    action: 'pass',
                    reasonCode: 'call-budget-exhausted',
                    fallback: true,
                    calls: callState.calls,
                });
                return PASS;
            }
            let model;
            try {
                model = deps.getReviewModel();
            }
            catch {
                model = undefined;
            }
            if (model === undefined || model === null || typeof model.complete !== 'function') {
                callState.failures += 1;
                log('debug', 'review model unavailable; passing original', {
                    ...baseMeta,
                    action: 'pass',
                    reasonCode: 'model-unavailable',
                    fallback: true,
                    failures: callState.failures,
                });
                return PASS;
            }
            const recentSpoken = readRecentSpoken();
            const userInput = {
                schema: 'concertante.prevoice.v1',
                newText: {
                    kind: frame.kind,
                    status: frame.status,
                    text: content,
                    ...(typeof frame.targetTitle === 'string' && frame.targetTitle.length > 0
                        ? { targetTitle: frame.targetTitle }
                        : {}),
                    delegationId: frame.delegationId,
                },
                taskHistory: history.map((entry) => ({
                    kind: entry.kind,
                    status: entry.status,
                    text: entry.text,
                    at: isoTime(entry.at),
                })),
                recentSpoken: recentSpoken.map((entry) => ({ at: isoTime(entry.at), text: entry.text })),
                budgetChars,
            };
            // m7: bound the whole serialized input. Over the cap, drop the oldest
            // taskHistory / recentSpoken entries (whichever is oldest first) until
            // it fits; if the bare frame still exceeds the cap, pass without a model.
            const inputLength = () => codePointLength(JSON.stringify(userInput));
            while (inputLength() > maxInputChars
                && (userInput.taskHistory.length > 0 || userInput.recentSpoken.length > 0)) {
                const oldestHistory = userInput.taskHistory[0];
                const oldestRecent = userInput.recentSpoken[0];
                if (oldestHistory === undefined) {
                    userInput.recentSpoken.shift();
                }
                else if (oldestRecent === undefined) {
                    userInput.taskHistory.shift();
                }
                else if (String(oldestHistory.at) <= String(oldestRecent.at)) {
                    userInput.taskHistory.shift();
                }
                else {
                    userInput.recentSpoken.shift();
                }
            }
            if (inputLength() > maxInputChars) {
                log('debug', 'review model input exceeds the cap; passing original', {
                    ...baseMeta,
                    action: 'pass',
                    reasonCode: 'input-too-long',
                    fallback: true,
                });
                return PASS;
            }
            callState.calls += 1;
            const started = safeNow();
            let result;
            try {
                const pending = Promise.resolve().then(() => model.complete({
                    system: PREVOICE_SYSTEM_PROMPT,
                    user: JSON.stringify(userInput),
                    maxTokens: PREVOICE_MODEL_MAX_TOKENS,
                    timeoutMs,
                }));
                result = await withTimeout(pending, timeoutMs);
            }
            catch (err) {
                const timedOut = err instanceof Error && err.message === 'prevoice-timeout';
                // Never carry the exception message (it may hold upstream data).
                result = { ok: false, errorCode: timedOut ? 'timeout' : 'error' };
            }
            // m4: the voice call may have switched while the model was in flight.
            // Discard the stale result without counting a failure or caching it.
            if (callAtStart.available) {
                const callNow = readCallId();
                if (callNow.available && callNow.id !== callAtStart.id) {
                    return PASS;
                }
            }
            const latencyMs = Math.max(0, Math.round(safeNow() - started));
            if (!isRecord(result) || result.ok !== true || typeof result.content !== 'string') {
                callState.failures += 1;
                const errorCode = isRecord(result) && typeof result.errorCode === 'string' && result.errorCode.length > 0
                    ? result.errorCode
                    : 'timeout';
                log(errorCode === 'timeout' ? 'debug' : 'error', 'review model call failed; passing original', {
                    ...baseMeta,
                    action: 'pass',
                    reasonCode: errorCode,
                    latencyMs,
                    outputChars: 0,
                    fallback: true,
                    failures: callState.failures,
                });
                return PASS;
            }
            const parsed = parseReviewJson(result.content);
            const validated = validateModelOutput(parsed, {
                frame,
                content,
                inputChars,
                threshold: summarizeThreshold,
                budgetChars,
                history,
                similarity,
            });
            if (!validated.ok) {
                callState.failures += 1;
                const candidateText = isRecord(parsed) && typeof parsed.text === 'string' ? parsed.text : '';
                log('debug', 'model output rejected by code checks; passing original', {
                    ...baseMeta,
                    action: 'pass',
                    reasonCode: validated.reasonCode,
                    latencyMs,
                    outputChars: codePointLength(candidateText),
                    fallback: true,
                    failures: callState.failures,
                });
                return PASS;
            }
            callState.failures = 0;
            decisionCache.set(cacheKey, validated.decision);
            const mapped = mapSemanticDecision(validated.decision, mode);
            log(mapped.action === 'pass' ? 'debug' : 'info', 'decision', {
                ...baseMeta,
                action: mapped.action,
                ...(mapped.action === 'shadow' ? { would: mapped.would } : {}),
                reasonCode: validated.decision.kind === 'pass' ? 'ok' : validated.decision.reasonCode,
                latencyMs,
                outputChars: validated.decision.kind === 'rewrite' ? codePointLength(validated.decision.content) : 0,
                fallback: false,
            });
            return mapped;
        }
        catch {
            // Other unexpected failures: metadata only, never the error message.
            try {
                log('error', 'prevoice decide failed; passing original', {
                    action: 'pass',
                    reasonCode: 'error',
                    fallback: true,
                });
            }
            catch {
                /* ignore */
            }
            return PASS;
        }
    }
    function record(frame, sentText) {
        try {
            if (disposed)
                return;
            // m3: off means no frame text is retained anywhere, including history.
            if (currentMode() === 'off')
                return;
            if (!isRecord(frame))
                return;
            if (typeof frame.delegationId !== 'string' || frame.delegationId.length === 0)
                return;
            if (typeof sentText !== 'string' || sentText.length === 0)
                return;
            if (frame.kind !== 'final' && frame.kind !== 'progress' && frame.kind !== 'waiting')
                return;
            syncCallContext();
            pruneHistory(frame.delegationId);
            const list = histories.get(frame.delegationId) ?? [];
            list.push({
                kind: frame.kind,
                status: typeof frame.status === 'string' ? frame.status : '',
                text: sliceCodePoints(sentText, PREVOICE_MAX_HISTORY_TEXT_CHARS),
                at: safeNow(),
            });
            while (list.length > PREVOICE_MAX_HISTORY_PER_DELEGATION)
                list.shift();
            histories.set(frame.delegationId, list);
            bumpHistoryVersion(frame.delegationId);
            evictOldDelegationsIfNeeded();
        }
        catch {
            /* record must never throw into the delegation layer */
        }
    }
    return {
        decide,
        record,
        /** Synchronous enable probe: only on/shadow consult the model. */
        enabled() {
            return !disposed && currentMode() !== 'off';
        },
        dispose() {
            disposed = true;
            histories.clear();
            historyVersions.clear();
            decisionCache.clear();
            callState.calls = 0;
            callState.failures = 0;
            callState.initialized = false;
            callState.callId = undefined;
            lastDecisionMetadata = undefined;
        },
        resetCall,
        getHistory(delegationId) {
            const list = histories.get(delegationId);
            return list === undefined ? [] : list.map((entry) => ({ ...entry }));
        },
        getLastDecisionMetadata() {
            return lastDecisionMetadata === undefined ? undefined : { ...lastDecisionMetadata };
        },
    };
}
//# sourceMappingURL=prevoice.js.map