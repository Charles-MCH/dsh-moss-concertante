/**
 * Pure helpers shared across dsh-moss-concertante.
 *
 * Everything in this module is stateless: functions are pure and the only
 * class (RateLimiter) keeps its state on the instance. No module-level
 * mutable state, no timers left behind.
 */
/** MOSS append content limit (Unicode code points, including the ellipsis). */
export declare const APPEND_CONTENT_MAX_CHARS = 2000;
/** Whole-template fallback summary limit (Unicode code points). */
export declare const TEMPLATE_SUMMARY_MAX_CHARS = 2000;
/** Per-field caps for the fixed-template fallback summary. */
export declare const TEMPLATE_SUMMARY_TITLE_MAX_CHARS = 40;
export declare const TEMPLATE_SUMMARY_DETAIL_MAX_CHARS = 200;
/** Fixed-width UTC timestamp field in the template fallback summary. */
export declare const TEMPLATE_SUMMARY_TIME_MAX_CHARS = 24;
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
export declare function redactSecrets(text: string, secrets: string[]): string;
/**
 * Unified output scrubbing helper used at every Host exit (MOSS appends,
 * tool results, transcripts, summaries, receipts, errors).
 *
 * Replaces every occurrence of every active secret (the MOSS API key and every
 * saved user credential value) with `<redacted>`. Accepts any iterable so
 * callers can pass a live Set/array. Non-string input is returned unchanged;
 * never throws.
 */
export declare function scrubAll(text: string, secrets: Iterable<string> | null | undefined): string;
/**
 * Clamp text to at most `maxChars` Unicode code points (Array.from), marking a
 * truncated tail with a single `…` that is included in the budget. Never
 * splits a surrogate pair. Text that already fits is returned unchanged.
 */
export declare function clampAppendContent(text: string, maxChars?: number): string;
/** One template-summary input row. Extra fields (e.g. a full TaskRecord) are ignored. */
export interface TemplateSummaryRecord {
    targetTitle: string;
    taskId: string;
    status: string;
    result?: string;
    uncertainty?: string;
    updatedAt: number;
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
export declare function buildTemplateSummary(records: TemplateSummaryRecord[], maxChars?: number): string;
/** First 8 Unicode code points of an id (UUID prefix etc.). */
export declare function shortId(id: string): string;
/** Current time as an ISO-8601 UTC string. */
export declare function nowIso(): string;
/**
 * Resolve after `ms` milliseconds; reject early when `signal` aborts.
 * - Pre-aborted signals reject immediately with `signal.reason`.
 * - On abort the pending timer and the listener are removed; on timeout the
 *   listener is removed, so nothing is left behind in either path.
 */
export declare function sleep(ms: number, signal?: AbortSignal): Promise<void>;
/** SHA-256 of the UTF-8 encoding of `text` as lowercase hex. */
export declare function sha256Hex(text: string): string;
export interface RateLimiterOptions {
    /** Token refill interval: one token becomes available per this many ms. */
    minIntervalMs: number;
    /** Bucket capacity; defaults to 1 (strict minimum interval). */
    burst?: number;
    /** Injectable clock (ms); defaults to Date.now. */
    now?: () => number;
}
/**
 * Token-bucket limiter used for Timeline receipts.
 *
 * The bucket starts full with `burst` tokens and refills continuously at one
 * token per `minIntervalMs` (capped at `burst`). `tryAcquire()` consumes one
 * whole token when available and returns whether it succeeded. With
 * `minIntervalMs <= 0` acquisition is unlimited. State is per instance only.
 */
export declare class RateLimiter {
    readonly minIntervalMs: number;
    readonly burst: number;
    private readonly now;
    private tokens;
    private lastRefill;
    constructor(options: RateLimiterOptions);
    /** Take one token if available. Never blocks, never throws. */
    tryAcquire(): boolean;
    /**
     * Return one previously acquired token after a failed delivery, so a
     * transient report failure does not consume the caller's rate budget.
     * Never raises the bucket above `burst`; a no-op when unlimited.
     */
    refund(): void;
}
