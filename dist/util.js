/**
 * Pure helpers shared across dsh-moss-concertante.
 *
 * Everything in this module is stateless: functions are pure and the only
 * class (RateLimiter) keeps its state on the instance. No module-level
 * mutable state, no timers left behind.
 */
import { createHash } from 'node:crypto';
/** MOSS append content limit (Unicode code points, including the ellipsis). */
export const APPEND_CONTENT_MAX_CHARS = 2000;
/** Whole-template fallback summary limit (Unicode code points). */
export const TEMPLATE_SUMMARY_MAX_CHARS = 2000;
/** Per-field caps for the fixed-template fallback summary. */
export const TEMPLATE_SUMMARY_TITLE_MAX_CHARS = 40;
export const TEMPLATE_SUMMARY_DETAIL_MAX_CHARS = 200;
/** Fixed-width UTC timestamp field in the template fallback summary. */
export const TEMPLATE_SUMMARY_TIME_MAX_CHARS = 24;
const REDACTED = '<redacted>';
/**
 * Replace every occurrence of any secret in `text` with `<redacted>`.
 *
 * - Empty / non-string secrets are ignored (an empty secret would otherwise
 *   insert a placeholder between every character).
 * - Matching is literal (plain `indexOf`, no regex interpretation).
 * - Every occurrence of every secret produces an interval; overlapping or
 *   touching intervals are merged before replacing, so overlapping secrets
 *   such as `abcd` and `cdef` in `abcdef` hide the whole union (`<redacted>`)
 *   instead of leaking an unmatched tail. The replacement placeholder is
 *   never re-scanned.
 * - Never throws for odd inputs; returns the original text when nothing matches.
 */
export function redactSecrets(text, secrets) {
    if (typeof text !== 'string' || text.length === 0)
        return text;
    if (!Array.isArray(secrets) || secrets.length === 0)
        return text;
    const unique = Array.from(new Set(secrets.filter((s) => typeof s === 'string' && s.length > 0)));
    if (unique.length === 0)
        return text;
    const intervals = [];
    for (const secret of unique) {
        let from = 0;
        for (;;) {
            const at = text.indexOf(secret, from);
            if (at < 0)
                break;
            intervals.push([at, at + secret.length]);
            // Advance by one code unit so overlapping occurrences of the same
            // secret (e.g. "aa" in "aaa") are all covered.
            from = at + 1;
        }
    }
    if (intervals.length === 0)
        return text;
    intervals.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const parts = [];
    let cursor = 0;
    let start = intervals[0][0];
    let end = intervals[0][1];
    const emit = (spanStart, spanEnd) => {
        parts.push(text.slice(cursor, spanStart), REDACTED);
        cursor = spanEnd;
    };
    for (let i = 1; i < intervals.length; i += 1) {
        const [nextStart, nextEnd] = intervals[i];
        if (nextStart <= end) {
            if (nextEnd > end)
                end = nextEnd;
        }
        else {
            emit(start, end);
            start = nextStart;
            end = nextEnd;
        }
    }
    emit(start, end);
    parts.push(text.slice(cursor));
    return parts.join('');
}
/**
 * Unified output scrubbing helper used at every Host exit (MOSS appends,
 * tool results, transcripts, summaries, receipts, errors).
 *
 * Replaces every occurrence of every active secret (the MOSS API key and every
 * saved user credential value) with `<redacted>`. Accepts any iterable so
 * callers can pass a live Set/array. Non-string input is returned unchanged;
 * never throws.
 */
export function scrubAll(text, secrets) {
    if (typeof text !== 'string' || text.length === 0)
        return text;
    if (secrets === null || secrets === undefined)
        return text;
    let list;
    try {
        if (!Array.isArray(secrets)) {
            if (typeof secrets !== 'object' && typeof secrets !== 'function')
                return REDACTED;
            const iterator = secrets[Symbol.iterator];
            if (typeof iterator !== 'function')
                return REDACTED;
        }
        list = Array.isArray(secrets) ? secrets : Array.from(secrets);
    }
    catch {
        // Fail closed: if the active-secret set cannot be enumerated we cannot
        // prove the text is clean, so discard it behind a fixed safe placeholder
        // instead of returning (potentially secret-bearing) text unchanged.
        return REDACTED;
    }
    try {
        return redactSecrets(text, list);
    }
    catch {
        return REDACTED;
    }
}
/**
 * Clamp text to at most `maxChars` Unicode code points (Array.from), marking a
 * truncated tail with a single `…` that is included in the budget. Never
 * splits a surrogate pair. Text that already fits is returned unchanged.
 */
