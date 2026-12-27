/**
 * Typed wrapper over the owner-only `/moss-concertante` control plane.
 *
 * `ctx.connection.rpc.call` throws on transport failures and returns the
 * `{ok, value} | {ok, error}` envelope otherwise; both are normalized into
 * `ApiResult` so callers never branch on exceptions. Endpoint names and
 * payload shapes follow `src/rpc.ts` exactly.
 *
 * Every method accepts an optional `AbortSignal` (P3-5) which is forwarded to
 * `rpc.call` as its fourth argument so the Host can cancel in-flight work and
 * the caller can drop the result on dispose/stop.
 */
import type {
  AnswerPayload,
  AnswerResult,
  ApiResult,
  AudioTicketGrant,
  CallSnapshot,
  CreatedToken,
  CredentialEntry,
  GatewayCandidates,
  PendingInteraction,
  PluginSettingsPatch,
  RpcCaller,
  SessionsView,
  SettingsUpdateResult,
  SettingsView,
  StopCallResult,
  TargetInfo,
  TaskView,
  TokenRecord,
  VoiceState,
  VoicesPage,
  VoiceVerifyResult,
} from './types';
import type { PairingQrResult } from './pairing';

export type { PairingPayload, PairingQrResult } from './pairing';

export const RPC_CHANNEL = '/moss-concertante';
/** Hard cap for the read-only `directTools.catalog` request. */
export const DIRECT_TOOLS_CATALOG_TIMEOUT_MS = 10_000;

