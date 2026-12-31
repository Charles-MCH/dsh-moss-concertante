/**
 * Host <-> Client contracts used by the dsh-moss-concertante Web UI.
 *
 * Every shape here mirrors what `src/rpc.ts` / `src/manager.ts` actually
 * return on the owner-only `/moss-concertante` channel. The client never
 * invents fields: anything the Host does not send (for example a live
 * transcript) is absent by design.
 */

/* -------------------------------------------------------------------------- */
/* Host RPC envelope                                                           */
/* -------------------------------------------------------------------------- */

export interface RpcFailure {
  readonly ok: false;
  readonly error: { readonly code: string; readonly message: string; readonly details: Record<string, unknown> };
}

export interface RpcSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export type RpcResult<T> = RpcSuccess<T> | RpcFailure;

/** Browser caller for logical RPC channels (`ctx.connection.rpc`). */
export interface RpcCaller {
  call(channel: string, endpoint: string, payload?: unknown, signal?: AbortSignal): Promise<RpcResult<unknown>>;
}

/** Normalized result of one control-plane call (transport failures included). */
export type ApiResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

/* -------------------------------------------------------------------------- */
/* Call state / tasks                                                          */
/* -------------------------------------------------------------------------- */

export type CallState =
  | 'idle'
  | 'connecting'
  | 'attached'
  | 'paused'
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

export interface CallSnapshot {
  callId: string | null;
  state: CallState;
  sessionId: string | null;
  targetSessionId: string | null;
  muted: boolean;
  startedAt: number | null;
  lastError: { code?: string; message: string } | null;
}

export interface StopCallResult {
  stopped: boolean;
  callId: string | null;
  state: 'idle';
  graceful: boolean;
  sessionClosed: boolean;
  forced: boolean;
  usage?: Record<string, unknown>;
}

export interface ProgressView {
  at: number;
  text: string;
  source: string;
}

export interface TaskView {
  taskId: string;
  delegationId: string;
  target: { sessionId: string; title: string };
  objective: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  progress: readonly ProgressView[];
  progressTotal: number;
  result?: string;
  uncertainty?: string;
  rpcId?: string;
  turn?: number;
}

/* -------------------------------------------------------------------------- */
/* Pending interactions (original payloads, never a MOSS paraphrase)           */
/* -------------------------------------------------------------------------- */

export interface AskOption {
  label: string;
  description?: string;
}

export interface AskQuestion {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: readonly AskOption[];
  multiSelect?: boolean;
}

export interface PendingInteraction {
  requestId: string;
  kind: 'question' | 'approval';
  sessionId: string;
  toolName?: string;
  payload: unknown;
  questions: readonly AskQuestion[];
  forwardedToMoss: boolean;
  createdAt: number;
  /**
   * Optional normalized intent decision requested by the Host (intent/plan
   * approvals surfaced as `kind:'approval'`). When present the Host expects a
   * fixed approval outcome (optionally `remember: true`) rather than free-form
   * question answers.
   */
  intent?: InteractionIntent;
}

export interface InteractionIntent {
  kind: 'approval' | 'plan-review';
  approve?: unknown;
  reject?: unknown;
  remember?: { approve?: unknown; reject?: unknown } | null;
  subject?: unknown;
  display?: unknown;
  valid?: boolean;
}

export interface QuestionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export type ApprovalOutcome = 'allowed-once' | 'rejected';

export type AnswerPayload =
  | { requestId: string; kind: 'question'; answers: QuestionAnswer[] }
  | {
      requestId: string;
      kind: 'approval';
      outcome?: ApprovalOutcome;
      /** Intent approvals: remember this decision on the Host. */
      remember?: boolean;
      /** Alternative fixed decision accepted by the Host intent bridge. */
      decision?: 'approve' | 'reject' | 'remember-approve' | 'remember-reject';
    };

export interface AnswerResult {
  accepted: boolean;
  reason?: string;
}

/** Who asked for a credential (audit only; never contains a value). */
export interface CredentialCaller {
  agentId?: string;
  sessionId?: string;
  callId?: string;
  rootCallId?: string;
}

/**
 * "Please enter credential <ref>" reminder raised by the backend model through
 * `voice_request_credential` (scrubbed by the Host). Carries no credential
 * value; the owner enters it locally.
 */
export interface CredentialRequestNotice {
  requestId: string;
  ref: string;
  reason: string;
  createdAt: number;
  lastRequestedAt: number;
  notifyCount: number;
  caller: CredentialCaller;
}

