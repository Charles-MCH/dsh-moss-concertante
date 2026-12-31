import type { DirectToolLister, DirectToolListerEntry, DirectToolSettings } from './types.js';
export interface DirectToolsAgentLogger {
    debug?: (...args: any[]) => void;
    warn?: (...args: any[]) => void;
}
export interface DirectToolsAgentOptions {
    /** Host plugin context (real Cordis ctx or structurally compatible fake). */
    ctx: any;
    /** Data directory; the dedicated workspace is `<dataDir>/direct-tools-workspace`. */
    dataDir: string;
    /** Reads the *current* normalized settings (called on ensure()/loader timeout). */
    getSettings: () => DirectToolSettings;
    logger?: DirectToolsAgentLogger;
    randomUUID?: () => string;
}
export interface DirectToolsAgentStatus {
    ready: boolean;
    sessionId?: string;
    error?: string;
    /** Machine reason code when not ready (e.g. `no-native-preset`). */
    code?: string;
}
/** Preset id the dedicated direct-tools Agent explicitly mounts. */
export declare const DIRECT_TOOLS_AGENT_PRESET = "standard";
/** Machine reason code: the native preset is missing, broken, or behaves as PTC. */
export declare const DIRECT_TOOLS_NO_NATIVE_PRESET_CODE = "no-native-preset";
/** Bounded wait for `handle.dispose()` on a poisoned Agent. */
export declare const DIRECT_TOOLS_DISPOSE_WAIT_MS = 2000;
/** Minimum grace period before a timed-out/cancelled Agent is judged poisoned. */
export declare const DIRECT_TOOLS_STUCK_GRACE_MIN_MS = 3000;
/**
 * Optional service lookup that never throws. Cordis property access on a
 * service the plugin did not `inject` throws (`cannot get property "X" without
 * inject`), so prefer `ctx.get(name)` and guard the property fallback. Returns
 * undefined when the service is unavailable.
 *
 * m-8: swallowed lookup errors are still reported as a debug record (service
 * name, stage, error type and a short message capped at 200 code points — never
 * credential values) and optionally handed to `onFailure` so the caller can
 * surface a short reason code such as `read-failed` in its not-ready reason.
 */
export interface ReadServiceFailure {
    readonly service: string;
    readonly stage: 'get' | 'property';
    readonly errorType: string;
    readonly message: string;
}
export declare function readService(ctx: any, name: string, logger?: DirectToolsAgentLogger, onFailure?: (failure: ReadServiceFailure) => void): any;
/**
 * Best-effort group label for a tool of unknown origin: the leading name
 * segment before the first `_` (`calendar_list` → `calendar`). DSH exposes no
 * tool→plugin provenance, so this is a display heuristic only.
 */
export declare function inferNamePrefix(name: string): string;
/** True for the DSH on-demand MCP loader tool `mcp__<server>__load_tools`. */
export declare function isMcpLoaderToolName(name: string): boolean;
/**
 * Parse the raw tool names out of an on-demand MCP loader's prompt catalog
 * (`- <rawName>: <summary>` or `- <rawName>` per line). Returns [] when the
 * definition does not expose a readable catalog.
 */
export declare function parseOnDemandToolNames(catalogText: unknown): string[];
/** Map one real DSH tool definition to a catalog lister entry. */
export declare function definitionToListerEntry(definition: any): DirectToolListerEntry | undefined;
/** Map a list of tool definitions (e.g. unscoped `ctx.tools.getAll()`) to lister entries. */
export declare function definitionsToListerEntries(definitions: unknown): DirectToolListerEntry[];
/**
 * Dedicated direct-tools Agent. Lazily created by `ensure()`; recreated on the
 * next `ensure()` when `hideDedicatedAgent` changed, after a poison eviction,
 * or after an external `agent/disposed`; disposed by `dispose()`.
 */
