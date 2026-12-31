/**
 * Plugin Host entry for dsh-moss-concertante.
 *
 * Cordis loads `apply(ctx, config)` with the services named in `inject`.
 * `apply` builds the single GlobalVoiceManager, registers the owner-only
 * control plane on `ctx.connection.rpc` channel `/moss-concertante`, and lets
 * `ctx.effect` release everything (connection, timers, listeners, waterfalls,
 * RPC channel) on unload.
 *
 * The MOSS API key is read exclusively from `ctx.credentials` (ref
 * `MOSS_LIVE_API_KEY`). A `.env` file in the working directory is NEVER read
 * into the running plugin; it only produces a hint pointing the owner to the
 * settings page.
 */
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { GlobalVoiceManager, MOSS_KEY_REF, PLUGIN_NAME } from './manager.js';
import { RemoteGateway, clearGatewayRuntime, defaultAudioTicketStore, ensureFirstRunToken, setGatewayRuntime, setPendingAutoToken, } from './gateway/index.js';
import { VoiceActivityStreamSet, VOICE_EVENTS_PATH } from './voice-activity-sse.js';
import { MOSS_ANNOUNCE_TOOL_NAME } from './announce/tool.js';
export { GlobalVoiceManager, MOSS_KEY_REF, MOSS_DEFAULT_URL, MOSS_DEFAULT_MODEL, MOSS_VOICES_URL, buildInstructions } from './manager.js';
export { ControlPlane, fetchMossVoices } from './rpc.js';
export { InteractionBridge } from './interaction.js';
export { Summarizer } from './summarizer.js';
export { TimelineReceipts } from './timeline.js';
export { RemoteGateway } from './gateway/index.js';
export { VoiceActivityTracker, deriveVoicePhase, VOICE_ACTIVITY_VERSION, VOICE_LISTENING_WATCHDOG_MS, VOICE_THINKING_IDLE_MS, VOICE_OFFLINE_MERGE_MS, VOICE_ACTIVITY_MAX_RUNS, } from './voice-activity.js';
export { VoiceActivityStreamSet, VOICE_EVENTS_PATH, VOICE_EVENTS_HEARTBEAT_MS, VOICE_EVENTS_MAX_QUEUE, VOICE_EVENTS_HEARTBEAT_FRAME, VOICE_EVENTS_HEADERS, formatVoiceActivityFrame, } from './voice-activity-sse.js';
/**
 * Cordis service key of the read-only in-process voice activity facade. A
 * sibling Host plugin declares `inject: ['mossConcertanteVoice']` and reads
 * `ctx.mossConcertanteVoice`; it must not rely on the legacy non-enumerable
 * `ctx.mossConcertante` property.
 */
export const VOICE_SERVICE_KEY = 'mossConcertanteVoice';
/** Cordis plugin name (matches package.json and cordis.patch.yml). */
export const name = PLUGIN_NAME;
/**
 * Required Host services (DSH 0.3.0-rc.4 core/bundled). The manager still
 * reads optional collaborators defensively through `ctx.get`/optional chaining
 * so a missing optional capability degrades instead of crashing.
 */
export const inject = [
    'sessionController',
    'workspaceRegistry',
    'sessionQuery',
    'credentials',
    'llm',
    'agentDefaultModel',
    'tools',
    'agents',
    'connection',
    'sessionProjections',
];
/**
 * Loose Standard-Schema-v1 config validator (what Cordis calls through
 * `Config['~standard'].validate`). Unknown keys are passed through untouched
 * so the settings page may persist its own options (e.g.
 * `summarizerCloudConsent`) through `configEditor`.
 */
export const Config = {
    '~standard': {
        version: 1,
        vendor: PLUGIN_NAME,
        validate(value) {
            if (value === undefined || value === null)
                return { value: {} };
            if (typeof value !== 'object' || Array.isArray(value)) {
                return { issues: [{ message: 'dsh-moss-concertante 配置必须是一个对象', path: [] }] };
            }
            return { value: { ...value } };
        },
    },
};
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Channel served for the overlay/settings Client (`ctx.connection.rpc.call('/moss-concertante', endpoint, payload)`). */
export const RPC_CHANNEL = '/moss-concertante';
/**
 * Hint only: when no MOSS key is configured, point the owner to the settings
 * page. If a repository `.env` exists we say it is not read automatically —
 * the value is never loaded into the running plugin from `.env`.
 */