export interface CreateApiOptions {
  /** Test seam; defaults to `DIRECT_TOOLS_CATALOG_TIMEOUT_MS`. */
  directToolsCatalogTimeoutMs?: number;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/**
 * Result of `voices.preview`: one short TTS sample synthesized with the MOSS
 * key Host-side. Only base64 audio + metadata ever reaches the browser; the
 * audio is decoded and played in memory and never written to disk.
 */
export interface VoicePreviewResult {
  /** Base64-encoded mp3 (decoded with `decodeBase64Audio` in pure.ts). */
  audioBase64: string;
  mimeType: string;
  sampleRate: number;
  /** TTS model that actually produced this audio (flash-preview or its fallback). */
  model?: string;
  /** True when the Host served a cached preview (no new upstream TTS call / charge). */
  cached?: boolean;
}

/**
 * Result of `mossLlm.preflight`: pure metadata from the read-only text-model
 * connectivity check (GET /models + one minimal JSON chat). The Host never
 * returns the API key, the probe prompts or the model output.
 */
export interface MossLlmPreflightResult {
  ok: boolean;
  baseUrl: string;
  model: string;
  modelVisible: boolean;
  chatOk: boolean;
  latencyMs: { models: number; chat: number };
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
  finishReason: string | null;
  errorCode: string | null;
}

/** Value of `mossLlm.status`: the last preflight, or `not-run` before the first one. */
export type MossLlmStatus = MossLlmPreflightResult | { ok: false; errorCode: string };

export interface VoiceApi {
  state(signal?: AbortSignal): Promise<ApiResult<VoiceState>>;
  startCall(sessionId?: string, signal?: AbortSignal): Promise<ApiResult<CallSnapshot>>;
  stopCall(signal?: AbortSignal): Promise<ApiResult<StopCallResult>>;
  setMuted(muted: boolean, signal?: AbortSignal): Promise<ApiResult<{ muted: boolean }>>;
  interrupt(signal?: AbortSignal): Promise<ApiResult<{ interrupted: true; cleared: number; stopped: boolean }>>;
  listSessions(signal?: AbortSignal): Promise<ApiResult<SessionsView>>;
  selectSession(sessionId: string | null, signal?: AbortSignal): Promise<ApiResult<{ target: TargetInfo | null }>>;
  listTasks(taskId?: string, signal?: AbortSignal): Promise<ApiResult<{ tasks: TaskView[] }>>;
  getSettings(signal?: AbortSignal): Promise<ApiResult<SettingsView>>;
  setSettings(
    settings: PluginSettingsPatch,
    summarizerCloudConsent?: boolean,
    signal?: AbortSignal,
  ): Promise<ApiResult<SettingsUpdateResult>>;
  listCredentials(signal?: AbortSignal): Promise<ApiResult<{ credentials: CredentialEntry[] }>>;
  setCredential(
    ref: string,
    value: string,
    allowBackendModelRead?: boolean,
    signal?: AbortSignal,
  ): Promise<ApiResult<{ ref: string; configured: boolean; allowBackendModelRead: boolean }>>;
  deleteCredential(ref: string, signal?: AbortSignal): Promise<ApiResult<{ ref: string; deleted: boolean; configured: boolean }>>;
  toggleBackendRead(ref: string, allow: boolean, signal?: AbortSignal): Promise<ApiResult<{ ref: string; allowBackendModelRead: boolean }>>;
  /** Dismiss a "please enter credential <ref>" reminder without saving a value. */
  dismissCredentialRequest(ref: string, signal?: AbortSignal): Promise<ApiResult<{ ref: string; dismissed: boolean }>>;
  /** Revoked tokens are hidden by default; `includeRevoked: true` returns them for audit. */
  listTokens(options?: { includeRevoked?: boolean }, signal?: AbortSignal): Promise<ApiResult<{ tokens: TokenRecord[] }>>;
  createToken(label?: string, signal?: AbortSignal): Promise<ApiResult<CreatedToken>>;
  revokeToken(id: string, signal?: AbortSignal): Promise<ApiResult<{ id: string; revoked: boolean }>>;
  /**
   * Mint a fresh pairing token and return the v1 pairing payload the settings
   * page renders as a QR code. The plaintext is only returned here once.
   */
  pairingQrcode(payload?: { label?: string }, signal?: AbortSignal): Promise<ApiResult<PairingQrResult>>;
  pendingInteractions(signal?: AbortSignal): Promise<ApiResult<{ pending: PendingInteraction[] }>>;
  answerInteraction(payload: AnswerPayload, signal?: AbortSignal): Promise<ApiResult<AnswerResult>>;
  listVoices(params?: { limit?: number; offset?: number; after?: string }, signal?: AbortSignal): Promise<ApiResult<VoicesPage>>;
  verifyVoice(voiceId: string, signal?: AbortSignal): Promise<ApiResult<VoiceVerifyResult>>;
  /**
   * Owner-only one-shot TTS preview of an existing voice. Independent of the
   * live call; `text` defaults to a short Chinese sentence on the Host.
   */
  previewVoice(voiceId: string, text?: string, signal?: AbortSignal): Promise<ApiResult<VoicePreviewResult>>;
  /**
   * Owner-only read-only text-model connectivity check (GET /models + one
   * minimal JSON chat). Returns pure metadata only; independent of the call.
   */
  mossLlmPreflight(signal?: AbortSignal): Promise<ApiResult<MossLlmPreflightResult>>;
  /** Last completed preflight result kept in Host memory (`not-run` before the first). */
  mossLlmStatus(signal?: AbortSignal): Promise<ApiResult<MossLlmStatus>>;
  /** Owner-only, short-lived single-use ticket for the loopback audio WS. */
  audioTicket(signal?: AbortSignal): Promise<ApiResult<AudioTicketGrant>>;
  /** Tailscale address candidates + gateway runtime facts + pending auto token. */
  gatewayCandidates(signal?: AbortSignal): Promise<ApiResult<GatewayCandidates>>;
  /**
   * Read-only catalog of local tools that can be exposed directly to MOSS.
   * `unknown` on purpose: callers validate the payload defensively and treat
   * an absent endpoint or an unknown shape as "not supported".
   */
  directToolsCatalog(signal?: AbortSignal): Promise<ApiResult<unknown>>;
}

export function createApi(rpc: RpcCaller, options: CreateApiOptions = {}): VoiceApi {
  const call = async <T>(endpoint: string, payload?: unknown, signal?: AbortSignal): Promise<ApiResult<T>> => {
    try {
      const result = signal === undefined
        ? await rpc.call(RPC_CHANNEL, endpoint, payload ?? {})
        : await rpc.call(RPC_CHANNEL, endpoint, payload ?? {}, signal);
      if (result.ok) return { ok: true, value: result.value as T };
      return { ok: false, code: result.error.code, message: result.error.message };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, code: 'cancelled', message: describeError(error) };
      return { ok: false, code: 'transport', message: describeError(error) };
    }
  };
  const catalogTimeoutMs = typeof options.directToolsCatalogTimeoutMs === 'number'
    && Number.isFinite(options.directToolsCatalogTimeoutMs)
    && options.directToolsCatalogTimeoutMs > 0
    ? options.directToolsCatalogTimeoutMs
    : DIRECT_TOOLS_CATALOG_TIMEOUT_MS;

