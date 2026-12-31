import type { PluginSettings, TaskRecord } from './types.js';
export declare const SUMMARIZER_SYSTEM_PROMPT: string;
export declare const SUMMARY_MAX_CHARS = 2000;
/** Truncated result/uncertainty sent to the model per task (keeps one-shot prompts bounded). */
export declare const SUMMARY_INPUT_DETAIL_MAX_CHARS = 4000;
/** Default upper bound for `flush()` so manager disposal cannot wait forever. */
export declare const SUMMARIZER_FLUSH_BUDGET_MS = 500;
/** Upper bound for awaiting `iterator.return()` cleanup after timeout/dispose. */
export declare const SUMMARY_STREAM_RETURN_GRACE_MS = 200;
/** Fixed, data-free placeholder persisted when host scrubbing fails. */
export declare const SUMMARY_SCRUB_FAILED_PLACEHOLDER = "<redacted>";
/** Minimal structural surface of `ctx.llm` (DSH 0.3.0-rc.4). */
export interface LlmStreamChunkLike {
    readonly type?: string;
    readonly text?: string;
    readonly reason?: {
        readonly kind?: string;
        readonly failure?: {
            readonly code?: string;
            readonly message?: string;
        };
    } | string;
    readonly [key: string]: unknown;
}
export interface LlmLike {
    stream?(options: LlmGenerateOptions): AsyncIterable<LlmStreamChunkLike> | Promise<AsyncIterable<LlmStreamChunkLike>>;
    listProviders?(): readonly unknown[];
    listModels?(provider: string): Promise<readonly unknown[]>;
}
export interface LlmGenerateOptions {
    provider: string;
    model: string;
    messages: Array<{
        role: 'user';
        content: Array<{
            type: 'text';
            text: string;
        }>;
    }>;
    system?: string;
    maxTokens?: number;
    signal?: AbortSignal;
}
export interface SummarizerTimers {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}
export interface SummarizerLogger {
    debug?(...args: unknown[]): void;
    info?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
    error?(...args: unknown[]): void;
}
export interface SummarizerStorePort {
    get(taskId: string): Promise<TaskRecord | undefined | null> | TaskRecord | undefined | null;
    /**
     * Bug3: cached summary of one delegation (to detect an already delivered,
     * unchanged result and skip a duplicate model call / upsert). Optional so
     * minimal fakes without summaries keep working.
     */
    getSummary?(delegationId: string): Promise<StoredSummaryLike | undefined | null> | StoredSummaryLike | undefined | null;
    /**
     * Bug3: clear deliveredAt so a changed result is delivered again. Called
     * explicitly before upserting a re-summarized delivered record (upsertSummary
     * itself keeps deliveredAt for unchanged updates).
     */
    resetSummaryDelivery?(delegationId: string): Promise<unknown> | unknown;
    upsertSummary(input: {
        delegationId: string;
        taskId: string;
        targetTitle?: string;
        status: TaskRecord['status'];
        result?: string;
        summary: string;
        createdAt?: number;
    }): Promise<unknown>;
}
/** Minimal shape of a persisted receipt summary needed by the summarizer. */
export interface StoredSummaryLike {
    delegationId?: string;
    status?: string;
    result?: string;
    summary?: string;
    deliveredAt?: number | null;
}
export interface SummarizerOptions {
    store: SummarizerStorePort;
    llm?: LlmLike | undefined;
    defaultSelection?: () => {
        provider?: string;
        model?: string;
    } | null | undefined;
    /** Fresh settings (summarizer.provider/model). */
    getSettings: () => Promise<Pick<PluginSettings, 'summarizer'>> | Pick<PluginSettings, 'summarizer'>;
    /** Whether the user explicitly consented to old task content leaving the machine for cloud summarization. */
    getConsent?: () => boolean;
    /**
     * Provider classification for the cloud-consent gate. Defaults to "not
     * local" (unknown providers always require explicit consent). The Host may
     * pass a metadata-driven check that only exempts a provider whose DSH
     * provider metadata explicitly marks it as on-device.
     */
    isLocalProvider?: (providerId: string) => boolean;
    /**
     * Host secret scrubber applied to every summarizer input (including
     * targetTitle), template line, model output and stored summary.
     */
    scrub?: (text: string) => string;
    logger?: SummarizerLogger;
    /** Per-task model call timeout; default 20000ms. */
    timeoutMs?: number;
    /** Max output tokens for the one-shot call; default 220. */
    maxTokens?: number;
    now?: () => number;
    timers?: SummarizerTimers;
}
export type SummarySource = 'llm' | 'template';
export interface SummaryOutcome {
    taskId: string;
    source: SummarySource;
    reason?: string;
    summary: string;
    chars: number;
}
export declare function isLikelyLocalProvider(providerId: unknown): boolean;
/** Strip common secret shapes before local task text is handed to a model. Keeps normal prose intact. */
export declare function scrubSecretsForModel(text: string): string;
/**
 * Receipt time format requested for users: `YYYY-MM-DD HH:mm:ss` in the Host's
 * LOCAL timezone, no milliseconds. Used by the template fallback line and by
 * the record handed to the summarizer model (so summaries show the same
 * shape). Missing / non-positive / invalid timestamps yield `''`.
 */
