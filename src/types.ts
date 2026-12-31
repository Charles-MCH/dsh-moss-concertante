/**
 * Shared contracts for dsh-moss-concertante.
 * All modules import from here; no module-level mutable state anywhere.
 */
import {
  DEFAULT_DIRECT_TOOL_SETTINGS,
  type DirectToolSettings,
} from './direct-tools/types.js';

export type SessionId = string;
export type TaskId = string;
export type DelegationId = string;
export type EventId = string;

/** Call lifecycle as shown in the overlay panel. */
export type CallState =
  | 'idle'
  | 'connecting'
  | 'attached'
  | 'paused' // server-side standby (wake_policy speech)
  | 'reconnecting'
  | 'offline'
  | 'error';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_user'
  | 'waiting_credential'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'ambiguous';

export interface TaskRecord {
  readonly taskId: TaskId;
  readonly delegationId: DelegationId;
  readonly targetSessionId: SessionId;
  readonly targetTitle: string;
  readonly objective: string;
  status: TaskStatus;
  readonly createdAt: number;
  updatedAt: number;
  /** Final result text or uncertainty reason; never another turn's text. */
  result?: string;
  uncertainty?: string;
  /**
   * Soft warning stored on a `completed` task whose turn also saw foreign
   * input. The raw final text stays in `result`; the final commentary content
   * delivered to MOSS is `attributionWarning + "\n\n" + result`.
   */
  attributionWarning?: string;
  /** Diagnostic labels of the foreign sources seen in the turn (never message bodies). */
  attributionSources?: string[];
  /** rpcId of the prompt we submitted into the target session. */
  rpcId?: string;
  /** turn number attributed to this task in the target session. */
  turn?: number;
  progress: ProgressEntry[];
}

export interface ProgressEntry {
  readonly at: number;
  readonly text: string;
  readonly source: 'backend-tool' | 'timeline' | 'host';
}

/** Outbox frame kinds map to MOSS append actions. */
export type OutboxKind = 'thinking' | 'commentary' | 'final';

export interface OutboxFrame {
  readonly id: string;
  readonly eventId: EventId;
  readonly delegationId: DelegationId;
  readonly kind: OutboxKind;
  readonly content: string;
  readonly status: 'in_progress' | 'completed' | 'failed';
  readonly createdAt: number;
  tries: number;
  ackedAt?: number;
}

export interface VoiceProfile {
  personaName: string;
  aliases: string[];
  personaPrompt: string;
  replyRules: string;
  scenarioPreset: 'normal' | 'eager' | 'cautious';
  scenarioDescription: string;
  replyLanguage: string; // 'zh' default
  voiceId: string; // '' = official default; verified via change_voice
  /** `media.output.configure.speed`; null = follow the server default (field not sent). Range 0.5..1.5 (probe P15). */
  speechRate: number | null;
  /** `media.output.configure.volume_db`; null = follow the server default (field not sent). Range -20..16 dB (probe P15). */
  volumeDb: number | null;
  idleTimeoutS: number; // default 30
  wakePolicy: 'speech' | 'none'; // default 'speech'
  outputSampleRate: 16000 | 24000 | 48000; // default 24000
  /** `media.output.configure.delivery_lead_ms`; null = follow the server default (field not sent). Range 300..10000 ms (probe P15). */
  deliveryLeadMs: number | null;
  memoryScope: 'user';
  stableUserId: string;
}

export interface PluginSettings {
  allowedSessionIds: SessionId[];
  profile: VoiceProfile;
  gateway: {
    port: number; // default 17862
    tailscaleEnabled: boolean; // default false
    tailscaleAddress: string; // explicit 100.x / IPv6
    sourceAllowlist: string[]; // optional hardening
  };
  summarizer: { provider: string; model: string } | null; // null = follow agentDefaultModel
  timelineReceipts: boolean; // auto receipts when Timeline projection available
  credentials: Record<string, { allowBackendModelRead: boolean }>;
  /** MOSS direct tools: master switch, allowlist and execution limits (default off). */
  directTools: DirectToolSettings;
  /**
   * Permission mode applied to the ONE session created by
   * `concertante_voice_session_create`; default `'auto'` (Auto review with
   * workspace-write fallback). `'workspace-write'` never tries Auto and
   * `'default'` never touches the permission port.
   */
  sessionCreatePermission: SessionCreatePermissionMode;
  /**
   * Agent preset requested for the ONE session created by
   * `concertante_voice_session_create`: `'standard'` explicitly requests the
   * native/traditional preset (`agentPreset: 'standard'`, where tools such as
   * background progress reporting can be called directly); `'default'` passes
   * no preset so DSH's configured default session mode applies (which may be
   * PTC). Default `'standard'`.
   */
  sessionCreatePreset: SessionCreatePreset;
  /**
   * LLM review settings shared by the two review features (dispatch watchdog
   * review and pre-voice dedup/summary filtering). This only stores the
   * owner's choice; the features are wired in later.
   */
  llmReview: LlmReviewSettings;
}

