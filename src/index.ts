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
import type { GlobalVoiceManagerOptions } from './manager.js';
import {
  RemoteGateway,
  clearGatewayRuntime,
  defaultAudioTicketStore,
  ensureFirstRunToken,
  setGatewayRuntime,
  setPendingAutoToken,
} from './gateway/index.js';

export { GlobalVoiceManager, MOSS_KEY_REF, MOSS_DEFAULT_URL, MOSS_DEFAULT_MODEL, MOSS_VOICES_URL, buildInstructions } from './manager.js';
export type { CallSnapshot, GlobalVoiceManagerOptions, ManagerStateFile, StopCallResult, VoiceAudioChunk } from './manager.js';
export { ControlPlane, fetchMossVoices } from './rpc.js';
export { InteractionBridge } from './interaction.js';
export { Summarizer } from './summarizer.js';
export { TimelineReceipts } from './timeline.js';
export { RemoteGateway } from './gateway/index.js';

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
export const Config: any = {
  '~standard': {
    version: 1,
    vendor: PLUGIN_NAME,
    validate(value: unknown): { value: Record<string, unknown> } | { issues: Array<{ message: string; path?: readonly unknown[] }> } {
      if (value === undefined || value === null) return { value: {} };
      if (typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'dsh-moss-concertante 配置必须是一个对象', path: [] }] };
      }
      return { value: { ...(value as Record<string, unknown>) } };
    },
  },
};

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Channel served for the overlay/settings Client (`ctx.connection.rpc.call('/moss-concertante', endpoint, payload)`). */
export const RPC_CHANNEL = '/moss-concertante';

/**
 * Hint only: when no MOSS key is configured, point the owner to the settings
 * page. If a repository `.env` exists we say it is not read automatically —
 * the value is never loaded into the running plugin from `.env`.
 */
async function hintMissingMossKey(ctx: any): Promise<void> {
  try {
    const credentials = ctx?.credentials;
    if (!credentials) return;
    let configured = false;
    if (typeof credentials.describe === 'function') {
      const described = await credentials.describe(MOSS_KEY_REF);
      configured = described?.configured === true;
    } else if (typeof credentials.resolve === 'function') {
      const resolved = await credentials.resolve(MOSS_KEY_REF);
      const value = typeof resolved === 'string' ? resolved : resolved?.value;
      configured = typeof value === 'string' && value.length > 0;
    }
    if (configured) return;
    let hasDotEnv = false;
    try {
      hasDotEnv = existsSync(path.join(process.cwd(), '.env'));
    } catch {
      hasDotEnv = false;
    }
    const message = hasDotEnv
      ? `[${PLUGIN_NAME}] 未在 DSH 凭据中发现 ${MOSS_KEY_REF}。检测到当前目录存在 .env，但插件不会自动读取它；请到 dsh-moss-concertante 设置页的凭据中录入 ${MOSS_KEY_REF}。`
      : `[${PLUGIN_NAME}] 未在 DSH 凭据中发现 ${MOSS_KEY_REF}。请到 dsh-moss-concertante 设置页的凭据中录入 ${MOSS_KEY_REF} 后再开始通话。`;
    const logger = ctx?.logger;
    if (logger && typeof logger.warn === 'function') logger.warn(message);
    else console.warn(message);
  } catch {
    /* the hint must never break plugin loading */
  }
}

/**
 * Cordis plugin entry. Creates the host-wide singleton manager, registers the
 * RPC control plane and ties disposal to the plugin fiber via `ctx.effect`.
 */
