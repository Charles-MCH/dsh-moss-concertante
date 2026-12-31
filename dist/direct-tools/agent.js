/**
 * Dedicated MOSS direct-tools Agent (lazy, hidden by default).
 *
 * The Agent is the *only* execution scope for MOSS direct tools. It lives in a
 * fixed, empty workspace (`<dataDir>/direct-tools-workspace`), explicitly
 * mounts the native/traditional `standard` Agent preset (never the profile
 * default, which may be PTC, and never a home-grown one) and registers one
 * guard in its own setup scope. When `standard` is unavailable (not-found /
 * broken / only `run_code` is visible after mounting) the direct tools are
 * marked unavailable with the machine code `no-native-preset`; the code never
 * falls back to the default PTC preset. DSH evaluates the guard for every call that names this
 * Agent, including calls routed through an external `ctx.tools.execute`, so
 * the guard is the real allowlist gate:
 *
 *   - allowed = the *frozen* real tool names offered to MOSS for the current
 *               call (`setFrozenRealNames`, from `prepareDirectTools`) plus the
 *               MCP on-demand loader name(s) the plugin is actively calling
 *               itself;
 *   - everything else is denied with a fixed Chinese reason.
 *
 * The frozen set is intentionally not recomputed from live settings on every
 * call: MOSS holds the tool list that was prepared for this call, so the
 * manager resolves its alias through the same frozen mapping and the executor
 * re-checks the real name against a fresh catalog before executing. Turning
 * the master switch off or deselecting a tool is therefore effective on the
 * very next call without changing the guard's allow set.
 *
 * `ctx.tools.restrict()` is not used as the gate (it only filters inherited
 * tools and cannot hide the Agent's own scope registrations).
 *
 * This module never exposes the MCP loader tool to MOSS: `listVisible()`
 * filters `mcp__<server>__load_tools` out of the lister entries, while
 * `loadMcpServer()` calls it internally with the plugin's own identity.
 *
 * Lifecycle hardening (real DSH `runMaintenance` is per-Agent mutually
 * exclusive):
 *  - a poisoned Agent (a tool ignored abort past the grace period) has its
 *    guard withdrawn/deny-all first, its handle disposed with a bounded 2 s
 *    wait, and its state cleared so the next `ensure()` rebuilds a fresh one;
 *  - normal disposal disposes the handle first and then withdraws the guard;
 *  - an external `agent/disposed` event for the current Agent clears local
 *    state so the next `ensure()` rebuilds.
 */
