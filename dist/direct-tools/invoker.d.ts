import type { DirectToolCatalog, DirectToolSettings } from './types.js';
export interface DirectToolsInvokerLogger {
    debug?: (...args: any[]) => void;
    warn?: (...args: any[]) => void;
}
/**
 * Metadata-only observation of one direct-tool invocation. Emitted once at
 * the end of every `invoke()` from the same scrubbed/capped name, duration,
 * status and output length the debug record uses. Never arguments or output text.
 */
export interface DirectToolInvocationDiagnostic {
    /** MOSS-called name, scrubbed and capped at 64 code points (empty when scrub failed). */
    mossName: string;
    /** Real DSH tool name re-validated against the fresh catalog. */
    realName: string;
    /** `invoke()` duration in milliseconds (never includes the manager's submission). */
    durationMs: number;
    /** Final executor status literal (e.g. `ok`, `timeout`, `invalid-arguments`). */
    status: string;
    /** Length of the returned text in Unicode code points. */
    outputCodePoints: number;
}
export interface DirectToolsInvokerOptions {
    /** Host plugin context. */
    ctx: any;
    /** Fresh catalog (already reflects the current settings/visibility). */
    getCatalog: () => Promise<DirectToolCatalog>;
    /** The live dedicated Agent, only while ready. */
    getAgent: () => any | undefined;
    /** Current normalized settings. */
    getSettings: () => DirectToolSettings;
    /** The plugin's existing secret scrubber (manager.scrub). */
    scrub: (text: string) => string;
    /** Poison the exact stuck Agent (wired to DirectToolsAgent.poisonIfCurrent). */
    onAgentStuck?: (agent: any) => void;
    /**
     * Called exactly once at the end of every `invoke()` with metadata only
     * (no arguments, no output text). Exceptions are swallowed and never affect
     * the call.
     */
    onDiagnostic?: (entry: DirectToolInvocationDiagnostic) => void;
    /** Test override for the stuck grace period; production uses max(3s, 2×timeoutMs). */
    stuckGraceMs?: number;
    logger?: DirectToolsInvokerLogger;
    now?: () => number;
    randomUUID?: () => string;
}
/** Direct calls are serialized per Agent (DSH runMaintenance is mutually exclusive). */
export declare const DIRECT_TOOLS_MAX_CONCURRENCY = 1;
/** Maximum serialized JSON argument length, in UTF-16 code units. */
export declare const DIRECT_TOOLS_MAX_ARGS_LENGTH: number;
/** Minimum grace before an un-settled timed-out/cancelled batch poisons the Agent. */
export declare const DIRECT_TOOLS_STUCK_GRACE_MIN_MS = 3000;
/** Top-level argument fields MOSS must never be able to inject. */
export declare const DIRECT_TOOLS_FORBIDDEN_ARG_FIELDS: readonly string[];
export declare const DIRECT_TOOLS_TIMEOUT_TEXT = "\u5DF2\u8D85\u65F6\uFF0C\u672A\u53D6\u5F97\u7ED3\u679C\uFF0C\u4E0D\u8981\u5047\u5B9A\u6210\u529F";
export declare const DIRECT_TOOLS_APPROVAL_TEXT = "\u8BE5\u64CD\u4F5C\u9700\u8981\u5BA1\u6279\uFF0C\u8BF7\u6539\u8D70\u540E\u53F0\u59D4\u6D3E";
export declare const DIRECT_TOOLS_CANCELLED_TEXT = "\u5DE5\u5177\u6267\u884C\u5931\u8D25\uFF1A\u8C03\u7528\u5DF2\u53D6\u6D88\u3002";
export declare const DIRECT_TOOLS_NON_TEXT_TEXT = "\uFF08\u7ED3\u679C\u4E0D\u662F\u6587\u672C\uFF0C\u65E0\u6CD5\u8BED\u97F3\u64AD\u62A5\uFF09";
export declare const DIRECT_TOOLS_EMPTY_TEXT = "\uFF08\u5DE5\u5177\u6CA1\u6709\u8FD4\u56DE\u6587\u672C\u5185\u5BB9\uFF09";
export declare const DIRECT_TOOLS_STALE_TEXT = "\u8BE5\u5DE5\u5177\u5DF2\u4E0D\u518D\u53EF\u7528";
export declare const DIRECT_TOOLS_AGENT_BUSY_TEXT = "\u5DE5\u5177\u6267\u884C\u5931\u8D25\uFF1A\u76F4\u4F9B\u4E13\u7528 Agent \u6B63\u5FD9\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5\u3002";
export declare const DIRECT_TOOLS_AGENT_UNAVAILABLE_TEXT = "\u5DE5\u5177\u6267\u884C\u5931\u8D25\uFF1A\u76F4\u4F9B\u4E13\u7528 Agent \u5DF2\u4E0D\u53EF\u7528\u3002";
export declare const DIRECT_TOOLS_SCRUB_FAILED_TEXT = "\u7ED3\u679C\u8131\u654F\u5931\u8D25\uFF0C\u672A\u8FD4\u56DE";
export declare const DIRECT_TOOLS_TRUNCATION_SUFFIX = "\u2026\uFF08\u5DF2\u622A\u65AD\uFF09";
export declare class DirectToolsInvoker {
    private readonly ctx;
    private readonly getCatalog;
    private readonly getAgent;
    private readonly getSettings;
    private readonly scrub;
    private readonly onAgentStuck;
    private readonly onDiagnostic;
    private readonly logger;
    private readonly now;
    private readonly uuid;
    private readonly stuckGraceMsOption;
    private slotBusy;
    private readonly queue;
    private readonly inFlight;
    private disposed;
    constructor(options: DirectToolsInvokerOptions);
    /** Test seam: override the stuck grace period of this invoker instance. */
    setStuckGraceMs(ms: number | undefined): void;
    private stuckGraceMsValue;
    private get stuckGraceMs();
    /**
     * Execute one direct tool by its real DSH name (already resolved through the
     * frozen MOSS alias mapping by the manager). Never throws.
     */
    invoke(realName: string, argsJson: string, callSignal?: AbortSignal, mossNameHint?: string): Promise<string>;
    /** Abort every tracked call (hang-up / stop / unload), queued ones included. */
    cancelAll(reason?: string): void;
    /** Abort only in-flight calls whose fresh catalog `riskHint` is `'read'` (heuristic). */
    cancelReads(): void;
    /** Number of calls currently tracked (queued or executing; diagnostics/tests). */
    activeCount(): number;
    /** Cancel everything and refuse later calls. Idempotent; never throws. */
    dispose(): Promise<void>;
    /** FIFO serial slot; waiting is aborted by the call's total deadline/cancel signal. */
    private acquireSlot;
    private makeRelease;
    private awaitOutcome;
    /** Scrub a complete text; fail closed if the scrubber throws or returns empty. */
    private scrubForResult;
    private thrownJobResult;
    /** Diagnostics: metadata only — never arguments, never output text. */
    private record;
}
