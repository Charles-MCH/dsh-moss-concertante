import type { AnnouncePorts, AnnounceRecord } from './ports.js';
import { AnnounceFileStore } from './store.js';
/** Tool name (DSH name contract: `[A-Za-z0-9_-]`, ≤64 chars). */
export declare const MOSS_ANNOUNCE_TOOL_NAME = "concertante_backend_announce";
export declare const ANNOUNCE_TEXT_INPUT_MAX_CHARS = 500;
export declare const ANNOUNCE_SPOKEN_TEXT_MAX_CHARS = 300;
export declare const ANNOUNCE_TRUNCATION_SUFFIX = "\u2026\uFF08\u5DF2\u622A\u65AD\uFF09";
export declare const ANNOUNCE_DEDUPE_KEY_MAX_CHARS = 64;
export declare const ANNOUNCE_TTL_MS: number;
export declare const ANNOUNCE_MAX_QUEUED = 50;
export declare const ANNOUNCE_MAX_REPLAY_PER_SCAN = 5;
export declare const ANNOUNCE_PER_SESSION_INTERVAL_MS = 5000;
export declare const ANNOUNCE_GLOBAL_INTERVAL_MS = 2000;
export declare const ANNOUNCE_DEDUPE_WINDOW_MS: number;
/** Defensive cap for the session label used inside the source prefix. */
export declare const ANNOUNCE_SESSION_LABEL_MAX_CHARS = 60;
/** Maximum wait for the readiness gate in the manager adapter (ms). */
export declare const ANNOUNCE_READY_TIMEOUT_MS = 5000;
/** Replay failures after which a record is considered undeliverable and evicted. */
export declare const ANNOUNCE_MAX_REPLAY_TRIES = 3;
/** Load-time sanity cap for a persisted message body (MOSS append limit, code points). */
export declare const ANNOUNCE_QUEUE_TEXT_MAX_CHARS = 2000;
export declare const ANNOUNCE_NOT_WHITELISTED_MESSAGE = "\u5F53\u524D\u4F1A\u8BDD\u4E0D\u5728 MOSS \u767D\u540D\u5355\u5185\uFF0C\u65E0\u6CD5\u8BA9 MOSS \u53E3\u64AD";
export declare const ANNOUNCE_RATE_LIMITED_MESSAGE = "\u53D1\u9001\u592A\u9891\u7E41\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5";
export declare const ANNOUNCE_DUPLICATE_MESSAGE = "\u5DF2\u53D1\u9001\u8FC7\u76F8\u540C\u901A\u77E5";
export declare const ANNOUNCE_SCRUB_FAILED_MESSAGE = "\u901A\u77E5\u5185\u5BB9\u8131\u654F\u5931\u8D25\uFF0C\u672A\u53D1\u9001";
export declare const ANNOUNCE_PERSIST_FAILED_MESSAGE = "\u901A\u77E5\u961F\u5217\u4FDD\u5B58\u5931\u8D25\uFF0C\u672A\u53D1\u9001";
export declare const ANNOUNCE_NOT_READY_MESSAGE = "MOSS \u5C1A\u672A\u5C31\u7EEA\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5";
export declare const ANNOUNCE_QUEUE_READ_FAILED_MESSAGE = "\u901A\u77E5\u961F\u5217\u8BFB\u53D6\u5931\u8D25\uFF0C\u672A\u53D1\u9001";
export declare const ANNOUNCE_DISPOSED_MESSAGE = "\u63D2\u4EF6\u5DF2\u5378\u8F7D\uFF0C\u65E0\u6CD5\u53D1\u9001\u901A\u77E5";
export declare const ANNOUNCE_CANCELLED_MESSAGE = "\u64CD\u4F5C\u5DF2\u53D6\u6D88\uFF1A\u8BF7\u6C42\u5DF2\u4E2D\u6B62\uFF0C\u672A\u53D1\u9001\u901A\u77E5\u3002";
export declare const ANNOUNCE_INVALID_ARGS_MESSAGE = "\u53C2\u6570\u9519\u8BEF\uFF1A\u53C2\u6570\u5FC5\u987B\u662F\u5BF9\u8C61\u3002";
export declare const ANNOUNCE_INVALID_TEXT_MESSAGE = "\u53C2\u6570\u9519\u8BEF\uFF1Atext \u5FC5\u987B\u662F 1\u2013500 \u4E2A\u7801\u70B9\u7684\u975E\u7A7A\u5B57\u7B26\u4E32\u3002";
export declare const ANNOUNCE_INVALID_URGENT_MESSAGE = "\u53C2\u6570\u9519\u8BEF\uFF1Aurgent \u5FC5\u987B\u662F\u5E03\u5C14\u503C\u3002";
export declare const ANNOUNCE_INVALID_DEDUPE_KEY_MESSAGE = "\u53C2\u6570\u9519\u8BEF\uFF1AdedupeKey \u5FC5\u987B\u662F 1\u201364 \u4E2A\u5B57\u7B26\u7684\u5B57\u7B26\u4E32\u3002";
export declare const ANNOUNCE_INVALID_EXTRA_MESSAGE = "\u53C2\u6570\u9519\u8BEF\uFF1A\u5305\u542B\u4E0D\u652F\u6301\u7684\u53C2\u6570\u3002";
export declare const ANNOUNCE_SENT_MESSAGE = "\u5DF2\u4EA4\u7ED9 MOSS \u8BED\u97F3\u524D\u53F0\u53E3\u64AD\u3002";
export declare const ANNOUNCE_QUEUED_MESSAGE = "\u5F53\u524D\u6CA1\u6709\u5DF2\u63A5\u901A\u7684\u901A\u8BDD\uFF0C\u901A\u77E5\u5DF2\u6392\u961F\uFF0C\u901A\u8BDD\u63A5\u901A\u540E\u4F1A\u8865\u64AD\u3002";
/** Prefix of every metadata-only announce audit log line. */
export declare const ANNOUNCE_AUDIT_MESSAGE = "dsh-moss-concertante announce audit";
export type AnnounceErrorCode = 'disposed' | 'cancelled' | 'not-whitelisted' | 'invalid-args' | 'scrub-failed' | 'rate-limited' | 'duplicate' | 'persist-failed' | 'not-ready' | 'queue-read-failed';
/** Error raised by the service; the DSH tool rejects with it → pipeline `isError: true`. */
export declare class AnnounceError extends Error {
    readonly code: AnnounceErrorCode;
    constructor(code: AnnounceErrorCode, message: string);
}
export interface ParsedAnnounceArgs {
    readonly text: string;
    readonly urgent: boolean;
    readonly dedupeKey: string | undefined;
}
export interface AnnounceAccepted {
    readonly id: string;
    readonly status: 'sent' | 'queued';
    readonly expiresAt: number;
}
export interface AnnounceFlushResult {
    /** Records whose send returned true in this scan. */
    readonly delivered: number;
    /** Expired queued records dropped in this scan. */
    readonly expired: number;
    /** Queued records left after this scan. */
    readonly remaining: number;
    /** Send attempts made in this scan (≤ ANNOUNCE_MAX_REPLAY_PER_SCAN). */
    readonly attempts: number;
}
/** Unicode code-point length (surrogate pairs count as one). */
export declare function countCodePoints(text: string): number;
/**
 * In-memory dedupe table key: the same dedupeKey is scoped to the calling
 * session (`sessionId + '\u0000' + dedupeKey`), so two sessions that both use
 * a generic key such as `daily` never suppress each other.
 */
