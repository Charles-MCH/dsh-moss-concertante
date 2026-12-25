/**
 * MOSS upstream transport layer (single managed WSS connection).
 *
 * Implements the MOSS realtime protocol:
 *  - URL query carries `model` and `user`; the API key only travels in the
 *    `Authorization: Bearer` header and is never logged.
 *  - `attach_session { session_id, memory_scope: 'user', delegation: { type: 'client' } }`
 *  - `session.update` limited to the verified fields (persona / instructions /
 *    tools / scenario / reply_language / idle_timeout_s / wake_policy).
 *  - `media.configure` negotiation + raw PCM16 downstream audio paired by
 *    `response.audio.context`.
 *  - WS protocol-level autoPong (ws default) plus an application level
 *    `ping`/`pong` liveness probe.
 *  - Backoff reconnect (1s, 2s, 4s, 8s, ... capped at 30s), preferring the
 *    original session id; HTTP 429 upgrade rejections back off (cap 90s).
 *  - Graceful close: `session.close` -> `session.closed` (usage) -> WS 1000,
 *    with a hard 3s timeout.
 *  - Client delegation append frames with ack/timeout/rejected outcomes
 *    (no automatic resend: the Outbox layer owns retries).
 *  - Foreground function tools: `submitToolResult` waits for the matching
 *    `function_call_output` echo before sending `response.create`.
 *
 * This module is intentionally self-contained at runtime (only `node:*`
 * builtins and `ws` via createRequire) so it can be executed directly from
 * TypeScript source by Node's type stripping as well as from compiled
 * `dist/`. Shared contract types are imported type-only.
 */
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import type { MOSS_LIMITS as SharedMossLimits } from '../types.js';

// ---------------------------------------------------------------------------
// ws loading (structurally typed so @types/ws is not required to compile)
// ---------------------------------------------------------------------------

interface WsLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  removeAllListeners(event?: string): unknown;
  send(data: string | Buffer | Uint8Array, options?: { binary?: boolean }, cb?: (err?: Error | null) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

interface WsConstructor {
  new (url: string, options?: Record<string, unknown>): WsLike;
}

const nodeRequire = createRequire(import.meta.url);
const WebSocketImpl = nodeRequire('ws') as WsConstructor;

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;

// ---------------------------------------------------------------------------
// Limits (mirrors src/types.ts MOSS_LIMITS; drift is a compile-time error)
// ---------------------------------------------------------------------------

export const MOSS_PROTOCOL_LIMITS = {
  instructionsMaxChars: 16000,
  toolsMax: 128,
  appendMaxChars: 2000,
  inputSampleRate: 16000,
  inputFrameBytes: 640,
} as const;

/**
 * Probe P15 (real service, 2026-12-21): legal ranges of `media.output.configure`.
 * All three are closed intervals and fractional values are accepted. A request
 * with ANY out-of-range field is rejected as a whole (`invalid_public_request`),
 * so these are validated locally before any frame is sent. Mirrored in
 * src/store.ts PROFILE_LIMITS (the settings UI reads those through
 * `settings.get.profileLimits`); keep both in sync.
 */
export const MOSS_OUTPUT_LIMITS = Object.freeze({
  speechRate: Object.freeze({ min: 0.5, max: 1.5 }),
  volumeDb: Object.freeze({ min: -20, max: 16 }),
  deliveryLeadMs: Object.freeze({ min: 300, max: 10000 }),
});

/** Fresh-session defaults echoed by the real service (probe P15). Not sent when a field is "follow server default". */
export const MOSS_OUTPUT_DEFAULTS = Object.freeze({
  speed: 1,
  volumeDb: 0,
  deliveryLeadMs: 2000,
});

type ExactShape<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const LIMITS_IN_SYNC: ExactShape<typeof MOSS_PROTOCOL_LIMITS, typeof SharedMossLimits> = true;
void LIMITS_IN_SYNC;

/**
 * M0 measured the raw downstream PCM16 default at 48000 Hz (P3 C: 9600-byte
 * blocks = 100 ms @ 48 kHz). This is BOTH the rate assumed for downstream
 * audio before negotiation on a socket and the sample rate configure()
 * requests when neither `outputSampleRate` nor `defaultOutputSampleRate` is set.
 */
export const DEFAULT_OUTPUT_SAMPLE_RATE: OutputSampleRate = 48000;
/** Maximum raw PCM16 bytes accepted in one uplink frame (matches the desktop/gateway 512-sample frame). */
export const MAX_UPLINK_AUDIO_FRAME_BYTES = 1024;
/** ws bufferedAmount high-water mark above which uplink audio frames are shed (default 1 MiB). */
export const DEFAULT_MAX_BUFFERED_AUDIO_BYTES = 1024 * 1024;
/** Minimum interval between aggregated backpressure-shed warnings (first shed warns immediately). */
const SHED_WARN_INTERVAL_MS = 1_000;
/** PCM16 mono @16 kHz: 16,000 samples/s * 2 bytes = 32 bytes per millisecond. */
const UPLINK_BYTES_PER_MS = 32;
const VALID_OUTPUT_SAMPLE_RATES: readonly OutputSampleRate[] = [16000, 24000, 48000];

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type MossConnectionState = 'idle' | 'connecting' | 'attached' | 'paused' | 'reconnecting' | 'closed';
export type OutputSampleRate = 16000 | 24000 | 48000;
export type AppendKind = 'thinking' | 'commentary';
/** Request kind accepted by sendAppend(): 'commentary' and 'final' both map to session.commentary.append. */
export type AppendRequestKind = 'thinking' | 'commentary' | 'final';
export type AppendStatus = 'in_progress' | 'completed' | 'failed';
export type ErrorKind =
  | 'network'
  | 'auth'
  | 'attach-rejected'
  | 'session-expired'
  | 'server'
  | 'protocol'
  | 'heartbeat-timeout'
  | 'http';

export interface MossLogger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

/** One recent shed / send-failure / reconnect event (bounded ring; no PCM bytes or text). */
export interface MossConnectionDiagEvent {
  at: number;
  socketId: number | null;
  state: MossConnectionState;
  reason: string;
  bufferedAmount: number | null;
}

/** One state-timeline entry (state transition, socket open/close, attach, pause/resume, reconnect). */
export interface MossConnectionTimelineEvent {
  at: number;
  kind: string;
  state: MossConnectionState;
  socketId: number | null;
  [key: string]: unknown;
}

/**
 * Non-secret transport diagnostics snapshot. `attempted` counts every
 * sendAudioFrame() call; `sentOk` means ws.send() accepted the handoff
 * (callback success/failure is tracked separately), not that MOSS received
 * the audio. All byte→ms estimates use PCM16 16 kHz mono = 32 bytes/ms.
 */
export interface MossConnectionDiagnostics {
  state: MossConnectionState;
  socketId: number | null;
  attempted: number;
  sentOk: number;
  shedBackpressure: number;
  sendCallbackError: number;
  sendThrew: number;
  notAttached: number;
  socketClosedOrAbandoned: number;
  notOpenOrClosing: number;
  fatal: number;
  invalidFrame: number;
  controlSendCallbackError: number;
  controlSendThrew: number;
  bufferedAmount: { max: number; last: number };
  shed: {
    totalFrames: number;
    totalBytes: number;
    estimatedLostMs: number;
    lastAt: number | null;
    lastBufferedAmount: number | null;
    sample: { at: number; socketId: number | null; state: MossConnectionState; bufferedAmount: number; frameBytes: number; estimatedMs: number } | null;
    continuousCurrentMs: number;
    continuousMaxMs: number;
    windowFrames: number;
    windowBytes: number;
    windowStartedAt: number | null;
    warnCount: number;
  };
  sendCallback: { ok: number; error: number; avgLatencyMs: number; maxLatencyMs: number };
  events: MossConnectionDiagEvent[];
  timeline: MossConnectionTimelineEvent[];
  reconnects: {
    scheduled: number;
    socketAttempts: number;
    backoffDelaysMs: number[];
    lastDelayMs: number | null;
    lastScheduledAt: number | null;
    attachCount: number;
    reattachCount: number;
    attachDurationLastMs: number | null;
    attachDurationMaxMs: number;
    lastOpenAt: number | null;
    lastCloseAt: number | null;
    lastAttachAt: number | null;
  };
  paused: {
    pausedAt: number | null;
    resumedAt: number | null;
    lastPausedMs: number | null;
    pauseCount: number;
    resumeCount: number;
  };
}

export interface MossTimingOptions {
  /** Application-level `ping` cadence. 30_000 by default; 0 disables the application heartbeat. */
  heartbeatIntervalMs?: number;
  /** How long to wait for the matching application `pong`. 10_000 by default. */
  heartbeatTimeoutMs?: number;
  /** First reconnect delay; doubles per consecutive failure. 1_000 by default. */
  initialBackoffMs?: number;
  /** Cap for ordinary reconnect delays. 30_000 by default. */
  maxBackoffMs?: number;
  /** Cap for HTTP 429 (rate limit / concurrency) retry delays. 90_000 by default. */
  maxRateLimitBackoffMs?: number;
  /** WebSocket handshake timeout. 15_000 by default. */
  connectTimeoutMs?: number;
  /** How long to wait for `session_attached` after sending attach. 15_000 by default. */
  attachTimeoutMs?: number;
  /** Grace period after an attach-stage `error` frame while waiting for the server's 1008 close. 1_000 by default. */
  attachRejectGraceMs?: number;
  /** How long configure() waits for `session.updated` / `media.configured`. 10_000 by default. */
  configureTimeoutMs?: number;
  /** How long verifyVoice() waits for a change_voice reply. 5_000 by default. */
  voiceTimeoutMs?: number;
  /** How long sendAppend() waits for the `.appended` ack. 15_000 by default. */
  appendAckTimeoutMs?: number;
  /** How long submitToolResult() waits for the matching `conversation.item.created` echo. 10_000 by default. */
  toolOutputTimeoutMs?: number;
  /**
   * M1: when response.done for a tool-call response has not (yet) been seen,
   * how long to coalesce function_call_output echoes of the same responseId
   * before sending the single aggregated response.create. 50ms by default.
   */
  toolRoundJoinMs?: number;
  /** M1: bound on waiting for a known sibling call's output before continuing with the ready subset. 60_000 by default. */
  toolRoundMaxWaitMs?: number;
  /** Graceful close budget (session.closed ack + WS close 1000). 3_000 by default. */
  closeTimeoutMs?: number;
}

export const MOSS_DEFAULT_TIMING: Readonly<Required<MossTimingOptions>> = Object.freeze({
  heartbeatIntervalMs: 30_000,
  heartbeatTimeoutMs: 10_000,
  initialBackoffMs: 1_000,
  maxBackoffMs: 30_000,
  maxRateLimitBackoffMs: 90_000,
  connectTimeoutMs: 15_000,
  attachTimeoutMs: 15_000,
  attachRejectGraceMs: 1_000,
  configureTimeoutMs: 10_000,
  voiceTimeoutMs: 5_000,
  appendAckTimeoutMs: 15_000,
  toolOutputTimeoutMs: 10_000,
  toolRoundJoinMs: 50,
  toolRoundMaxWaitMs: 60_000,
  closeTimeoutMs: 3_000,
});

export interface MossConnectionOptions extends MossTimingOptions {
  /** Upstream realtime URL, e.g. `wss://api.mosi.cn/v1/realtime`. `model`/`user` are appended as query params. */
  url: string;
  /** Runtime-only API key. Sent only in the Authorization header; never logged or stored in the URL. */
  apiKey: string;
  /** Stable end-user id (`memory_scope: 'user'`). Sent as `user` URL query param, never in the attach body. */
  userId: string;
  /** Optional requested model (`model` URL query param). */
  model?: string;
  logger?: MossLogger;
  /** ws `autoPong` (protocol-level Pong replies). Default true (required by the real service). */
  autoPong?: boolean;
  /**
   * Output sample rate requested by configure() when `outputSampleRate` is
   * omitted and no earlier negotiation succeeded. Default 48000 (M0 raw default).
   * Downstream audio before the first successful media.configure on the current
   * socket is always labelled 48000 regardless of this option.
   */
  defaultOutputSampleRate?: OutputSampleRate;
  /**
   * Uplink audio backpressure high-water mark: when the ws `bufferedAmount`
   * exceeds this many bytes, sendAudioFrame() drops the frame and returns false.
   * Default 1 MiB.
   */
  maxBufferedAudioBytes?: number;
}

export interface MossErrorInfo {
  kind: ErrorKind;
  code?: string;
  message: string;
  status?: number;
  closeCode?: number;
  closeReason?: string;
  recoverable: boolean;
  raw?: unknown;
}

export class MossConnectionError extends Error {
  readonly code: string;
  readonly info?: MossErrorInfo;
  constructor(code: string, message: string, info?: MossErrorInfo) {
    super(message);
    this.name = 'MossConnectionError';
    this.code = code;
    if (info !== undefined) this.info = info;
  }
}

export class MossServerError extends MossConnectionError {
  readonly raw?: unknown;
  constructor(code: string, message: string, raw?: unknown) {
    super(code, message);
    this.name = 'MossServerError';
    if (raw !== undefined) this.raw = raw;
  }
}

export class MossValidationError extends MossConnectionError {
  readonly field?: string;
  constructor(code: string, message: string, field?: string) {
    super(code, message);
    this.name = 'MossValidationError';
    if (field !== undefined) this.field = field;
  }
}

export interface AudioContextInfo {
  chunkId?: string;
  runId?: string;
  turnId?: string;
  durationMs?: number;
  raw?: Record<string, unknown>;
}

export interface AudioChunkInfo {
  data: Buffer;
  sampleRate: number;
  chunkId?: string;
  runId?: string;
  turnId?: string;
  durationMs?: number;
  context?: AudioContextInfo;
}

export interface AttachInfo {
  sessionId: string;
  /** Session id requested in this attach attempt (null when asking for a fresh session). */
  requested: string | null;
  actualModelId?: string;
  memoryScope?: string;
  delegation?: string;
  /** True when this attach was a reconnect after a previous successful attach. */
  reconnected: boolean;
  /** Whether the server returned the same session id that was requested (null when none was requested on an initial attach). */
  sameSession: boolean | null;
}

/**
 * Emitted as `attached` on EVERY successful `session_attached` (first attach
 * as well as reconnects). Upper layers reconcile their Outbox against the
 * actual session: `sameSession` is true only when a session id was explicitly
 * requested on this socket and the server restored exactly that id.
 */
export interface AttachedInfo {
  /** Server-assigned session id actually attached. */
  readonly sessionId: string;
  /** Session id requested on this socket (null when none was requested). */
  readonly requestedSessionId: string | null;
  /** requestedSessionId !== null && requestedSessionId === sessionId. */
  readonly sameSession: boolean;
}

export interface SessionChangedInfo {
  requested: string;
  actual: string;
}

export interface ReconnectedInfo {
  sessionId: string;
  sameSession: boolean;
}

export interface RateLimitedInfo {
  status: number;
  code: string;
  message?: string;
  /** 1-based consecutive failure counter. */
  attempt: number;
  /** Delay applied before the next upgrade attempt. */
  delayMs: number;
  /** Upper bound for rate-limit delays (90_000 by default). */
  maxDelayMs: number;
}

export interface AppendRequest {
  kind: AppendRequestKind;
  delegationId: string;
  eventId: string;
  content: string;
  status: AppendStatus;
  /** When true the frame is sent as `session.commentary.append` even for kind 'thinking'. */
  spoken?: boolean;
}

export interface FinalRequest {
  delegationId: string;
  eventId: string;
  content: string;
  /** Defaults to 'completed'. */
  status?: AppendStatus;
}

export interface AppendAckedInfo {
  eventId: string;
  action: string;
  delegationId?: string;
}

export interface AppendTimeoutInfo {
  eventId: string;
  delegationId: string;
  kind: AppendKind;
  action: string;
}

export interface AppendRejectedInfo {
  eventId: string;
  code: string;
  message?: string;
}

export interface DelegationContextLine {
  role: string;
  content: string;
}

/**
 * `session.delegation.created` payload. The snake_case fields (`owner_turn_id`,
 * `offset_ms`, `event_id`) mirror the wire payload / lead spec; camelCase
 * aliases are provided for convenience.
 */
export interface DelegationCreatedInfo {
  delegation: { id: string; target: string; type: string };
  /** Flat aliases of delegation.id (convenience; the raw MOSS shape is `delegation`). */
  delegationId?: string;
  delegation_id?: string;
  objective: string;
  purpose: string;
  context: DelegationContextLine[];
  owner_turn_id?: string;
  offset_ms?: number;
  event_id?: string;
  ownerTurnId?: string;
  offsetMs?: number;
  eventId?: string;
  sessionId?: string;
}

export interface DelegationCancelledInfo {
  delegationId: string;
  /** Snake-case wire alias of delegationId. */
  delegation_id: string;
  eventId?: string;
  reason?: string;
  type?: string;
  raw?: Record<string, unknown>;
}

export interface FunctionCallInfo {
  callId: string;
  name: string;
  arguments: string;
  outputIndex?: number;
  responseId?: string;
  itemId?: string;
  raw?: unknown;
}

export interface PongInfo {
  clientTimestamp?: number;
  serverRecvTimestamp?: number;
  rttMs?: number;
}

export type SessionUsage = {
  audio_duration_ms?: number;
  video_duration_ms?: number;
  web_search_count?: number;
  [key: string]: unknown;
};

export interface SessionClosedInfo {
  sessionId?: string;
  usage?: SessionUsage;
  raw?: unknown;
}

export interface SessionPausedInfo {
  idleTimeoutS?: number;
  reason?: string;
  wakePolicy?: Record<string, unknown>;
  raw?: Record<string, unknown>;
}

export interface SessionResumedInfo {
  pausedMs?: number;
  reason?: string;
  raw?: Record<string, unknown>;
}

export interface FrameInfo {
  action: string;
  data: unknown;
  raw: Record<string, unknown>;
}

export interface MossPersona {
  name?: string;
  aliases?: string[];
  prompt?: string;
  [key: string]: unknown;
}

export interface MossScenario {
  preset?: string;
  description?: string;
  [key: string]: unknown;
}

export type MossWakePolicy = 'speech' | 'none' | { type: 'speech' | 'none' };

export interface MossToolDefinition {
  type?: string;
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ConfigureOptions {
  persona?: MossPersona;
  instructions?: string;
  tools?: MossToolDefinition[];
  scenario?: MossScenario;
  replyLanguage?: string;
  idleTimeoutS?: number;
  wakePolicy?: MossWakePolicy;
  outputSampleRate?: OutputSampleRate;
  /**
   * Voice id from the account voice list (`GET /v1/audio/voices` → `id`).
   * Sent as a separate `change_voice {voice_name}` after session.update +
   * media.configure succeed (probe P13: the real service accepts the list id,
   * echoes it as `voice_changed {name}`, and rejects display names with
   * `voice_unavailable`). Blank/whitespace-only strings send nothing.
   */
  voiceId?: string;
  /**
   * Probe P15: speech speed sent as `media.output.configure {speed}` AFTER
   * `media.configured`. Closed range 0.5..1.5 (fractions allowed). Omitted /
   * undefined = the field is not sent at all (keep the server's current value).
   */
  speechRate?: number;
  /** Probe P15: `media.output.configure {volume_db}`. Closed range -20..16 dB. Omitted = not sent. */
  volumeDb?: number;
  /** Probe P15: `media.output.configure {delivery_lead_ms}`. Closed range 300..10000 ms. Omitted = not sent. */
  deliveryLeadMs?: number;
  /** Overrides configureTimeoutMs for this call. */
  timeoutMs?: number;
}

/**
 * Outcome of the optional `change_voice` step of configure(). A rejected or
 * unavailable voice never fails configure() (the call keeps running on the
 * official default voice); the failure is reported here so the Host can show
 * a recoverable notice instead of retrying forever.
 */
export interface ConfigureVoiceResult {
  requestedVoiceId: string;
  applied: boolean;
  /** Server / transport error code when applied === false (e.g. `voice_unavailable`). */
  code?: string;
  message?: string;
  /** True when this connection deliberately skipped the retry (terminal failure for this voice id). */
  skipped?: boolean;
}

/**
 * Outcome of the optional `media.output.configure` step of configure().
 * Probe P15: the real service replies `media.output.configured` with a FLAT
 * data object echoing the CUMULATIVE effective `{volume_db, speed,
 * delivery_lead_ms}` (all three, even when only one was sent). Those echoed
 * values are exposed here (camelCase) for display / diagnostics. A rejected or
 * timed-out step never fails configure(): the call keeps running on the
 * server's current audio settings and `applied:false` carries `code`/`message`.
 */
export interface ConfigureOutputResult {
  applied: boolean;
  /** Cumulative effective values echoed by the server (present when applied === true and echoed). */
  speed?: number;
  volumeDb?: number;
  deliveryLeadMs?: number;
  /** Allow-listed echo payload (`error`, `speed`, `volume_db`, `delivery_lead_ms`). */
  raw?: unknown;
  /** Server / transport error code when applied === false (e.g. `invalid_public_request`, `timeout`). */
  code?: string;
  message?: string;
  /** True when this connection deliberately skipped the retry (terminal failure for this exact tuple). */
  skipped?: boolean;
}

export interface ConfigureResult {
  updatedSession: boolean;
  sessionUpdated?: {
    tools: string[];
    replyLanguage?: string;
    raw: unknown;
  };
  media: {
    outputSampleRate: number;
    inputSampleRate: number;
    raw: unknown;
  };
  /** Present only when configure() was asked for a non-empty voiceId. */
  voice?: ConfigureVoiceResult;
  /** Present only when configure() was asked for at least one of speechRate / volumeDb / deliveryLeadMs. */
  output?: ConfigureOutputResult;
}

export type VoiceVerifyResult =
  | { ok: true; voiceId: string; frame: FrameInfo }
  | { ok: false; voiceId: string; code: string; message?: string };

export type ToolResultFailReason = 'not-connected' | 'timeout' | 'closed' | 'fatal' | 'duplicate' | 'invalid' | 'disconnected';

export type ToolResultOutcome =
  | { ok: true; callId: string }
  | { ok: false; callId: string; reason: ToolResultFailReason };

export interface CloseResult {
  /** True only when `session.closed` was received and the WS closed within the budget. */
  graceful: boolean;
  /** Whether the server acknowledged with `session.closed` (includes usage). */
  sessionClosed: boolean;
  usage?: SessionUsage;
  wsCloseCode?: number;
  /** True when the close budget expired and the socket had to be terminated. */
  forced: boolean;
}

export interface MossConnectionEvents {
  state: MossConnectionState;
  error: MossErrorInfo;
  fatal: MossErrorInfo;
  /** Every successful attach (including the first one). */
  attached: AttachedInfo;
  'session-attached': AttachInfo;
  'session-changed': SessionChangedInfo;
  reconnected: ReconnectedInfo;
  'rate-limited': RateLimitedInfo;
  audio: AudioChunkInfo;
  'audio-context': AudioContextInfo;
  'audio-done': { runId?: string; turnId?: string; raw?: Record<string, unknown> };
  'audio-stop': { runId?: string; turnId?: string; reason?: string; raw?: Record<string, unknown> };
  'append-acked': AppendAckedInfo;
  'append-timeout': AppendTimeoutInfo;
  'append-rejected': AppendRejectedInfo;
  'delegation-created': DelegationCreatedInfo;
  'delegation-cancelled': DelegationCancelledInfo;
  'function-call': FunctionCallInfo;
  pong: PongInfo;
  'session-closed': SessionClosedInfo;
  'session-paused': SessionPausedInfo;
  'session-resumed': SessionResumedInfo;
  'tool-output-created': { callId: string; item: Record<string, unknown> };
  /**
   * Diagnostic only: emitted after `flushToolResponseRound` successfully
   * sent the ONE `response.create` for a tool round. `callIds` are exactly
   * the ids written into `response.create.response.call_ids` (the ready
   * subset on a max-wait partial flush); late siblings that missed the flush
   * still echo `tool-output-created` but never produce this event.
   */
  'tool-continuation-flushed': { callIds: string[]; callCount: number };
  frame: FrameInfo;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests / upper layers)
// ---------------------------------------------------------------------------

/** Count Unicode code points (not UTF-16 units, not bytes), matching the server's limit semantics. */
export function unicodeLength(value: string): number {
  return Array.from(value).length;
}

/**
 * Backoff delay for a 1-based consecutive failure counter:
 * initial, initial*2, initial*4, ... capped at `maxMs`.
 */
export function computeBackoffDelay(attempt: number, initialMs: number, maxMs: number): number {
  const a = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const exp = a - 1;
  if (exp > 30) return maxMs;
  return Math.min(maxMs, initialMs * 2 ** exp);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return String(err);
  } catch {
    return 'unknown error';
  }
}

function errorCode(err: unknown): string | undefined {
  if (isRecord(err) && typeof err.code === 'string') return err.code;
  return undefined;
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data.map((chunk) => toBuffer(chunk)));
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  return Buffer.alloc(0);
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | undefined): void {
  if (timer === undefined) return;
  try {
    (timer as unknown as { unref?: () => void }).unref?.();
  } catch {
    /* ignore */
  }
}