import { promises as fs } from 'node:fs';
import { randomUUID as nodeRandomUUID } from 'node:crypto';
import * as path from 'node:path';
import { isKnownDshBuiltin } from './builtin-policy.js';
import { DIRECT_TOOL_NO_NATIVE_PRESET_REASON } from './catalog.js';
import { normalizeDirectToolSettings } from './settings.js';
/** Preset id the dedicated direct-tools Agent explicitly mounts. */
export const DIRECT_TOOLS_AGENT_PRESET = 'standard';
/** Machine reason code: the native preset is missing, broken, or behaves as PTC. */
export const DIRECT_TOOLS_NO_NATIVE_PRESET_CODE = 'no-native-preset';
/** The only root tool a PTC (programmatic tool calling) preset exposes. */
const RUN_CODE_TOOL_NAME = 'run_code';
/** Internal marker converted to `no-native-preset` by `doEnsure`. */
class NativePresetUnavailableError extends Error {
    code = DIRECT_TOOLS_NO_NATIVE_PRESET_CODE;
    constructor(message) {
        super(message);
        this.name = 'NativePresetUnavailableError';
    }
}
function isNativePresetUnavailable(error) {
    if (error instanceof NativePresetUnavailableError)
        return true;
    if (error !== null && typeof error === 'object') {
        const code = error.code;
        if (code === DIRECT_TOOLS_NO_NATIVE_PRESET_CODE)
            return true;
    }
    return false;
}
/** Bounded wait for `handle.dispose()` on a poisoned Agent. */
export const DIRECT_TOOLS_DISPOSE_WAIT_MS = 2000;
/** Minimum grace period before a timed-out/cancelled Agent is judged poisoned. */
export const DIRECT_TOOLS_STUCK_GRACE_MIN_MS = 3000;
/** `mcp__<server>__<tool>` public MCP function name. */
const MCP_PUBLIC_NAME_RE = /^mcp__(.+?)__(.+)$/;
/** The per-server on-demand MCP loader tool name (`mcp__<server>__load_tools`). */
const MCP_LOADER_NAME_RE = /^mcp__(.+?)__load_tools$/;
function errorMessage(error) {
    if (error instanceof Error && error.message)
        return error.message;
    if (typeof error === 'string')
        return error;
    try {
        return String(error);
    }
    catch {
        return '未知错误';
    }
}
function describeServiceReadError(error) {
    let errorType = typeof error;
    let message = '';
    try {
        if (error instanceof Error) {
            errorType = error.name || 'Error';
            message = typeof error.message === 'string' ? error.message : '';
        }
        else if (typeof error === 'string') {
            message = error;
        }
        else if (error !== null && error !== undefined) {
            message = String(error);
        }
    }
    catch {
        message = '';
    }
    // Cap at 200 Unicode code points (never split a surrogate pair).
    return { errorType, message: Array.from(message).slice(0, 200).join('') };
}
export function readService(ctx, name, logger, onFailure) {
    if (ctx === null || typeof ctx !== 'object')
        return undefined;
    const report = (stage, error) => {
        try {
            const described = describeServiceReadError(error);
            try {
                logger?.debug?.('dsh-moss-concertante: direct-tools service lookup failed', {
                    service: name,
                    stage,
                    errorType: described.errorType,
                    message: described.message,
                });
            }
            catch {
                /* logging must never affect the lookup */
            }
            try {
                onFailure?.({ service: name, stage, ...described });
            }
            catch {
                /* observer must never affect the lookup */
            }
        }
        catch {
            /* diagnostics must never affect the lookup */
        }
    };
    try {
        if (typeof ctx.get === 'function') {
            const value = ctx.get(name);
            if (value !== undefined && value !== null)
                return value;
        }
    }
    catch (error) {
        report('get', error);
        /* fall through to the guarded property read */
    }
    try {
        return ctx[name];
    }
    catch (error) {
        report('property', error);
        return undefined;
    }
}
/**
 * Best-effort group label for a tool of unknown origin: the leading name
 * segment before the first `_` (`calendar_list` → `calendar`). DSH exposes no
 * tool→plugin provenance, so this is a display heuristic only.
 */
export function inferNamePrefix(name) {
    if (typeof name !== 'string')
        return '';
    const match = /^([a-z][a-z0-9]{1,31})_/.exec(name);
    return match?.[1] ?? '';
}
/** True for the DSH on-demand MCP loader tool `mcp__<server>__load_tools`. */
export function isMcpLoaderToolName(name) {
    return typeof name === 'string' && MCP_LOADER_NAME_RE.test(name);
}
/**
 * Parse the raw tool names out of an on-demand MCP loader's prompt catalog
 * (`- <rawName>: <summary>` or `- <rawName>` per line). Returns [] when the
 * definition does not expose a readable catalog.
 */
export function parseOnDemandToolNames(catalogText) {
    if (typeof catalogText !== 'string' || catalogText.length === 0)
        return [];
    const names = [];
    const seen = new Set();
    for (const rawLine of catalogText.split('\n')) {
        const line = rawLine.trim();
        if (!line.startsWith('- '))
            continue;
        const match = /^-\s+([^\s:]+)(?::(?:\s|$)|$)/.exec(line);
        if (match === null)
            continue;
        const name = match[1];
        if (name === undefined || name.length === 0)
            continue;
        if (name === 'load_tools' || seen.has(name))
            continue;
        seen.add(name);
        names.push(name);
    }
    return names;
}
/** Map one real DSH tool definition to a catalog lister entry. */
export function definitionToListerEntry(definition) {
    if (definition === null || typeof definition !== 'object')
        return undefined;
    const name = definition.name;
    if (typeof name !== 'string' || name.length === 0)
        return undefined;
    const entry = {
        name,
        description: typeof definition.description === 'string' ? definition.description : '',
        parameters: definition.parameters,
    };
    try {
        const kind = typeof definition.presentCall === 'function' ? definition.presentCall({})?.kind : undefined;
        if (typeof kind === 'string' && kind.length > 0)
            entry.presentCallKind = kind;
    }
    catch {
        // presentCall is optional and may reject empty arguments: leave it out.
    }
    const mcpMatch = MCP_PUBLIC_NAME_RE.exec(name);
    if (mcpMatch !== null) {
        entry.sourceKind = 'mcp';
        entry.sourceName = mcpMatch[1] ?? '';
    }
    else if (isKnownDshBuiltin(name)) {
        entry.sourceKind = 'dsh';
        entry.sourceName = 'dsh';
    }
    else {
        entry.sourceKind = 'unknown';
        entry.sourceName = inferNamePrefix(name);
    }
    return entry;
}
/** Map a list of tool definitions (e.g. unscoped `ctx.tools.getAll()`) to lister entries. */
export function definitionsToListerEntries(definitions) {
    if (!Array.isArray(definitions))
        return [];
    const entries = [];
    for (const definition of definitions) {
        const entry = definitionToListerEntry(definition);
        if (entry !== undefined)
            entries.push(entry);
    }
    return entries;
}
/**
 * Dedicated direct-tools Agent. Lazily created by `ensure()`; recreated on the
 * next `ensure()` when `hideDedicatedAgent` changed, after a poison eviction,
 * or after an external `agent/disposed`; disposed by `dispose()`.
 */