/* -------------------------------------------------------------------------- */
/* Settings                                                                    */
/* -------------------------------------------------------------------------- */

export type ScenarioPreset = 'normal' | 'eager' | 'cautious';
export type WakePolicy = 'speech' | 'none';
export type OutputSampleRate = 16000 | 24000 | 48000;

export interface VoiceProfile {
  personaName: string;
  aliases: string[];
  personaPrompt: string;
  replyRules: string;
  scenarioPreset: ScenarioPreset;
  scenarioDescription: string;
  replyLanguage: string;
  voiceId: string;
  /**
   * Live-call speech rate (MOSS `speed`). `null` = follow the service default
   * (the Host does not send the field); only affects live calls, never the
   * voice preview.
   */
  speechRate: number | null;
  /** Live-call volume in dB (MOSS `volume_db`); `null` = follow the service default. */
  volumeDb: number | null;
  idleTimeoutS: number;
  wakePolicy: WakePolicy;
  outputSampleRate: OutputSampleRate;
  /** Server-side audio lead in ms (MOSS `delivery_lead_ms`); `null` = follow the service default. */
  deliveryLeadMs: number | null;
  memoryScope: 'user';
  stableUserId: string;
}

export interface GatewaySettings {
  port: number;
  tailscaleEnabled: boolean;
  tailscaleAddress: string;
  sourceAllowlist: string[];
}

export interface SummarizerSettings {
  provider: string;
  model: string;
}

/**
 * Voice direct-tools settings (`settings.directTools`). Older Hosts omit this
 * block entirely; the settings card treats its absence as "not supported".
 */
export interface DirectToolsSettings {
  /** Master switch; default false (nothing is exposed to MOSS). */
  enabled: boolean;
  /** Real tool names enabled for direct calls (never the MOSS alias). */
  tools: string[];
  /**
   * Real tool names the owner has already reviewed (default []). Feeds the
   * `newTool` review hint only; it never gates what may be sent to MOSS.
   */
  reviewed: string[];
  /** Hide the dedicated MOSS session in the sidebar (display only). */
  hideDedicatedAgent: boolean;
  /** Per-call hard timeout in ms (500..8000, default 2500). */
  timeoutMs: number;
  /** Maximum output length in Unicode code points (200..4000, default 800). */
  maxOutputCodePoints: number;
}

export interface PluginSettings {
  allowedSessionIds: string[];
  profile: VoiceProfile;
  gateway: GatewaySettings;
  summarizer: SummarizerSettings | null;
  timelineReceipts: boolean;
  credentials: Record<string, { allowBackendModelRead: boolean }>;
  /** Present when the Host supports voice direct tools. */
  directTools?: DirectToolsSettings;
  /**
   * Permission mode applied to the session created by the voice create tool.
   * Older Hosts omit it; the UI treats absence as the default `'auto'`.
   */
  sessionCreatePermission?: SessionCreatePermissionMode;
  /**
   * Agent preset requested for the session created by the voice create tool.
   * Older Hosts omit it; the UI treats absence as the default `'standard'`.
   */
  sessionCreatePreset?: SessionCreatePreset;
  /**
   * LLM review switches (`llmReview.model / watchdog / prevoice`). Older
   * Hosts omit it; the settings card treats absence as the defaults
   * (`model: 'moss'`, `watchdog: 'off'`, `prevoice: 'off'`).
   */
  llmReview?: LlmReviewSettings;
}

/** See {@link PluginSettings.sessionCreatePermission}. */
export type SessionCreatePermissionMode = 'auto' | 'workspace-write' | 'default';
/** See {@link PluginSettings.sessionCreatePreset}. */
export type SessionCreatePreset = 'standard' | 'default';

/** Review model backend for `llmReview.model`. */
export type LlmReviewModel = 'moss' | 'dsh-auxiliary';
/** Per-feature switch for `llmReview.watchdog` / `llmReview.prevoice`. */
export type LlmReviewMode = 'off' | 'shadow' | 'on';
/** See {@link PluginSettings.llmReview}. */
export interface LlmReviewSettings {
  model: LlmReviewModel;
  watchdog: LlmReviewMode;
  prevoice: LlmReviewMode;
}

/**
 * Patch accepted by `settings.set`: `directTools` is merged field-by-field on
 * the Host, so callers may send only the fields they change (e.g. `{ reviewed }`).
 */