/** Race a promise against a timer; resolves null on timeout and always clears the timer. */
function raceWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, Math.max(0, ms));
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

const SECRET_FIELD_RE = /(api[_-]?key|authorization|bearer|token|secret|password|cookie)/i;

// Allow-lists for `raw` copies that leave the connection. Unknown server fields
// are dropped; every retained string is still scrubbed by sanitize().
const SERVER_RAW_KEYS = [
  'action',
  'type',
  'data',
  'error',
  'code',
  'message',
  'client_event_id',
  'delegation_id',
  'tools',
  'reply_language',
  'persona',
  'scenario',
  'voice_name',
  'voice',
  'output_audio',
  'input_audio',
  'playback',
  'profile',
  'available',
  'video',
  'idle_timeout_s',
  'wake_policy',
  'status',
  'session_id',
  'usage',
] as const;
const SESSION_RAW_KEYS = ['error', 'tools', 'reply_language', 'persona', 'scenario', 'voice_name', 'voice', 'session'] as const;
const MEDIA_RAW_KEYS = ['error', 'output_audio', 'input_audio', 'playback', 'profile', 'available', 'video'] as const;
const OUTPUT_RAW_KEYS = ['error', 'volume_db', 'speed', 'delivery_lead_ms'] as const;
const AUDIO_CONTEXT_RAW_KEYS = ['chunk_id', 'run_id', 'turn_id', 'duration_ms'] as const;
const AUDIO_END_RAW_KEYS = ['run_id', 'turn_id', 'reason'] as const;
const SESSION_PAUSED_RAW_KEYS = ['idle_timeout_s', 'reason', 'wake_policy'] as const;
const SESSION_RESUMED_RAW_KEYS = ['paused_ms', 'reason'] as const;
const SESSION_CLOSED_RAW_KEYS = ['session_id', 'usage'] as const;
const DELEGATION_CANCEL_RAW_KEYS = ['delegation_id', 'delegationId', 'event_id', 'reason', 'type'] as const;
const TOOL_OUTPUT_RAW_KEYS = ['type', 'call_id', 'id', 'name', 'status', 'output_index'] as const;

const AUDIO_CONTEXT_MAX_ENTRIES = 4096;
const AUDIO_RUN_MAX_ENTRIES = 512;
const AUDIO_CONTEXT_TTL_MS = 120_000;
const MAX_UPGRADE_ERROR_BODY_BYTES = 16 * 1024;