async function hintMissingMossKey(ctx) {
    try {
        const credentials = ctx?.credentials;
        if (!credentials)
            return;
        let configured = false;
        if (typeof credentials.describe === 'function') {
            const described = await credentials.describe(MOSS_KEY_REF);
            configured = described?.configured === true;
        }
        else if (typeof credentials.resolve === 'function') {
            const resolved = await credentials.resolve(MOSS_KEY_REF);
            const value = typeof resolved === 'string' ? resolved : resolved?.value;
            configured = typeof value === 'string' && value.length > 0;
        }
        if (configured)
            return;
        let hasDotEnv = false;
        try {
            hasDotEnv = existsSync(path.join(process.cwd(), '.env'));
        }
        catch {
            hasDotEnv = false;
        }
        const message = hasDotEnv
            ? `[${PLUGIN_NAME}] 未在 DSH 凭据中发现 ${MOSS_KEY_REF}。检测到当前目录存在 .env，但插件不会自动读取它；请到 dsh-moss-concertante 设置页的凭据中录入 ${MOSS_KEY_REF}。`
            : `[${PLUGIN_NAME}] 未在 DSH 凭据中发现 ${MOSS_KEY_REF}。请到 dsh-moss-concertante 设置页的凭据中录入 ${MOSS_KEY_REF} 后再开始通话。`;
        const logger = ctx?.logger;
        if (logger && typeof logger.warn === 'function')
            logger.warn(message);
        else
            console.warn(message);
    }
    catch {
        /* the hint must never break plugin loading */
    }
}
/**
 * Cordis plugin entry. Creates the host-wide singleton manager, registers the
 * RPC control plane and ties disposal to the plugin fiber via `ctx.effect`.
 */