export class DirectToolsAgent {
    ctx;
    dataDir;
    getSettings;
    logger;
    uuid;
    agent = null;
    handle = null;
    guardDispose = null;
    createdHide = null;
    createdSessionId = null;
    ready = false;
    poisoned = false;
    failure = null;
    failureCode = null;
    /** Warn only once per instance while repeated ensures keep seeing no native preset. */
    warnedNoNativePreset = false;
    ensuring = null;
    disposing = null;
    disposed = false;
    /** On-demand MCP servers already successfully loaded for the current Agent. */
    loadedServers = new Set();
    /** Loader tool names the plugin is actively calling right now (allowed by the guard). */
    activeLoaderNames = new Map();
    /** Frozen real tool names offered to MOSS for the current call. */
    frozenRealNames = new Set();
    /** External agent/disposed subscription and bounded poison disposals. */
    disposeEventDispose;
    lostDisposals = new Set();
    /** m-8: last swallowed service lookup error in this Agent instance. */
    lastReadFailure = null;
    constructor(options) {
        if (options === null || typeof options !== 'object')
            throw new TypeError('DirectToolsAgent requires an options object');
        this.ctx = options.ctx;
        this.dataDir = typeof options.dataDir === 'string' ? options.dataDir : '';
        this.getSettings = options.getSettings;
        this.logger = isRecordLike(options.logger) ? options.logger : {};
        this.uuid = typeof options.randomUUID === 'function' ? options.randomUUID : nodeRandomUUID;
        this.disposeEventDispose = this.subscribeExternalDisposal();
    }
    /** Fixed empty workspace directory for the dedicated Agent. */
    get workspaceDir() {
        return path.join(this.dataDir, 'direct-tools-workspace');
    }
    isReady() {
        return !this.disposed && !this.poisoned && this.ready && this.agent !== null;
    }
    /** The live Agent, only while healthy (ready + not disposed/poisoned). */
    getAgent() {
        return this.isReady() ? this.agent : undefined;
    }
    sessionId() {
        return this.isReady() ? this.createdSessionId ?? undefined : undefined;
    }
    status() {
        if (!this.isReady()) {
            return {
                ready: false,
                ...(this.failure !== null ? { error: this.failure } : { error: '直供专用 Agent 未就绪' }),
                ...(this.failureCode !== null ? { code: this.failureCode } : {}),
            };
        }
        return { ready: true, ...(this.createdSessionId !== null ? { sessionId: this.createdSessionId } : {}) };
    }
    /**
     * Freeze the real tool names offered to MOSS for the current call. The guard
     * only allows this set (plus the MCP loader names the plugin is actively
     * calling). Pass []/null to close the gate (switch off, prepare failure,
     * teardown).
     */
    setFrozenRealNames(names) {
        const next = new Set();
        if (names !== null && names !== undefined) {
            for (const name of names) {
                if (typeof name === 'string' && name.length > 0)
                    next.add(name);
            }
        }
        this.frozenRealNames = next;
    }
    getFrozenRealNames() {
        return this.frozenRealNames;
    }
    /**
     * Idempotently make sure a healthy dedicated Agent exists. Only creates when
     * needed (catalog listing while enabled, or the manager's call-start prepare
     * when the master switch is on). `hideDedicatedAgent` changes rebuild on the
     * next call.
     */
    async ensure() {
        if (this.disposed)
            return { ready: false, error: '直供专用 Agent 已销毁' };
        if (this.ensuring !== null)
            return this.ensuring;
        const run = this.doEnsure();
        this.ensuring = run;
        try {
            return await run;
        }
        finally {
            if (this.ensuring === run)
                this.ensuring = null;
        }
    }
    async doEnsure() {
        let settings;
        try {
            settings = normalizeDirectToolSettings(this.getSettings());
        }
        catch (error) {
            settings = normalizeDirectToolSettings(undefined);
            this.failure = errorMessage(error);
        }
        if (this.agent !== null && this.createdHide === settings.hideDedicatedAgent) {
            return this.status();
        }
        if (this.agent !== null || this.handle !== null || this.guardDispose !== null) {
            await this.disposeCurrent();
        }
        this.lastReadFailure = null;
        this.failureCode = null;
        try {
            const cwd = this.workspaceDir;
            // Fixed, empty dedicated workspace: create if missing, never write files into it.
            await fs.mkdir(cwd, { recursive: true });
            this.poisoned = false;
            const presets = this.lookupService('agentPresets');
            if (!presets || typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') {
                throw new Error('DSH 未提供 Agent preset 服务（agentPresets），无法创建直供专用会话');
            }
            // Explicitly resolve the native `standard` preset. Never fall back to the
            // profile default (which may be PTC): not-found / broken / no-default all
            // degrade to "direct tools unavailable" with code `no-native-preset`.
            let resolved;
            try {
                resolved = await presets.resolve(DIRECT_TOOLS_AGENT_PRESET);
            }
            catch (error) {
                throw new NativePresetUnavailableError(`resolve(${DIRECT_TOOLS_AGENT_PRESET}) failed: ${errorMessage(error)}`);
            }
            const broken = resolved !== null && typeof resolved === 'object' && resolved.broken !== undefined;
            const agentPreset = typeof resolved?.id === 'string' && resolved.id.length > 0 ? resolved.id : undefined;
            if (agentPreset === undefined || broken) {
                throw new NativePresetUnavailableError(`native preset ${DIRECT_TOOLS_AGENT_PRESET} is unavailable`);
            }
            const agents = this.lookupService('agents');
            if (!agents || typeof agents.create !== 'function')
                throw new Error('ctx.agents.create 不可用');
            const sessionId = `moss-direct-tools-${this.uuid()}`;
            let guardDisposer = null;
            const meta = { cwd, agentPreset };
            if (settings.hideDedicatedAgent)
                meta.origin = 'subagent';
            let handle;
            try {
                handle = await agents.create({
                    sessionId,
                    meta,
                    setup: async (agentCtx) => {
                        try {
                            await presets.mount(agentCtx, agentPreset);
                        }
                        catch (error) {
                            throw new NativePresetUnavailableError(`mount(${agentPreset}) failed: ${errorMessage(error)}`);
                        }
                        const scopedTools = this.lookupService('tools', agentCtx);
                        if (!scopedTools || typeof scopedTools.guard !== 'function') {
                            throw new Error('专用 Agent 作用域的 tools.guard 不可用');
                        }
                        const disposer = scopedTools.guard((exec) => this.guard(exec));
                        if (typeof disposer === 'function')
                            guardDisposer = disposer;
                    },
                });
            }
            catch (error) {
                const disposerAtFailure = guardDisposer;
                if (typeof disposerAtFailure === 'function') {
                    try {
                        disposerAtFailure();
                    }
                    catch {
                        /* ignore */
                    }
                }
                throw error;
            }
            if (!handle || !handle.agent) {
                try {
                    await handle?.dispose?.();
                }
                catch {
                    /* ignore */
                }
                throw new Error('ctx.agents.create 未返回 Agent');
            }
            this.handle = handle;
            this.agent = handle.agent;
            this.guardDispose = guardDisposer;
            this.createdHide = settings.hideDedicatedAgent;
            this.createdSessionId = sessionId;
            this.loadedServers.clear();
            this.activeLoaderNames.clear();
            // Self-check: only a successful `getAll(agent)` makes the Agent ready.
            const tools = this.lookupService('tools');
            if (!tools || typeof tools.getAll !== 'function')
                throw new Error('ctx.tools.getAll 不可用');
            const visible = tools.getAll(handle.agent);
            if (!Array.isArray(visible))
                throw new Error('ctx.tools.getAll 返回异常');
            const visibleNames = visible
                .map((definition) => (definition !== null && typeof definition === 'object' ? definition.name : undefined))
                .filter((name) => typeof name === 'string' && name.length > 0);
            // A PTC preset exposes only `run_code` as its root tool: never treat that
            // as a healthy native Agent (even when `standard` was configured as PTC).
            if (visibleNames.length > 0 && visibleNames.every((name) => name === RUN_CODE_TOOL_NAME)) {
                throw new NativePresetUnavailableError('native preset exposes only run_code');
            }
            this.ready = true;
            this.failure = null;
            this.failureCode = null;
            this.warnedNoNativePreset = false;
            return this.status();
        }
        catch (error) {
            // The lookup helper may assign this while the try block awaits; TS's
            // property narrowing cannot see that write, so read it through a cast.
            const readFailure = this.lastReadFailure;
            const baseReason = errorMessage(error);
            const reason = readFailure === null ? baseReason : `${baseReason}（read-failed）`;
            const noNativePreset = isNativePresetUnavailable(error);
            await this.disposeCurrent();
            this.failure = noNativePreset ? DIRECT_TOOL_NO_NATIVE_PRESET_REASON : reason;
            this.failureCode = noNativePreset ? DIRECT_TOOLS_NO_NATIVE_PRESET_CODE : null;
            if (noNativePreset) {
                // Warn once per instance: repeated ensures (settings page, pre-call
                // prepare) keep re-resolving so recovery is automatic, but must not
                // spam the log on a profile that permanently lacks the preset.
                if (!this.warnedNoNativePreset) {
                    this.warnedNoNativePreset = true;
                    // Machine code only: never log tool names, paths, or credentials.
                    this.logger.warn?.('dsh-moss-concertante: direct tools unavailable', {
                        code: DIRECT_TOOLS_NO_NATIVE_PRESET_CODE,
                    });
                }
            }
            else {
                this.warnedNoNativePreset = false;
                this.logger.debug?.('dsh-moss-concertante: direct-tools dedicated agent unavailable', {
                    reason,
                    ...(readFailure !== null ? { readFailedService: readFailure.service } : {}),
                });
            }
            return {
                ready: false,
                error: this.failure,
                ...(this.failureCode !== null ? { code: this.failureCode } : {}),
            };
        }
    }
    /** readService bound to this Agent's logger + `read-failed` failure capture. */
    lookupService(name, ctx = this.ctx) {
        return readService(ctx, name, this.logger, (failure) => {
            this.lastReadFailure = failure;
        });
    }
    /** Normal disposal: dispose the handle first, then withdraw the guard. Idempotent. */
    async disposeCurrent() {
        this.ready = false;
        this.failureCode = null;
        this.loadedServers.clear();
        this.activeLoaderNames.clear();
        const handle = this.handle;
        const guard = this.guardDispose;
        this.handle = null;
        this.agent = null;
        this.guardDispose = null;
        this.createdHide = null;
        this.createdSessionId = null;
        if (handle !== null) {
            try {
                await handle.dispose?.();
            }
            catch (error) {
                this.logger.debug?.('dsh-moss-concertante: disposing direct-tools dedicated agent failed', {
                    reason: errorMessage(error),
                });
            }
        }
        if (guard !== null) {
            try {
                guard();
            }
            catch {
                /* ignore */
            }
        }
        this.poisoned = false;
    }
    /** Subscribe to DSH `agent/disposed` so external destruction is noticed immediately. */
    subscribeExternalDisposal() {
        try {
            const on = this.ctx?.on;
            if (typeof on !== 'function')
                return null;
            const disposer = on('agent/disposed', (payload) => {
                const disposedAgent = payload !== null && typeof payload === 'object' ? payload.agent : undefined;
                if (disposedAgent === undefined || disposedAgent !== this.agent)
                    return;
                this.handleExternalDisposal();
            });
            return typeof disposer === 'function' ? disposer : null;
        }
        catch {
            return null;
        }
    }
    /** Clear local state after the current Agent was disposed by someone else. */
    handleExternalDisposal() {
        const guard = this.guardDispose;
        this.ready = false;
        this.poisoned = false;
        this.agent = null;
        this.handle = null;
        this.guardDispose = null;
        this.createdHide = null;
        this.createdSessionId = null;
        this.loadedServers.clear();
        this.activeLoaderNames.clear();
        this.failure = '直供专用 Agent 已不可用';
        if (guard !== null) {
            try {
                guard();
            }
            catch {
                /* ignore */
            }
        }
    }
    /**
     * Called by the executor when an invocation timed out / was cancelled and
     * its underlying batch still had not settled after the grace period. Only
     * poisons the Agent the stuck invocation actually used (never a newer one).
     */
    poisonIfCurrent(expectedAgent) {
        if (this.disposed)
            return;
        if (expectedAgent === undefined || expectedAgent === null)
            return;
        if (this.agent === null || this.agent !== expectedAgent)
            return;
        this.evictPoisonedHandle();
    }
    /**
     * Poison eviction: the state is detached first (the old guard closure now
     * denies everything), the guard disposer is withdrawn, then the old handle
     * is disposed with a bounded 2 s wait, and the next ensure() rebuilds.
     */
    evictPoisonedHandle() {
        const handle = this.handle;
        const guard = this.guardDispose;
        this.poisoned = true;
        this.ready = false;
        this.failure = '直供专用 Agent 已不可用';
        this.agent = null;
        this.handle = null;
        this.guardDispose = null;
        this.createdHide = null;
        this.createdSessionId = null;
        this.loadedServers.clear();
        this.activeLoaderNames.clear();
        // Poison path: withdraw the guard first.
        if (guard !== null) {
            try {
                guard();
            }
            catch {
                /* ignore */
            }
        }
        if (handle !== null) {
            const disposal = this.disposeHandleBounded(handle);
            this.lostDisposals.add(disposal);
            void disposal.finally(() => {
                this.lostDisposals.delete(disposal);
            });
        }
    }
    async disposeHandleBounded(handle) {
        let timer;
        let disposePromise;
        try {
            // Invoke immediately (same tick after the guard was withdrawn).
            disposePromise = Promise.resolve(handle.dispose?.());
        }
        catch (error) {
            disposePromise = Promise.reject(error);
        }
        try {
            await Promise.race([
                disposePromise,
                new Promise((resolve) => {
                    timer = setTimeout(resolve, DIRECT_TOOLS_DISPOSE_WAIT_MS);
                    try {
                        timer.unref?.();
                    }
                    catch {
                        /* ignore */
                    }
                }),
            ]);
        }
        catch (error) {
            this.logger.debug?.('dsh-moss-concertante: abandoning a poisoned direct-tools agent failed', {
                reason: errorMessage(error),
            });
        }
        finally {
            if (timer !== undefined)
                clearTimeout(timer);
        }
    }
    /**
     * Guard registered in the dedicated Agent's setup scope. Allows only the
     * frozen real names for this call plus MCP loader names the plugin is
     * actively invoking itself. Fails closed when detached/poisoned/disposed.
     */
    guard(exec) {
        const rawName = exec?.name;
        const name = typeof rawName === 'string' ? rawName : String(rawName ?? '');
        const agent = this.agent;
        if (agent !== null && !this.poisoned && !this.disposed && exec?.agent === agent) {
            if (this.frozenRealNames.has(name))
                return undefined;
            if (this.activeLoaderNames.has(name))
                return undefined;
        }
        return `工具「${name}」未开放给 MOSS 语音直供`;
    }
    /** Map the current Agent's visible definitions to lister entries (loaders filtered). */
    collectVisibleEntries(agent) {
        const tools = this.lookupService('tools');
        if (!tools || typeof tools.getAll !== 'function')
            throw new Error('ctx.tools.getAll 不可用');
        const definitions = tools.getAll(agent);
        if (!Array.isArray(definitions))
            throw new Error('ctx.tools.getAll 返回异常');
        return definitionsToListerEntries(definitions).filter((entry) => !isMcpLoaderToolName(entry.name));
    }
    /** Lazy ensure + the Agent's currently visible tools as lister entries. */
    async listVisible() {
        const status = await this.ensure();
        if (!status.ready || this.agent === null) {
            throw new Error(status.error ?? '直供专用 Agent 未就绪');
        }
        // The on-demand MCP loader is plugin-internal and must never be exposed to
        // MOSS as a callable tool.
        return this.collectVisibleEntries(this.agent);
    }
    /** `DirectToolLister.list()` alias. */
    async list() {
        return this.listVisible();
    }
    /**
     * Load every visible on-demand MCP server's offered tools into this Agent's
     * scope (the loader itself is called by the plugin, never by MOSS). Failures
     * are debug-logged only.
     */
    async loadOnDemandServers() {
        try {
            if (!this.isReady() || this.agent === null)
                return;
            const tools = this.lookupService('tools');
            if (!tools || typeof tools.getAll !== 'function')
                return;
            const definitions = tools.getAll(this.agent);
            if (!Array.isArray(definitions))
                return;
            const servers = new Set();
            for (const definition of definitions) {
                const name = definition?.name;
                if (typeof name !== 'string')
                    continue;
                const match = MCP_LOADER_NAME_RE.exec(name);
                const server = match?.[1];
                if (typeof server === 'string' && server.length > 0)
                    servers.add(server);
            }
            for (const server of servers) {
                if (this.loadedServers.has(server))
                    continue;
                await this.loadMcpServer(server);
            }
        }
        catch (error) {
            this.logger.debug?.('dsh-moss-concertante: listing on-demand MCP servers failed', {
                reason: errorMessage(error),
            });
        }
    }
    beginLoaderCall(loaderName) {
        this.activeLoaderNames.set(loaderName, (this.activeLoaderNames.get(loaderName) ?? 0) + 1);
    }
    endLoaderCall(loaderName) {
        const count = this.activeLoaderNames.get(loaderName) ?? 0;
        if (count <= 1)
            this.activeLoaderNames.delete(loaderName);
        else
            this.activeLoaderNames.set(loaderName, count - 1);
    }
    /**
     * If `mcp__<server>__load_tools` is visible to the dedicated Agent, call it
     * with the plugin's own identity to load the server's offered tools, then
     * re-read `getAll`. Never throws; failures only log debug. If the loader
     * ignores abort past the grace period the Agent is poisoned so the next
     * ensure() rebuilds.
     */
    async loadMcpServer(server, requestedTools) {
        let loaderName = '';
        let loaderRegistered = false;
        let loaderMayStillRun = false;
        try {
            if (typeof server !== 'string' || server.length === 0)
                return false;
            if (!this.isReady() || this.agent === null)
                return false;
            loaderName = `mcp__${server}__load_tools`;
            const tools = this.lookupService('tools');
            if (!tools || typeof tools.get !== 'function' || typeof tools.execute !== 'function')
                return false;
            const definition = tools.get(loaderName, this.agent);
            if (definition === undefined)
                return false;
            let names = Array.isArray(requestedTools)
                ? requestedTools.filter((name) => typeof name === 'string' && name.length > 0)
                : [];
            if (names.length === 0) {
                // The loader's prompt catalog lists the offered raw tool names.
                let catalogText;
                try {
                    const guidance = definition.guidance;
                    const text = guidance?.text;
                    catalogText = typeof text === 'function' ? text([]) : text;
                }
                catch {
                    catalogText = undefined;
                }
                names = parseOnDemandToolNames(catalogText);
            }
            if (names.length === 0) {
                // Fallback: names the user already allowlisted in this server's namespace.
                const settings = normalizeDirectToolSettings(this.getSettings());
                const prefix = `mcp__${server}__`;
                names = settings.tools
                    .filter((name) => name.startsWith(prefix) && name.length > prefix.length && !isMcpLoaderToolName(name))
                    .map((name) => name.slice(prefix.length));
            }
            if (names.length === 0) {
                this.logger.debug?.('dsh-moss-concertante: on-demand MCP server has no loadable tool names', { server });
                return false;
            }
            const settings = normalizeDirectToolSettings(this.getSettings());
            const timeoutMs = settings.timeoutMs > 0 ? settings.timeoutMs : 2500;
            const agent = this.agent;
            const agents = this.lookupService('agents');
            const timeoutSignal = AbortSignal.timeout(timeoutMs);
            const task = async (maintenance) => {
                const signal = AbortSignal.any([maintenance, timeoutSignal]);
                const runInside = () => tools.execute({
                    calls: [{
                            type: 'tool-call',
                            id: `moss-direct-load-${this.uuid()}`,
                            name: loaderName,
                            arguments: JSON.stringify({ tools: names }),
                        }],
                    agent,
                    signal,
                });
                return typeof agents?.withInitiator === 'function'
                    ? agents.withInitiator(agent, runInside)
                    : runInside();
            };
            this.beginLoaderCall(loaderName);
            loaderRegistered = true;
            const releaseLoader = () => {
                if (!loaderRegistered)
                    return;
                loaderRegistered = false;
                this.endLoaderCall(loaderName);
            };
            let runPromise;
            try {
                runPromise = typeof agent.runMaintenance === 'function'
                    ? agent.runMaintenance(task)
                    : task(new AbortController().signal);
                loaderMayStillRun = true;
            }
            catch (error) {
                releaseLoader();
                const message = errorMessage(error);
                this.logger.debug?.('dsh-moss-concertante: on-demand MCP loader failed', {
                    server,
                    ...(/already has active work/i.test(message) ? { code: 'AGENT_BUSY' } : {}),
                });
                return false;
            }
            let settled = false;
            const settlePromise = runPromise.then((value) => {
                settled = true;
                releaseLoader();
                return { ok: true, value };
            }, (error) => {
                settled = true;
                releaseLoader();
                return { ok: false, error };
            });
            const aborted = new Promise((resolve) => {
                if (timeoutSignal.aborted) {
                    resolve('aborted');
                    return;
                }
                timeoutSignal.addEventListener('abort', () => resolve('aborted'), { once: true });
            });
            const raced = await Promise.race([settlePromise, aborted]);
            if (raced === 'aborted') {
                const graceMs = Math.max(DIRECT_TOOLS_STUCK_GRACE_MIN_MS, timeoutMs * 2);
                const graceTimer = setTimeout(() => {
                    if (settled || this.disposed)
                        return;
                    this.poisonIfCurrent(agent);
                }, graceMs);
                try {
                    graceTimer.unref?.();
                }
                catch {
                    /* ignore */
                }
                void settlePromise.then(() => clearTimeout(graceTimer));
                this.logger.debug?.('dsh-moss-concertante: on-demand MCP loader failed', { server, code: 'LOADER_TIMEOUT' });
                return false;
            }
            if (!raced.ok) {
                const message = errorMessage(raced.error);
                this.logger.debug?.('dsh-moss-concertante: on-demand MCP loader failed', {
                    server,
                    ...(/already has active work/i.test(message) ? { code: 'AGENT_BUSY' } : {}),
                });
                return false;
            }
            const batch = raced.value;
            const result = batch?.results?.[0]?.result;
            if (result?.isError === true) {
                this.logger.debug?.('dsh-moss-concertante: on-demand MCP loader failed', {
                    server,
                    ...(typeof result?.error?.info?.code === 'string' ? { code: result.error.info.code } : {}),
                });
                return false;
            }
            if (typeof tools.getAll === 'function')
                tools.getAll(agent);
            this.loadedServers.add(server);
            return true;
        }
        catch (error) {
            this.logger.debug?.('dsh-moss-concertante: on-demand MCP loader failed', {
                server: typeof server === 'string' ? server : '',
                reason: errorMessage(error),
            });
            return false;
        }
        finally {
            // If execution never started, release the loader name here. Once it
            // started, settlePromise's handler owns the release (even when this
            // method returns early on timeout and the Agent is later poisoned).
            if (loaderRegistered && !loaderMayStillRun && loaderName.length > 0) {
                this.endLoaderCall(loaderName);
            }
        }
    }
    /** Dispose the Agent, its guard and life-cycle subscription. Idempotent; never throws. */
    async dispose() {
        if (this.disposing !== null)
            return this.disposing;
        this.disposed = true;
        const run = (async () => {
            if (this.ensuring !== null) {
                try {
                    await this.ensuring;
                }
                catch {
                    /* ignore */
                }
            }
            await this.disposeCurrent();
            if (this.lostDisposals.size > 0) {
                try {
                    await Promise.allSettled([...this.lostDisposals]);
                }
                catch {
                    /* ignore */
                }
            }
            if (this.disposeEventDispose !== null) {
                try {
                    this.disposeEventDispose();
                }
                catch {
                    /* ignore */
                }
            }
            this.failure = '直供专用 Agent 已销毁';
        })();
        this.disposing = run;
        try {
            await run;
        }
        finally {
            if (this.disposing === run)
                this.disposing = null;
        }
    }
}
function isRecordLike(value) {
    return typeof value === 'object' && value !== null;
}
//# sourceMappingURL=agent.js.map