export declare class DirectToolsAgent implements DirectToolLister {
    private readonly ctx;
    private readonly dataDir;
    private readonly getSettings;
    private readonly logger;
    private readonly uuid;
    private agent;
    private handle;
    private guardDispose;
    private createdHide;
    private createdSessionId;
    private ready;
    private poisoned;
    private failure;
    private failureCode;
    /** Warn only once per instance while repeated ensures keep seeing no native preset. */
    private warnedNoNativePreset;
    private ensuring;
    private disposing;
    private disposed;
    /** On-demand MCP servers already successfully loaded for the current Agent. */
    private readonly loadedServers;
    /** Loader tool names the plugin is actively calling right now (allowed by the guard). */
    private readonly activeLoaderNames;
    /** Frozen real tool names offered to MOSS for the current call. */
    private frozenRealNames;
    /** External agent/disposed subscription and bounded poison disposals. */
    private readonly disposeEventDispose;
    private readonly lostDisposals;
    /** m-8: last swallowed service lookup error in this Agent instance. */
    private lastReadFailure;
    constructor(options: DirectToolsAgentOptions);
    /** Fixed empty workspace directory for the dedicated Agent. */
    get workspaceDir(): string;
    isReady(): boolean;
    /** The live Agent, only while healthy (ready + not disposed/poisoned). */
    getAgent(): any | undefined;
    sessionId(): string | undefined;
    status(): DirectToolsAgentStatus;
    /**
     * Freeze the real tool names offered to MOSS for the current call. The guard
     * only allows this set (plus the MCP loader names the plugin is actively
     * calling). Pass []/null to close the gate (switch off, prepare failure,
     * teardown).
     */
    setFrozenRealNames(names: Iterable<string> | null | undefined): void;
    getFrozenRealNames(): ReadonlySet<string>;
    /**
     * Idempotently make sure a healthy dedicated Agent exists. Only creates when
     * needed (catalog listing while enabled, or the manager's call-start prepare
     * when the master switch is on). `hideDedicatedAgent` changes rebuild on the
     * next call.
     */
    ensure(): Promise<DirectToolsAgentStatus>;
    private doEnsure;
    /** readService bound to this Agent's logger + `read-failed` failure capture. */
    private lookupService;
    /** Normal disposal: dispose the handle first, then withdraw the guard. Idempotent. */
    private disposeCurrent;
    /** Subscribe to DSH `agent/disposed` so external destruction is noticed immediately. */
    private subscribeExternalDisposal;
    /** Clear local state after the current Agent was disposed by someone else. */
    private handleExternalDisposal;
    /**
     * Called by the executor when an invocation timed out / was cancelled and
     * its underlying batch still had not settled after the grace period. Only
     * poisons the Agent the stuck invocation actually used (never a newer one).
     */
    poisonIfCurrent(expectedAgent: any): void;
    /**
     * Poison eviction: the state is detached first (the old guard closure now
     * denies everything), the guard disposer is withdrawn, then the old handle
     * is disposed with a bounded 2 s wait, and the next ensure() rebuilds.
     */
    private evictPoisonedHandle;
    private disposeHandleBounded;
    /**
     * Guard registered in the dedicated Agent's setup scope. Allows only the
     * frozen real names for this call plus MCP loader names the plugin is
     * actively invoking itself. Fails closed when detached/poisoned/disposed.
     */
    private guard;
    /** Map the current Agent's visible definitions to lister entries (loaders filtered). */
    private collectVisibleEntries;
    /** Lazy ensure + the Agent's currently visible tools as lister entries. */
    listVisible(): Promise<DirectToolListerEntry[]>;
    /** `DirectToolLister.list()` alias. */
    list(): Promise<readonly DirectToolListerEntry[]>;
    /**
     * Load every visible on-demand MCP server's offered tools into this Agent's
     * scope (the loader itself is called by the plugin, never by MOSS). Failures
     * are debug-logged only.
     */
    loadOnDemandServers(): Promise<void>;
    private beginLoaderCall;
    private endLoaderCall;
    /**
     * If `mcp__<server>__load_tools` is visible to the dedicated Agent, call it
     * with the plugin's own identity to load the server's offered tools, then
     * re-read `getAll`. Never throws; failures only log debug. If the loader
     * ignores abort past the grace period the Agent is poisoned so the next
     * ensure() rebuilds.
     */
    loadMcpServer(server: string, requestedTools?: readonly string[]): Promise<boolean>;
    /** Dispose the Agent, its guard and life-cycle subscription. Idempotent; never throws. */
    dispose(): Promise<void>;
}
