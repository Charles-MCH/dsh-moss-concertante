/**
 * Timeline auto-receipts.
 *
 * Only active while a voice task is running on a target session AND
 * `settings.timelineReceipts === true` AND the target session actually exposes
 * the core `timeline` projection (`getProjections(session,['timeline'])`
 * returns a value and its meta carries no error). There is no Timeline
 * dependency / no `plugin:timeline/*` writing: when the projection is absent,
 * failed, or Timeline was disabled, receipts are skipped completely.
 *
 * Change source (DSH 0.3.0-rc.4):
 *  - live Session: `ctx.sessionProjections.onChanged(listener)` (global feed;
 *    `listener(session, key, value, seq)`) filtered to the active target
 *    session + key `timeline`;
 *  - cold / no live Agent: `sessionController.observeProjections({sessionId})`
 *    is started (and buffered) BEFORE `sessionController.projections` reads
 *    the baseline, because a cold observation does not read a baseline itself.
 *    A `sequenced` baseline carries `asOfSeq`; only ordered frames with
 *    `seq > asOfSeq` are applied. A `migration-required` baseline carries
 *    sequence-free cached `values`; the timeline map is rebuilt from
 *    `values.timeline` and ordered live frames are applied on top.
 *
 * Task completion: DSH's real view schema stores `done` as a
 * `[completed, total]` tuple (`records.ts`: nonnegative, positive). Both the
 * completed count and total are kept and progress changes are diffed; a task
 * is done when `status === 'done'` or `completed >= total`. Legacy boolean
 * `done: true` is only honoured when no valid tuple is present.
 *
 * Only task id / status / done / progress changes produce a receipt (never
 * bare activity or note changes). The complete receipt text is scrubbed by the
 * injected Host scrubber BEFORE any clamping/whitespace collapse; a scrub
 * failure fails closed (no receipt is emitted). Receipts pass through
 * `RateLimiter(minIntervalMs=5000, burst=2)` and are reported as progress on
 * the active run. Whether a receipt is spoken is conditional (L-1): it is
 * silent thinking when the agent already spoke recently, and may be delivered
 * as spoken commentary by the Host's fallback when no recent spoken progress
 * exists (see `reportProgress` and the Host's Timeline delivery policy).
 * Pending changes stay dirty until a report is
 * actually accepted (aggregated from the last delivered state to the latest
 * observed state); a failed report refunds its rate token. A low-frequency
 * self-check (60s) re-reads the projection so a disabled/removed Timeline
 * stops receipts even when no further change frame is broadcast, and retries
 * pending dirty receipts.
 */