  return {
    state: (signal) => call<VoiceState>('state', undefined, signal),
    startCall: (sessionId, signal) => call<CallSnapshot>('call.start', sessionId === undefined ? {} : { sessionId }, signal),
    stopCall: (signal) => call<StopCallResult>('call.stop', undefined, signal),
    setMuted: (muted, signal) => call<{ muted: boolean }>('call.mute', { muted }, signal),
    interrupt: (signal) => call<{ interrupted: true; cleared: number; stopped: boolean }>('call.interrupt', undefined, signal),
    listSessions: (signal) => call<SessionsView>('sessions.list', undefined, signal),
    selectSession: (sessionId, signal) => call<{ target: TargetInfo | null }>('sessions.select', { sessionId }, signal),
    listTasks: (taskId, signal) => call<{ tasks: TaskView[] }>('tasks.list', taskId === undefined ? {} : { taskId }, signal),
    getSettings: (signal) => call<SettingsView>('settings.get', undefined, signal),
    setSettings: (settings, consent, signal) =>
      call<SettingsUpdateResult>('settings.set', {
        settings,
        ...(consent === undefined ? {} : { summarizerCloudConsent: consent }),
      }, signal),
    listCredentials: (signal) => call<{ credentials: CredentialEntry[] }>('credentials.list', undefined, signal),
    setCredential: (ref, value, allowBackendModelRead, signal) =>
      call<{ ref: string; configured: boolean; allowBackendModelRead: boolean }>('credentials.set', {
        ref,
        value,
        ...(allowBackendModelRead === undefined ? {} : { allowBackendModelRead }),
      }, signal),
    deleteCredential: (ref, signal) =>
      call<{ ref: string; deleted: boolean; configured: boolean }>('credentials.delete', { ref }, signal),
    toggleBackendRead: (ref, allow, signal) =>
      call<{ ref: string; allowBackendModelRead: boolean }>('credentials.toggleBackendRead', { ref, allow }, signal),
    dismissCredentialRequest: (ref, signal) => call<{ ref: string; dismissed: boolean }>('credentials.dismissRequest', { ref }, signal),
    listTokens: (options, signal) =>
      call<{ tokens: TokenRecord[] }>('tokens.list', options?.includeRevoked === true ? { includeRevoked: true } : {}, signal),
    createToken: (label, signal) => call<CreatedToken>('tokens.create', label === undefined ? {} : { label }, signal),
    revokeToken: (id, signal) => call<{ id: string; revoked: boolean }>('tokens.revoke', { id }, signal),
    pairingQrcode: (payload, signal) =>
      call<PairingQrResult>('pairing.qrcode', payload?.label === undefined ? {} : { label: payload.label }, signal),
    pendingInteractions: (signal) => call<{ pending: PendingInteraction[] }>('interaction.pending', undefined, signal),
    answerInteraction: (payload, signal) => call<AnswerResult>('interaction.answer', payload, signal),
    listVoices: (params, signal) => call<VoicesPage>('voices.list', params ?? {}, signal),
    verifyVoice: (voiceId, signal) => call<VoiceVerifyResult>('voices.verify', { voiceId }, signal),
    previewVoice: (voiceId, text, signal) =>
      call<VoicePreviewResult>('voices.preview', text === undefined ? { voiceId } : { voiceId, text }, signal),
    mossLlmPreflight: (signal) => call<MossLlmPreflightResult>('mossLlm.preflight', undefined, signal),
    mossLlmStatus: (signal) => call<MossLlmStatus>('mossLlm.status', undefined, signal),
    audioTicket: (signal) => call<AudioTicketGrant>('audio.ticket', undefined, signal),
    gatewayCandidates: (signal) => call<GatewayCandidates>('gateway.candidates', undefined, signal),
    // Low-5: a catalog request that hangs must not leave the card in
    // "loading" forever. Abort the RPC after 10 s and resolve as a timeout
    // error (shown with a retry button), never as "unsupported".
    directToolsCatalog: async (signal?: AbortSignal): Promise<ApiResult<unknown>> => {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const abort = (): void => {
        try {
          controller?.abort();
        } catch {
          /* already aborted */
        }
      };
      const onCallerAbort = (): void => abort();
      if (signal !== undefined) {
        if (signal.aborted) abort();
        else signal.addEventListener('abort', onCallerAbort, { once: true });
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<ApiResult<unknown>>((resolve) => {
        timer = setTimeout(() => {
          abort();
          resolve({ ok: false, code: 'timeout', message: `directTools.catalog timed out after ${catalogTimeoutMs} ms` });
        }, catalogTimeoutMs);
      });
      const request = call<unknown>('directTools.catalog', undefined, controller?.signal ?? signal);
      try {
        return await Promise.race([request, timeout]);
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (signal !== undefined) signal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}