export function apply(ctx: any, config?: unknown): GlobalVoiceManager {
  if (!isRecord(ctx)) throw new TypeError('dsh-moss-concertante apply(ctx, config): ctx is required');
  const cfg = isRecord(config) ? config : {};
  const options: GlobalVoiceManagerOptions = { ctx, config: cfg };
  if (typeof cfg.mossUrl === 'string' && cfg.mossUrl.trim().length > 0) options.mossUrl = cfg.mossUrl.trim();
  if (typeof cfg.mossModel === 'string' && cfg.mossModel.trim().length > 0) options.mossModel = cfg.mossModel.trim();
  else if (typeof cfg.model === 'string' && cfg.model.trim().length > 0) options.mossModel = cfg.model.trim();
  if (typeof cfg.voicesUrl === 'string' && cfg.voicesUrl.trim().length > 0) options.voicesUrl = cfg.voicesUrl.trim();
  if (typeof cfg.dataDir === 'string' && cfg.dataDir.trim().length > 0) options.dataDir = cfg.dataDir.trim();
  // Test/advanced seam: inject the module loader used to resolve
  // @deepseek-ai/dsh-tools/pipeline (defaults to createRequire(import.meta.url)).
  if (typeof cfg.toolRegistryRequire === 'function') options.toolRegistryRequire = cfg.toolRegistryRequire as (id: string) => any;
  if (isRecord(cfg.mossTiming)) options.mossTiming = cfg.mossTiming as GlobalVoiceManagerOptions['mossTiming'];
  if (ctx.logger && typeof ctx.logger === 'object') options.logger = ctx.logger;
  // Wire the connection-level logger (state/reconnect/backpressure/send warns)
  // to the Host logger; without this MossConnection.log() is a silent no-op.
  if (ctx.logger && typeof ctx.logger === 'object') options.mossLogger = ctx.logger;
  if (cfg.debugTranscriptFrames === true) options.debugTranscriptFrames = true;
  if (isRecord(cfg.timeline)) options.timeline = cfg.timeline as NonNullable<GlobalVoiceManagerOptions['timeline']>;

  const manager = new GlobalVoiceManager(options);

  // Plugin-owned remote gateway (loopback always; Tailscale bind is opt-in via
  // settings). Token auth is independent of DSH identity. Started async so a
  // bind failure degrades to desktop-only instead of breaking plugin load.
  let gateway: RemoteGateway | null = null;
  let disposed = false;
  const startGateway = async (): Promise<void> => {
    let candidate: RemoteGateway | null = null;
    try {
      const settings = await manager.store.loadSettings();
      if (disposed) return;
      // A6: first gateway start with no token record at all -> mint the
      // label-`auto` token. Its plaintext is held in memory only until the
      // first `gateway.candidates` RPC hands it to the settings UI once.
      try {
        const created = await ensureFirstRunToken(manager.store);
        if (created !== null && !disposed) {
          setPendingAutoToken(created);
          ctx.logger?.info?.(`[${PLUGIN_NAME}] generated the first-run remote access token (label auto); open the settings page to copy it`);
        }
      } catch (error) {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] automatic first-run token generation failed`, error);
      }
      if (disposed) return;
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
        } catch {
          /* ignore */
        }
        if (gateway === candidate) gateway = null;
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
    } catch (error) {
      if (disposed) {
        // Shutdown while the gateway was still starting: not an error worth warning about.
        ctx.logger?.debug?.(`[${PLUGIN_NAME}] remote gateway start aborted by dispose`);
      } else {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] remote gateway failed to start; desktop entry still works`, error);
      }
      try { await candidate?.dispose(); } catch { /* ignore */ }
      if (gateway === candidate) gateway = null;
      // Record the stopped runtime but keep any unread auto-token plaintext so
      // the owner can still copy the token that was already created on disk.
      setGatewayRuntime({ running: false, port: null, addresses: [], tailscaleEnabled: false, tailscaleAddress: null });
      if (!disposed) manager.setHasRemoteClient(() => false);
    }
  };
  // Saved so disposal can await the in-flight start before tearing down.
  const startPromise: Promise<void> = startGateway().catch(() => undefined);

  // Expose the singleton for the (later) gateway module without polluting
  // the Cordis service namespace. Non-enumerable and best effort.
  try {
    Object.defineProperty(ctx, 'mossConcertante', { value: manager, configurable: true, enumerable: false, writable: true });
  } catch {
    /* ignore */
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
        try { await startPromise; } catch { /* ignore */ }
        try { await gateway?.dispose(); } catch { /* ignore */ }
        gateway = null;
        // Forget runtime facts, any unread auto-token plaintext and pending
        // loopback audio tickets when the plugin unloads.
        clearGatewayRuntime();
        try { defaultAudioTicketStore.clear(); } catch { /* ignore */ }
        await manager.dispose();
      });
    } catch (error) {
      ctx.logger?.warn?.('[dsh-moss-concertante] registering dispose effect failed', error);
    }
  }

  // Owner-only RPC control plane: channel '/moss-concertante' (auth required by the Host).
  try {
    const rpc = ctx.connection?.rpc;
    if (rpc && typeof rpc.handle === 'function') {
      const remove = rpc.handle(RPC_CHANNEL, (endpoint: string, payload: unknown, signal: AbortSignal, peer: any) =>
        manager.handleRpc(endpoint, payload, signal, peer));
      if (typeof remove === 'function' && typeof ctx.effect === 'function') {
        try {
          ctx.effect(() => remove);
        } catch {
          /* the Host already registered the channel under this plugin's effect */
        }
      }
    } else {
      ctx.logger?.warn?.('[dsh-moss-concertante] ctx.connection.rpc is unavailable; the control plane was not registered');
    }
  } catch (error) {
    ctx.logger?.warn?.('[dsh-moss-concertante] registering the RPC control plane failed', error);
  }

  void hintMissingMossKey(ctx);
  return manager;
}