export function apply(ctx, config) {
    if (!isRecord(ctx))
        throw new TypeError('dsh-moss-concertante apply(ctx, config): ctx is required');
    const cfg = isRecord(config) ? config : {};
    const options = { ctx, config: cfg };
    if (typeof cfg.mossUrl === 'string' && cfg.mossUrl.trim().length > 0)
        options.mossUrl = cfg.mossUrl.trim();
    if (typeof cfg.mossModel === 'string' && cfg.mossModel.trim().length > 0)
        options.mossModel = cfg.mossModel.trim();
    else if (typeof cfg.model === 'string' && cfg.model.trim().length > 0)
        options.mossModel = cfg.model.trim();
    if (typeof cfg.voicesUrl === 'string' && cfg.voicesUrl.trim().length > 0)
        options.voicesUrl = cfg.voicesUrl.trim();
    if (typeof cfg.dataDir === 'string' && cfg.dataDir.trim().length > 0)
        options.dataDir = cfg.dataDir.trim();
    // Test/advanced seam: inject the module loader used to resolve
    // @deepseek-ai/dsh-tools/pipeline (defaults to createRequire(import.meta.url)).
    if (typeof cfg.toolRegistryRequire === 'function')
        options.toolRegistryRequire = cfg.toolRegistryRequire;
    if (isRecord(cfg.mossTiming))
        options.mossTiming = cfg.mossTiming;
    if (ctx.logger && typeof ctx.logger === 'object')
        options.logger = ctx.logger;
    // Wire the connection-level logger (state/reconnect/backpressure/send warns)
    // to the Host logger; without this MossConnection.log() is a silent no-op.
    if (ctx.logger && typeof ctx.logger === 'object')
        options.mossLogger = ctx.logger;
    if (cfg.debugTranscriptFrames === true)
        options.debugTranscriptFrames = true;
    if (isRecord(cfg.timeline))
        options.timeline = cfg.timeline;
    if (isRecord(cfg.mossLlm))
        options.mossLlm = cfg.mossLlm;
    // MOSS direct tools: expose the manager's own dedicated-Agent catalog to the
    // read-only `directTools.catalog` RPC endpoint.
    // `managerOptions` is the exact object the manager keeps as `this.options`;
    // the auxiliary-review slot is attached to it later (async lazy import).
    const managerOptions = {
        ...options,
        directToolsCatalog: () => manager.directToolsCatalog(),
    };
    const manager = new GlobalVoiceManager(managerOptions);
    // Read-only voice activity (contract v1): in-process Cordis service facade
    // and the owner-only SSE transport. Both are strictly read-only and own no
    // call/audio state.
    const voiceStreams = new VoiceActivityStreamSet();
    let removeVoiceEventsRoute = null;
    let removeVoiceService = null;
    const voiceService = Object.freeze({
        onVoiceActivity: (listener) => manager.onVoiceActivity(listener),
        getSnapshot: () => manager.getVoiceActivitySnapshot(),
    });
    // Official Cordis service registration (`ctx.provide`, supported since
    // Cordis 4; used by DSH plugins such as cua-macos). The provision is owned by
    // this plugin fiber and is unregistered on unload (the explicit disposer is
    // also invoked from the existing ctx.effect below).
    try {
        if (typeof ctx.provide === 'function') {
            const remove = ctx.provide(VOICE_SERVICE_KEY, voiceService);
            if (typeof remove === 'function')
                removeVoiceService = remove;
        }
        else {
            ctx.logger?.debug?.(`[${PLUGIN_NAME}] ctx.provide is unavailable; the in-process ${VOICE_SERVICE_KEY} facade was not registered`);
        }
    }
    catch (error) {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] providing the in-process ${VOICE_SERVICE_KEY} facade failed`, error);
    }
    // Plugin-owned remote gateway (loopback always; Tailscale bind is opt-in via
    // settings). Token auth is independent of DSH identity. Started async so a
    // bind failure degrades to desktop-only instead of breaking plugin load.
    let gateway = null;
    let disposed = false;
    // Optional DSH auxiliary-model task slot for the `dsh-auxiliary` review
    // model. `@deepseek-ai/dsh-auxiliary-model` is an optional peer and is NOT
    // in the static `inject` list, so its import/resolution happens lazily here:
    // a missing package or service only degrades the review-model capability
    // (the watchdog/pre-voice paths keep their rule fallback) and never blocks
    // plugin load. The variable specifier keeps tsc from resolving the package.
    void (async () => {
        try {
            const spec = '@deepseek-ai/dsh-auxiliary-model';
            const mod = await import(spec);
            if (disposed)
                return;
            const bindSlot = mod?.default?.bindSlot;
            if (typeof bindSlot !== 'function') {
                ctx.logger?.debug?.(`[${PLUGIN_NAME}] @deepseek-ai/dsh-auxiliary-model bindSlot is unavailable; the DSH auxiliary review model is disabled`);
                return;
            }
            const slot = bindSlot(ctx, {
                id: 'moss-voice-review',
                defaultModel: 'auxiliary',
                defaultEffort: 'inherit',
                label: { zh: 'MOSS 语音审核', en: 'MOSS voice review' },
                notice: 'history',
            });
            if (slot !== null && slot !== undefined && typeof slot.resolve === 'function') {
                managerOptions.auxiliaryReviewSlot = slot;
            }
        }
        catch (error) {
            ctx.logger?.debug?.(`[${PLUGIN_NAME}] @deepseek-ai/dsh-auxiliary-model is unavailable; the DSH auxiliary review model is disabled`, error);
        }
    })();
    const startGateway = async () => {
        let candidate = null;
        try {
            const settings = await manager.store.loadSettings();
            if (disposed)
                return;
            // A6: first gateway start with no token record at all -> mint the
            // label-`auto` token. Its plaintext is held in memory only until the
            // first `gateway.candidates` RPC hands it to the settings UI once.
            try {
                const created = await ensureFirstRunToken(manager.store);
                if (created !== null && !disposed) {
                    setPendingAutoToken(created);
                    ctx.logger?.info?.(`[${PLUGIN_NAME}] generated the first-run remote access token (label auto); open the settings page to copy it`);
                }
            }
            catch (error) {
                ctx.logger?.warn?.(`[${PLUGIN_NAME}] automatic first-run token generation failed`, error);
            }
            if (disposed)
                return;
            candidate = new RemoteGateway({
                tokens: manager.store,
                host: manager,
                port: settings.gateway.port,
                tailscaleEnabled: settings.gateway.tailscaleEnabled,
                tailscaleAddress: settings.gateway.tailscaleAddress,
                sourceAllowlist: settings.gateway.sourceAllowlist,
                audioTickets: defaultAudioTicketStore,
                logger: options.logger,
            });
            gateway = candidate;
            // Only token-authenticated connections count as a remote (phone) client;
            // the desktop browser's local audio socket uses a loopback ticket.
            manager.setHasRemoteClient(() => gateway !== null && gateway.getStats().tokenConnections > 0);
            await candidate.start();
            // Dispose raced with start: RemoteGateway.start/dispose already close
            // the just-bound servers; make sure the singleton is not left behind.
            if (disposed || gateway !== candidate) {
                try {
                    await candidate.dispose();
                }
                catch {
                    /* ignore */
                }
                if (gateway === candidate)
                    gateway = null;
                return;
            }
            setGatewayRuntime({
                running: true,
                port: candidate.port,
                addresses: candidate.addresses,
                // M2: report what is ACTUALLY bound. A failed Tailscale listener bind
                // degrades to loopback-only and is reported as tailscaleEnabled:false.
                tailscaleEnabled: candidate.tailscaleActive,
                tailscaleAddress: candidate.tailscaleActive ? settings.gateway.tailscaleAddress : null,
            });
            if (settings.gateway.tailscaleEnabled && !candidate.tailscaleActive) {
                ctx.logger?.warn?.(`[${PLUGIN_NAME}] remote gateway is loopback-only: the Tailscale listener ${settings.gateway.tailscaleAddress} could not be bound (tailscaleEnabled: false); desktop local audio keeps working`);
            }
            ctx.logger?.info?.(`[${PLUGIN_NAME}] remote gateway listening (port ${settings.gateway.port}${candidate.tailscaleActive ? ', tailscale ' + settings.gateway.tailscaleAddress : ''})`);
        }
        catch (error) {
            if (disposed) {
                // Shutdown while the gateway was still starting: not an error worth warning about.
                ctx.logger?.debug?.(`[${PLUGIN_NAME}] remote gateway start aborted by dispose`);
            }
            else {
                ctx.logger?.warn?.(`[${PLUGIN_NAME}] remote gateway failed to start; desktop entry still works`, error);
            }
            try {
                await candidate?.dispose();
            }
            catch { /* ignore */ }
            if (gateway === candidate)
                gateway = null;
            // Record the stopped runtime but keep any unread auto-token plaintext so
            // the owner can still copy the token that was already created on disk.
            setGatewayRuntime({ running: false, port: null, addresses: [], tailscaleEnabled: false, tailscaleAddress: null });
            if (!disposed)
                manager.setHasRemoteClient(() => false);
        }
    };
    // Saved so disposal can await the in-flight start before tearing down.
    const startPromise = startGateway().catch(() => undefined);
    // Expose the singleton for the (later) gateway module without polluting
    // the Cordis service namespace. Non-enumerable and best effort.
    try {
        Object.defineProperty(ctx, 'mossConcertante', { value: manager, configurable: true, enumerable: false, writable: true });
    }
    catch {
        /* ignore */
    }
    // Inbound notification entry: DSH tool `moss_announce` (scheduled reminders /
    // task-result relays spoken by the MOSS voice foreground). Authorisation is
    // enforced on every call by the manager's AnnounceService (owner whitelist);
    // the registration disposer is released by the plugin effect below.
    let unregisterAnnounceTool = null;
    try {
        const tools = ctx.tools;
        if (tools && typeof tools.register === 'function') {
            const remove = tools.register(manager.mossAnnounceTool);
            if (typeof remove === 'function')
                unregisterAnnounceTool = remove;
        }
        else {
            ctx.logger?.warn?.(`[${PLUGIN_NAME}] ctx.tools.register is unavailable; ${MOSS_ANNOUNCE_TOOL_NAME} is disabled`);
        }
    }
    catch (error) {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] registering ${MOSS_ANNOUNCE_TOOL_NAME} failed`, error);
    }
    // Everything the manager owns is released on plugin unload; Cordis awaits
    // async disposers. Gateway closes first (reverse order), then the manager.
    if (typeof ctx.effect === 'function') {
        try {
            ctx.effect(() => async () => {
                // H6/H10 order: mark cancelled → await the in-flight gateway start
                // (it observes `disposed`, closes any server it just bound and
                // returns) → dispose the gateway → dispose the manager (drain).
                disposed = true;
                manager.setHasRemoteClient(() => false);
                // Unregister the inbound announcement tool first; manager.dispose()
                // below then releases the in-memory queue (the durable file stays).
                try {
                    const removeTool = unregisterAnnounceTool;
                    unregisterAnnounceTool = null;
                    if (removeTool)
                        await removeTool();
                }
                catch { /* ignore */ }
                // Read-only voice status: remove the SSE route FIRST (awaited), then
                // close every connection (the stream set's permanent closed gate
                // refuses any late open even when route removal threw), and withdraw
                // the in-process facade before the manager goes away.
                try {
                    const removeRoute = removeVoiceEventsRoute;
                    removeVoiceEventsRoute = null;
                    if (removeRoute)
                        await removeRoute();
                }
                catch { /* ignore */ }
                try {
                    voiceStreams.closeAll();
                }
                catch { /* ignore */ }
                try {
                    const removeService = removeVoiceService;
                    removeVoiceService = null;
                    if (removeService)
                        await removeService();
                }
                catch { /* ignore */ }
                try {
                    await startPromise;
                }
                catch { /* ignore */ }
                try {
                    await gateway?.dispose();
                }
                catch { /* ignore */ }
                gateway = null;
                // Forget runtime facts, any unread auto-token plaintext and pending
                // loopback audio tickets when the plugin unloads.
                clearGatewayRuntime();
                try {
                    defaultAudioTicketStore.clear();
                }
                catch { /* ignore */ }
                await manager.dispose();
            });
        }
        catch (error) {
            ctx.logger?.warn?.('[dsh-moss-concertante] registering dispose effect failed', error);
        }
    }
    // Owner-only RPC control plane: channel '/moss-concertante' (auth required by the Host).
    try {
        const rpc = ctx.connection?.rpc;
        if (rpc && typeof rpc.handle === 'function') {
            const remove = rpc.handle(RPC_CHANNEL, (endpoint, payload, signal, peer) => manager.handleRpc(endpoint, payload, signal, peer));
            if (typeof remove === 'function' && typeof ctx.effect === 'function') {
                try {
                    ctx.effect(() => remove);
                }
                catch {
                    /* the Host already registered the channel under this plugin's effect */
                }
            }
        }
        else {
            ctx.logger?.warn?.('[dsh-moss-concertante] ctx.connection.rpc is unavailable; the control plane was not registered');
        }
    }
    catch (error) {
        ctx.logger?.warn?.('[dsh-moss-concertante] registering the RPC control plane failed', error);
    }
    // Owner-only read-only voice activity SSE: GET /api/moss-concertante/events.
    // DSH 0.4.0-alpha.1 adds `ctx.connection.fetch.register`; older versions
    // simply degrade (no route, one debug log) without affecting the plugin.
    try {
        const fetchService = ctx.connection?.fetch;
        if (typeof fetchService?.register === 'function') {
            const remove = fetchService.register({
                path: VOICE_EVENTS_PATH,
                methods: ['GET'],
                requestBody: 'buffered',
                fetch: (request) => voiceStreams.open(manager, request),
            });
            if (typeof remove === 'function')
                removeVoiceEventsRoute = remove;
        }
        else {
            ctx.logger?.debug?.(`[${PLUGIN_NAME}] ctx.connection.fetch.register is unavailable; the owner-only voice activity SSE route ${VOICE_EVENTS_PATH} was not registered`);
        }
    }
    catch (error) {
        ctx.logger?.warn?.('[dsh-moss-concertante] registering the voice activity SSE route failed', error);
    }
    void hintMissingMossKey(ctx);
    return manager;
}
//# sourceMappingURL=index.js.map