/** Minimal structural projection registry surface (DSH 0.3.0-rc.4). */
export interface ProjectionRegistryLike {
    getProjections?(subject: unknown, keys?: readonly string[]): unknown;
    onChanged?(listener: (session: any, key: string, value: unknown, seq: number) => void): (() => void) | void;
}
export interface ControllerProjectionSource {
    projections?(request: {
        sessionId: string;
    }, signal: AbortSignal): Promise<any>;
    observeProjections?(request: {
        sessionId: string;
    }, signal: AbortSignal): AsyncIterable<any>;
}
export interface TimelineTimers {
    setInterval(fn: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
}
export interface TimelineLogger {
    debug?(...args: unknown[]): void;
    info?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
    error?(...args: unknown[]): void;
}
export interface TimelineReceiptsOptions {
    /** settings.timelineReceipts at call time. */
    enabled: () => boolean;
    /**
     * Manager callback: report one Timeline receipt on the active run and return
     * true when accepted. Delivery is conditional (L-1), not always silent: the
     * Host routes it to silent thinking when the agent spoke recently, or to the
     * spoken-commentary fallback when no recent spoken progress exists.
     */
    reportProgress: (text: string) => boolean;
    /** Live Session object for a target session id (`ctx.agents.get(sessionId)?.session`), if any. */
    getLiveSession: (sessionId: string) => unknown;
    /** ctx.sessionProjections (optional). */
    projections?: ProjectionRegistryLike | undefined;
    /** ctx.sessionController (optional; cold `projections`/`observeProjections`). */
    controller?: ControllerProjectionSource | undefined;
    /**
     * Host secret scrubber applied to the complete receipt text BEFORE any
     * truncation/whitespace collapse. A thrown error or non-string result fails
     * closed (the receipt is suppressed and stays dirty for a later retry).
     */
    scrub?: ((text: string) => string) | undefined;
    logger?: TimelineLogger;
    /** Rate limiter refill interval; default 5000ms. */
    minIntervalMs?: number;
    /** Rate limiter burst; default 2. */
    burst?: number;
    /** Low-frequency availability self-check; default 60000ms; 0 disables it. */
    selfCheckMs?: number;
    now?: () => number;
    timers?: TimelineTimers;
}
export interface TaskEntry {
    title: string;
    status: string;
    done: boolean;
    /** Completed units from the real `[completed, total]` done tuple, or null when absent/invalid. */
    completed: number | null;
    /** Total units from the real `[completed, total]` done tuple, or null when absent/invalid. */
    total: number | null;
}
/** True when a Timeline wire view is usable (exists and carries no error). */
export declare function isUsableTimelineValue(value: unknown): value is Record<string, any>;
/** Snapshot usability from `getProjections(session, ['timeline'])`: value exists and meta has no error. */
export declare function snapshotTimelineValue(snapshot: unknown): {
    usable: boolean;
    value?: Record<string, any>;
};
/** Flatten the Timeline wire task list into key -> {title,status,done,completed,total}. */
export declare function buildTimelineTaskMap(value: unknown): Map<string, TaskEntry>;
/**
 * Compute receipt lines from two task maps. Only id / status / done / tuple
 * progress matter; note, timeShare, remaining and other activity fields are
 * ignored.
 */
export declare function diffTimelineTasks(previous: Map<string, TaskEntry> | null, current: Map<string, TaskEntry>): string[];
export declare class TimelineReceipts {
    private readonly enabled;
    private readonly reportProgress;
    private readonly getLiveSession;
    private readonly projections;
    private readonly controller;
    private readonly scrub;
    private readonly logger;
    private readonly limiter;
    private readonly selfCheckMs;
    private readonly timers;
    private readonly now;
    private active;
    private disposed;
    private generation;
    /** Latest observed task map for the active task (null before a baseline is read). */
    private diff;
    /** Task map of the last receipt that was actually accepted (or the baseline). */
    private ackDiff;
    /** True while observed state differs from `ackDiff` and has not been delivered yet. */
    private dirty;
    /** Whether a baseline has been established for the active task. */
    private watching;
    private liveSubscribed;
    private unsubscribeLive;
    private coldAbort;
    private coldAttached;
    /** Last applied/ignored cold sequence watermark (baseline asOfSeq or live frame seq). */
    private coldLastSeq;
    /** Cancellable signal for an in-flight cold self-check baseline refresh. */
    private selfCheckAbort;
    private selfCheckHandle;
    private selfCheckRunning;
    private receiptsEmitted;
    private receiptsSuppressed;
    constructor(options: TimelineReceiptsOptions);
    /**
     * Called for every `task-updated` emitted by the delegation layer. Starts
     * watching the target session when the task becomes active; stops on a
     * terminal status or when receipts are disabled.
     */
    onTaskUpdated(task: {
        taskId?: unknown;
        targetSessionId?: unknown;
        status?: unknown;
    } | null | undefined): void;
    private tryAttachLive;
    private onLiveChanged;
    private attachCold;
    /** Best-effort stop of a cold observation whose baseline was not usable. */
    private abortColdObservation;
    private coldLoop;
    private baseline;
    private handleValue;
    /**
     * Try to deliver the aggregated change from the last accepted map (`ackDiff`)
     * to the latest observed map. The token is only consumed on success; a
     * rate-limited / failed / scrub-failed attempt keeps `dirty` so the final
     * state is retried on the next frame or self-check tick instead of being lost.
     */
    private flushPending;
    /**
     * Apply a self-check refresh: silently rebaseline when nothing is pending;
     * when a dirty receipt is outstanding, keep the last delivered map and retry
     * delivering the aggregated final state against the refreshed observation.
     */
    private applyRefresh;
    private safeEnabled;
    private ensureSelfCheck;
    private clearSelfCheck;
    /** Low-frequency re-check: receipts stop when settings disable them or the projection disappears. */
    private selfCheck;
    /** Stop watching the current task: unsubscribe, abort cold observation, clear the timer. */
    stopWatching(): void;
    /** True while a target session is being watched (tests/diagnostics). */
    isWatching(): boolean;
    /** Test/diagnostic counters. */
    stats(): {
        emitted: number;
        suppressed: number;
        watching: boolean;
        activeTaskId: string | null;
        timerActive: boolean;
        dirty: boolean;
        coldAttached: boolean;
    };
    dispose(): void;
}