/** Review model backend for `settings.llmReview.model`. */
export type LlmReviewModel = 'moss' | 'dsh-auxiliary';
/** Per-feature switch for `settings.llmReview.watchdog` / `.prevoice`. */
export type LlmReviewMode = 'off' | 'shadow' | 'on';
/** See {@link PluginSettings.llmReview}. */
export interface LlmReviewSettings {
  model: LlmReviewModel;
  watchdog: LlmReviewMode;
  prevoice: LlmReviewMode;
}

/** See {@link PluginSettings.sessionCreatePermission}. */
export type SessionCreatePermissionMode = 'auto' | 'workspace-write' | 'default';
/** See {@link PluginSettings.sessionCreatePreset}. */
export type SessionCreatePreset = 'standard' | 'default';

/** Client<->Host control plane over ctx.connection.rpc channel '/moss-concertante'. */
export type ControlEndpoint =
  | 'state'
  | 'call.start'
  | 'call.stop'
  | 'call.mute'
  | 'call.interrupt'
  | 'sessions.list'
  | 'sessions.select'
  | 'tasks.list'
  | 'settings.get'
  | 'settings.set'
  | 'directTools.catalog'
  | 'credentials.list'
  | 'credentials.set'
  | 'credentials.delete'
  | 'credentials.toggleBackendRead'
  | 'credentials.dismissRequest'
  | 'audio.ticket'
  | 'gateway.candidates'
  | 'tokens.list'
  | 'tokens.create'
  | 'tokens.revoke'
  | 'pairing.qrcode'
  | 'interaction.pending'
  | 'interaction.answer'
  | 'voices.list'
  | 'voices.verify'
  | 'voices.preview';

export interface InteractionRequest {
  readonly requestId: string;
  readonly kind: 'question' | 'approval';
  readonly sessionId: SessionId;
  readonly toolName?: string;
  readonly payload: unknown; // original questions / approval object, never MOSS paraphrase
  readonly createdAt: number;
}

/** Recursively freeze a value so exported defaults can never be mutated by a consumer. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

export const DEFAULT_PROFILE: VoiceProfile = deepFreeze({
  personaName: '小莫',
  aliases: [],
  personaPrompt: '',
  replyRules: '',
  scenarioPreset: 'normal',
  scenarioDescription: '',
  replyLanguage: 'zh',
  voiceId: '',
  speechRate: null,
  volumeDb: null,
  idleTimeoutS: 30,
  wakePolicy: 'speech',
  outputSampleRate: 24000,
  deliveryLeadMs: null,
  memoryScope: 'user',
  stableUserId: '',
});

export const DEFAULT_SETTINGS: PluginSettings = deepFreeze({
  allowedSessionIds: [],
  profile: DEFAULT_PROFILE,
  gateway: { port: 17862, tailscaleEnabled: false, tailscaleAddress: '', sourceAllowlist: [] },
  summarizer: null,
  timelineReceipts: true,
  credentials: {},
  directTools: DEFAULT_DIRECT_TOOL_SETTINGS,
  sessionCreatePermission: 'auto',
  sessionCreatePreset: 'standard',
  llmReview: { model: 'moss', watchdog: 'off', prevoice: 'off' },
});

/** MOSS protocol constants. */
export const MOSS_LIMITS = {
  instructionsMaxChars: 16000,
  toolsMax: 128,
  appendMaxChars: 2000, // progress and final, Unicode chars
  inputSampleRate: 16000,
  inputFrameBytes: 640, // 20ms mono s16le
} as const;