export type PluginSettingsPatch = Partial<Omit<PluginSettings, 'directTools'>> & {
  directTools?: Partial<DirectToolsSettings>;
};

/** One inclusive numeric range reported by the Host in `profileLimits`. */
export interface ProfileRange {
  min: number;
  max: number;
  /** Optional UI step; derived from the range when the Host omits it. */
  step?: number;
  /** Optional service default; the range midpoint is used when the Host omits it. */
  default?: number;
}

export interface ProfileLimits {
  speechRate: ProfileRange;
  volumeDb: ProfileRange;
  idleTimeoutS: ProfileRange;
  deliveryLeadMs: ProfileRange;
  personaNameMaxChars: number;
  aliasMaxCount: number;
  aliasMaxChars: number;
  personaPromptMaxChars: number;
  replyRulesMaxChars: number;
  scenarioDescriptionMaxChars: number;
  replyLanguageMaxChars: number;
  voiceIdMaxChars: number;
  stableUserIdMaxChars: number;
}

export interface SettingsView {
  settings: PluginSettings;
  summarizerCloudConsent: boolean;
  currentTarget: string | null;
  callActive: boolean;
  defaults: PluginSettings;
  profileLimits: ProfileLimits;
  /**
   * Hosts may expose the direct-tools block at the top level of the view or
   * inside `settings`; the client accepts either location and always submits
   * the patch as `{ directTools: ... }` through `settings.set`.
   */
  directTools?: DirectToolsSettings;
}

export interface SettingsUpdateResult {
  settings: PluginSettings;
  summarizerCloudConsent: boolean;
  currentTarget: string | null;
  notice: string;
  requiresRestart: boolean;
  /**
   * Present only when this save switched Tailscale remote access from off to
   * on and there was no active gateway token: the Host auto-created one and
   * returns its plaintext here exactly once (never shown again).
   */
  autoToken?: CreatedToken | null;
}

/* -------------------------------------------------------------------------- */
/* `state` snapshot                                                            */
/* -------------------------------------------------------------------------- */

export interface TargetInfo {
  sessionId: string;
  title: string;
}

/** One finalized transcript line pushed by the Host (`manager.onTranscript`). */
export interface TranscriptEntry {
  role: string;
  text: string;
  at: number;
}

export interface VoiceState {
  state: CallState;
  call: CallSnapshot & { targetSessionIds: string[] };
  targetSessionId: string | null;
  target: TargetInfo | null;
  muted: boolean;
  settings: PluginSettings & { summarizerCloudConsent: boolean; currentTarget: string | null };
  summarizerCloudConsent: boolean;
  pendingInteractions: PendingInteraction[];
  /** Pending "please enter credential" reminders (state.pendingCredentialRequests). */
  pendingCredentialRequests: CredentialRequestNotice[];
  tasks: TaskView[];
  /** Last ≤50 finalized user/assistant transcript lines (in-memory on the Host). */
  recentTranscript: TranscriptEntry[];
  lastError: { code?: string; message: string } | null;
  /** False when DSH's AgentToolRegistry could not be resolved (degraded mode). */
  toolRegistryAvailable: boolean;
  toolRegistryError: string | null;
  version: string;
}

/* -------------------------------------------------------------------------- */
/* Sessions / credentials / tokens / voices                                    */
/* -------------------------------------------------------------------------- */

export interface SessionEntry {
  sessionId: string;
  title: string;
  workspace: string;
  workspaceId?: string;
  updatedAt: number;
  running: boolean;
  allowed: boolean;
}

export interface SessionsView {
  sessions: SessionEntry[];
  available: SessionEntry[];
  allowedSessionIds: string[];
  currentTarget: string | null;
}

export interface CredentialEntry {
  ref: string;
  kind: 'moss' | 'user';
  configured: boolean;
  source?: string;
  masked?: string;
  writable: boolean;
  allowBackendModelRead: boolean;
  required: boolean;
}

export interface TokenRecord {
  id: string;
  tokenHash: string;
  label: string;
  createdAt: number;
  /**
   * `'device'` = long-lived device token (created directly, or minted by redeeming a QR
   * pairing token); `'pairing'` = short-lived one-time pairing token embedded in the QR.
   * Older Hosts omit `kind`: such records are treated as `'device'`.
   */
  kind?: 'device' | 'pairing';
  revokedAt?: number;
  /** Epoch ms after which the Host rejects this token (H-2 short-lived pairing tokens). */
  expiresAt?: number;
  /** Epoch ms when a pairing token was exchanged for a device token (pairing records only). */
  consumedAt?: number;
  /** Epoch ms of the last authenticated use, when the Host reports it. */
  lastUsedAt?: number;
}