export declare function formatReceiptLocalTime(ms: unknown): string;
/**
 * Build the per-task template fallback line (same fields as the LLM output:
 * `[标题·短id] 状态 YYYY-MM-DD HH:mm:ss 结果/原因`, Host-local time without
 * milliseconds). Mirrors util.ts `buildTemplateSummary` field caps/collapsing
 * so only the time format differs from the generic template helper.
 */
export declare function buildTaskTemplateLine(task: Pick<TaskRecord, 'taskId' | 'targetTitle' | 'status' | 'result' | 'uncertainty' | 'attributionWarning' | 'updatedAt'>): string;
/** The JSON record handed to the model (local plugin records only, never instructions or prompts). */
export declare function buildSummaryInputRecord(task: TaskRecord): Record<string, unknown>;
export declare class Summarizer {
    private readonly store;
    private readonly llm;
    private readonly defaultSelection;
    private readonly getSettings;
    private readonly getConsent;
    private readonly isLocal;
    private readonly hostScrub;
    private readonly logger;
    private readonly timeoutMs;
    private readonly maxTokens;
    private readonly now;
    private readonly timers;
    private disposed;
    private tail;
    private readonly inflight;
    /** Tasks already summarized at least once in this lifetime (diagnostics). */
    private readonly summarized;
    constructor(options: SummarizerOptions);
    /**
     * Handle `needs-summary { taskIds }`: generate + persist one cached summary
     * per undelivered task. Never rejects; serialized so rapid events cannot
     * interleave upserts. Resolves with the outcomes (tests/diagnostics).
     */
    handleNeedsSummary(taskIds: readonly string[] | null | undefined): Promise<SummaryOutcome[]>;
    /**
     * Wait until every queued summarization operation and active stream consumer
     * has settled, bounded by `budgetMs` (default SUMMARIZER_FLUSH_BUDGET_MS) so
     * a hostile/hung model adapter or store can never hang manager disposal.
     */
    flush(budgetMs?: number): Promise<void>;
    /**
     * Scrub one string with the Host scrubber (when configured) plus the
     * built-in secret-shape patterns. Fail-closed: a throwing scrubber or a
     * non-string result yields `{ok:false}` so callers drop the content / skip
     * the model / persist only a fixed placeholder — never the raw text.
     */
    private scrubChecked;
    /** Copy of a task with every free-text field scrubbed (targetTitle included); fail-closed. */
    private scrubbedTask;
    /** Fixed, data-free outcome used when host scrubbing fails. */
    private scrubFailedOutcome;
    private process;
    /** Produce the summary text for one task: model when allowed and successful, else the template line. */
    summarizeOne(task: TaskRecord): Promise<{
        taskId: string;
        source: SummarySource;
        reason?: string;
        summary: string;
    }>;
    /** Collapse whitespace, strip markdown emphasis, keep at most a few lines (no truncation here). */
    private normalizeModelOutput;
    private selectModel;
    /** Task ids summarized in this lifetime (diagnostics/tests). */
    summarizedTaskIds(): string[];
    dispose(): void;
}