function resolveTiming(options: MossTimingOptions): Required<MossTimingOptions> {
  const out = { ...MOSS_DEFAULT_TIMING } as Record<keyof MossTimingOptions, number>;
  const keys = Object.keys(MOSS_DEFAULT_TIMING) as (keyof MossTimingOptions)[];
  for (const key of keys) {
    const value = options[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  if (out.initialBackoffMs <= 0) out.initialBackoffMs = 1;
  if (out.maxBackoffMs < out.initialBackoffMs) out.maxBackoffMs = out.initialBackoffMs;
  if (out.maxRateLimitBackoffMs < out.initialBackoffMs) out.maxRateLimitBackoffMs = out.initialBackoffMs;
  return out as unknown as Required<MossTimingOptions>;
}

// ---------------------------------------------------------------------------
// Internal state shapes
// ---------------------------------------------------------------------------

interface SocketState {
  id: number;
  /** Wall-clock time this socket object was created (connect attempt start). */
  createdAt: number;
  /** Wall-clock time the WS handshake opened; attach duration is attachedAt - openedAt. */
  openedAt?: number;
  ws: WsLike;
  opened: boolean;
  attached: boolean;
  closed: boolean;
  errored: boolean;
  /** Set when this socket was abandoned (control timeout / session expiry); late frames are ignored. */
  abandoned: boolean;
  upgradeHandled: boolean;
  attachedAt?: number;
  attachTimer?: ReturnType<typeof setTimeout>;
  attachRejectTimer?: ReturnType<typeof setTimeout>;
  attachRejected?: { code: string; message: string };
  sentSessionId: string | null;
  changeFrom: string | null;
  heartbeatTimer?: ReturnType<typeof setTimeout>;
  pongTimer?: ReturnType<typeof setTimeout>;
  /** Timestamp of the application ping currently awaiting its matching pong. */
  pendingPingTimestamp?: number;
  closeCode?: number;
  closeReason?: string;
}

type ControlKind = 'session.update' | 'media.configure' | 'media.output.configure' | 'change_voice';

interface ActiveControl {
  kind: ControlKind;
  /** Socket the request was sent on; an ack is accepted only from this same socket. */
  socketId: number;
  /** Expected echo fields, used to reject stale/unsolicited acks. */
  sessionPatch?: Record<string, unknown>;
  requestedOutputSampleRate?: OutputSampleRate;
  voiceId?: string;
  resolve: (frame: FrameInfo) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingAppend {
  eventId: string;
  delegationId: string;
  action: 'session.thinking.append' | 'session.commentary.append';
  kind: AppendKind;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingAudioContext {
  ctx: AudioContextInfo;
  expiresAt: number;
}

interface AudioContextEntry {
  ctx: AudioContextInfo;
  expiresAt: number;
}

type ToolWaiterSignal = { ok: true } | { ok: false; reason: ToolResultFailReason };

interface ToolWaiter {
  callId: string;
  resolve: (signal: ToolWaiterSignal) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * M1: all function calls of ONE MOSS response (same response_id). Tool outputs
 * are collected here so that a multi-call response is continued with exactly
 * one `response.create {response:{call_ids:[...all calls...]}}` AFTER every
 * known sibling's `function_call_output` was echoed by the server. For the
 * observed single-call-per-response case this is wire-equivalent to before
 * (one output, one continuation): the flush is immediate once response.done
 * was seen. When response.done arrives late, the continuation waits for the
 * coalescing grace instead, i.e. at most toolRoundJoinMs (default 50ms) later
 * than the old implementation.
 */
interface ToolResponseRound {
  readonly responseId: string;
  /** Every function call known for this response, in arrival order. */
  callIds: string[];
  /** response.done for this responseId was observed: the call set is final. */
  done: boolean;
  /** Call ids whose function_call_output echo was observed. */
  ready: Set<string>;
  /** submitToolResult callers waiting for the single aggregated continuation. */
  waiters: Array<{ callId: string; resolve: (outcome: ToolResultOutcome) => void }>;
  flushed: boolean;
  joinTimer: ReturnType<typeof setTimeout> | null;
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
}

interface ConnectDeferred {
  promise: Promise<AttachInfo>;
  resolve: (value: AttachInfo) => void;
  reject: (err: unknown) => void;
  settled: boolean;
}

interface ValidatedConfigure {
  sessionPatch: Record<string, unknown> | null;
  outputSampleRate?: OutputSampleRate;
  voiceId?: string;
  /** Only the requested (non-undefined) audio-output fields, in camelCase; null when none were given. */
  output: { speechRate?: number; volumeDb?: number; deliveryLeadMs?: number } | null;
  timeoutMs?: number;
}

const CONFIGURE_KEYS = new Set([
  'persona',
  'instructions',
  'tools',
  'scenario',
  'replyLanguage',
  'idleTimeoutS',
  'wakePolicy',
  'outputSampleRate',
  'voiceId',
  'speechRate',
  'volumeDb',
  'deliveryLeadMs',
  'timeoutMs',
]);

/** Probe P13: the account voice list ids are ≤128 code points and free of control characters. */
const VOICE_ID_MAX_CHARS = 128;

function validateConfigure(options: unknown): ValidatedConfigure {
  if (!isRecord(options)) {
    throw new MossValidationError('INVALID_CONFIGURE_OPTIONS', 'configure() expects an options object');
  }
  for (const key of Object.keys(options)) {
    if (!CONFIGURE_KEYS.has(key)) {
      throw new MossValidationError('UNKNOWN_FIELD', `configure(): unsupported field "${key}" (only verified MOSS fields may be sent)`, key);
    }
  }
  const sessionPatch: Record<string, unknown> = {};
  let hasSessionField = false;

  if (options.persona !== undefined) {
    if (!isRecord(options.persona)) throw new MossValidationError('INVALID_PERSONA', 'persona must be an object', 'persona');
    sessionPatch.persona = options.persona;
    hasSessionField = true;
  }
  if (options.instructions !== undefined) {
    if (typeof options.instructions !== 'string') {
      throw new MossValidationError('INVALID_INSTRUCTIONS', 'instructions must be a string', 'instructions');
    }
    if (unicodeLength(options.instructions) > MOSS_PROTOCOL_LIMITS.instructionsMaxChars) {
      throw new MossValidationError(
        'INSTRUCTIONS_TOO_LONG',
        `instructions exceeds ${MOSS_PROTOCOL_LIMITS.instructionsMaxChars} Unicode characters`,
        'instructions',
      );
    }
    sessionPatch.instructions = options.instructions;
    hasSessionField = true;
  }
  if (options.tools !== undefined) {
    if (!Array.isArray(options.tools)) throw new MossValidationError('INVALID_TOOLS', 'tools must be an array', 'tools');
    if (options.tools.length > MOSS_PROTOCOL_LIMITS.toolsMax) {
      throw new MossValidationError('TOOLS_TOO_MANY', `tools exceeds ${MOSS_PROTOCOL_LIMITS.toolsMax} entries`, 'tools');
    }
    sessionPatch.tools = options.tools;
    hasSessionField = true;
  }
  if (options.scenario !== undefined) {
    if (!isRecord(options.scenario)) throw new MossValidationError('INVALID_SCENARIO', 'scenario must be an object', 'scenario');
    sessionPatch.scenario = options.scenario;
    hasSessionField = true;
  }
  if (options.replyLanguage !== undefined) {
    if (typeof options.replyLanguage !== 'string' || options.replyLanguage.length === 0) {
      throw new MossValidationError('INVALID_REPLY_LANGUAGE', 'replyLanguage must be a non-empty string', 'replyLanguage');
    }
    sessionPatch.reply_language = options.replyLanguage;
    hasSessionField = true;
  }
  if (options.idleTimeoutS !== undefined) {
    const v = options.idleTimeoutS;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new MossValidationError('INVALID_IDLE_TIMEOUT', 'idleTimeoutS must be a non-negative number', 'idleTimeoutS');
    }
    sessionPatch.idle_timeout_s = v;
    hasSessionField = true;
  }
  if (options.wakePolicy !== undefined) {
    const raw = options.wakePolicy;
    let type: string | undefined;
    if (raw === 'speech' || raw === 'none') type = raw;
    else if (isRecord(raw) && (raw.type === 'speech' || raw.type === 'none')) type = raw.type;
    if (type === undefined) {
      throw new MossValidationError('INVALID_WAKE_POLICY', "wakePolicy must be 'speech' | 'none' | { type: 'speech' | 'none' }", 'wakePolicy');
    }
    sessionPatch.wake_policy = { type };
    hasSessionField = true;
  }
  let outputSampleRate: OutputSampleRate | undefined;
  if (options.outputSampleRate !== undefined) {
    if (!VALID_OUTPUT_SAMPLE_RATES.includes(options.outputSampleRate as OutputSampleRate)) {
      throw new MossValidationError('INVALID_OUTPUT_SAMPLE_RATE', 'outputSampleRate must be 16000, 24000 or 48000', 'outputSampleRate');
    }
    outputSampleRate = options.outputSampleRate as OutputSampleRate;
  }
  let timeoutMs: number | undefined;
  if (options.timeoutMs !== undefined) {
    const v = options.timeoutMs;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      throw new MossValidationError('INVALID_TIMEOUT', 'timeoutMs must be a positive number', 'timeoutMs');
    }
    timeoutMs = v;
  }
  let voiceId: string | undefined;
  if (options.voiceId !== undefined) {
    if (typeof options.voiceId !== 'string') {
      throw new MossValidationError('INVALID_VOICE_ID', 'voiceId must be a string', 'voiceId');
    }
    const trimmed = options.voiceId.trim();
    // Empty / whitespace-only means "official default": no change_voice frame is sent.
    if (trimmed.length > 0) {
      if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
        throw new MossValidationError('INVALID_VOICE_ID', 'voiceId must not contain control characters', 'voiceId');
      }
      if (unicodeLength(trimmed) > VOICE_ID_MAX_CHARS) {
        throw new MossValidationError('INVALID_VOICE_ID', `voiceId exceeds ${VOICE_ID_MAX_CHARS} Unicode characters`, 'voiceId');
      }
      voiceId = trimmed;
    }
  }
  // Probe P15: any out-of-range value would make the whole server request be
  // rejected (`invalid_public_request`), so reject locally before any frame.
  const output: { speechRate?: number; volumeDb?: number; deliveryLeadMs?: number } = {};
  const checkOutputField = (raw: unknown, field: string, code: string, min: number, max: number): number | undefined => {
    if (raw === undefined) return undefined;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
      throw new MossValidationError(code, `${field} must be a finite number in ${min}..${max} (measured MOSS limit)`, field);
    }
    return raw;
  };
  const speechRate = checkOutputField(
    options.speechRate,
    'speechRate',
    'INVALID_SPEECH_RATE',
    MOSS_OUTPUT_LIMITS.speechRate.min,
    MOSS_OUTPUT_LIMITS.speechRate.max,
  );
  const volumeDb = checkOutputField(
    options.volumeDb,
    'volumeDb',
    'INVALID_VOLUME_DB',
    MOSS_OUTPUT_LIMITS.volumeDb.min,
    MOSS_OUTPUT_LIMITS.volumeDb.max,
  );
  const deliveryLeadMs = checkOutputField(
    options.deliveryLeadMs,
    'deliveryLeadMs',
    'INVALID_DELIVERY_LEAD_MS',
    MOSS_OUTPUT_LIMITS.deliveryLeadMs.min,
    MOSS_OUTPUT_LIMITS.deliveryLeadMs.max,
  );
  if (speechRate !== undefined) output.speechRate = speechRate;
  if (volumeDb !== undefined) output.volumeDb = volumeDb;
  if (deliveryLeadMs !== undefined) output.deliveryLeadMs = deliveryLeadMs;
  const hasOutput = speechRate !== undefined || volumeDb !== undefined || deliveryLeadMs !== undefined;
  const validated: ValidatedConfigure = {
    sessionPatch: hasSessionField ? sessionPatch : null,
    output: hasOutput ? output : null,
  };
  if (outputSampleRate !== undefined) validated.outputSampleRate = outputSampleRate;
  if (voiceId !== undefined) validated.voiceId = voiceId;
  if (timeoutMs !== undefined) validated.timeoutMs = timeoutMs;
  return validated;
}

// ---------------------------------------------------------------------------
// MossConnection
// ---------------------------------------------------------------------------

export class MossConnection {
  #apiKey: string;

  private readonly baseUrl: string;
  private readonly userId: string;
  private readonly model: string | null;
  private readonly logger: MossLogger | null;
  private readonly timing: Required<MossTimingOptions>;
  private readonly autoPong: boolean;
  private readonly maxBufferedAudioBytes: number;
  private readonly emitter = new EventEmitter();
  /** Non-secret transport/observability counters exposed by getDiagnostics(). */
  private readonly diag = {
    attempted: 0,
    sentOk: 0,
    shedBackpressure: 0,
    sendCallbackError: 0,
    sendThrew: 0,
    notAttached: 0,
    socketClosedOrAbandoned: 0,
    notOpenOrClosing: 0,
    fatal: 0,
    invalidFrame: 0,
    controlSendCallbackError: 0,
    controlSendThrew: 0,
    bufferedAmountMax: 0,
    bufferedAmountLast: 0,
    shedTotalFrames: 0,
    shedTotalBytes: 0,
    shedWindowFrames: 0,
    shedWindowBytes: 0,
    shedWindowStartedAt: null as number | null,
    shedLastWarnAt: 0,
    shedWarnCount: 0,
    shedLastAt: null as number | null,
    shedLastBuffered: null as number | null,
    shedContinuousStartAt: null as number | null,
    shedContinuousMaxMs: 0,
    shedSample: null as {
      at: number;
      socketId: number | null;
      state: MossConnectionState;
      bufferedAmount: number;
      frameBytes: number;
      estimatedMs: number;
    } | null,
    sendCallbackOk: 0,
    sendCallbackLatencyTotalMs: 0,
    sendCallbackLatencyMaxMs: 0,
    events: [] as MossConnectionDiagEvent[],
    timeline: [] as MossConnectionTimelineEvent[],
    reconnectScheduled: 0,
    socketAttempts: 0,
    backoffDelaysMs: [] as number[],
    lastDelayMs: null as number | null,
    lastScheduledAt: null as number | null,
    attachCount: 0,
    reattachCount: 0,
    attachDurationLastMs: null as number | null,
    attachDurationMaxMs: 0,
    lastOpenAt: null as number | null,
    lastCloseAt: null as number | null,
    lastAttachAt: null as number | null,
    pausedAt: null as number | null,
    resumedAt: null as number | null,
    lastPausedMs: null as number | null,
    pauseCount: 0,
    resumeCount: 0,
  };

  private stateValue: MossConnectionState = 'idle';
  private currentSocket: SocketState | null = null;
  private socketSeq = 0;

  private currentSessionId: string | null = null;
  private requestedSessionId: string | null = null;
  private connectRequestedSessionId: string | null = null;
  private sessionExpiredFrom: string | null = null;
  /**
   * The attach rejection that triggered the one-shot fresh-session fallback for
   * the current connect/reconnect cycle. Cleared by a successful attach; used to
   * report "resume rejected + fresh session also failed" when both attempts die.
   */
  private resumeRejection: MossErrorInfo | null = null;
  private hasAttachedOnce = false;
  private lastAttachInfoValue: AttachInfo | null = null;
  private lastUsageValue: SessionUsage | null = null;
  private connectDeferred: ConnectDeferred | null = null;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private explicitClosing = false;
  private closedFlag = false;
  private closePromise: Promise<CloseResult> | null = null;
  private fatalInfo: MossErrorInfo | null = null;
  private pendingCloseAck: { resolve: (usage: SessionUsage | undefined, raw: unknown) => void } | null = null;

  /** Actual downstream PCM16 rate on the current socket (M0 default 48000 until media.configured). */
  private outputSampleRateValue: OutputSampleRate = DEFAULT_OUTPUT_SAMPLE_RATE;
  /** Rate configure() requests when outputSampleRate is omitted (last negotiated or caller default). */
  private desiredOutputSampleRate: OutputSampleRate;
  private taggedMode = false;

  private readonly pendingAppends = new Map<string, PendingAppend>();
  private activeControl: ActiveControl | null = null;
  /**
   * P13: voice ids that failed `change_voice` on this connection. A server
   * rejection (e.g. `voice_unavailable`) is terminal — it is never retried on
   * the same connection; timeout/transport failures are retried at most once
   * (the second failure degrades to the official default without another
   * attempt) so a reconnect can never fall into a voice-change storm.
   */
  private readonly voiceFailures = new Map<string, { terminal: boolean; attempts: number; code: string; message: string }>();
  /**
   * P15: exact `media.output.configure` tuples (speed / volume_db /
   * delivery_lead_ms) that failed on this connection. Same degradation rule as
   * change_voice: a server rejection is terminal immediately; a timeout /
   * transport failure is retried at most once, then terminal — so a reconnect
   * can never turn into an output-configure storm. A different tuple is tried
   * fresh (the user changed the settings).
   */
  private readonly outputFailures = new Map<string, { terminal: boolean; attempts: number; code: string; message: string }>();
  private controlChain: Promise<void> = Promise.resolve();
  private readonly toolWaiters = new Map<string, ToolWaiter>();
  private readonly seenFunctionCalls = new Set<string>();
  /** M1: callId -> responseId of the response the function call arrived in. */
  private readonly toolCallResponseIds = new Map<string, string>();
  /**
   * M1: call ids that were known members of a response round flushed with
   * only a ready subset (toolRoundMaxWaitMs). A late output for such a call
   * is still sent as function_call_output, but it must NOT trigger a second
   * response.create for the same response.
   */
  private readonly lateFlushedToolCalls = new Map<string, string>();
  /** M1: per-responseId aggregation of tool outputs into ONE continuation. */
  private readonly toolResponseRounds = new Map<string, ToolResponseRound>();
  private pendingContext: PendingAudioContext | null = null;
  private readonly contextsByChunkKey = new Map<string, AudioContextEntry>();
  private readonly contextsByRun = new Map<string, AudioContextEntry>();

  constructor(options: MossConnectionOptions) {
    if (!isRecord(options)) throw new TypeError('MossConnection: options object is required');
    const { url, apiKey, userId } = options;
    if (typeof url !== 'string' || url.trim() === '') throw new TypeError('MossConnection: url is required');
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new TypeError('MossConnection: url must be a valid ws:// or wss:// URL');
    }
    if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
      throw new TypeError('MossConnection: url must use ws:// or wss://');
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new TypeError('MossConnection: credentials must not be embedded in the URL (use apiKey)');
    }
    if (typeof apiKey !== 'string' || apiKey.trim() === '') throw new TypeError('MossConnection: apiKey is required');
    if (/[\r\n]/.test(apiKey)) throw new TypeError('MossConnection: apiKey must not contain CR/LF');
    if (typeof userId !== 'string' || userId.trim() === '') throw new TypeError('MossConnection: userId is required');
    if (options.model !== undefined && (typeof options.model !== 'string' || options.model.trim() === '')) {
      throw new TypeError('MossConnection: model must be a non-empty string when provided');
    }
    const defaultRate = options.defaultOutputSampleRate ?? DEFAULT_OUTPUT_SAMPLE_RATE;
    if (!VALID_OUTPUT_SAMPLE_RATES.includes(defaultRate)) {
      throw new TypeError('MossConnection: defaultOutputSampleRate must be 16000, 24000 or 48000');
    }
    const maxBuffered = options.maxBufferedAudioBytes;
    if (maxBuffered !== undefined && (typeof maxBuffered !== 'number' || !Number.isFinite(maxBuffered) || maxBuffered < 0)) {
      throw new TypeError('MossConnection: maxBufferedAudioBytes must be a non-negative number');
    }
    this.#apiKey = apiKey;
    this.baseUrl = url;
    this.userId = userId;
    this.model = options.model ?? null;
    this.logger = isRecord(options.logger) ? (options.logger as MossLogger) : null;
    this.timing = resolveTiming(options);
    this.autoPong = options.autoPong !== false;
    this.maxBufferedAudioBytes = maxBuffered ?? DEFAULT_MAX_BUFFERED_AUDIO_BYTES;
    this.desiredOutputSampleRate = defaultRate;
    this.outputSampleRateValue = DEFAULT_OUTPUT_SAMPLE_RATE;
    this.emitter.setMaxListeners(200);
  }

  // ----- public getters -----------------------------------------------------

  get state(): MossConnectionState {
    return this.stateValue;
  }

  /** Actual server-assigned session id (null before attach / after expiry). */
  get sessionId(): string | null {
    return this.currentSessionId;
  }

  /**
   * Actual downstream sample rate for the current socket: M0 raw default 48000
   * until a media.configure round-trip succeeds on this socket; reset to 48000
   * on every (re)attach.
   */
  get outputSampleRate(): OutputSampleRate {
    return this.outputSampleRateValue;
  }

  get taggedModeEnabled(): boolean {
    return this.taggedMode;
  }

  get lastAttach(): AttachInfo | null {
    return this.lastAttachInfoValue;
  }

  get lastUsage(): SessionUsage | null {
    return this.lastUsageValue;
  }

  get fatalError(): MossErrorInfo | null {
    return this.fatalInfo;
  }

  get timingOptions(): Readonly<Required<MossTimingOptions>> {
    return { ...this.timing };
  }

  /**
   * Snapshot of non-secret uplink/transport diagnostics: send counters and
   * exact drop categories, bufferedAmount high-water mark, backpressure shed
   * samples/continuous duration/window aggregates, ws.send callback latency
   * stats, recent shed/reconnect events and the state/socket/pause timeline.
   * Never includes audio bytes, transcript text, API keys or Authorization.
   * L5: a pure getter — reading diagnostics never mutates bufferedAmountMax,
   * shedContinuousMaxMs or any other counter (continuous duration is derived
   * from the recorded start timestamp, not recorded as a side effect).
   */
  getDiagnostics(): MossConnectionDiagnostics {
    const now = Date.now();
    const sock = this.currentSocket;
    const buffered = this.readBufferedAmount(sock);
    const continuousCurrentMs = this.diag.shedContinuousStartAt === null
      ? 0
      : Math.max(0, now - this.diag.shedContinuousStartAt);
    const callbackSamples = this.diag.sendCallbackOk + this.diag.sendCallbackError;
    return {
      state: this.stateValue,
      socketId: sock?.id ?? null,
      attempted: this.diag.attempted,
      sentOk: this.diag.sentOk,
      shedBackpressure: this.diag.shedBackpressure,
      sendCallbackError: this.diag.sendCallbackError,
      sendThrew: this.diag.sendThrew,
      notAttached: this.diag.notAttached,
      socketClosedOrAbandoned: this.diag.socketClosedOrAbandoned,
      notOpenOrClosing: this.diag.notOpenOrClosing,
      fatal: this.diag.fatal,
      invalidFrame: this.diag.invalidFrame,
      controlSendCallbackError: this.diag.controlSendCallbackError,
      controlSendThrew: this.diag.controlSendThrew,
      bufferedAmount: { max: this.diag.bufferedAmountMax, last: buffered },
      shed: {
        totalFrames: this.diag.shedTotalFrames,
        totalBytes: this.diag.shedTotalBytes,
        estimatedLostMs: Math.round((this.diag.shedTotalBytes / UPLINK_BYTES_PER_MS) * 10) / 10,
        lastAt: this.diag.shedLastAt,
        lastBufferedAmount: this.diag.shedLastBuffered,
        sample: this.diag.shedSample === null ? null : { ...this.diag.shedSample },
        continuousCurrentMs,
        continuousMaxMs: Math.max(this.diag.shedContinuousMaxMs, continuousCurrentMs),
        windowFrames: this.diag.shedWindowFrames,
        windowBytes: this.diag.shedWindowBytes,
        windowStartedAt: this.diag.shedWindowStartedAt,
        warnCount: this.diag.shedWarnCount,
      },
      sendCallback: {
        ok: this.diag.sendCallbackOk,
        error: this.diag.sendCallbackError,
        avgLatencyMs: callbackSamples > 0
          ? Math.round((this.diag.sendCallbackLatencyTotalMs / callbackSamples) * 100) / 100
          : 0,
        maxLatencyMs: this.diag.sendCallbackLatencyMaxMs,
      },
      events: this.diag.events.map((event) => ({ ...event })),
      timeline: this.diag.timeline.map((event) => ({ ...event })),
      reconnects: {
        scheduled: this.diag.reconnectScheduled,
        socketAttempts: this.diag.socketAttempts,
        backoffDelaysMs: [...this.diag.backoffDelaysMs],
        lastDelayMs: this.diag.lastDelayMs,
        lastScheduledAt: this.diag.lastScheduledAt,
        attachCount: this.diag.attachCount,
        reattachCount: this.diag.reattachCount,
        attachDurationLastMs: this.diag.attachDurationLastMs,
        attachDurationMaxMs: this.diag.attachDurationMaxMs,
        lastOpenAt: this.diag.lastOpenAt,
        lastCloseAt: this.diag.lastCloseAt,
        lastAttachAt: this.diag.lastAttachAt,
      },
      paused: {
        pausedAt: this.diag.pausedAt,
        resumedAt: this.diag.resumedAt,
        lastPausedMs: this.diag.lastPausedMs,
        pauseCount: this.diag.pauseCount,
        resumeCount: this.diag.resumeCount,
      },
    };
  }

  private readBufferedAmount(sock: SocketState | null): number {
    if (!sock) return 0;
    try {
      const value = sock.ws.bufferedAmount;
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  private noteBufferedAmount(buffered: number): void {
    this.diag.bufferedAmountLast = buffered;
    if (buffered > this.diag.bufferedAmountMax) this.diag.bufferedAmountMax = buffered;
  }

  private pushDiagEvent(reason: string, extra: { bufferedAmount?: number | null } = {}): void {
    const sock = this.currentSocket;
    const buffered = extra.bufferedAmount !== undefined ? extra.bufferedAmount : this.readBufferedAmount(sock);
    this.diag.events.push({
      at: Date.now(),
      socketId: sock?.id ?? null,
      state: this.stateValue,
      reason,
      bufferedAmount: buffered ?? null,
    });
    while (this.diag.events.length > 64) this.diag.events.shift();
  }

  private pushTimeline(kind: string, fields: Record<string, unknown> = {}): void {
    const sock = this.currentSocket;
    const socketId = typeof fields.socketId === 'number' || fields.socketId === null
      ? fields.socketId
      : sock?.id ?? null;
    this.diag.timeline.push({
      ...fields,
      at: Date.now(),
      kind,
      state: this.stateValue,
      socketId,
    });
    while (this.diag.timeline.length > 200) this.diag.timeline.shift();
  }

  // ----- typed emitter facade ------------------------------------------------

  on<K extends keyof MossConnectionEvents>(event: K, listener: (payload: MossConnectionEvents[K]) => void): this;
  on(event: string, listener: (payload: any) => void): this;
  on(event: string, listener: (payload: any) => void): this {
    this.emitter.on(event, listener as (...args: any[]) => void);
    return this;
  }

  once<K extends keyof MossConnectionEvents>(event: K, listener: (payload: MossConnectionEvents[K]) => void): this;
  once(event: string, listener: (payload: any) => void): this;
  once(event: string, listener: (payload: any) => void): this {
    this.emitter.once(event, listener as (...args: any[]) => void);
    return this;
  }

  off<K extends keyof MossConnectionEvents>(event: K, listener: (payload: MossConnectionEvents[K]) => void): this;
  off(event: string, listener: (payload: any) => void): this;
  off(event: string, listener: (payload: any) => void): this {
    this.emitter.off(event, listener as (...args: any[]) => void);
    return this;
  }

  addListener<K extends keyof MossConnectionEvents>(event: K, listener: (payload: MossConnectionEvents[K]) => void): this;
  addListener(event: string, listener: (payload: any) => void): this;
  addListener(event: string, listener: (payload: any) => void): this {
    return this.on(event as keyof MossConnectionEvents, listener);
  }

  removeListener<K extends keyof MossConnectionEvents>(event: K, listener: (payload: MossConnectionEvents[K]) => void): this;
  removeListener(event: string, listener: (payload: any) => void): this;
  removeListener(event: string, listener: (payload: any) => void): this {
    return this.off(event as keyof MossConnectionEvents, listener);
  }

  removeAllListeners(event?: keyof MossConnectionEvents): this {
    if (event === undefined) this.emitter.removeAllListeners();
    else this.emitter.removeAllListeners(event);
    return this;
  }

  listenerCount(event: keyof MossConnectionEvents): number {
    return this.emitter.listenerCount(event);
  }

  // ----- logging (secret-safe) ----------------------------------------------

  private scrub(text: string): string {
    if (typeof text !== 'string') return '';
    const secret = this.#apiKey;
    let out = text;
    if (secret) {
      const variants = new Set<string>([secret]);
      try {
        const encoded = encodeURIComponent(secret);
        if (encoded !== '') variants.add(encoded);
      } catch {
        /* ignore */
      }
      try {
        const jsonEscaped = JSON.stringify(secret);
        if (typeof jsonEscaped === 'string' && jsonEscaped.length >= 2) variants.add(jsonEscaped.slice(1, -1));
      } catch {
        /* ignore */
      }
      for (const variant of variants) {
        if (variant !== '') out = out.split(variant).join('[redacted]');
      }
    }
    out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
    out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]+/gi, 'Basic [redacted]');
    return out;
  }

  /** Recursively scrub every string and redact secret-named fields; bounded depth and cycle-safe. */
  private sanitize(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
    if (typeof value === 'string') return this.scrub(value);
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value !== 'object') return undefined;
    if (depth > 6) return '[object]';
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    if (Array.isArray(value)) {
      const items = value.length > 4096 ? value.slice(0, 4096) : value;
      return items.map((item) => this.sanitize(item, depth + 1, seen));
    }
    if (Buffer.isBuffer(value)) return `[buffer ${value.length}]`;
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return '[binary]';
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELD_RE.test(key)) out[key] = '[redacted]';
      else out[key] = this.sanitize(val, depth + 1, seen);
    }
    return out;
  }

  /**
   * Sanitized, optionally allow-listed copy of a server payload for outward
   * `raw` fields. Only whitelisted top-level keys survive; nested strings and
   * secret-named fields are still scrubbed/redacted recursively.
   */
  private safeRaw(value: unknown, allowed?: readonly string[]): Record<string, unknown> | undefined {
    try {
      const sanitized = this.sanitize(value, 0);
      if (!isRecord(sanitized)) return undefined;
      if (allowed === undefined) return sanitized;
      const out: Record<string, unknown> = {};
      for (const key of allowed) {
        if (Object.prototype.hasOwnProperty.call(sanitized, key)) out[key] = sanitized[key];
      }
      return out;
    } catch {
      return undefined;
    }
  }

  private sanitizeFrame(frame: FrameInfo): FrameInfo {
    return {
      action: this.scrub(frame.action),
      data: this.sanitize(frame.data, 0) ?? null,
      raw: this.safeRaw(frame.raw) ?? {},
    };
  }

  /** Sanitized server error handed to callers / control round-trips. */
  private makeServerError(code: string, message: string, raw?: unknown): MossServerError {
    const safeCode = this.scrub(typeof code === 'string' && code !== '' ? code : 'unknown_error');
    const safeMessage = this.scrub(typeof message === 'string' ? message : '');
    if (raw === undefined) return new MossServerError(safeCode, safeMessage);
    const safe = this.safeRaw(raw, SERVER_RAW_KEYS);
    return safe === undefined ? new MossServerError(safeCode, safeMessage) : new MossServerError(safeCode, safeMessage, safe);
  }

  private resetOutputSampleRate(): void {
    this.outputSampleRateValue = DEFAULT_OUTPUT_SAMPLE_RATE;
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void {
    const logger = this.logger;
    if (!logger) return;
    try {
      const fn = logger[level];
      if (typeof fn !== 'function') return;
      const safeMessage = this.scrub(message);
      if (meta === undefined) fn.call(logger, safeMessage);
      else fn.call(logger, safeMessage, this.sanitize(meta) as Record<string, unknown>);
    } catch {
      /* a broken logger must never break the transport */
    }
  }

  private safeEmit<K extends keyof MossConnectionEvents>(event: K, payload: MossConnectionEvents[K]): void {
    if (event === 'error' && this.emitter.listenerCount('error') === 0) {
      this.log('warn', 'MossConnection error (no error listener attached)', { error: payload as unknown as Record<string, unknown> });
      return;
    }
    try {
      this.emitter.emit(event, payload);
    } catch (err) {
      this.log('error', 'MossConnection event listener threw', { event: String(event), message: errorMessage(err) });
    }
  }

  private emitError(info: MossErrorInfo): void {
    const safe = this.scrubErrorInfo(info);
    this.log(safe.recoverable ? 'warn' : 'error', `MossConnection error: ${safe.kind}`, {
      kind: safe.kind,
      code: safe.code,
      status: safe.status,
      closeCode: safe.closeCode,
      closeReason: safe.closeReason,
      message: safe.message,
    });
    this.safeEmit('error', safe);
  }

  /**
   * Scrub the MOSS key (and bearer-shaped text) out of every error message /
   * close reason BEFORE it is logged or emitted to upper layers, and sanitize
   * the raw server payload. A server or socket error string can echo request
   * headers or the presented key, so the emitted copy must never carry it.
   */
  private scrubErrorInfo(info: MossErrorInfo): MossErrorInfo {
    const out: MossErrorInfo = {
      ...info,
      message: typeof info.message === 'string' ? this.scrub(info.message) : info.message,
    };
    if (typeof info.code === 'string') out.code = this.scrub(info.code);
    if (typeof info.closeReason === 'string') out.closeReason = this.scrub(info.closeReason);
    if (out.raw !== undefined) {
      const safe = this.safeRaw(info.raw, SERVER_RAW_KEYS);
      if (safe === undefined) delete out.raw;
      else out.raw = safe;
    }
    return out;
  }

  private setState(next: MossConnectionState): void {
    if (this.stateValue === next) return;
    const prev = this.stateValue;
    this.stateValue = next;
    const at = Date.now();
    const sock = this.currentSocket;
    const wasAttached = sock?.attached === true || this.hasAttachedOnce;
    // State transitions are info-level so a timeline exists in Host logs even
    // when debug logging is disabled by default.
    this.log('info', 'MossConnection state changed', {
      from: prev,
      to: next,
      at,
      socketId: sock?.id ?? null,
      wasAttached,
    });
    this.pushTimeline('state', { from: prev, to: next, wasAttached });
    this.safeEmit('state', next);
  }

  // ----- URL / socket helpers ------------------------------------------------

  private buildUrl(): string {
    const url = new URL(this.baseUrl);
    if (this.model !== null) url.searchParams.set('model', this.model);
    url.searchParams.set('user', this.userId);
    return url.toString();
  }

  private sendOnSocket(sock: SocketState, frame: Record<string, unknown>): boolean {
    if (sock.ws.readyState !== WS_OPEN) return false;
    const action = typeof frame.action === 'string' ? frame.action : null;
    try {
      sock.ws.send(JSON.stringify(frame), {}, (err?: Error | null) => {
        if (err) {
          this.diag.controlSendCallbackError += 1;
          this.log('warn', 'MossConnection send failed', {
            action,
            message: errorMessage(err),
            count: this.diag.controlSendCallbackError,
          });
        }
      });
      return true;
    } catch (err) {
      this.diag.controlSendThrew += 1;
      this.log('warn', 'MossConnection send threw', {
        action,
        message: errorMessage(err),
        count: this.diag.controlSendThrew,
      });
      return false;
    }
  }

  /** Send a JSON frame on the current, attached socket (unless allowUnattached). */
  private rawSendJson(frame: Record<string, unknown>, opts: { allowUnattached?: boolean } = {}): boolean {
    const sock = this.currentSocket;
    if (!sock || sock.closed || sock.abandoned || sock.ws.readyState !== WS_OPEN) return false;
    if (this.fatalInfo || this.explicitClosing || this.closedFlag) return false;
    if (!sock.attached && opts.allowUnattached !== true) return false;
    return this.sendOnSocket(sock, frame);
  }

  // ----- connect ---------------------------------------------------------------

  /**
   * Open the upstream connection and attach with `memory_scope: 'user'` and
   * `delegation: { type: 'client' }`. Resolves on the first `session_attached`
   * (after any automatic retries). Rejects on fatal errors or explicit close.
   */
  connect(sessionId?: string): Promise<AttachInfo> {
    if (this.closePromise || this.explicitClosing || this.closedFlag) {
      return Promise.reject(new MossConnectionError('closed', 'MossConnection is closed'));
    }
    if (this.fatalInfo) {
      return Promise.reject(new MossConnectionError(this.fatalInfo.code ?? this.fatalInfo.kind, this.fatalInfo.message, this.fatalInfo));
    }
    const requested = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
    if (this.connectDeferred) {
      if (!this.connectDeferred.settled) {
        // In-flight: same (or omitted) session id is idempotent; a different one is an explicit conflict.
        if (requested !== null && requested !== this.connectRequestedSessionId) {
          return Promise.reject(
            new MossConnectionError(
              'connect_in_progress',
              'a connection attempt for a different requested session id is already in progress',
            ),
          );
        }
        return this.connectDeferred.promise;
      }
      // Already attached: connect() / connect(currentSessionId) stays idempotent, but a different
      // requested session id must not be silently ignored.
      const activeId = this.currentSessionId ?? this.connectRequestedSessionId;
      if (requested !== null && requested !== activeId) {
        return Promise.reject(
          new MossConnectionError(
            'already_connected',
            'MossConnection is already attached; a different requested session id requires close() first',
          ),
        );
      }
      return this.connectDeferred.promise;
    }
    this.requestedSessionId = requested;
    this.connectRequestedSessionId = requested;
    let resolveFn!: (value: AttachInfo) => void;
    let rejectFn!: (err: unknown) => void;
    const promise = new Promise<AttachInfo>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    this.connectDeferred = { promise, resolve: resolveFn, reject: rejectFn, settled: false };
    this.startSocketAttempt();
    return promise;
  }

  private resolveConnect(info: AttachInfo): void {
    const deferred = this.connectDeferred;
    if (!deferred || deferred.settled) return;
    deferred.settled = true;
    deferred.resolve(info);
  }

  private rejectConnect(err: unknown): void {
    const deferred = this.connectDeferred;
    if (!deferred || deferred.settled) return;
    deferred.settled = true;
    deferred.reject(err);
  }

  /**
   * A new call resumes the session recorded in manager-state. The service binds
   * a session to the `user` query identity that created it, and answers a
   * resume under a different `user` with WS close 1008 and NO error frame. A
   * rejected resume is therefore not immediately fatal: abandon the rejected
   * socket, forget the rejected session id and open ONE new socket that asks
   * for a brand-new session (`session_id: null`).
   *
   * The fresh attempt is the last resort. Once a socket sends
   * `session_id: null` (`sentSessionId === null`) a rejection is fatal, so this
   * fallback can never loop: each connect/reconnect cycle falls back at most
   * once, and a fallback that succeeds is followed by ordinary reconnects to
   * the newly assigned session id.
   *
   * Returns true when the fallback socket was started (the rejected attempt is
   * NOT fatal and nothing must be emitted for it besides the warn log/timeline).
   */
  private tryFreshSessionFallback(sock: SocketState, rejection: MossErrorInfo): boolean {
    // Called from the close handler after it has already cleared currentSocket;
    // there the socket is marked closed and no replacement socket exists yet.
    const fromCloseHandler = sock.closed && this.currentSocket === null;
    if (sock !== this.currentSocket && !fromCloseHandler) return false;
    if (this.explicitClosing || this.closedFlag || this.fatalInfo || this.closePromise) return false;
    if (sock.attached) return false;
    const rejectedSessionId = sock.sentSessionId;
    // Already a fresh-session attempt: never fall back from the fallback itself.
    if (rejectedSessionId === null) return false;
    const safe = this.scrubErrorInfo(rejection);
    this.resumeRejection = safe;
    this.sessionExpiredFrom = rejectedSessionId;
    // Forget the rejected id: the fallback socket below, and any ordinary
    // reconnect before a successful attach, must ask for a fresh session too.
    this.currentSessionId = null;
    this.requestedSessionId = null;
    this.connectRequestedSessionId = null;
    this.resetOutputSampleRate();
    sock.abandoned = true;
    this.clearSocketTimers(sock);
    this.currentSocket = null;
    try {
      sock.ws.terminate();
    } catch {
      /* ignore */
    }
    this.pushTimeline('attach_resume_rejected', {
      socketId: sock.id,
      fromSessionId: rejectedSessionId,
      retry: 'fresh_session',
      kind: safe.kind,
      code: safe.code ?? null,
      closeCode: safe.closeCode ?? null,
      message: safe.message,
      reconnecting: this.hasAttachedOnce,
    });
    this.log('warn', 'MossConnection resume of existing session rejected; retrying once with a fresh session (session_id: null)', {
      socketId: sock.id,
      fromSessionId: rejectedSessionId,
      kind: safe.kind,
      code: safe.code ?? null,
      closeCode: safe.closeCode ?? null,
      message: safe.message,
      reconnecting: this.hasAttachedOnce,
    });
    this.startSocketAttempt();
    return true;
  }

  /**
   * When the one-shot fresh-session retry is rejected as well, surface the
   * ORIGINAL resume rejection (kind/code/close details) to the caller and make
   * the message name both failures. A socket that never asked to resume (a
   * first fresh attach, or a rejection with no prior fallback) is unchanged.
   */
  private withResumeRejection(info: MossErrorInfo, sock: SocketState): MossErrorInfo {
    const prior = this.resumeRejection;
    if (prior === null || sock.sentSessionId !== null) return info;
    const priorCode = prior.code ?? prior.kind;
    const freshCode = info.code ?? info.kind;
    return {
      ...info,
      kind: prior.kind,
      code: prior.code ?? info.code,
      closeCode: prior.closeCode ?? info.closeCode,
      closeReason: prior.closeReason ?? info.closeReason,
      raw: prior.raw ?? info.raw,
      recoverable: false,
      message: `resume rejected (${priorCode}: ${prior.message || 'attach rejected'}); fresh session retry also failed (${freshCode}: ${info.message || 'attach rejected'})`,
    };
  }

  private startSocketAttempt(): void {
    if (this.closedFlag || this.fatalInfo || this.explicitClosing || this.closePromise) return;
    if (this.currentSocket && !this.currentSocket.closed) return;
    this.diag.socketAttempts += 1;
    this.setState(this.hasAttachedOnce ? 'reconnecting' : 'connecting');
    let ws: WsLike;
    try {
      ws = new WebSocketImpl(this.buildUrl(), {
        headers: { Authorization: `Bearer ${this.#apiKey}` },
        followRedirects: false,
        handshakeTimeout: this.timing.connectTimeoutMs,
        maxPayload: 32 * 1024 * 1024,
        autoPong: this.autoPong,
        perMessageDeflate: false,
      });
    } catch (err) {
      this.log('error', 'MossConnection could not create WebSocket', { message: errorMessage(err) });
      this.emitError({ kind: 'network', code: 'socket_create_failed', message: this.scrub(errorMessage(err)), recoverable: true });
      this.scheduleReconnect({});
      return;
    }
    const sock: SocketState = {
      id: ++this.socketSeq,
      createdAt: Date.now(),
      ws,
      opened: false,
      attached: false,
      closed: false,
      errored: false,
      abandoned: false,
      upgradeHandled: false,
      sentSessionId: null,
      changeFrom: null,
    };
    this.currentSocket = sock;
    this.log('debug', 'MossConnection opening upstream socket', {
      socketId: sock.id,
      attempt: this.attempt + 1,
      reconnecting: this.hasAttachedOnce,
      url: this.scrub(this.buildUrl()),
    });
    ws.on('open', () => this.onSocketOpen(sock));
    ws.on('message', (data: unknown, isBinary: boolean) => this.onSocketMessage(sock, data, isBinary));
    ws.on('unexpected-response', (req: unknown, res: unknown) => this.onUnexpectedResponse(sock, req, res));
    ws.on('error', (err: unknown) => this.onSocketError(sock, err));
    ws.on('close', (code: number, reason: unknown) => this.onSocketClose(sock, code, reason));
  }

  private onSocketOpen(sock: SocketState): void {
    if (sock !== this.currentSocket || this.explicitClosing || this.closedFlag || this.fatalInfo) {
      try {
        sock.ws.close(1000);
      } catch {
        /* ignore */
      }
      return;
    }
    sock.opened = true;
    sock.openedAt = Date.now();
    this.diag.lastOpenAt = sock.openedAt;
    const openDelayMs = Math.max(0, sock.openedAt - sock.createdAt);
    this.pushTimeline('socket_open', {
      attempt: this.diag.socketAttempts,
      reconnecting: this.hasAttachedOnce,
      openDelayMs,
    });
    this.log('info', 'MossConnection socket open', {
      socketId: sock.id,
      at: sock.openedAt,
      attempt: this.diag.socketAttempts,
      reconnecting: this.hasAttachedOnce,
      openDelayMs,
    });
    const sessionId = this.currentSessionId ?? this.requestedSessionId ?? null;
    sock.sentSessionId = sessionId;
    sock.changeFrom = this.sessionExpiredFrom;
    sock.attachTimer = setTimeout(() => this.onAttachTimeout(sock), this.timing.attachTimeoutMs);
    unrefTimer(sock.attachTimer);
    this.sendOnSocket(sock, {
      action: 'attach_session',
      session_id: sessionId,
      memory_scope: 'user',
      delegation: { type: 'client' },
    });
    this.log('debug', 'MossConnection attach_session sent', { socketId: sock.id, sessionId, reconnecting: this.hasAttachedOnce });
  }

  private onAttachTimeout(sock: SocketState): void {
    sock.attachTimer = undefined;
    if (sock !== this.currentSocket || sock.closed || sock.attached || sock.attachRejected) return;
    if (this.explicitClosing || this.closedFlag || this.fatalInfo) return;
    sock.errored = true;
    this.emitError({
      kind: 'network',
      code: 'attach_timeout',
      message: `no session_attached within ${this.timing.attachTimeoutMs}ms`,
      recoverable: true,
    });
    try {
      sock.ws.terminate();
    } catch {
      /* ignore */
    }
  }

  private onUnexpectedResponse(sock: SocketState, req: unknown, res: unknown): void {
    if (sock !== this.currentSocket || sock.upgradeHandled) {
      try {
        (req as { destroy?: () => void } | null)?.destroy?.();
      } catch {
        /* ignore */
      }
      return;
    }
    sock.upgradeHandled = true;
    const response = res as {
      statusCode?: number;
      on?: (event: string, cb: (...args: any[]) => void) => unknown;
      destroy?: () => void;
    } | null;
    const request = req as { destroy?: () => void; abort?: () => void; setTimeout?: (ms: number) => void } | null;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bodyTimeoutMs =
      this.timing.connectTimeoutMs > 0 ? this.timing.connectTimeoutMs : MOSS_DEFAULT_TIMING.connectTimeoutMs;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      const status = typeof response?.statusCode === 'number' ? response.statusCode : 0;
      const text = Buffer.concat(chunks).toString('utf8');
      const parsed = safeJsonParse(text);
      const errObj = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
      const fallbackCode =
        status === 429
          ? 'rate_limited'
          : status >= 300 && status < 400
            ? 'redirect_not_allowed'
            : `http_${status}`;
      const code = str(errObj?.code) ?? str(errObj?.type) ?? fallbackCode;
      let message = str(errObj?.message) ?? (text.length > 0 ? text.slice(0, 200) : `HTTP ${status}`);
      if (timedOut) message = `HTTP ${status} response body timed out after ${bodyTimeoutMs}ms`;
      else if (truncated && message.length > 200) message = message.slice(0, 200);
      try {
        request?.destroy?.();
      } catch {
        /* ignore */
      }
      try {
        response?.destroy?.();
      } catch {
        /* ignore */
      }
      try {
        sock.ws.terminate();
      } catch {
        /* ignore */
      }
      this.onUpgradeFailure(sock, status, this.scrub(code), this.scrub(message));
    };
    if (!response || typeof response.on !== 'function') {
      finish();
      return;
    }
    // Disable ws/http's own handshake timer on this request: our bounded body timer below owns
    // the timeout from here, otherwise ws would abort first and its error/close are ignored here.
    try {
      request?.setTimeout?.(0);
    } catch {
      /* ignore */
    }
    timer = setTimeout(() => {
      timedOut = true;
      finish();
    }, bodyTimeoutMs);
    unrefTimer(timer);
    response.on('data', (chunk: unknown) => {
      if (finished) return;
      const buf = toBuffer(chunk);
      if (totalBytes + buf.length > MAX_UPGRADE_ERROR_BODY_BYTES) {
        const remain = Math.max(0, MAX_UPGRADE_ERROR_BODY_BYTES - totalBytes);
        if (remain > 0) chunks.push(buf.subarray(0, remain));
        totalBytes = MAX_UPGRADE_ERROR_BODY_BYTES;
        truncated = true;
        finish();
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
    });
    response.on('end', finish);
    response.on('close', finish);
    response.on('error', finish);
  }

  private onUpgradeFailure(sock: SocketState, status: number, code: string, message: string): void {
    if (sock !== this.currentSocket) return;
    this.currentSocket = null;
    if (this.explicitClosing || this.closedFlag || this.fatalInfo) return;
    const safeCode = this.scrub(code);
    const safeMessage = this.scrub(message);
    if (status === 429) {
      this.log('warn', 'MossConnection upgrade rejected with HTTP 429', { code: safeCode, message: safeMessage });
      this.scheduleReconnect({ rateLimited: true, status: 429, code: safeCode, message: safeMessage });
      return;
    }
    if (status === 401 || status === 403) {
      const info: MossErrorInfo = {
        kind: 'auth',
        code: safeCode,
        message: safeMessage,
        status,
        recoverable: false,
        raw: { status, code: safeCode, message: safeMessage },
      };
      this.emitError(info);
      this.emitFatal(info);
      return;
    }
    if (status >= 500 && status < 600) {
      const info: MossErrorInfo = {
        kind: 'network',
        code: safeCode,
        message: safeMessage,
        status,
        recoverable: true,
        raw: { status, code: safeCode, message: safeMessage },
      };
      this.emitError(info);
      this.scheduleReconnect({});
      return;
    }
    // 2xx (not 101), 3xx redirects (not followed) and other 4xx are permanent:
    // never retry them forever as a recoverable network failure.
    if (status >= 200) {
      const info: MossErrorInfo = {
        kind: 'http',
        code: safeCode,
        message: safeMessage,
        status,
        recoverable: false,
        raw: { status, code: safeCode, message: safeMessage },
      };
      this.emitError(info);
      this.emitFatal(info);
      return;
    }
    const info: MossErrorInfo = {
      kind: 'network',
      code: safeCode,
      message: safeMessage,
      status,
      recoverable: true,
      raw: { status, code: safeCode, message: safeMessage },
    };
    this.emitError(info);
    this.scheduleReconnect({});
  }

  private onSocketError(sock: SocketState, err: unknown): void {
    if (sock !== this.currentSocket) return;
    if (sock.upgradeHandled || sock.closed || sock.errored || sock.abandoned) return;
    if (this.explicitClosing || this.closedFlag || this.fatalInfo) return;
    sock.errored = true;
    this.stopHeartbeat(sock);
    const code = errorCode(err) ?? 'network_error';
    const info: MossErrorInfo = { kind: 'network', code, message: this.scrub(errorMessage(err)), recoverable: true };
    this.log('warn', 'MossConnection socket error', { socketId: sock.id, code, message: info.message });
    this.emitError(info);
    // ws always follows an 'error' event with 'close'; the close handler schedules the reconnect.
  }

  private clearSocketTimers(sock: SocketState): void {
    if (sock.attachTimer !== undefined) {
      clearTimeout(sock.attachTimer);
      sock.attachTimer = undefined;
    }
    if (sock.attachRejectTimer !== undefined) {
      clearTimeout(sock.attachRejectTimer);
      sock.attachRejectTimer = undefined;
    }
    this.stopHeartbeat(sock);
  }

  private onSocketClose(sock: SocketState, code: number, reasonBuf: unknown): void {
    const reason = typeof reasonBuf === 'string' ? reasonBuf : Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : reasonBuf ? String(reasonBuf) : '';
    sock.closed = true;
    sock.closeCode = code;
    sock.closeReason = this.scrub(reason);
    this.clearSocketTimers(sock);
    const wasCurrent = this.currentSocket === sock;
    if (wasCurrent) this.currentSocket = null;
    if (!wasCurrent) return;
    this.resetOutputSampleRate();
    if (sock.upgradeHandled) return;
    const closedAt = Date.now();
    this.diag.lastCloseAt = closedAt;
    this.pushTimeline('socket_close', {
      socketId: sock.id,
      code,
      reason: this.scrub(reason),
      attached: sock.attached,
      socketAgeMs: Math.max(0, closedAt - sock.createdAt),
    });
    this.pushDiagEvent('socket_close', { bufferedAmount: this.readBufferedAmount(sock) });
    this.log('info', 'MossConnection socket closed', {
      socketId: sock.id,
      at: closedAt,
      code,
      reason: this.scrub(reason),
      attached: sock.attached,
    });
    if (this.explicitClosing || this.closePromise) return;
    if (this.fatalInfo) return;
    this.failActiveControl(new MossConnectionError('disconnected', 'upstream connection lost while waiting for a reply'));
    this.failToolWaiters('disconnected');
    if (sock.attachRejected) {
      const rejected = sock.attachRejected;
      const base: MossErrorInfo =
        code === 1008
          ? {
              kind: 'auth',
              code: rejected.code,
              message: rejected.message || reason || 'attach rejected',
              closeCode: code,
              closeReason: reason || undefined,
              recoverable: false,
              raw: { code: rejected.code, message: rejected.message },
            }
          : {
              kind: 'attach-rejected',
              code: rejected.code,
              message: rejected.message || `attach rejected (close ${code})`,
              closeCode: code,
              closeReason: reason || undefined,
              recoverable: false,
              raw: { code: rejected.code, message: rejected.message },
            };
      // Rejected resume: try ONE brand-new session before surfacing a fatal error.
      if (this.tryFreshSessionFallback(sock, base)) return;
      this.emitFatal(this.withResumeRejection(base, sock));
      return;
    }
    if (code === 1008) {
      const base: MossErrorInfo = {
        kind: 'auth',
        code: 'invalid_attach_request',
        message: reason ? `WebSocket closed (1008 ${reason})` : 'WebSocket closed (1008)',
        closeCode: 1008,
        closeReason: reason || undefined,
        recoverable: false,
      };
      // The real service rejects a cross-user resume with this bare 1008 close
      // and NO attach-stage error frame: fall back to a fresh session here too.
      if (this.tryFreshSessionFallback(sock, base)) return;
      const info = this.withResumeRejection(base, sock);
      this.emitError(info);
      this.emitFatal(info);
      return;
    }
    if (!sock.errored) {
      const info: MossErrorInfo = {
        kind: 'network',
        code: code === 1001 && reason === 'parked' ? 'parked' : code === 1006 ? 'connection_lost' : `ws_close_${code}`,
        message: `WebSocket closed (${code}${reason ? ` ${reason}` : ''})`,
        closeCode: code,
        closeReason: reason || undefined,
        recoverable: true,
      };
      this.emitError(info);
    }
    this.scheduleReconnect({});
  }

  private scheduleReconnect(info: { rateLimited?: boolean; status?: number; code?: string; message?: string }): void {
    if (this.explicitClosing || this.closedFlag || this.fatalInfo || this.closePromise) return;
    if (this.reconnectTimer !== null) return;
    if (this.currentSocket && !this.currentSocket.closed) return;
    this.attempt += 1;
    const rateLimited = info.rateLimited === true;
    const delayMs = rateLimited
      ? computeBackoffDelay(this.attempt, this.timing.initialBackoffMs, this.timing.maxRateLimitBackoffMs)
      : computeBackoffDelay(this.attempt, this.timing.initialBackoffMs, this.timing.maxBackoffMs);
    const scheduledAt = Date.now();
    this.diag.reconnectScheduled += 1;
    this.diag.lastDelayMs = delayMs;
    this.diag.lastScheduledAt = scheduledAt;
    this.diag.backoffDelaysMs.push(delayMs);
    while (this.diag.backoffDelaysMs.length > 64) this.diag.backoffDelaysMs.shift();
    this.pushDiagEvent('reconnect_scheduled');
    this.pushTimeline('reconnect_scheduled', {
      socketId: this.currentSocket?.id ?? null,
      attempt: this.attempt,
      delayMs,
      rateLimited,
      scheduledAt,
    });
    if (rateLimited) {
      const payload: RateLimitedInfo = {
        status: 429,
        code: this.scrub(info.code ?? 'rate_limited'),
        message: info.message !== undefined ? this.scrub(info.message) : undefined,
        attempt: this.attempt,
        delayMs,
        maxDelayMs: this.timing.maxRateLimitBackoffMs,
      };
      this.log('warn', 'MossConnection rate limited; backing off', {
        attempt: payload.attempt,
        delayMs,
        code: payload.code,
        count: this.diag.reconnectScheduled,
      });
      this.safeEmit('rate-limited', payload);
    } else {
      this.log('info', 'MossConnection reconnect scheduled', {
        attempt: this.attempt,
        delayMs,
        count: this.diag.reconnectScheduled,
        socketId: this.currentSocket?.id ?? null,
        at: scheduledAt,
      });
    }
    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.explicitClosing || this.closedFlag || this.fatalInfo) return;
      this.startSocketAttempt();
    }, delayMs);
    unrefTimer(this.reconnectTimer);
  }

  private emitFatal(info: MossErrorInfo): void {
    if (this.fatalInfo) return;
    const safe = this.scrubErrorInfo(info);
    this.fatalInfo = safe;
    this.log('error', 'MossConnection fatal error', {
      kind: safe.kind,
      code: safe.code,
      status: safe.status,
      closeCode: safe.closeCode,
      closeReason: safe.closeReason,
      message: safe.message,
    });
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const sock = this.currentSocket;
    this.currentSocket = null;
    if (sock) {
      this.clearSocketTimers(sock);
      try {
        sock.ws.terminate();
      } catch {
        /* ignore */
      }
    }
    const err = new MossConnectionError(safe.code ?? safe.kind, safe.message, safe);
    this.failActiveControl(err);
    this.failToolWaiters('fatal');
    this.failAllAppends();
    this.pendingCloseAck = null;
    this.closedFlag = true;
    this.setState('closed');
    this.safeEmit('fatal', safe);
    this.rejectConnect(err);
  }

  private markSessionExpired(code: string, message: string): void {
    const sock = this.currentSocket;
    if (!sock || sock.closed) return;
    this.log('warn', 'MossConnection session expired; reconnecting with a fresh session', {
      code: this.scrub(code),
      message: this.scrub(message),
    });
    this.sessionExpiredFrom = this.currentSessionId ?? this.sessionExpiredFrom;
    this.currentSessionId = null;
    // Never fall back to an older requested id (e.g. connect('A') was assigned 'B' and B then expired).
    this.requestedSessionId = null;
    this.connectRequestedSessionId = null;
    this.resetOutputSampleRate();
    sock.abandoned = true;
    sock.errored = true; // session-expired error already emitted; suppress a duplicate network error on close
    try {
      sock.ws.terminate();
    } catch {
      /* ignore */
    }
  }

  // ----- heartbeat ------------------------------------------------------------

  private startHeartbeat(sock: SocketState): void {
    this.stopHeartbeat(sock);
    this.scheduleHeartbeatTick(sock);
  }

  private scheduleHeartbeatTick(sock: SocketState): void {
    if (this.timing.heartbeatIntervalMs <= 0) return;
    if (sock !== this.currentSocket || sock.closed || this.explicitClosing || this.closedFlag || this.fatalInfo) return;
    sock.heartbeatTimer = setTimeout(() => this.onHeartbeatTick(sock), this.timing.heartbeatIntervalMs);
    unrefTimer(sock.heartbeatTimer);
  }

  private onHeartbeatTick(sock: SocketState): void {
    sock.heartbeatTimer = undefined;
    if (sock !== this.currentSocket || sock.closed || this.explicitClosing || this.closedFlag || this.fatalInfo) return;
    if (sock.ws.readyState !== WS_OPEN || !sock.attached) {
      this.scheduleHeartbeatTick(sock);
      return;
    }
    if (sock.pongTimer === undefined) {
      // Strictly increasing so a late pong for an older ping can never match this one.
      const timestamp = Math.max(Date.now(), (sock.pendingPingTimestamp ?? 0) + 1);
      const sent = this.sendOnSocket(sock, { action: 'ping', timestamp });
      if (sent) {
        sock.pendingPingTimestamp = timestamp;
        sock.pongTimer = setTimeout(() => this.onPongTimeout(sock), this.timing.heartbeatTimeoutMs);
        unrefTimer(sock.pongTimer);
      }
    }
    this.scheduleHeartbeatTick(sock);
  }

  private onPongTimeout(sock: SocketState): void {
    sock.pongTimer = undefined;
    sock.pendingPingTimestamp = undefined;
    if (sock !== this.currentSocket || sock.closed || this.explicitClosing || this.closedFlag || this.fatalInfo) return;
    sock.errored = true; // already reporting the heartbeat error; suppress a generic close error
    this.stopHeartbeat(sock);
    this.log('warn', 'MossConnection application heartbeat timed out', { timeoutMs: this.timing.heartbeatTimeoutMs });
    this.emitError({
      kind: 'heartbeat-timeout',
      code: 'pong_timeout',
      message: `no application pong within ${this.timing.heartbeatTimeoutMs}ms`,
      recoverable: true,
    });
    try {
      sock.ws.terminate();
    } catch {
      /* ignore */
    }
  }

  private stopHeartbeat(sock: SocketState): void {
    if (sock.heartbeatTimer !== undefined) {
      clearTimeout(sock.heartbeatTimer);
      sock.heartbeatTimer = undefined;
    }
    if (sock.pongTimer !== undefined) {
      clearTimeout(sock.pongTimer);
      sock.pongTimer = undefined;
    }
    sock.pendingPingTimestamp = undefined;
  }

  // ----- inbound frames -------------------------------------------------------

  private onSocketMessage(sock: SocketState, data: unknown, isBinary: boolean): void {
    if (sock !== this.currentSocket || sock.closed || sock.abandoned) return;
    if (isBinary) {
      this.handleBinaryAudio(toBuffer(data));
      return;
    }
    const text = toBuffer(data).toString('utf8');
    const parsed = safeJsonParse(text);
    if (!isRecord(parsed)) {
      this.log('warn', 'MossConnection ignoring non-JSON upstream frame', { bytes: Buffer.byteLength(text, 'utf8') });
      return;
    }
    const action = str(parsed.action) ?? str(parsed.type);
    if (!action) {
      this.log('debug', 'MossConnection ignoring upstream frame without action');
      return;
    }
    const frameInfo: FrameInfo = { action, data: parsed.data ?? null, raw: parsed };
    this.safeEmit('frame', this.sanitizeFrame(frameInfo));
    const dataObj: Record<string, unknown> = isRecord(parsed.data) ? parsed.data : {};
    try {
      this.dispatchFrame(action, dataObj, frameInfo, sock);
    } catch (err) {
      this.log('error', 'MossConnection failed to handle upstream frame', { action, message: errorMessage(err) });
      this.emitError({ kind: 'protocol', code: 'frame_handler_error', message: errorMessage(err), recoverable: true, raw: frameInfo.raw });
    }
  }

  private dispatchFrame(action: string, d: Record<string, unknown>, frame: FrameInfo, sock: SocketState): void {
    switch (action) {
      case 'session_attached':
        this.onAttachAck(d, frame);
        return;
      case 'error':
        this.handleErrorFrame(d, frame);
        return;
      case 'session.updated': {
        const ac = this.activeControl;
        if (!ac || ac.socketId !== sock.id) return;
        if (ac.kind === 'session.update') {
          // session.updated completes ONLY the session.update round-trip and only when its echoed fields match.
          if (this.sessionUpdateAckMatches(ac, d)) this.completeControl('session.update', frame, sock);
        } else if (ac.kind === 'change_voice') {
          // Some servers acknowledge change_voice with session.updated: require error=="" AND the requested voice.
          const reply = this.voiceReplyMatches(ac, d, { requireEcho: true });
          if (reply.error !== undefined) {
            this.failActiveControl(this.makeServerError('voice_change_failed', reply.error, frame.raw));
            return;
          }
          if (reply.matched) this.completeControl('change_voice', frame, sock);
        }
        return;
      }
      case 'media.configured': {
        const ac = this.activeControl;
        if (!ac || ac.kind !== 'media.configure' || ac.socketId !== sock.id) return;
        const errText = str(d.error);
        if (errText !== undefined && errText !== '') {
          // Error ack for the current media.configure round-trip: complete so runConfigure throws.
          this.completeControl('media.configure', frame, sock);
          return;
        }
        const outAudio = isRecord(d.output_audio) ? d.output_audio : null;
        const rate = num(outAudio?.sample_rate);
        if (rate !== 16000 && rate !== 24000 && rate !== 48000) return;
        if (ac.requestedOutputSampleRate !== undefined && rate !== ac.requestedOutputSampleRate) return;
        // Only a matched reply of the active round-trip may change the downstream label.
        if (this.completeControl('media.configure', frame, sock)) {
          this.outputSampleRateValue = rate;
          this.desiredOutputSampleRate = rate;
        }
        return;
      }
      case 'media.output.configured': {
        // Probe P15: reply to `media.output.configure`, data = flat cumulative
        // {volume_db, speed, delivery_lead_ms} of the effective settings.
        const ac = this.activeControl;
        if (!ac || ac.kind !== 'media.output.configure' || ac.socketId !== sock.id) return;
        const errText = str(d.error);
        if (errText !== undefined && errText !== '') {
          this.failActiveControl(this.makeServerError('output_configure_failed', errText, frame.raw));
          return;
        }
        this.completeControl('media.output.configure', frame, sock);
        return;
      }
      case 'voice_changed':
      case 'voice.changed':
      case 'voice.updated': {
        const ac = this.activeControl;
        if (!ac || ac.kind !== 'change_voice' || ac.socketId !== sock.id) return;
        // P13: the real service answers `voice_changed {data:{name:"<requested id>"}}`.
        // A reply with an empty error is accepted when it echoes the requested
        // voice (any known echo field) or carries no voice field at all; an echo
        // naming a DIFFERENT voice is a stale/mismatched reply and is ignored.
        const reply = this.voiceReplyMatches(ac, d);
        if (reply.error !== undefined) {
          this.failActiveControl(this.makeServerError('voice_change_failed', reply.error, frame.raw));
          return;
        }
        if (reply.matched) this.completeControl('change_voice', frame, sock);
        return;
      }
      case 'session.paused':
        this.onSessionPaused(d);
        return;
      case 'session.resumed':
        this.onSessionResumed(d);
        return;
      case 'pong':
        this.onAppPong(d);
        return;
      case 'session.closed':
        this.onSessionClosed(d, frame);
        return;
      case 'session.thinking.appended':
      case 'session.commentary.appended':
      case 'session.instructions.appended':
        this.onAppendAcked(action, d);
        return;
      case 'session.delegation.created':
        this.onDelegationCreated(d);
        return;
      case 'session.delegation.cancelled':
        this.onDelegationCancelled(d);
        return;
      case 'response.function_call_arguments.done':
        this.onFunctionCallDone(d, frame);
        return;
      case 'response.done':
        this.scanFunctionCallsInResponseDone(d, frame);
        return;
      case 'response.audio.context':
        this.onAudioContext(d);
        return;
      case 'response.audio.done': {
        const runId = str(d.run_id);
        this.clearAudioContextsFor(runId);
        this.safeEmit('audio-done', {
          runId,
          turnId: str(d.turn_id),
          raw: this.safeRaw(d, AUDIO_END_RAW_KEYS) ?? {},
        });
        return;
      }
      case 'response.audio.stop': {
        const runId = str(d.run_id);
        this.clearAudioContextsFor(runId);
        const reason = str(d.reason);
        this.safeEmit('audio-stop', {
          runId,
          turnId: str(d.turn_id),
          ...(reason !== undefined ? { reason: this.scrub(reason) } : {}),
          raw: this.safeRaw(d, AUDIO_END_RAW_KEYS) ?? {},
        });
        return;
      }
      case 'conversation.item.created':
        this.onConversationItemCreated(d);
        return;
      default:
        this.log('debug', 'MossConnection ignoring unknown upstream action', { action });
        return;
    }
  }

  /**
   * Field-level match for `session.updated` completing our `session.update`:
   * the ack must carry an error string or a tools echo, and every echoed field
   * we asked for (reply_language / tools) must equal what we sent.
   * When the patch asked for reply_language the ack MUST echo it with the same
   * value: right after attach the service also pushes a plain session.updated
   * state snapshot (tools only, no reply_language) that is not the
   * acknowledgement of our session.update and must not complete the control.
   * Tools are matched as an order-independent multiset: the real MOSS service
   * echoes tool names in alphabetical order, not in registration order, so
   * positional comparison would reject every multi-tool ack whose sent order
   * differs. Sorting both sides keeps duplicate counts strict.
   */
  private sessionUpdateAckMatches(ac: ActiveControl, d: Record<string, unknown>): boolean {
    const errText = str(d.error);
    if (errText !== undefined && errText !== '') return true; // completes -> runConfigure throws the server error
    if (errText === undefined && !Array.isArray(d.tools)) return false;
    const patch = ac.sessionPatch ?? {};
    if ('reply_language' in patch) {
      // Missing or different echo -> not the ack; keep waiting for the real reply.
      if (d.reply_language === undefined || d.reply_language !== patch.reply_language) return false;
    }
    if (Array.isArray(patch.tools)) {
      if (!Array.isArray(d.tools)) return false;
      const expected = patch.tools
        .map((entry) => (isRecord(entry) && typeof entry.name === 'string' ? entry.name : ''))
        .filter((name) => name !== '');
      const actual = d.tools.filter((name): name is string => typeof name === 'string');
      if (expected.length !== actual.length) return false;
      const expectedSorted = [...expected].sort();
      const actualSorted = [...actual].sort();
      if (expectedSorted.some((name, index) => name !== actualSorted[index])) return false;
    }
    return true;
  }

  /**
   * Verify a voice-change reply (probe P13): empty error and either an echo of
   * exactly the requested voice or — unless `requireEcho` — no voice field at
   * all. Echo fields seen in the wild: `voice_changed.name` (real service,
   * carries the requested list id) and `voice_name` (mock / session.updated
   * variants). A different voice in the echo is always a mismatch.
   */
  private voiceReplyMatches(
    ac: ActiveControl,
    d: Record<string, unknown>,
    options: { requireEcho?: boolean } = {},
  ): { matched: boolean; error?: string } {
    const errText = str(d.error);
    if (errText !== undefined && errText !== '') return { matched: false, error: errText };
    const expected = ac.voiceId;
    if (expected === undefined || expected === '') return { matched: false };
    const candidates: string[] = [];
    const push = (value: unknown): void => {
      if (typeof value === 'string' && value !== '') candidates.push(value);
    };
    push(d.name);
    push(d.voice_name);
    push(d.voiceName);
    push(d.voice_id);
    push(d.voiceId);
    push(d.voice);
    if (isRecord(d.voice)) {
      push(d.voice.name);
      push(d.voice.id);
    }
    if (isRecord(d.persona)) {
      push(d.persona.voice);
      push(d.persona.voice_name);
    }
    if (candidates.length === 0) return { matched: options.requireEcho !== true };
    return { matched: candidates.includes(expected) };
  }

  private onAttachAck(d: Record<string, unknown>, frame: FrameInfo): void {
    const sock = this.currentSocket;
    if (!sock || sock.closed || sock.attached) return;
    if (sock.attachTimer !== undefined) {
      clearTimeout(sock.attachTimer);
      sock.attachTimer = undefined;
    }
    if (sock.attachRejectTimer !== undefined) {
      clearTimeout(sock.attachRejectTimer);
      sock.attachRejectTimer = undefined;
    }
    const actual = str(d.session_id);
    const delegation = str(d.delegation);
    if (!actual || delegation !== 'client') {
      sock.errored = true;
      this.emitError({
        kind: 'protocol',
        code: !actual ? 'INVALID_SESSION_ATTACHED' : 'CLIENT_DELEGATION_REQUIRED',
        message: 'malformed session_attached frame',
        recoverable: true,
        raw: frame.raw,
      });
      try {
        sock.ws.terminate();
      } catch {
        /* ignore */
      }
      return;
    }
    sock.attached = true;
    sock.attachedAt = Date.now();
    const attachMs = sock.openedAt !== undefined ? Math.max(0, sock.attachedAt - sock.openedAt) : null;
    const sentId = sock.sentSessionId;
    const changeFrom = sentId ?? sock.changeFrom ?? null;
    if (changeFrom !== null && changeFrom !== actual) {
      this.log('warn', 'MossConnection was assigned a different session', { requested: changeFrom, actual });
      this.safeEmit('session-changed', { requested: changeFrom, actual });
    }
    const wasReconnect = this.hasAttachedOnce;
    this.diag.attachCount += 1;
    if (wasReconnect) this.diag.reattachCount += 1;
    this.diag.lastAttachAt = sock.attachedAt;
    if (attachMs !== null) {
      this.diag.attachDurationLastMs = attachMs;
      this.diag.attachDurationMaxMs = Math.max(this.diag.attachDurationMaxMs, attachMs);
    }
    this.currentSessionId = actual;
    // Once the server assigned the real id, later reconnects must target THAT id (never the stale
    // requested id from connect('A') when the server actually assigned 'B').
    this.requestedSessionId = actual;
    this.connectRequestedSessionId = actual;
    this.sessionExpiredFrom = null;
    this.resumeRejection = null;
    this.resetOutputSampleRate();
    this.hasAttachedOnce = true;
    this.attempt = 0;
    const sameSession: boolean = sentId !== null && sentId === actual;
    const info: AttachInfo = {
      sessionId: actual,
      requested: sentId,
      reconnected: wasReconnect,
      sameSession: wasReconnect || sentId !== null ? sameSession : null,
    };
    const actualModelId = str(d.actual_model_id);
    if (actualModelId !== undefined) info.actualModelId = this.scrub(actualModelId);
    const memoryScope = str(d.memory_scope);
    if (memoryScope !== undefined) info.memoryScope = this.scrub(memoryScope);
    info.delegation = delegation;
    this.lastAttachInfoValue = info;
    this.resetAudioContexts();
    this.pushTimeline('attach', {
      sessionId: actual,
      reconnected: wasReconnect,
      sameSession: info.sameSession,
      attachMs,
      socketId: sock.id,
    });
    this.log('info', 'MossConnection session attached', {
      sessionId: actual,
      reconnected: wasReconnect,
      sameSession: info.sameSession,
      actualModelId: actualModelId ?? null,
      socketId: sock.id,
      at: sock.attachedAt,
      attachMs,
    });
    this.setState('attached');
    this.safeEmit('session-attached', info);
    if (this.taggedMode) this.rawSendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
    this.startHeartbeat(sock);
    // Notify on EVERY successful attach (first attach and reconnects alike) so
    // the Outbox can reconcile "same session" vs "new session" before replay.
    this.safeEmit('attached', {
      sessionId: actual,
      requestedSessionId: sentId,
      sameSession: sentId !== null && sentId === actual,
    });
    if (wasReconnect) this.safeEmit('reconnected', { sessionId: actual, sameSession });
    this.resolveConnect(info);
  }

  private handleErrorFrame(d: Record<string, unknown>, frame: FrameInfo): void {
    const rawError = isRecord(d.error) ? d.error : d;
    const code = str(rawError.code) ?? 'unknown_error';
    const message = str(rawError.message) ?? '';
    const clientEventId = str(rawError.client_event_id) ?? str(d.client_event_id);
    const sock = this.currentSocket;
    if (clientEventId !== undefined) {
      // P0-1: a server error carrying the client_event_id of an append is a
      // per-frame delivery outcome, NOT a call-level error. The delegation
      // layer already learns about it through 'append-rejected'
      // (settleAppendRejected carries code + message) and settles that one
      // Outbox frame; emitting 'error' here would surface it as lastError.
      this.settleAppendRejected(clientEventId, code, message);
      return;
    }
    if (sock && !sock.attached && !this.fatalInfo && !this.explicitClosing) {
      this.handleAttachError(sock, code, message, frame);
      return;
    }
    // Session expiry takes precedence over an in-flight control round-trip: fail that call AND
    // reconnect with a fresh session instead of swallowing the expiry.
    if (
      code === 'session_expired' ||
      code === 'session_not_found' ||
      code === 'unknown_session' ||
      code === 'session_closed' ||
      code === 'invalid_session'
    ) {
      this.emitError({ kind: 'session-expired', code, message, recoverable: true, raw: frame.raw });
      this.failActiveControl(this.makeServerError(code, message, frame.raw));
      this.markSessionExpired(code, message);
      return;
    }
    const ac = this.activeControl;
    if (ac) {
      this.emitError({ kind: 'server', code, message, recoverable: true, raw: frame.raw });
      this.failActiveControl(this.makeServerError(code, message, frame.raw));
      return;
    }
    this.emitError({ kind: 'server', code, message, recoverable: true, raw: frame.raw });
  }

  private handleAttachError(sock: SocketState, code: string, message: string, frame: FrameInfo): void {
    if (sock.attachRejected) return;
    if (sock.attachTimer !== undefined) {
      clearTimeout(sock.attachTimer);
      sock.attachTimer = undefined;
    }
    sock.attachRejected = { code, message };
    const base: MossErrorInfo = { kind: 'attach-rejected', code, message, recoverable: false, raw: frame.raw };
    // Rejected resume: try ONE brand-new session before surfacing a fatal error.
    if (this.tryFreshSessionFallback(sock, base)) return;
    const info = this.withResumeRejection(base, sock);
    this.emitError(info);
    // The real service closes with 1008 shortly after the error frame; wait briefly for it so the
    // fatal error can carry the close code, then force the fatal outcome anyway.
    sock.attachRejectTimer = setTimeout(() => {
      sock.attachRejectTimer = undefined;
      if (sock !== this.currentSocket || sock.closed) return;
      this.emitFatal(
        this.withResumeRejection(
          {
            kind: 'attach-rejected',
            code,
            message: message || 'attach rejected',
            recoverable: false,
            raw: frame.raw,
          },
          sock,
        ),
      );
    }, this.timing.attachRejectGraceMs);
    unrefTimer(sock.attachRejectTimer);
  }

  private onSessionPaused(d: Record<string, unknown>): void {
    const sock = this.currentSocket;
    if (sock && sock.attached && (this.stateValue === 'attached' || this.stateValue === 'paused')) this.setState('paused');
    const wake = isRecord(d.wake_policy) ? d.wake_policy : undefined;
    const info: SessionPausedInfo = { raw: this.safeRaw(d, SESSION_PAUSED_RAW_KEYS) ?? {} };
    const idleTimeoutS = num(d.idle_timeout_s);
    if (idleTimeoutS !== undefined) info.idleTimeoutS = idleTimeoutS;
    const reason = str(d.reason);
    if (reason !== undefined) info.reason = this.scrub(reason);
    if (wake !== undefined) info.wakePolicy = (this.safeRaw(wake) ?? {}) as Record<string, unknown>;
    const at = Date.now();
    this.diag.pauseCount += 1;
    this.diag.pausedAt = at;
    this.diag.resumedAt = null;
    const diag = {
      at,
      socketId: sock?.id ?? null,
      state: this.stateValue,
      reason: info.reason ?? null,
      paused_ms: null,
      idle_timeout_s: info.idleTimeoutS ?? null,
      wake_policy: info.wakePolicy ?? null,
    };
    this.pushTimeline('session_paused', { ...diag });
    this.log('info', 'MossConnection session.paused', diag);
    this.safeEmit('session-paused', info);
  }

  private onSessionResumed(d: Record<string, unknown>): void {
    if (this.stateValue === 'paused') this.setState('attached');
    const info: SessionResumedInfo = { raw: this.safeRaw(d, SESSION_RESUMED_RAW_KEYS) ?? {} };
    const pausedMs = num(d.paused_ms);
    if (pausedMs !== undefined) info.pausedMs = pausedMs;
    const reason = str(d.reason);
    if (reason !== undefined) info.reason = this.scrub(reason);
    const at = Date.now();
    const computedPausedMs = info.pausedMs ?? (this.diag.pausedAt !== null ? Math.max(0, at - this.diag.pausedAt) : null);
    this.diag.resumeCount += 1;
    this.diag.lastPausedMs = computedPausedMs;
    this.diag.pausedAt = null;
    this.diag.resumedAt = at;
    const sock = this.currentSocket;
    const diag = {
      at,
      socketId: sock?.id ?? null,
      state: this.stateValue,
      reason: info.reason ?? null,
      paused_ms: computedPausedMs,
      idle_timeout_s: null,
      wake_policy: null,
    };
    this.pushTimeline('session_resumed', { ...diag });
    this.log('info', 'MossConnection session.resumed', diag);
    this.safeEmit('session-resumed', info);
  }

  private onAppPong(d: Record<string, unknown>): void {
    const sock = this.currentSocket;
    const clientTimestamp = num(d.client_timestamp);
    if (
      !sock ||
      sock.closed ||
      sock.abandoned ||
      sock.pongTimer === undefined ||
      sock.pendingPingTimestamp === undefined ||
      clientTimestamp === undefined ||
      clientTimestamp !== sock.pendingPingTimestamp
    ) {
      this.log('debug', 'MossConnection ignoring pong without a matching outstanding ping', {
        clientTimestamp: clientTimestamp ?? null,
        pending: sock?.pendingPingTimestamp ?? null,
      });
      return;
    }
    clearTimeout(sock.pongTimer);
    sock.pongTimer = undefined;
    sock.pendingPingTimestamp = undefined;
    const serverRecvTimestamp = num(d.server_recv_timestamp);
    const info: PongInfo = { clientTimestamp, rttMs: Math.max(0, Date.now() - clientTimestamp) };
    if (serverRecvTimestamp !== undefined) info.serverRecvTimestamp = serverRecvTimestamp;
    this.safeEmit('pong', info);
  }

  private onSessionClosed(d: Record<string, unknown>, frame: FrameInfo): void {
    const usageRaw = isRecord(d.usage) ? (this.sanitize(d.usage, 0) as SessionUsage) : undefined;
    if (usageRaw !== undefined) this.lastUsageValue = usageRaw;
    const sessionId = str(d.session_id) ?? this.currentSessionId ?? undefined;
    const info: SessionClosedInfo = {
      sessionId,
      usage: usageRaw,
      raw: this.safeRaw(isRecord(frame.data) ? frame.data : d, SESSION_CLOSED_RAW_KEYS) ?? {},
    };
    this.safeEmit('session-closed', info);
    const pending = this.pendingCloseAck;
    if (pending) {
      this.pendingCloseAck = null;
      pending.resolve(usageRaw, frame.raw);
    }
  }

  // ----- delegation append ----------------------------------------------------

  /**
   * Send one delegation append frame. Resolves as soon as the frame has been
   * handed to the open, attached transport ("发出即 resolve"); the ack /
   * rejection / timeout arrives later as the events 'append-acked' |
   * 'append-rejected' | 'append-timeout'. Rejects with a MossConnectionError
   * (`code: 'not_connected' | 'closed' | 'fatal'`) when the frame could NOT be
   * sent (offline / reconnecting / closed); no append-* failure event is
   * emitted in that case, so the Outbox can keep the frame for replay.
   *
   * Mapping: kind 'thinking' -> session.thinking.append; kind 'commentary' or
   * 'final' (or spoken:true, or a terminal status) -> session.commentary.append.
   * Never resends automatically: resending an unacked event_id (e.g. after a
   * reconnect, driven by the Outbox) keeps the original event_id, reuses the
   * pending ack waiter and refreshes its ack timeout.
   */
  sendAppend(req: AppendRequest): Promise<void> {
    if (!isRecord(req)) {
      return Promise.reject(new MossValidationError('INVALID_APPEND_REQUEST', 'sendAppend() expects a request object'));
    }
    if (req.kind !== 'thinking' && req.kind !== 'commentary' && req.kind !== 'final') {
      return Promise.reject(
        new MossValidationError('INVALID_APPEND_KIND', "kind must be 'thinking' | 'commentary' | 'final'", 'kind'),
      );
    }
    const commentary = req.kind === 'commentary' || req.kind === 'final' || req.spoken === true || req.status !== 'in_progress';
    const action = commentary ? 'session.commentary.append' : 'session.thinking.append';
    return this.dispatchAppend(action, req.eventId, req.delegationId, req.content, req.status);
  }

  /** Send the final delegation result (always `session.commentary.append`, completed/failed). Same contract as sendAppend. */
  sendFinal(req: FinalRequest): Promise<void> {
    if (!isRecord(req)) {
      return Promise.reject(new MossValidationError('INVALID_APPEND_REQUEST', 'sendFinal() expects a request object'));
    }
    return this.dispatchAppend('session.commentary.append', req.eventId, req.delegationId, req.content, req.status ?? 'completed');
  }

  /**
   * P1-1: wait until every in-flight append has settled (acked, rejected or
   * timed out), bounded by `timeoutMs` (default 300). Resolves `true` as soon
   * as nothing is pending (immediately when the map is already empty), or
   * `false` when the budget elapsed with frames still unacknowledged.
   *
   * The Host teardown awaits this BEFORE detaching the connection hub so a
   * late ack/reject arriving during the hang-up window still reaches the
   * delegation Outbox and deletes the persisted row instead of leaving it to
   * be replayed on the next call.
   */
  waitPendingAppendsSettled(timeoutMs = 300): Promise<boolean> {
    if (this.pendingAppends.size === 0) return Promise.resolve(true);
    const budget = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (settled: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.off('append-acked', check);
        this.off('append-rejected', check);
        this.off('append-timeout', check);
        resolve(settled);
      };
      // 'append-acked' / 'append-rejected' remove the pending entry BEFORE they
      // emit, and 'append-timeout' removes it before emitting too, so a plain
      // size check inside the listener observes the settled state.
      const check = (): void => {
        if (this.pendingAppends.size === 0) finish(true);
      };
      const timer = setTimeout(() => finish(false), budget);
      unrefTimer(timer);
      this.on('append-acked', check);
      this.on('append-rejected', check);
      this.on('append-timeout', check);
      check();
    });
  }

  private dispatchAppend(
    action: 'session.thinking.append' | 'session.commentary.append',
    eventId: string,
    delegationId: string,
    content: string,
    status: AppendStatus,
  ): Promise<void> {
    if (this.fatalInfo) {
      return Promise.reject(new MossConnectionError('fatal', `MossConnection is closed after a fatal error (${this.fatalInfo.code ?? this.fatalInfo.kind})`));
    }
    if (this.explicitClosing || this.closedFlag || this.closePromise) {
      return Promise.reject(new MossConnectionError('closed', 'MossConnection is closed'));
    }
    const sock = this.currentSocket;
    if (!sock || sock.closed || sock.abandoned || sock.ws.readyState !== WS_OPEN || !sock.attached) {
      return Promise.reject(new MossConnectionError('not_connected', 'MossConnection is not attached'));
    }
    if (typeof eventId !== 'string' || eventId === '') {
      return Promise.reject(new MossValidationError('INVALID_EVENT_ID', 'eventId must be a non-empty string', 'eventId'));
    }
    if (typeof delegationId !== 'string' || delegationId === '') {
      return Promise.reject(new MossValidationError('INVALID_DELEGATION_ID', 'delegationId must be a non-empty string', 'delegationId'));
    }
    if (typeof content !== 'string') {
      return Promise.reject(new MossValidationError('INVALID_CONTENT', 'content must be a string', 'content'));
    }
    const contentChars = unicodeLength(content);
    if (contentChars === 0) {
      return Promise.reject(new MossValidationError('EMPTY_CONTENT', 'content must not be empty', 'content'));
    }
    if (contentChars > MOSS_PROTOCOL_LIMITS.appendMaxChars) {
      return Promise.reject(
        new MossValidationError(
          'CONTENT_TOO_LONG',
          `content exceeds ${MOSS_PROTOCOL_LIMITS.appendMaxChars} Unicode characters`,
          'content',
        ),
      );
    }
    if (status !== 'in_progress' && status !== 'completed' && status !== 'failed') {
      return Promise.reject(new MossValidationError('INVALID_APPEND_STATUS', "status must be 'in_progress' | 'completed' | 'failed'", 'status'));
    }
    const frame: Record<string, unknown> = {
      action,
      event_id: eventId,
      delegation_id: delegationId,
      content,
      status,
    };
    const existing = this.pendingAppends.get(eventId);
    if (existing) {
      // Resend of an unacked event_id: same pending ack waiter, refreshed timeout.
      if (!this.sendOnSocket(sock, frame)) return Promise.reject(new MossConnectionError('not_connected', 'MossConnection socket send failed'));
      this.armAppendTimer(existing);
      this.log('debug', 'MossConnection resending unacked append', { eventId, action, delegationId });
      return Promise.resolve();
    }
    const pending: PendingAppend = {
      eventId,
      delegationId,
      action,
      kind: action === 'session.commentary.append' ? 'commentary' : 'thinking',
    };
    this.pendingAppends.set(eventId, pending);
    this.armAppendTimer(pending);
    if (!this.sendOnSocket(sock, frame)) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      this.pendingAppends.delete(eventId);
      return Promise.reject(new MossConnectionError('not_connected', 'MossConnection socket send failed'));
    }
    this.log('debug', 'MossConnection append sent', { eventId, action, delegationId, status });
    return Promise.resolve();
  }

  private armAppendTimer(pending: PendingAppend): void {
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    pending.timer = setTimeout(() => this.onAppendTimeout(pending), this.timing.appendAckTimeoutMs);
    unrefTimer(pending.timer);
  }

  private onAppendTimeout(pending: PendingAppend): void {
    pending.timer = undefined;
    if (this.pendingAppends.get(pending.eventId) !== pending) return;
    this.pendingAppends.delete(pending.eventId);
    this.log('warn', 'MossConnection append ack timed out', {
      eventId: pending.eventId,
      delegationId: pending.delegationId,
      action: pending.action,
      timeoutMs: this.timing.appendAckTimeoutMs,
    });
    const info: AppendTimeoutInfo = {
      eventId: pending.eventId,
      delegationId: pending.delegationId,
      kind: pending.kind,
      action: pending.action,
    };
    this.safeEmit('append-timeout', info);
  }

  private onAppendAcked(action: string, d: Record<string, unknown>): void {
    const eventId = str(d.client_event_id);
    if (eventId === undefined) {
      this.log('debug', 'MossConnection append ack without client_event_id ignored', { action });
      return;
    }
    const ackDelegationId = str(d.delegation_id);
    const pending = this.pendingAppends.get(eventId);
    const info: AppendAckedInfo = { eventId: this.scrub(eventId), action: this.scrub(action) };
    if (ackDelegationId !== undefined) info.delegationId = this.scrub(ackDelegationId);
    else if (pending) info.delegationId = this.scrub(pending.delegationId);
    // Remove the pending entry BEFORE emitting so listeners (and the teardown
    // ack drain) observe the settled state synchronously during the event.
    if (pending) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      this.pendingAppends.delete(eventId);
    }
    this.safeEmit('append-acked', info);
  }

  private settleAppendRejected(eventId: string, code: string, message: string): void {
    const safeEventId = this.scrub(eventId);
    const safeCode = this.scrub(code);
    const safeMessage = this.scrub(message);
    this.log('warn', 'MossConnection append rejected', { eventId: safeEventId, code: safeCode });
    const info: AppendRejectedInfo = { eventId: safeEventId, code: safeCode };
    if (safeMessage !== '') info.message = safeMessage;
    const pending = this.pendingAppends.get(eventId);
    if (pending) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      this.pendingAppends.delete(eventId);
    }
    this.safeEmit('append-rejected', info);
  }

  private failAllAppends(): void {
    const entries = [...this.pendingAppends.values()];
    this.pendingAppends.clear();
    for (const pending of entries) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
    }
  }

  // ----- delegation control / events -----------------------------------------

  /** Send `session.delegation.cancel` for the given delegation. Returns false when not connected. */
  sendDelegationCancel(delegationId: string): boolean {
    if (typeof delegationId !== 'string' || delegationId === '') return false;
    return this.rawSendJson({ action: 'session.delegation.cancel', delegation_id: delegationId });
  }

  private onDelegationCreated(d: Record<string, unknown>): void {
    const dlgRaw = isRecord(d.delegation) ? d.delegation : {};
    const delegation = {
      id: str(dlgRaw.id) ?? '',
      target: str(dlgRaw.target) ?? 'client',
      type: str(dlgRaw.type) ?? 'delegation',
    };
    const context: DelegationContextLine[] = Array.isArray(d.context)
      ? d.context.filter(isRecord).map((line) => ({ role: str(line.role) ?? '', content: str(line.content) ?? '' }))
      : [];
    const ownerTurnId = str(d.owner_turn_id);
    const offsetMs = num(d.offset_ms);
    const eventId = str(d.event_id);
    const info: DelegationCreatedInfo = {
      delegation,
      delegationId: delegation.id,
      delegation_id: delegation.id,
      objective: str(d.objective) ?? '',
      purpose: str(d.purpose) ?? '',
      context,
    };
    if (ownerTurnId !== undefined) {
      info.owner_turn_id = ownerTurnId;
      info.ownerTurnId = ownerTurnId;
    }
    if (offsetMs !== undefined) {
      info.offset_ms = offsetMs;
      info.offsetMs = offsetMs;
    }
    if (eventId !== undefined) {
      info.event_id = eventId;
      info.eventId = eventId;
    }
    if (this.currentSessionId !== null) info.sessionId = this.currentSessionId;
    this.log('info', 'MossConnection delegation created', {
      delegationId: delegation.id,
      purpose: info.purpose,
      objectiveChars: unicodeLength(info.objective),
      contextLines: context.length,
    });
    this.safeEmit('delegation-created', info);
  }

  private onDelegationCancelled(d: Record<string, unknown>): void {
    const delegationId = str(d.delegation_id) ?? str(d.delegationId) ?? '';
    const info: DelegationCancelledInfo = {
      delegationId,
      delegation_id: delegationId,
      raw: this.safeRaw(d, DELEGATION_CANCEL_RAW_KEYS) ?? {},
    };
    const eventId = str(d.event_id);
    if (eventId !== undefined) info.eventId = eventId;
    const reason = str(d.reason);
    if (reason !== undefined) info.reason = this.scrub(reason);
    const type = str(d.type);
    if (type !== undefined) info.type = type;
    this.log('info', 'MossConnection delegation cancelled', { delegationId: info.delegationId, reason: info.reason });
    this.safeEmit('delegation-cancelled', info);
  }

  // ----- function tools -------------------------------------------------------

  private emitFunctionCall(
    callId: string,
    name: string,
    args: string,
    extra: { outputIndex?: number; responseId?: string; itemId?: string; raw?: unknown },
  ): void {
    if (callId === '' || this.seenFunctionCalls.has(callId)) return;
    this.seenFunctionCalls.add(callId);
    if (this.seenFunctionCalls.size > 4096) {
      const oldest = this.seenFunctionCalls.values().next();
      if (!oldest.done) this.seenFunctionCalls.delete(oldest.value);
    }
    const info: FunctionCallInfo = { callId, name, arguments: args };
    if (extra.outputIndex !== undefined) info.outputIndex = extra.outputIndex;
    if (extra.responseId !== undefined) info.responseId = extra.responseId;
    if (extra.itemId !== undefined) info.itemId = extra.itemId;
    if (extra.raw !== undefined) info.raw = this.safeRaw(extra.raw);
    // M1: remember which response this call belongs to so its output is
    // aggregated with its siblings into ONE response.create.
    this.noteFunctionCallForResponse(callId, extra.responseId);
    this.log('info', 'MossConnection function call', { callId, name });
    this.safeEmit('function-call', info);
  }

  private onFunctionCallDone(d: Record<string, unknown>, frame: FrameInfo): void {
    const callId = str(d.call_id) ?? str(d.callId) ?? '';
    if (callId === '') return;
    const name = str(d.name) ?? '';
    const args = typeof d.arguments === 'string' ? d.arguments : d.arguments === undefined ? '' : JSON.stringify(d.arguments);
    const extra: { outputIndex?: number; responseId?: string; itemId?: string; raw?: unknown } = { raw: frame.raw };
    const outputIndex = num(d.output_index);
    if (outputIndex !== undefined) extra.outputIndex = outputIndex;
    const responseId = str(d.response_id);
    if (responseId !== undefined) extra.responseId = responseId;
    const itemId = str(d.item_id);
    if (itemId !== undefined) extra.itemId = itemId;
    this.emitFunctionCall(callId, name, args, extra);
  }

  private scanFunctionCallsInResponseDone(d: Record<string, unknown>, frame: FrameInfo): void {
    const response = isRecord(d.response) ? d.response : null;
    let output: unknown[] = [];
    if (Array.isArray(d.output)) output = d.output;
    else if (response && Array.isArray(response.output)) output = response.output;
    const responseId = str(d.response_id) ?? (response ? str(response.id) : undefined) ?? str(d.run_id);
    for (const entry of output) {
      if (!isRecord(entry) || entry.type !== 'function_call') continue;
      const callId = str(entry.call_id) ?? str(entry.callId) ?? '';
      if (callId === '') continue;
      const name = str(entry.name) ?? '';
      const args = typeof entry.arguments === 'string' ? entry.arguments : entry.arguments === undefined ? '' : JSON.stringify(entry.arguments);
      const extra: { outputIndex?: number; responseId?: string; itemId?: string; raw?: unknown } = { raw: frame.raw };
      const outputIndex = num(entry.index) ?? num(entry.output_index);
      if (outputIndex !== undefined) extra.outputIndex = outputIndex;
      if (responseId !== undefined) extra.responseId = responseId;
      const itemId = str(entry.id);
      if (itemId !== undefined) extra.itemId = itemId;
      this.emitFunctionCall(callId, name, args, extra);
    }
    // M1: response.done carries the complete output list of this response:
    // the call set is now final, so a round whose outputs are all ready can
    // continue immediately (no coalescing grace needed).
    if (responseId !== undefined) this.markToolResponseDone(responseId);
  }

  /** Send only `conversation.item.create` with the function_call_output item. */
  sendFunctionOutput(callId: string, output: string): boolean {
    if (typeof callId !== 'string' || callId === '' || typeof output !== 'string') return false;
    return this.rawSendJson({
      action: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: callId, output },
    });
  }

  /** Send `response.create { response: { call_ids } }` to resume the answer for the given tool calls. */
  sendResponseCreate(callIds: string[]): boolean {
    if (!Array.isArray(callIds) || callIds.some((id) => typeof id !== 'string')) return false;
    return this.rawSendJson({ action: 'response.create', response: { call_ids: [...callIds] } });
  }

  /**
   * Tool result submission, aggregated per MOSS response (M1):
   *   1. `conversation.item.create` with `{ type: 'function_call_output', call_id, output }`
   *   2. wait for `conversation.item.created` whose `item.type === 'function_call_output'`
   *      AND `item.call_id === callId` (echoes of `function_call` items or other
   *      call ids are ignored and never trigger the continuation)
   *   3. mark this call's output ready in its response round. When EVERY
   *      function call known for that responseId has its output echoed, send
   *      ONE `response.create { response: { call_ids: [...all of them...] } }`.
   *      A single-call response therefore still yields exactly one
   *      `response.create{call_ids:[callId]}` (immediately when response.done
   *      was observed, otherwise after the short join grace).
   *
   * Current observation: MOSS sends one function call per response (see
   * docs/client-protocol.md). The aggregation is defensive; when a response
   * really carries several calls it submits every output first and continues
   * exactly once.
   */
  async submitToolResult(callId: string, output: string, opts: { timeoutMs?: number } = {}): Promise<ToolResultOutcome> {
    if (typeof callId !== 'string' || callId === '' || typeof output !== 'string') {
      return { ok: false, callId: typeof callId === 'string' ? callId : '', reason: 'invalid' };
    }
    if (this.fatalInfo) return { ok: false, callId, reason: 'fatal' };
    if (this.explicitClosing || this.closedFlag || this.closePromise) return { ok: false, callId, reason: 'closed' };
    const sock = this.currentSocket;
    if (!sock || sock.closed || sock.ws.readyState !== WS_OPEN || !sock.attached) {
      return { ok: false, callId, reason: 'not-connected' };
    }
    if (this.toolWaiters.has(callId)) return { ok: false, callId, reason: 'duplicate' };
    const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : this.timing.toolOutputTimeoutMs;
    let settle!: (signal: ToolWaiterSignal) => void;
    const signal = new Promise<ToolWaiterSignal>((resolve) => {
      settle = resolve;
    });
    const waiter: ToolWaiter = {
      callId,
      resolve: settle,
      timer: setTimeout(() => {
        if (this.toolWaiters.get(callId) !== waiter) return;
        this.toolWaiters.delete(callId);
        this.log('warn', 'MossConnection timed out waiting for function_call_output echo', { callId, timeoutMs });
        settle({ ok: false, reason: 'timeout' });
      }, timeoutMs),
    };
    unrefTimer(waiter.timer);
    this.toolWaiters.set(callId, waiter);
    if (!this.sendFunctionOutput(callId, output)) {
      clearTimeout(waiter.timer);
      this.toolWaiters.delete(callId);
      this.forgetToolCallInRound(callId);
      return { ok: false, callId, reason: 'not-connected' };
    }
    const result = await signal;
    if (!result.ok) {
      // The output never got its echo (timeout / disconnect / close): this
      // call can never be part of an aggregated continuation, so drop it
      // from its response round instead of blocking its siblings until the
      // max-wait bound.
      this.forgetToolCallInRound(callId);
      return { ok: false, callId, reason: result.reason };
    }
    // M1: this call belonged to a round that was already continued with the
    // ready subset (max-wait partial flush). Its function_call_output went
    // out above; do NOT send a second response.create for the same response.
    if (this.lateFlushedToolCalls.has(callId)) {
      this.lateFlushedToolCalls.delete(callId);
      this.log('warn', 'MossConnection late sibling output after partial continuation; not sending another response.create', {
        callId,
      });
      return { ok: true, callId };
    }
    const responseId = this.toolCallResponseIds.get(callId);
    if (responseId === undefined) {
      // Defensive fallback: no response id was ever attached to this call.
      if (!this.sendResponseCreate([callId])) {
        return { ok: false, callId, reason: this.explicitClosing || this.closedFlag || this.fatalInfo ? 'closed' : 'not-connected' };
      }
      this.log('debug', 'MossConnection tool continuation sent', { callId });
      return { ok: true, callId };
    }
    let round = this.toolResponseRounds.get(responseId);
    if (round === undefined || round.flushed) {
      // No live round for this responseId (partial-flush follow-up or
      // response id reuse): start a fresh one containing this call.
      round = this.toolResponseRoundFor(responseId);
      if (!round.callIds.includes(callId)) round.callIds.push(callId);
    }
    const activeRound = round;
    const continuation = new Promise<ToolResultOutcome>((resolve) => {
      activeRound.waiters.push({ callId, resolve });
    });
    activeRound.ready.add(callId);
    this.refreshToolResponseRound(activeRound);
    return continuation;
  }

  /* ---------------------------------------------------------------------- */
  /* M1: per-response tool-call aggregation                                 */
  /* ---------------------------------------------------------------------- */

  private toolResponseRoundFor(responseId: string): ToolResponseRound {
    const existing = this.toolResponseRounds.get(responseId);
    if (existing !== undefined) return existing;
    while (this.toolResponseRounds.size >= 128) {
      // M1: prefer evicting an idle round (nobody waiting, nothing ready) so
      // the bound never discards a live round while idle bookkeeping exists.
      // Only when every round is live fall back to the oldest one.
      let victim: ToolResponseRound | undefined;
      for (const candidate of this.toolResponseRounds.values()) {
        if (candidate.ready.size === 0 && candidate.waiters.length === 0) {
          victim = candidate;
          break;
        }
      }
      if (victim === undefined) {
        const oldestKey = this.toolResponseRounds.keys().next();
        if (oldestKey.done) break;
        victim = this.toolResponseRounds.get(oldestKey.value);
        if (victim === undefined) break;
      }
      this.dropToolResponseRound(victim, 'disconnected');
    }
    const round: ToolResponseRound = {
      responseId,
      callIds: [],
      done: false,
      ready: new Set<string>(),
      waiters: [],
      flushed: false,
      joinTimer: null,
      maxWaitTimer: null,
    };
    this.toolResponseRounds.set(responseId, round);
    return round;
  }

  /** Register a function call (from arguments.done or response.done) under its responseId. */
  private noteFunctionCallForResponse(callId: string, responseId: string | undefined): void {
    if (responseId === undefined || responseId === '') return;
    this.toolCallResponseIds.set(callId, responseId);
    if (this.toolCallResponseIds.size > 4096) {
      const oldest = this.toolCallResponseIds.keys().next();
      if (!oldest.done) this.toolCallResponseIds.delete(oldest.value);
    }
    const round = this.toolResponseRoundFor(responseId);
    if (!round.callIds.includes(callId)) round.callIds.push(callId);
    if (!round.flushed) {
      // M1: a new sibling is known but its output is not in yet: a pending
      // coalescing flush must wait for it. Re-evaluate the round instead of
      // only clearing the join timer: when the other calls are already ready
      // the bounded max-wait timer must be (re)armed, otherwise a sibling
      // that never submits its output would hang the ready waiters forever.
      this.clearToolRoundJoinTimer(round);
      this.refreshToolResponseRound(round);
    }
  }

  /**
   * The call can no longer contribute an output (its function_call_output
   * echo failed / timed out): remove it from its response round and let the
   * remaining ready calls continue.
   */
  private forgetToolCallInRound(callId: string): void {
    const responseId = this.toolCallResponseIds.get(callId);
    if (responseId === undefined) return;
    this.toolCallResponseIds.delete(callId);
    const round = this.toolResponseRounds.get(responseId);
    if (round === undefined || round.flushed) return;
    round.callIds = round.callIds.filter((id) => id !== callId);
    round.ready.delete(callId);
    this.refreshToolResponseRound(round);
  }

  /** response.done was observed for this responseId: its call set is complete. */
  private markToolResponseDone(responseId: string): void {
    const round = this.toolResponseRounds.get(responseId);
    if (round === undefined) return;
    round.done = true;
    this.refreshToolResponseRound(round);
  }

  private refreshToolResponseRound(round: ToolResponseRound): void {
    if (round.flushed) return;
    if (round.callIds.length === 0) {
      // Nothing left to continue (the only call failed its output echo).
      round.flushed = true;
      this.clearToolRoundJoinTimer(round);
      if (round.maxWaitTimer !== null) {
        clearTimeout(round.maxWaitTimer);
        round.maxWaitTimer = null;
      }
      if (this.toolResponseRounds.get(round.responseId) === round) this.toolResponseRounds.delete(round.responseId);
      for (const waiter of round.waiters.splice(0)) waiter.resolve({ ok: false, callId: waiter.callId, reason: 'not-connected' });
      return;
    }
    const allReady = round.callIds.every((id) => round.ready.has(id));
    if (!allReady) {
      // Waiting for the output of a known sibling call: bound the wait so a
      // call that can never submit (disposed / dropped) does not hang the
      // others forever. The ready subset is continued after the bound.
      if (round.ready.size > 0) this.armToolRoundMaxWait(round);
      return;
    }
    if (round.done) {
      this.flushToolResponseRound(round);
      return;
    }
    // The call set may still grow (arguments.done for a sibling can stream
    // slightly later): coalesce for a short grace window.
    this.armToolRoundJoinTimer(round);
  }

  private clearToolRoundJoinTimer(round: ToolResponseRound): void {
    if (round.joinTimer === null) return;
    clearTimeout(round.joinTimer);
    round.joinTimer = null;
  }

  private armToolRoundJoinTimer(round: ToolResponseRound): void {
    if (round.joinTimer !== null || round.flushed) return;
    const delayMs = Math.max(0, this.timing.toolRoundJoinMs);
    if (delayMs === 0) {
      this.flushToolResponseRound(round);
      return;
    }
    round.joinTimer = setTimeout(() => {
      round.joinTimer = null;
      if (round.flushed) return;
      if (round.callIds.length === 0 || !round.callIds.every((id) => round.ready.has(id))) return;
      this.flushToolResponseRound(round);
    }, delayMs);
    unrefTimer(round.joinTimer);
  }

  private armToolRoundMaxWait(round: ToolResponseRound): void {
    if (round.maxWaitTimer !== null || round.flushed) return;
    const delayMs = Math.max(0, this.timing.toolRoundMaxWaitMs);
    if (delayMs === 0) return;
    round.maxWaitTimer = setTimeout(() => {
      round.maxWaitTimer = null;
      if (round.flushed) return;
      this.log('warn', 'MossConnection tool round continuing with ready subset after sibling timeout', {
        responseId: round.responseId,
        ready: round.ready.size,
        calls: round.callIds.length,
      });
      this.flushToolResponseRound(round);
    }, delayMs);
    unrefTimer(round.maxWaitTimer);
  }

  /** Send the ONE aggregated response.create for a round and settle its waiters. */
  private flushToolResponseRound(round: ToolResponseRound): void {
    if (round.flushed) return;
    round.flushed = true;
    this.clearToolRoundJoinTimer(round);
    if (round.maxWaitTimer !== null) {
      clearTimeout(round.maxWaitTimer);
      round.maxWaitTimer = null;
    }
    if (this.toolResponseRounds.get(round.responseId) === round) this.toolResponseRounds.delete(round.responseId);
    const callIds = round.callIds.filter((id) => round.ready.has(id));
    for (const id of round.callIds) this.toolCallResponseIds.delete(id);
    const waiters = round.waiters.splice(0);
    if (callIds.length === 0) {
      for (const waiter of waiters) waiter.resolve({ ok: false, callId: waiter.callId, reason: 'not-connected' });
      return;
    }
    let sent = false;
    try {
      sent = this.sendResponseCreate(callIds);
    } catch {
      sent = false;
    }
    if (sent) {
      // M1: remember known siblings that missed this (possibly partial) flush
      // so their late output still sends function_call_output but never
      // produces a second response.create for the same response.
      for (const id of round.callIds) {
        if (round.ready.has(id)) continue;
        this.lateFlushedToolCalls.set(id, round.responseId);
      }
      while (this.lateFlushedToolCalls.size > 4096) {
        const oldest = this.lateFlushedToolCalls.keys().next();
        if (oldest.done) break;
        this.lateFlushedToolCalls.delete(oldest.value);
      }
      this.log('debug', 'MossConnection tool continuation sent', { callIds, callCount: callIds.length });
      // fix-multi-call-count: diagnostics learn the REAL continuation payload
      // here, only after sendResponseCreate succeeded. Echoes alone are not
      // proof of aggregation (a late sibling after a max-wait partial flush
      // echoes its function_call_output without any second response.create).
      this.safeEmit('tool-continuation-flushed', { callIds: [...callIds], callCount: callIds.length });
      for (const waiter of waiters) waiter.resolve({ ok: true, callId: waiter.callId });
      return;
    }
    const reason: ToolResultFailReason = this.explicitClosing || this.closedFlag || this.fatalInfo ? 'closed' : 'not-connected';
    for (const waiter of waiters) waiter.resolve({ ok: false, callId: waiter.callId, reason });
  }

  private dropToolResponseRound(round: ToolResponseRound, reason: ToolResultFailReason): void {
    round.flushed = true;
    this.clearToolRoundJoinTimer(round);
    if (round.maxWaitTimer !== null) {
      clearTimeout(round.maxWaitTimer);
      round.maxWaitTimer = null;
    }
    if (this.toolResponseRounds.get(round.responseId) === round) this.toolResponseRounds.delete(round.responseId);
    // M1: an evicted round must not leave stale callId -> responseId mappings
    // behind (bounded map leak / late joins to a dead round).
    for (const id of round.callIds) {
      if (this.toolCallResponseIds.get(id) === round.responseId) this.toolCallResponseIds.delete(id);
    }
    for (const waiter of round.waiters.splice(0)) waiter.resolve({ ok: false, callId: waiter.callId, reason });
  }

  private onConversationItemCreated(d: Record<string, unknown>): void {
    const item = isRecord(d.item) ? d.item : null;
    if (!item) return;
    if (item.type !== 'function_call_output') return;
    const callId = str(item.call_id);
    if (callId === undefined || callId === '') return;
    const waiter = this.toolWaiters.get(callId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.toolWaiters.delete(callId);
    this.safeEmit('tool-output-created', { callId, item: this.safeRaw(item, TOOL_OUTPUT_RAW_KEYS) ?? {} });
    waiter.resolve({ ok: true });
  }

  private failToolWaiters(reason: ToolResultFailReason): void {
    const waiters = [...this.toolWaiters.values()];
    this.toolWaiters.clear();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, reason });
    }
    // M1: a pending aggregated continuation can no longer be sent either.
    for (const round of [...this.toolResponseRounds.values()]) {
      this.dropToolResponseRound(round, reason);
    }
    this.toolCallResponseIds.clear();
    this.lateFlushedToolCalls.clear();
  }

  // ----- audio -----------------------------------------------------------------

  private resetAudioContexts(): void {
    this.pendingContext = null;
    this.contextsByChunkKey.clear();
    this.contextsByRun.clear();
  }

  /** Composite key: real servers restart chunk_id at "1" for every run. */
  private audioContextKey(runId: string | undefined, chunkId: string | undefined): string {
    return `${runId ?? ''}\u0000${chunkId ?? ''}`;
  }

  private pruneAudioContexts(now: number = Date.now()): void {
    if (this.pendingContext !== null && this.pendingContext.expiresAt <= now) this.pendingContext = null;
    for (const [key, entry] of this.contextsByChunkKey) {
      if (entry.expiresAt <= now) this.contextsByChunkKey.delete(key);
    }
    for (const [key, entry] of this.contextsByRun) {
      if (entry.expiresAt <= now) this.contextsByRun.delete(key);
    }
  }

  private enforceAudioContextCap(map: Map<string, AudioContextEntry>, max: number): void {
    while (map.size > max) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }

  /** `response.audio.done` / `response.audio.stop`: drop the run's (or all) context bookkeeping. */
  private clearAudioContextsFor(runId: string | undefined): void {
    this.pruneAudioContexts();
    if (runId === undefined || runId === '') {
      this.resetAudioContexts();
      return;
    }
    if (this.pendingContext !== null && this.pendingContext.ctx.runId === runId) this.pendingContext = null;
    this.contextsByRun.delete(runId);
    for (const [key, entry] of this.contextsByChunkKey) {
      if (entry.ctx.runId === runId) this.contextsByChunkKey.delete(key);
    }
  }

  private onAudioContext(d: Record<string, unknown>): void {
    const now = Date.now();
    this.pruneAudioContexts(now);
    const ctx: AudioContextInfo = { raw: this.safeRaw(d, AUDIO_CONTEXT_RAW_KEYS) ?? {} };
    const chunkId = typeof d.chunk_id === 'number' ? String(d.chunk_id) : str(d.chunk_id);
    const runId = str(d.run_id);
    const turnId = typeof d.turn_id === 'number' ? String(d.turn_id) : str(d.turn_id);
    const durationMs = num(d.duration_ms);
    if (chunkId !== undefined) ctx.chunkId = chunkId;
    if (runId !== undefined) ctx.runId = runId;
    if (turnId !== undefined) ctx.turnId = turnId;
    if (durationMs !== undefined) ctx.durationMs = durationMs;
    const expiresAt = now + AUDIO_CONTEXT_TTL_MS;
    // The binary frame that follows belongs to the *latest* context. An orphaned context
    // (context-only, no binary before the next context) therefore never shifts the next pairing.
    this.pendingContext = { ctx, expiresAt };
    if (chunkId !== undefined) {
      const key = this.audioContextKey(runId, chunkId);
      this.contextsByChunkKey.delete(key);
      this.contextsByChunkKey.set(key, { ctx, expiresAt });
      this.enforceAudioContextCap(this.contextsByChunkKey, AUDIO_CONTEXT_MAX_ENTRIES);
    }
    if (runId !== undefined) {
      this.contextsByRun.delete(runId);
      this.contextsByRun.set(runId, { ctx, expiresAt });
      this.enforceAudioContextCap(this.contextsByRun, AUDIO_RUN_MAX_ENTRIES);
    }
    this.safeEmit('audio-context', ctx);
  }

  private handleBinaryAudio(buf: Buffer): void {
    this.pruneAudioContexts();
    const pending = this.pendingContext;
    this.pendingContext = null;
    const ctx = pending?.ctx;
    const info: AudioChunkInfo = { data: buf, sampleRate: this.outputSampleRateValue };
    if (ctx) {
      info.context = ctx;
      if (ctx.chunkId !== undefined) info.chunkId = ctx.chunkId;
      if (ctx.runId !== undefined) info.runId = ctx.runId;
      if (ctx.turnId !== undefined) info.turnId = ctx.turnId;
      if (ctx.durationMs !== undefined) info.durationMs = ctx.durationMs;
    }
    this.safeEmit('audio', info);
  }

  /**
   * Send an upstream audio frame (mono s16le PCM16). By default the payload is
   * raw PCM16; after `setTaggedMode(true)` it is prefixed with the tagged-v1
   * tag byte 0x00 (and `media.mode { binary_protocol: 'tagged-v1' }` is sent).
   * Validates non-empty, even-length (PCM16 sample aligned) frames up to
   * MAX_UPLINK_AUDIO_FRAME_BYTES. Returns false when the connection is not
   * attached/open, the frame is invalid, or ws is above the bufferedAmount
   * backpressure high-water mark (the frame is shed, never queued unboundedly).
   */
  sendAudioFrame(pcm16: Buffer | Uint8Array): boolean {
    this.diag.attempted += 1;
    const sock = this.currentSocket;
    const bufferedNow = this.readBufferedAmount(sock);
    this.noteBufferedAmount(bufferedNow);
    if (!sock) {
      this.diag.notAttached += 1;
      return false;
    }
    if (sock.closed || sock.abandoned) {
      this.diag.socketClosedOrAbandoned += 1;
      return false;
    }
    if (this.fatalInfo) {
      this.diag.fatal += 1;
      return false;
    }
    if (this.explicitClosing || this.closedFlag) {
      this.diag.socketClosedOrAbandoned += 1;
      return false;
    }
    if (sock.ws.readyState !== WS_OPEN) {
      this.diag.notOpenOrClosing += 1;
      return false;
    }
    if (!sock.attached) {
      this.diag.notAttached += 1;
      return false;
    }
    if (!(pcm16 instanceof Uint8Array)) {
      this.diag.invalidFrame += 1;
      return false;
    }
    const byteLength = pcm16.byteLength;
    if (byteLength === 0 || byteLength % 2 !== 0 || byteLength > MAX_UPLINK_AUDIO_FRAME_BYTES) {
      this.diag.invalidFrame += 1;
      return false;
    }
    const buffered = bufferedNow;
    if (typeof buffered === 'number' && Number.isFinite(buffered) && buffered > this.maxBufferedAudioBytes) {
      // Backpressure shed: count, sample and warn with a 1s aggregate window.
      // A shed frame is audio the Host never handed to the socket, so it is
      // permanently missing from MOSS's input (distinct from a seq gap, which
      // is a frame the Android client never delivered to the gateway).
      const now = Date.now();
      this.diag.shedBackpressure += 1;
      this.diag.shedTotalFrames += 1;
      this.diag.shedTotalBytes += byteLength;
      this.diag.shedLastAt = now;
      this.diag.shedLastBuffered = buffered;
      const estimatedMs = Math.round((byteLength / UPLINK_BYTES_PER_MS) * 10) / 10;
      this.diag.shedSample = {
        at: now,
        socketId: sock.id,
        state: this.stateValue,
        bufferedAmount: buffered,
        frameBytes: byteLength,
        estimatedMs,
      };
      if (this.diag.shedContinuousStartAt === null) this.diag.shedContinuousStartAt = now;
      this.diag.shedContinuousMaxMs = Math.max(this.diag.shedContinuousMaxMs, now - this.diag.shedContinuousStartAt);
      if (this.diag.shedWindowStartedAt === null) this.diag.shedWindowStartedAt = now;
      this.diag.shedWindowFrames += 1;
      this.diag.shedWindowBytes += byteLength;
      this.pushDiagEvent('shed_backpressure', { bufferedAmount: buffered });
      if (this.diag.shedLastWarnAt === 0 || now - this.diag.shedLastWarnAt >= SHED_WARN_INTERVAL_MS) {
        const windowMs = Math.max(0, now - (this.diag.shedWindowStartedAt ?? now));
        this.diag.shedWarnCount += 1;
        this.log('warn', 'MossConnection uplink audio shed by backpressure', {
          windowFrames: this.diag.shedWindowFrames,
          windowBytes: this.diag.shedWindowBytes,
          windowMs,
          bytesPerMs: UPLINK_BYTES_PER_MS,
          windowLostAudioMsEstimate: Math.round((this.diag.shedWindowBytes / UPLINK_BYTES_PER_MS) * 10) / 10,
          totalShedFrames: this.diag.shedTotalFrames,
          totalShedBytes: this.diag.shedTotalBytes,
          totalLostAudioMsEstimate: Math.round((this.diag.shedTotalBytes / UPLINK_BYTES_PER_MS) * 10) / 10,
          continuousShedMs: now - this.diag.shedContinuousStartAt,
          bufferedAmount: buffered,
          maxBufferedAudioBytes: this.maxBufferedAudioBytes,
          socketId: sock.id,
          state: this.stateValue,
          warnCount: this.diag.shedWarnCount,
        });
        this.diag.shedLastWarnAt = now;
        this.diag.shedWindowFrames = 0;
        this.diag.shedWindowBytes = 0;
        this.diag.shedWindowStartedAt = null;
      }
      return false;
    }
    const buf = Buffer.isBuffer(pcm16) ? pcm16 : Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
    let payload: Buffer = buf;
    if (this.taggedMode) {
      payload = Buffer.allocUnsafe(buf.length + 1);
      payload[0] = 0x00;
      buf.copy(payload, 1);
    }
    const sendStartedAt = Date.now();
    try {
      sock.ws.send(payload, { binary: true }, (err?: Error | null) => {
        const latencyMs = Math.max(0, Date.now() - sendStartedAt);
        if (err) {
          this.diag.sendCallbackError += 1;
          this.log('warn', 'MossConnection audio send failed', {
            message: errorMessage(err),
            count: this.diag.sendCallbackError,
            socketId: sock.id,
            latencyMs,
          });
          return;
        }
        this.diag.sendCallbackOk += 1;
        this.diag.sendCallbackLatencyTotalMs += latencyMs;
        this.diag.sendCallbackLatencyMaxMs = Math.max(this.diag.sendCallbackLatencyMaxMs, latencyMs);
        if (this.diag.shedContinuousStartAt !== null) {
          this.diag.shedContinuousMaxMs = Math.max(this.diag.shedContinuousMaxMs, Date.now() - this.diag.shedContinuousStartAt);
          this.diag.shedContinuousStartAt = null;
        }
      });
      this.diag.sentOk += 1;
      return true;
    } catch (err) {
      this.diag.sendThrew += 1;
      this.log('warn', 'MossConnection audio send threw', {
        message: errorMessage(err),
        count: this.diag.sendThrew,
        socketId: sock.id,
      });
      return false;
    }
  }

  /**
   * Toggle tagged-v1 framing for upstream audio frames. Enabling it sends the
   * `media.mode { binary_protocol: 'tagged-v1' }` frame (now if attached, or
   * right after every (re)attach). Disabling only affects local framing; the
   * server-side tagged-v1 mode has no verified reset.
   */
  setTaggedMode(enabled: boolean): void {
    this.taggedMode = Boolean(enabled);
    if (this.taggedMode) {
      const sock = this.currentSocket;
      if (sock && sock.attached && sock.ws.readyState === WS_OPEN) {
        this.rawSendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
      }
    }
  }

  /** `playback.chunk.completed` receipt for a played downstream audio chunk. */
  sendPlaybackCompleted(chunkId: string, meta: { runId?: string; turnId?: string } = {}): boolean {
    if (typeof chunkId !== 'string' || chunkId === '') return false;
    this.pruneAudioContexts();
    let ctx: AudioContextInfo | undefined;
    if (typeof meta.runId === 'string' && meta.runId !== '') {
      ctx = this.contextsByChunkKey.get(this.audioContextKey(meta.runId, chunkId))?.ctx;
    } else {
      // No run id supplied: fall back to the most recent context carrying this chunk id.
      for (const entry of this.contextsByChunkKey.values()) {
        if (entry.ctx.chunkId === chunkId) ctx = entry.ctx;
      }
    }
    const frame: Record<string, unknown> = { action: 'playback.chunk.completed', chunk_id: chunkId };
    const runId = meta.runId ?? ctx?.runId;
    const turnId = meta.turnId ?? ctx?.turnId;
    if (runId !== undefined) frame.run_id = runId;
    if (turnId !== undefined) frame.turn_id = turnId;
    return this.rawSendJson(frame);
  }

  /** `playback.completed` receipt for a finished response run. */
  sendPlaybackRunCompleted(runId: string, meta: { turnId?: string } = {}): boolean {
    if (typeof runId !== 'string' || runId === '') return false;
    this.pruneAudioContexts();
    const ctx = this.contextsByRun.get(runId)?.ctx;
    const frame: Record<string, unknown> = { action: 'playback.completed', run_id: runId };
    const turnId = meta.turnId ?? ctx?.turnId;
    if (turnId !== undefined) frame.turn_id = turnId;
    return this.rawSendJson(frame);
  }

  /** `playback.stopped` receipt (e.g. user interrupted playback). */
  sendPlaybackStopped(runId: string, opts: { turnId?: string; playedAudioMs?: number; reason?: string } = {}): boolean {
    if (typeof runId !== 'string' || runId === '') return false;
    this.pruneAudioContexts();
    const ctx = this.contextsByRun.get(runId)?.ctx;
    const frame: Record<string, unknown> = {
      action: 'playback.stopped',
      run_id: runId,
      played_audio_ms: opts.playedAudioMs ?? 0,
      reason: opts.reason ?? 'interrupted',
    };
    const turnId = opts.turnId ?? ctx?.turnId;
    if (turnId !== undefined) frame.turn_id = turnId;
    return this.rawSendJson(frame);
  }

  // ----- configuration / voice -------------------------------------------------

  private requireAttached(): SocketState {
    if (this.fatalInfo) throw new MossConnectionError(this.fatalInfo.code ?? 'fatal', this.fatalInfo.message, this.fatalInfo);
    if (this.explicitClosing || this.closedFlag || this.closePromise) throw new MossConnectionError('closed', 'MossConnection is closed');
    const sock = this.currentSocket;
    if (!sock || sock.closed || sock.abandoned || sock.ws.readyState !== WS_OPEN || !sock.attached) {
      throw new MossConnectionError('not_attached', 'MossConnection is not attached');
    }
    return sock;
  }

  private enqueueControl<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.controlChain.then(fn, fn);
    this.controlChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private controlRoundTrip(kind: ControlKind, frame: Record<string, unknown>, timeoutMs: number): Promise<FrameInfo> {
    return new Promise<FrameInfo>((resolve, reject) => {
      let sock: SocketState;
      try {
        sock = this.requireAttached();
      } catch (err) {
        reject(err);
        return;
      }
      if (this.activeControl) {
        reject(new MossConnectionError('control_busy', 'another control round-trip is already active'));
        return;
      }
      const entry: ActiveControl = {
        kind,
        socketId: sock.id,
        resolve,
        reject,
        timer: setTimeout(() => {
          if (this.activeControl !== entry) return;
          this.activeControl = null;
          this.log('warn', 'MossConnection control round-trip timed out', { kind, timeoutMs });
          // Isolate/drain this socket: late or unsolicited acks on it must never complete the next
          // round-trip. Terminating triggers the normal reconnect path.
          sock.abandoned = true;
          sock.errored = true;
          try {
            sock.ws.terminate();
          } catch {
            /* ignore */
          }
          reject(new MossConnectionError('timeout', `timed out after ${timeoutMs}ms waiting for ${kind} acknowledgement`));
        }, timeoutMs),
      };
      if (kind === 'session.update' && isRecord(frame.session)) entry.sessionPatch = frame.session;
      if (kind === 'media.configure' && isRecord(frame.output_audio)) {
        const requestedRate = num(frame.output_audio.sample_rate);
        if (requestedRate === 16000 || requestedRate === 24000 || requestedRate === 48000) {
          entry.requestedOutputSampleRate = requestedRate;
        }
      }
      if (kind === 'change_voice') {
        const requestedVoice = str(frame.voice_name);
        if (requestedVoice !== undefined && requestedVoice !== '') entry.voiceId = requestedVoice;
      }
      unrefTimer(entry.timer);
      this.activeControl = entry;
      if (!this.sendOnSocket(sock, frame)) {
        clearTimeout(entry.timer);
        if (this.activeControl === entry) this.activeControl = null;
        reject(new MossConnectionError('not_attached', 'socket is not open'));
      }
    });
  }

  private completeControl(kind: ControlKind, frame: FrameInfo, sock?: SocketState): boolean {
    const ac = this.activeControl;
    if (!ac || ac.kind !== kind) return false;
    if (sock !== undefined && ac.socketId !== sock.id) return false;
    clearTimeout(ac.timer);
    this.activeControl = null;
    ac.resolve(frame);
    return true;
  }

  private failActiveControl(err: unknown): void {
    const ac = this.activeControl;
    if (!ac) return;
    this.activeControl = null;
    clearTimeout(ac.timer);
    ac.reject(err);
  }

  /**
   * Configure the attached session:
   *  1. local validation (instructions <= 16000 Unicode chars, tools <= 128,
   *     only verified fields) — rejects with MossValidationError before any
   *     frame is sent;
   *  2. `session.update` with the verified fields -> `session.updated {error:""}`;
   *  3. `media.configure` (pcm16 in/out, client playback) -> `media.configured`.
   *  4. optional `media.output.configure {speed?, volume_db?, delivery_lead_ms?}`
   *     -> `media.output.configured {volume_db, speed, delivery_lead_ms}`
   *     (probe P15). Sent only when at least one of speechRate / volumeDb /
   *     deliveryLeadMs was given, and only with those fields. Never fails
   *     configure: the failure is reported in `result.output`.
   *  5. optional `change_voice {voice_name: voiceId}` -> `voice_changed
   *     {name: voiceId}` (probe P13). A rejected/unavailable voice (e.g.
   *     `voice_unavailable`) does NOT fail configure: the session keeps the
   *     official default voice and the failure is reported in `result.voice`.
    * Calls are serialized. The connection layer never replays configuration
    * automatically after a reconnect; the upper layer calls configure() again
    * when it receives 'reconnected'.
   */
  configure(options: ConfigureOptions): Promise<ConfigureResult> {
    let validated: ValidatedConfigure;
    try {
      validated = validateConfigure(options);
    } catch (err) {
      return Promise.reject(err);
    }
    return this.enqueueControl(() => this.runConfigure(validated));
  }

  private async runConfigure(v: ValidatedConfigure): Promise<ConfigureResult> {
    this.requireAttached();
    const timeoutMs = v.timeoutMs ?? this.timing.configureTimeoutMs;
    let sessionUpdated: ConfigureResult['sessionUpdated'];
    if (v.sessionPatch !== null) {
      const ack = await this.controlRoundTrip('session.update', { action: 'session.update', session: v.sessionPatch }, timeoutMs);
      const d = isRecord(ack.data) ? ack.data : {};
      if (typeof d.error === 'string' && d.error !== '') {
        throw this.makeServerError('session_update_failed', d.error, ack.data);
      }
      const tools = Array.isArray(d.tools)
        ? d.tools.filter((name): name is string => typeof name === 'string').map((name) => this.scrub(name))
        : [];
      sessionUpdated = { tools, raw: this.safeRaw(ack.data, SESSION_RAW_KEYS) ?? {} };
      const replyLanguage = str(d.reply_language);
      if (replyLanguage !== undefined) sessionUpdated.replyLanguage = this.scrub(replyLanguage);
    }
    // Request the explicit rate, else the last negotiated/caller-default rate. The *label* used
    // for downstream audio before this round-trip succeeds is always the M0 default 48000.
    const sampleRate: OutputSampleRate = v.outputSampleRate ?? this.desiredOutputSampleRate;
    const mediaAck = await this.controlRoundTrip(
      'media.configure',
      {
        action: 'media.configure',
        profile: 'standard',
        output_audio: { format: 'pcm16', sample_rate: sampleRate },
        input_audio: { format: 'pcm16' },
        playback: 'client',
      },
      timeoutMs,
    );
    const md = isRecord(mediaAck.data) ? mediaAck.data : {};
    if (typeof md.error === 'string' && md.error !== '') {
      throw this.makeServerError('media_configure_failed', md.error, mediaAck.data);
    }
    const outRate = num(isRecord(md.output_audio) ? md.output_audio.sample_rate : undefined);
    if (outRate === 16000 || outRate === 24000 || outRate === 48000) {
      this.outputSampleRateValue = outRate;
      this.desiredOutputSampleRate = outRate;
    }
    const inRate = num(isRecord(md.input_audio) ? md.input_audio.sample_rate : undefined);
    const result: ConfigureResult = {
      updatedSession: sessionUpdated !== undefined,
      media: {
        outputSampleRate: this.outputSampleRateValue,
        inputSampleRate: inRate ?? MOSS_PROTOCOL_LIMITS.inputSampleRate,
        raw: this.safeRaw(mediaAck.data, MEDIA_RAW_KEYS) ?? {},
      },
    };
    if (sessionUpdated !== undefined) result.sessionUpdated = sessionUpdated;
    // P15: audio output settings go out as their own `media.output.configure`
    // frame AFTER media.configured succeeded. Same level as change_voice (sent
    // before it here); a failure never fails configure().
    if (v.output !== null) {
      result.output = await this.applyOutputAfterConfigure(v.output, timeoutMs);
    }
    if (v.voiceId !== undefined) {
      result.voice = await this.applyVoiceAfterConfigure(v.voiceId);
    }
    return result;
  }

  /**
   * P15: apply speechRate / volumeDb / deliveryLeadMs via a dedicated
   * `media.output.configure` frame. Only the requested fields are put in the
   * frame body (protocol names `speed` / `volume_db` / `delivery_lead_ms`);
   * omitted fields keep the server's current cumulative value. Never throws:
   * a rejected / timed-out step must not take the call down. A server
   * rejection (e.g. `invalid_public_request`) is terminal for this exact tuple
   * on this connection (never retried); timeout/transport failures are
   * retried at most once on a later configure(), then degrade permanently so
   * reconnects cannot loop on it.
   */
  private async applyOutputAfterConfigure(
    output: { speechRate?: number; volumeDb?: number; deliveryLeadMs?: number },
    timeoutMs: number,
  ): Promise<ConfigureOutputResult> {
    const body: Record<string, number> = {};
    if (output.speechRate !== undefined) body.speed = output.speechRate;
    if (output.volumeDb !== undefined) body.volume_db = output.volumeDb;
    if (output.deliveryLeadMs !== undefined) body.delivery_lead_ms = output.deliveryLeadMs;
    const key = JSON.stringify([body.speed ?? null, body.volume_db ?? null, body.delivery_lead_ms ?? null]);
    const known = this.outputFailures.get(key);
    if (known?.terminal) {
      return { applied: false, code: known.code, message: known.message, skipped: true };
    }
    try {
      const ack = await this.controlRoundTrip(
        'media.output.configure',
        { action: 'media.output.configure', ...body },
        timeoutMs,
      );
      const d = isRecord(ack.data) ? ack.data : {};
      const errText = str(d.error);
      if (errText !== undefined && errText !== '') {
        throw this.makeServerError('output_configure_failed', errText, ack.data);
      }
      this.outputFailures.delete(key);
      const result: ConfigureOutputResult = { applied: true };
      const speed = num(d.speed);
      if (speed !== undefined) result.speed = speed;
      const volumeDb = num(d.volume_db);
      if (volumeDb !== undefined) result.volumeDb = volumeDb;
      const deliveryLeadMs = num(d.delivery_lead_ms);
      if (deliveryLeadMs !== undefined) result.deliveryLeadMs = deliveryLeadMs;
      result.raw = this.safeRaw(d, OUTPUT_RAW_KEYS) ?? {};
      return result;
    } catch (err) {
      const rawCode = err instanceof MossServerError
        ? err.code
        : err instanceof MossConnectionError
          ? err.code
          : 'output_configure_failed';
      const code = this.scrub(rawCode || 'output_configure_failed');
      const message = this.scrub(err instanceof Error ? err.message : String(err));
      const serverRejection = err instanceof MossServerError;
      const attempts = (known?.attempts ?? 0) + 1;
      const terminal = serverRejection || attempts >= 2;
      this.outputFailures.set(key, { terminal, attempts, code, message });
      this.log('warn', 'MossConnection media.output.configure during configure failed; keeping the server audio settings', {
        code,
        attempts,
        terminal,
      });
      return { applied: false, code, message };
    }
  }

  /**
   * P13: apply the requested voice after the session is configured. Never
   * throws: the call must stay usable on the official default voice when the
   * account rejects / cannot use the chosen voice. A server rejection is
   * terminal for this connection (never retried); a timeout/transport failure
   * is retried at most once on a later configure (reconnect), then degrades
   * permanently for this connection so reconnects cannot loop on it.
   */
  private async applyVoiceAfterConfigure(voiceId: string): Promise<ConfigureVoiceResult> {
    const known = this.voiceFailures.get(voiceId);
    if (known?.terminal) {
      return { requestedVoiceId: voiceId, applied: false, code: known.code, message: known.message, skipped: true };
    }
    try {
      await this.controlRoundTrip('change_voice', { action: 'change_voice', voice_name: voiceId }, this.timing.voiceTimeoutMs);
      this.voiceFailures.delete(voiceId);
      return { requestedVoiceId: voiceId, applied: true };
    } catch (err) {
      const rawCode = err instanceof MossServerError
        ? err.code
        : err instanceof MossConnectionError
          ? err.code
          : 'voice_change_failed';
      const code = this.scrub(rawCode || 'voice_change_failed');
      const message = this.scrub(err instanceof Error ? err.message : String(err));
      const serverRejection = err instanceof MossServerError;
      const attempts = (known?.attempts ?? 0) + 1;
      const terminal = serverRejection || attempts >= 2;
      this.voiceFailures.set(voiceId, { terminal, attempts, code, message });
      this.log('warn', 'MossConnection change_voice during configure failed; keeping the official default voice', {
        code,
        attempts,
        terminal,
      });
      return { requestedVoiceId: voiceId, applied: false, code, message };
    }
  }

  /**
   * Verify a voice id via the separate `change_voice {voice_name}` action.
   * Resolves `{ ok: true }` on a success frame (`voice_changed` / `voice.changed`
   * / `voice.updated` / `session.updated`) or `{ ok: false, code }` for
   * `voice_unavailable` (and other server errors / timeout). Rejects only for
   * transport misuse (not attached, closed, invalid argument).
   */
  verifyVoice(voiceId: string): Promise<VoiceVerifyResult> {
    if (typeof voiceId !== 'string' || voiceId.trim() === '') {
      return Promise.reject(new MossValidationError('INVALID_VOICE_ID', 'voiceId must be a non-empty string', 'voiceId'));
    }
    return this.enqueueControl(async (): Promise<VoiceVerifyResult> => {
      this.requireAttached();
      const safeVoiceId = this.scrub(voiceId);
      try {
        const frame = await this.controlRoundTrip('change_voice', { action: 'change_voice', voice_name: voiceId }, this.timing.voiceTimeoutMs);
        return { ok: true, voiceId: safeVoiceId, frame: this.sanitizeFrame(frame) };
      } catch (err) {
        if (err instanceof MossServerError) {
          return { ok: false, voiceId: safeVoiceId, code: this.scrub(err.code), message: this.scrub(err.message) };
        }
        if (err instanceof MossConnectionError && err.code === 'timeout') {
          return { ok: false, voiceId: safeVoiceId, code: 'timeout', message: this.scrub(err.message) };
        }
        throw err;
      }
    });
  }

  /**
   * Send a standalone spoken commentary that is NOT bound to a delegation.
   * Probe P13b (real service): `session.commentary.append` without
   * `delegation_id` is accepted, acknowledged as
   * `session.commentary.appended {delegation_id:null, client_event_id}` and
   * starts a spoken response (`response.created{kind:"speech"}` + audio).
   * Used only for the optional connect greeting; never throws and never
   * enters the delegation Outbox. Returns true when the frame was handed to
   * the open, attached socket.
   */
  sendStandaloneCommentary(content: string): boolean {
    if (typeof content !== 'string') return false;
    const text = content.trim();
    if (text.length === 0) return false;
    if (unicodeLength(text) > MOSS_PROTOCOL_LIMITS.appendMaxChars) return false;
    if (this.fatalInfo || this.explicitClosing || this.closedFlag || this.closePromise) return false;
    const sock = this.currentSocket;
    if (!sock || sock.closed || sock.abandoned || sock.ws.readyState !== WS_OPEN || !sock.attached) return false;
    try {
      const frame = {
        action: 'session.commentary.append',
        event_id: `evt_${randomUUID()}`,
        content: text,
        status: 'in_progress',
      };
      const sent = this.sendOnSocket(sock, frame);
      if (sent) this.log('debug', 'MossConnection standalone commentary sent', { chars: unicodeLength(text) });
      return sent;
    } catch {
      return false;
    }
  }

  // ----- close / dispose -------------------------------------------------------

  /**
   * Graceful shutdown: send `session.close`, wait for `session.closed` (usage),
   * then close the WebSocket with code 1000. The whole sequence is bounded by
   * closeTimeoutMs (3s by default); on timeout the socket is terminated.
   * Explicit close never reconnects.
   */
  close(): Promise<CloseResult> {
    if (this.closePromise) return this.closePromise;
    this.explicitClosing = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closePromise = this.doClose().catch((err): CloseResult => {
      this.log('error', 'MossConnection close failed', { message: errorMessage(err) });
      this.closedFlag = true;
      this.currentSocket = null;
      this.setState('closed');
      this.rejectConnect(new MossConnectionError('closed', 'MossConnection closed'));
      return { graceful: false, sessionClosed: false, forced: true };
    });
    return this.closePromise;
  }

  private async doClose(): Promise<CloseResult> {
    const sock = this.currentSocket;
    const deadline = Date.now() + this.timing.closeTimeoutMs;
    let usage: SessionUsage | undefined;
    let sessionClosedAck = false;
    let forced = false;
    let wsCloseCode: number | undefined;

    this.failActiveControl(new MossConnectionError('closed', 'MossConnection closed while waiting for a reply'));
    this.failToolWaiters('closed');

    if (sock && !sock.closed) {
      this.stopHeartbeat(sock);
      if (sock.attachTimer !== undefined) {
        clearTimeout(sock.attachTimer);
        sock.attachTimer = undefined;
      }
      if (sock.attachRejectTimer !== undefined) {
        clearTimeout(sock.attachRejectTimer);
        sock.attachRejectTimer = undefined;
      }
      const ws = sock.ws;
      const readyState = ws.readyState;
      if (readyState === WS_OPEN) {
        const closeEvent = new Promise<number>((resolve) => {
          ws.once('close', (code: number) => resolve(typeof code === 'number' ? code : 1006));
        });
        if (sock.attached) {
          const ackPromise = new Promise<{ usage?: SessionUsage } | null>((resolve) => {
            this.pendingCloseAck = {
              resolve: (u) => {
                resolve({ usage: u });
              },
            };
          });
          const sent = this.sendOnSocket(sock, { action: 'session.close' });
          if (sent) {
            const ack = await raceWithTimeout(ackPromise, Math.max(0, deadline - Date.now()));
            if (this.pendingCloseAck !== null) this.pendingCloseAck = null;
            if (ack) {
              sessionClosedAck = true;
              usage = ack.usage;
            } else {
              forced = true;
            }
          } else {
            this.pendingCloseAck = null;
            forced = true;
          }
        }
        if (!forced) {
          try {
            ws.close(1000);
          } catch {
            /* ignore */
          }
          const remaining = Math.max(0, deadline - Date.now());
          const code = remaining > 0 ? await raceWithTimeout(closeEvent, remaining) : null;
          if (code !== null) wsCloseCode = code;
          else forced = true;
        }
        if (forced || ws.readyState !== WS_CLOSED) {
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
          const code = await raceWithTimeout(closeEvent, 250);
          if (code !== null) wsCloseCode = code;
        }
      } else if (readyState === WS_CONNECTING) {
        // A CONNECTING socket cannot complete a graceful close handshake; terminating it is forced.
        forced = true;
        const closeEvent = new Promise<number>((resolve) => {
          ws.once('close', (code: number) => resolve(typeof code === 'number' ? code : 1006));
        });
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        const code = await raceWithTimeout(closeEvent, 250);
        if (code !== null) wsCloseCode = code;
      } else if (readyState === WS_CLOSING) {
        // CLOSING: give the in-progress closing handshake a chance to finish within the budget;
        // if it does not, terminate and report forced=true.
        const closeEvent = new Promise<number>((resolve) => {
          ws.once('close', (code: number) => resolve(typeof code === 'number' ? code : 1006));
        });
        const remaining = Math.max(0, deadline - Date.now());
        const code = remaining > 0 ? await raceWithTimeout(closeEvent, remaining) : null;
        if (code !== null) {
          wsCloseCode = code;
        } else {
          forced = true;
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
          const afterTerminate = await raceWithTimeout(closeEvent, 250);
          if (afterTerminate !== null) wsCloseCode = afterTerminate;
        }
      } else if (readyState === WS_CLOSED) {
        // Already closed before close() was called: nothing to terminate, reuse the observed code.
        if (sock.closeCode !== undefined) wsCloseCode = sock.closeCode;
      }
    }

    // Finalize: no further reconnect or pending work.
    this.currentSocket = null;
    this.pendingCloseAck = null;
    this.failAllAppends();
    this.failToolWaiters('closed');
    this.seenFunctionCalls.clear();
    this.resetAudioContexts();
    this.closedFlag = true;
    this.setState('closed');
    this.rejectConnect(new MossConnectionError('closed', 'MossConnection closed'));
    const result: CloseResult = { graceful: sessionClosedAck && !forced, sessionClosed: sessionClosedAck, forced };
    if (usage !== undefined) result.usage = usage;
    if (wsCloseCode !== undefined) result.wsCloseCode = wsCloseCode;
    this.log('info', 'MossConnection closed', {
      graceful: result.graceful,
      sessionClosed: result.sessionClosed,
      forced: result.forced,
      wsCloseCode: wsCloseCode ?? null,
    });
    return result;
  }

  /** Same as close(), then drops every listener and timer. */
  async dispose(): Promise<CloseResult> {
    try {
      return await this.close();
    } finally {
      if (this.reconnectTimer !== null) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.failActiveControl(new MossConnectionError('closed', 'MossConnection disposed'));
      this.emitter.removeAllListeners();
    }
  }
}