export interface CreatedToken {
  token: string;
  record: TokenRecord;
}

/* -------------------------------------------------------------------------- */
/* Gateway discovery / desktop audio tickets (A4/A6)                           */
/* -------------------------------------------------------------------------- */

export interface TailscaleCandidate {
  address: string;
  family: 'IPv4' | 'IPv6';
  /** OS interface name carrying the address (display only). */
  interface: string;
}

export interface GatewayAddressInfo {
  address: string;
  port: number;
  family: 'IPv4' | 'IPv6';
}

/** Value of the owner-only `gateway.candidates` RPC. */
export interface GatewayCandidates {
  candidates: TailscaleCandidate[];
  /** Actual bound loopback port when running, otherwise the configured port. */
  port: number | null;
  running: boolean;
  addresses: GatewayAddressInfo[];
  tailscaleEnabled: boolean;
  tailscaleAddress: string | null;
  /** One-time plaintext of a first-run auto-created token, if one is waiting. */
  autoToken: CreatedToken | null;
}

/** Value of the owner-only `audio.ticket` RPC. */
export interface AudioTicketGrant {
  ticket: string;
  expiresAt: number;
  ttlMs: number;
  /** Actual bound gateway port when running, otherwise null. */
  port: number | null;
  running: boolean;
  path: string;
  loopbackOnly: boolean;
}

export interface VoiceOption {
  id: string;
  name: string;
}

export interface VoicesPage {
  data: VoiceOption[];
  has_more: boolean;
  next_cursor: string | null;
}

/* -------------------------------------------------------------------------- */
/* Voice direct tools catalog (`directTools.catalog`)                          */
/* -------------------------------------------------------------------------- */

export type DirectToolSourceKind = 'dsh' | 'plugin' | 'mcp' | 'unknown';
export type DirectToolRiskHint = 'read' | 'write' | 'unknown';

export interface DirectToolCatalogEntry {
  name: string;
  mossName: string;
  renamed: boolean;
  sourceKind: DirectToolSourceKind;
  sourceName: string;
  description: string;
  riskHint: DirectToolRiskHint;
  riskReasons: string[];
  heavy: boolean;
  heavyReasons: string[];
  builtinExcluded: boolean;
  builtinExcludedReason?: string;
  available: boolean;
  unavailableReason?: string;
  enabled: boolean;
  /**
   * Review hint only: true when the real name is not in `reviewed`. The Host
   * always sends it; when missing the client treats it as true (conservative).
   */
  newTool: boolean;
  descHash: string;
}

export interface DirectToolCatalog {
  generatedAt: number;
  listerReady: boolean;
  listerError?: string;
  enabledCount: number;
  totalCount: number;
  entries: DirectToolCatalogEntry[];
  /**
   * Client-side derived: number of raw Host entries dropped because the list
   * exceeded the 2000-entry client bound (undefined / absent when none were
   * dropped). Not a Host field.
   */
  droppedEntries?: number;
}

export type VoiceVerifyResult =
  | { ok: true; voiceId: string; frame: unknown }
  | { ok: false; voiceId: string; code: string; message?: string };

/* -------------------------------------------------------------------------- */
/* DSH client context surface actually used by this plugin                     */
/* -------------------------------------------------------------------------- */

export interface SlotRegisterOptions {
  name: string;
  id: string;
  order?: number;
  label?: string | (() => string);
  locale?: string;
  inject?: () => Record<string, unknown>;
}

export type SlotDisposer = () => void;

export interface ClientSlots {
  register(options: SlotRegisterOptions, component: (props: never) => unknown): SlotDisposer;
  inject(key: string, callback: () => SlotDisposer): SlotDisposer;
}

export interface ClientLocale {
  register(namespace: string, locale: string, dictionary: Record<string, string>): () => void;
  bind(namespace: string): (key: string, params?: Record<string, unknown>) => string;
}

export interface ClientCtx {
  slots: ClientSlots;
  connection: { rpc: RpcCaller };
  locale: ClientLocale;
  effect?: (setup: () => (() => void) | void, label?: string) => unknown;
}

export interface ClientPlugin {
  inject: string[];
  apply(ctx: ClientCtx): void;
}