export function clampAppendContent(text, maxChars = APPEND_CONTENT_MAX_CHARS) {
    if (typeof text !== 'string')
        return '';
    const limit = normalizeLimit(maxChars, APPEND_CONTENT_MAX_CHARS);
    const chars = Array.from(text);
    if (chars.length <= limit)
        return text;
    if (limit <= 0)
        return '';
    if (limit === 1)
        return '…';
    return chars.slice(0, limit - 1).join('') + '…';
}
function normalizeLimit(maxChars, fallback) {
    if (typeof maxChars !== 'number' || Number.isNaN(maxChars))
        return fallback;
    if (maxChars === Number.POSITIVE_INFINITY)
        return Number.POSITIVE_INFINITY;
    if (!Number.isFinite(maxChars))
        return 0;
    return Math.max(0, Math.floor(maxChars));
}
/** Collapse all whitespace (including newlines) to single spaces and trim. */
function oneLine(value) {
    if (typeof value !== 'string')
        return '';
    return value.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
}
/** Truncate to `max` code points with a trailing `…` inside the budget. */
function clampChars(text, max) {
    const chars = Array.from(text);
    if (chars.length <= max)
        return text;
    if (max <= 0)
        return '';
    if (max === 1)
        return '…';
    return chars.slice(0, max - 1).join('') + '…';
}
function formatTemplateLine(record) {
    const rawTitle = oneLine(record.targetTitle);
    const title = (rawTitle ? clampChars(rawTitle, TEMPLATE_SUMMARY_TITLE_MAX_CHARS) : '未命名') || '未命名';
    const rawId = oneLine(record.taskId);
    const id = shortId(rawId) || '-';
    const status = oneLine(record.status) || 'unknown';
    const resultText = oneLine(record.result);
    const uncertaintyText = oneLine(record.uncertainty);
    let detail;
    if (resultText && uncertaintyText && uncertaintyText !== resultText) {
        detail = `${resultText}；不确定：${uncertaintyText}`;
    }
    else {
        detail = resultText || uncertaintyText;
    }
    detail = detail ? clampChars(detail, TEMPLATE_SUMMARY_DETAIL_MAX_CHARS) : '';
    const time = formatTemplateTime(record.updatedAt);
    const head = `[${title}·${id}] ${status}${time ? ` ${time}` : ''}`;
    return detail ? `${head} ${detail}` : head;
}
/**
 * Fixed-width UTC timestamp for the template line (at most
 * TEMPLATE_SUMMARY_TIME_MAX_CHARS code points). Missing/invalid timestamps
 * yield `''` so the field is simply omitted.
 */
function formatTemplateTime(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0)
        return '';
    const date = new Date(ms);
    if (!Number.isFinite(date.getTime()))
        return '';
    let iso;
    try {
        iso = date.toISOString();
    }
    catch {
        return '';
    }
    return clampChars(oneLine(iso), TEMPLATE_SUMMARY_TIME_MAX_CHARS);
}
/**
 * Fixed-template, deterministic fallback summary for old undelivered receipts.
 *
 * One line per task: `[标题·短id] 状态 时间 结果/原因` where the time is the
 * fixed-width UTC ISO timestamp of `updatedAt` (omitted for missing/invalid
 * timestamps). Input order is preserved. Titles are capped at 40 code points,
 * the time field at 24, result/reason detail at 200; the whole output is at
 * most `maxChars` Unicode code points (default 2000, including newlines). When
 * the budget runs out the last fitting line is truncated with `…` (or, with no
 * room left, the line is omitted). No header is added; an empty input yields
 * `''`. Fields are treated as untrusted data and collapsed to a single line so
 * a value can never forge an extra task row.
 */
