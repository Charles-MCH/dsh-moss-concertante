/**
 * Narrow dependency-injection ports for the inbound MOSS announcement entry
 * (`moss_announce`).
 *
 * The tool lets an Agent in an owner-whitelisted DSH session hand one short
 * message to the MOSS voice foreground: it is spoken immediately while a call
 * is attached, or queued (24 h TTL, bounded) and replayed when the next call
 * has been configured. This module declares only structural contracts and
 * imports nothing from the rest of the plugin, so service/tool can be tested
 * with fake ports.
 */
/** Persisted notification status. Only `queued` records stay in the queue. */
export type AnnounceStatus = 'queued' | 'sent' | 'failed';
/**
 * One persisted announcement.
 *
 * `text` is the FINAL spoken text: scrubbed, code-point clamped and prefixed
 * with the source session label. Replay therefore sends the stored string
 * verbatim. `sessionTitle` is the (scrubbed, flattened, clamped) label used in
 * that prefix — the resolved title, or the first 8 code points of the id.
 */
export interface AnnounceRecord {
    readonly id: string;
    readonly eventId: string;
    readonly sessionId: string;
    readonly sessionTitle: string;
    readonly text: string;
    readonly urgent: boolean;
    readonly createdAt: number;
    readonly expiresAt: number;
    status: AnnounceStatus;
    tries: number;
}
/** Structural subset of the Host logger used for metadata-only diagnostics. */
export interface AnnounceLogger {
    debug?(message: string, meta?: Record<string, unknown>): void;
    info?(message: string, meta?: Record<string, unknown>): void;
    warn?(message: string, meta?: Record<string, unknown>): void;
}
export interface AnnouncePorts {
    /**
     * Optional readiness gate: resolves true only when the plugin has finished
     * loading its settings AND the active secret set used by scratch/scrub is
     * available. The manager races its own `ensureReady()` against a 5 s
     * timeout and returns false on timeout/failure. Resolving false (or
     * throwing) makes the service refuse with `not-ready` before authorization;
     * an absent port means "ready" (structural unit-test fakes).
     */
    ensureReady?(): Promise<boolean>;
    /** True only while a call is `attached` and its session has been configured. */
    isCallAttached(): boolean;
    /** Hand one unbound spoken commentary to the live connection. Sync; true = handed to the socket. */
    sendCommentary(text: string): boolean;
    /** Authorization: is `sessionId` (the caller's Agent id) in the owner whitelist? */
    isWhitelisted(sessionId: string): boolean;
    /**
     * Best-effort display title (projection / title snapshot). May be async.
     * Empty/undefined → the id prefix is used. Lookup failures never block.
     */
    resolveSessionTitle(sessionId: string): string | undefined | Promise<string | undefined>;
    /** Scrub every active secret. Returns null (or throws) when scrubbing failed → fail closed. */
    scrub(text: string): string | null;
    /** Injectable clock (epoch ms). */
    now(): number;
    logger?: AnnounceLogger;
}