export declare function announceDedupeScopeKey(sessionId: string, dedupeKey: string): string;
/** First 8 code points of an id. */
export declare function announceShortId(id: string): string;
/** Truncate to `maxChars` code points, marking the tail with `…（已截断）` INSIDE the budget. */
export declare function truncateAnnounceText(text: string, maxChars?: number): string;
/**
 * Parameter validation. `text` is trimmed and must be 1–500 code points;
 * `urgent` is an optional boolean; `dedupeKey` is an optional non-empty string
 * of at most 64 characters (trimmed). Unknown properties are rejected.
 */
export declare function parseAnnounceArgs(raw: unknown): ParsedAnnounceArgs;
/**
 * Validate one persisted entry at load time. Wrong field types, a status other
 * than `queued`, an empty/whitespace-only text, a text over 2000 code points,
 * or an already expired `expiresAt` all drop the entry (the caller audits
 * `dropped-invalid`).
 */
export declare function normalizeLoadedRecord(raw: unknown, now: number): AnnounceRecord | undefined;
export declare class AnnounceService {
    private readonly ports;
    private readonly store;
    /** In-memory view of the persisted queue (insertion order is kept sorted by createdAt). */
    private records;
    /** `sessionId + '\u0000' + dedupeKey` → time of the last accepted (persisted) announcement carrying it. */
    private readonly dedupeAt;
    /** sessionId → time of its last rate-limit-passing call. */
    private readonly lastSessionAt;
    private lastGlobalAt;
    private loaded;
    private disposed;
    /** True while the latest in-memory queue has not been written successfully yet (retried on next call / dispose). */
    private persistDirty;
    private disposePromise;
    /** Serializes every mutation so concurrent tool calls / replay scans cannot interleave. */
    private tail;
    constructor(ports: AnnouncePorts, store: AnnounceFileStore);
    /** Begin loading persisted queued announcements (never rejects). No timer / polling. */
    warmUp(): Promise<void>;
    /**
     * Release every in-memory structure owned by this service. When the latest
     * queue could not be written yet (a sent record's deletion, or an updated
     * `tries`, failed to persist), this performs one final best-effort save so
     * the next load does not replay a notification that was already spoken.
     * There are no timers/listeners to clear; later announce/flush calls become
     * no-ops/errors. The persisted queue file stays on disk as the durable queue
     * for the next plugin load.
     */
    dispose(): Promise<void>;
    /** True once dispose() was called (tool registration is released separately by the plugin effect). */
    get isDisposed(): boolean;
    /** True while the latest in-memory queue has not been written successfully (retried on next call / dispose). */
    get needsPersist(): boolean;
    /** Run one tool call: authorize, validate, scrub, clamp, prefix, rate-limit, dedupe, persist, deliver. */
    announce(sessionIdRaw: unknown, rawArgs: unknown, signal?: AbortSignal): Promise<AnnounceAccepted>;
    /**
     * Replay queued announcements for a call that is attached and configured.
     * Called by the manager once on first attach and once after each successful
     * reconnect configure; never scheduled on a timer.
     */
    flush(): Promise<AnnounceFlushResult>;
    private runExclusive;
    private ensureLoaded;
    /** Optional readiness gate (`ensureReady`): true when ready, false on timeout/failure. */
    private waitUntilReady;
    /**
     * Write the already-accepted in-memory queue. On failure the latest queue is
     * kept in memory and the dirty flag is set, so the next announce()/flush()/
     * dispose() retries the write (no timers). A successful write always clears
     * the flag because the full latest queue is then on disk.
     */
    private persistQueue;
    /** Retry a previously failed queue write before doing new work (no-op when clean). */
    private retryPendingPersist;
    private throwIfCancelled;
    private scrubSafely;
    /** Scrubbed, single-line, clamped session label; falls back to the id prefix when unavailable. */
    private resolveLabel;
    private announceOnce;
    /** Build the next queued list: drop expired records, append, cap at 50 (oldest dropped). */
    private buildQueueForEnqueue;
    /** Drop stale rate-limit and dedupe entries (bounded memory; a backwards clock stays blocked). */
    private pruneState;
    private flushOnce;
    /**
     * Metadata-only diagnostics: fixed outcome label + id / sessionId / chars /
     * status / tries. NEVER the body, the title, the dedupeKey or raw errors.
     */
    private audit;
}