export function buildTemplateSummary(records, maxChars = TEMPLATE_SUMMARY_MAX_CHARS) {
    if (!Array.isArray(records) || records.length === 0)
        return '';
    const limit = normalizeLimit(maxChars, TEMPLATE_SUMMARY_MAX_CHARS);
    if (limit <= 0)
        return '';
    const lines = [];
    let used = 0;
    for (const record of records) {
        if (record === null || typeof record !== 'object')
            continue;
        const lineChars = Array.from(formatTemplateLine(record));
        const separator = lines.length > 0 ? 1 : 0;
        const available = limit - used - separator;
        if (available <= 0)
            break;
        if (lineChars.length <= available) {
            lines.push(lineChars.join(''));
            used += separator + lineChars.length;
            continue;
        }
        // Not enough room for the whole line: use the remaining budget for a
        // clearly marked partial line, then stop.
        if (available === 1) {
            lines.push('…');
        }
        else {
            lines.push(lineChars.slice(0, available - 1).join('') + '…');
        }
        break;
    }
    return lines.join('\n');
}
/** First 8 Unicode code points of an id (UUID prefix etc.). */
export function shortId(id) {
    if (typeof id !== 'string' || id.length === 0)
        return '';
    return Array.from(id).slice(0, 8).join('');
}
/** Current time as an ISO-8601 UTC string. */
export function nowIso() {
    return new Date().toISOString();
}
function makeAbortError(signal) {
    if (signal.reason !== undefined)
        return signal.reason;
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';
    return error;
}
/**
 * Resolve after `ms` milliseconds; reject early when `signal` aborts.
 * - Pre-aborted signals reject immediately with `signal.reason`.
 * - On abort the pending timer and the listener are removed; on timeout the
 *   listener is removed, so nothing is left behind in either path.
 */
export function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(makeAbortError(signal));
            return;
        }
        const delay = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, ms) : 0;
        let timer;
        const onAbort = () => {
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            signal?.removeEventListener('abort', onAbort);
            reject(makeAbortError(signal));
        };
        timer = setTimeout(() => {
            timer = undefined;
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, delay);
        if (signal)
            signal.addEventListener('abort', onAbort, { once: true });
    });
}
/** SHA-256 of the UTF-8 encoding of `text` as lowercase hex. */
export function sha256Hex(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}
/**
 * Token-bucket limiter used for Timeline receipts.
 *
 * The bucket starts full with `burst` tokens and refills continuously at one
 * token per `minIntervalMs` (capped at `burst`). `tryAcquire()` consumes one
 * whole token when available and returns whether it succeeded. With
 * `minIntervalMs <= 0` acquisition is unlimited. State is per instance only.
 */
export class RateLimiter {
    minIntervalMs;
    burst;
    now;
    tokens;
    lastRefill;
    constructor(options) {
        if (options === null || typeof options !== 'object') {
            throw new TypeError('RateLimiter options are required');
        }
        const { minIntervalMs, burst = 1, now = Date.now } = options;
        if (typeof minIntervalMs !== 'number' || !Number.isFinite(minIntervalMs) || minIntervalMs < 0) {
            throw new RangeError('RateLimiter.minIntervalMs must be a finite number >= 0');
        }
        if (typeof burst !== 'number' || !Number.isFinite(burst) || burst < 1) {
            throw new RangeError('RateLimiter.burst must be a finite number >= 1');
        }
        if (typeof now !== 'function') {
            throw new TypeError('RateLimiter.now must be a function');
        }
        this.minIntervalMs = minIntervalMs;
        this.burst = Math.max(1, Math.floor(burst));
        this.now = now;
        this.tokens = this.burst;
        this.lastRefill = now();
    }
    /** Take one token if available. Never blocks, never throws. */
    tryAcquire() {
        if (this.minIntervalMs <= 0)
            return true;
        const at = this.now();
        const elapsed = at - this.lastRefill;
        if (elapsed > 0) {
            this.tokens = Math.min(this.burst, this.tokens + elapsed / this.minIntervalMs);
            this.lastRefill = at;
        }
        if (this.tokens >= 1 - 1e-9) {
            this.tokens = Math.max(0, this.tokens - 1);
            return true;
        }
        return false;
    }
    /**
     * Return one previously acquired token after a failed delivery, so a
     * transient report failure does not consume the caller's rate budget.
     * Never raises the bucket above `burst`; a no-op when unlimited.
     */
    refund() {
        if (this.minIntervalMs <= 0)
            return;
        this.tokens = Math.min(this.burst, this.tokens + 1);
    }
}
//# sourceMappingURL=util.js.map