/**
 * JSON persistence layer for dsh-moss-concertante.
 *
 * Design:
 * - One JSON document per collection under `dataDir` (default
 *   `~/.dsh/moss-concertante/`), zero native dependencies.
 * - Atomic writes: a uniquely named `<file>.<pid>.<random>.tmp` is written,
 *   fsynced and then renamed over `<file>`; the temp file is unlinked on any
 *   failure.
 * - A data-directory-level process lock (lock file keyed by the normalized
 *   dataDir path in the OS temp dir) keeps two processes from truncating each
 *   other's rolling collections. Multiple store instances in the same process
 *   share the lock and one serialized operation queue per dataDir.
 * - Corrupt / unreadable JSON never throws on read: the bad file is moved
 *   aside to `<file>.corrupt-<ts>` and the collection's default value is
 *   returned. Invalid argument values on write do throw.
 * - Every public operation is serialised through one internal promise queue
 *   so concurrent callers can never interleave read-modify-write cycles, and
 *   reads observe all previously issued writes. Each mutation is flushed to
 *   disk before its promise resolves (no debounce, no timers).
 * - All timestamps are epoch milliseconds (number), consistent with
 *   `types.ts`.
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type {
  OutboxFrame,
  OutboxKind,
  PluginSettings,
  TaskRecord,
  TaskStatus,
  VoiceProfile,
} from './types.js';
import { DEFAULT_SETTINGS } from './types.js';
import { sha256Hex } from './util.js';
import { normalizeDirectToolSettings } from './direct-tools/settings.js';
import type { DirectToolSettings } from './direct-tools/types.js';

// ---------------------------------------------------------------------------
// Limits and constants
// ---------------------------------------------------------------------------

export const MAX_TASKS = 500;
export const MAX_OUTBOX_FRAMES = 2000;
/** Unacked outbox frames older than this are marked expired (30 days). */
export const OUTBOX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_CALLS = 200;
export const MAX_SUMMARIES = 200;
/** Default wait for another process holding the same dataDir lock. */
export const STORE_LOCK_TIMEOUT_MS = 2000;

export interface StoreLimits {
  maxTasks: number;
  maxOutboxFrames: number;
  outboxTtlMs: number;
  maxCalls: number;
  maxSummaries: number;
}

export const DEFAULT_STORE_LIMITS: Readonly<StoreLimits> = Object.freeze({
  maxTasks: MAX_TASKS,
  maxOutboxFrames: MAX_OUTBOX_FRAMES,
  outboxTtlMs: OUTBOX_TTL_MS,
  maxCalls: MAX_CALLS,
  maxSummaries: MAX_SUMMARIES,
});

export interface JsonStoreOptions {
  /** Data directory; defaults to `defaultDataDir()` (`~/.dsh/moss-concertante`). */
  dataDir?: string;
  /** Injectable clock (ms) for deterministic tests; defaults to Date.now. */
  now?: () => number;
  /** Override rolling limits (tests / advanced use); partial values fall back to defaults. */
  limits?: Partial<StoreLimits>;
  /** How long an operation waits for another process's dataDir lock; default 2000ms. */
  lockTimeoutMs?: number;
}

/** Allowed numeric / enum ranges for `VoiceProfile` (shared with the settings UI). */
export const PROFILE_LIMITS = Object.freeze({
  // Probe P15 (real service, 2026-12-21): `media.output.configure` accepts
  // closed intervals and fractional values for all three fields.
  // `default` = the fresh-session value the real service echoes (probe P15),
  // used by the settings UI when a follow-server-default field is switched off.
  speechRate: Object.freeze({ min: 0.5, max: 1.5, default: 1 }),
  volumeDb: Object.freeze({ min: -20, max: 16, default: 0 }),
  idleTimeoutS: Object.freeze({ min: 5, max: 600 }),
  deliveryLeadMs: Object.freeze({ min: 300, max: 10000, default: 2000 }),
  personaNameMaxChars: 64,
  aliasMaxCount: 32,
  aliasMaxChars: 64,
  personaPromptMaxChars: 8000,
  replyRulesMaxChars: 8000,
  scenarioDescriptionMaxChars: 4000,
  replyLanguageMaxChars: 32,
  voiceIdMaxChars: 128,
  stableUserIdMaxChars: 128,
});

export const OUTPUT_SAMPLE_RATES = Object.freeze([16000, 24000, 48000] as const);
export const SCENARIO_PRESETS = Object.freeze(['normal', 'eager', 'cautious'] as const);
export const WAKE_POLICIES = Object.freeze(['speech', 'none'] as const);
/** Selectable modes for `sessionCreatePermission` (default `'auto'`). */
export const SESSION_CREATE_PERMISSION_MODES = Object.freeze(['auto', 'workspace-write', 'default'] as const);
/** Selectable values for `sessionCreatePreset` (default `'standard'`). */
export const SESSION_CREATE_PRESETS = Object.freeze(['standard', 'default'] as const);
/** Selectable review model backends for `settings.llmReview.model` (default `'moss'`). */
export const LLM_REVIEW_MODELS = Object.freeze(['moss', 'dsh-auxiliary'] as const);
/** Selectable per-feature switches for `settings.llmReview.watchdog` / `.prevoice` (default `'off'`). */
export const LLM_REVIEW_MODES = Object.freeze(['off', 'shadow', 'on'] as const);

const TASK_STATUSES: readonly TaskStatus[] = [
  'queued',
  'running',
  'waiting_user',
  'waiting_credential',
  'completed',
  'failed',
  'cancelled',
  'ambiguous',
];
const TASK_STATUS_SET: ReadonlySet<string> = new Set<string>(TASK_STATUSES);
/** Only these terminal statuses may be evicted to enforce the task rolling limit. */
const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'completed',
  'failed',
  'cancelled',
  'ambiguous',
]);
const OUTBOX_KINDS: readonly OutboxKind[] = ['thinking', 'commentary', 'final'];
const OUTBOX_KIND_SET: ReadonlySet<string> = new Set<string>(OUTBOX_KINDS);
const OUTBOX_STATUSES: readonly OutboxFrame['status'][] = ['in_progress', 'completed', 'failed'];
const OUTBOX_STATUS_SET: ReadonlySet<string> = new Set<string>(OUTBOX_STATUSES);
const TRANSCRIPT_ROLES: readonly TranscriptRole[] = ['user', 'assistant', 'system'];
const TRANSCRIPT_ROLE_SET: ReadonlySet<string> = new Set<string>(TRANSCRIPT_ROLES);

/** Safe callId used to build transcript filenames (no path separators). */
const SAFE_CALL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TOKEN_PREFIX = 'mlg_';

// ---------------------------------------------------------------------------
// Public record shapes owned by the store
// ---------------------------------------------------------------------------

export type TranscriptRole = 'user' | 'assistant' | 'system';

/** One line of `transcripts/<callId>.jsonl`. */
export interface TranscriptLine {
  at: number;
  role: TranscriptRole;
  text: string;
  taskId?: string;
  /**
   * Canonical conversation turn (MOSS `input.transcript.*` carries `turn` as a
   * string such as "1"/"11"; the Host preserves that string on events, the
   * wire and disk). Optional: legacy lines and assistant lines have no turn
   * and keep their append-only semantics.
   */
  turn?: string;
  /**
   * Revision number for turn-keyed lines. Draft `updated` captions are never
   * persisted; a confirmed `done` is revision 1 (or higher after a duplicate
   * done), and each `input.transcript.revised` bumps it. `readTranscript`
   * folds by (role, turn): the highest revision wins (a lower-revision line
   * appended later never rolls it back; ties/missing revisions go to the later
   * appended line) while the JSONL file keeps every appended revision as an
   * audit trail.
   */
  revision?: number;
}

export interface CallRecord {
  callId: string;
  startedAt: number;
  endedAt?: number;
  targetSessionIds: string[];
  taskIds: string[];
  /** Path relative to `dataDir`, always `transcripts/<callId>.jsonl`. */
  transcriptPath: string;
  /**
   * @deprecated Legacy inline diagnostics blob (calls.json bloat, M8). New
   * diagnostics are written to `diagnostics/<callId>.json` via
   * `writeCallDiagnostics` / read via `readCallDiagnostics`. Normalization
   * still accepts an inline blob from old calls.json files; `loadCalls`
   * migrates it to the per-call file and removes it from calls.json.
   */
  diagnostics?: Record<string, unknown>;
}

export interface StartCallInput {
  callId?: string;
  startedAt?: number;
  targetSessionIds?: string[];
  taskIds?: string[];
}

export interface TranscriptEntryInput {
  role: TranscriptRole;
  text: string;
  taskId?: string;
  at?: number;
  /** Canonical MOSS user-input turn string (e.g. `"3"`). */
  turn?: string;
  /** Monotonic revision within `turn` (1 = first confirmed text). */
  revision?: number;
}

export interface GatewayTokenRecord {
  id: string;
  /** sha256 hex of the plaintext token; the plaintext is never stored. */
  tokenHash: string;
  label: string;
  createdAt: number;
  revokedAt?: number;
  /**
   * Epoch milliseconds after which the token is no longer accepted (H-2).
   * Absent for ordinary long-lived tokens; pairing tokens always carry one.
   */
  expiresAt?: number;
  /**
   * Token lifetime class:
   *  - `'pairing'`: short-lived QR pairing token, redeemed once for a device token;
   *  - `'device'`: long-lived device token used for normal HTTP/WS auth.
   * Absent on legacy records (and normalized to `'device'` on read).
   */
  kind?: GatewayTokenKind;
  /**
   * Epoch milliseconds at which a pairing token was exchanged for a device
   * token. Only pairing records are ever marked; device tokens ignore it.
   */
  consumedAt?: number;
}

/** `'pairing'` = short-lived QR pairing token; `'device'` = long-lived device token. */
export type GatewayTokenKind = 'pairing' | 'device';

export interface ListTokensOptions {
  /** Include revoked records (audit mode). Default false. */
  includeRevoked?: boolean;
  /** Include expired records (audit mode). Default false. */
  includeExpired?: boolean;
}

export interface CreateTokenOptions {
  /** Optional lifetime in milliseconds; when present the token gets an `expiresAt`. */
  ttlMs?: number;
  /** Token kind; defaults to `'device'`. `'pairing'` requires a positive `ttlMs`. */
  kind?: GatewayTokenKind;
  /** Optional label override (same normalization as the positional label). */
  label?: string;
}

export interface CreatedToken {
  /** Plaintext token. Returned exactly once, from `createToken`; never persisted. */
  token: string;
  record: GatewayTokenRecord;
}

/** Why `redeemPairingToken` refused to exchange a token. */
export type PairingRedeemErrorCode =
  | 'invalid-token'
  | 'already-consumed'
  | 'expired'
  | 'revoked'
  | 'not-pairing-token';

/**
 * Typed failure raised by `redeemPairingToken`. The gateway reads the `code`
 * (duck-typed, so it needs no runtime import of this module) to answer
 * `410 already-consumed` vs `401 invalid-token`.
 */
export class PairingRedeemError extends Error {
  readonly code: PairingRedeemErrorCode;

  constructor(code: PairingRedeemErrorCode, message: string) {
    super(message);
    this.name = 'PairingRedeemError';
    this.code = code;
  }
}

export interface RedeemPairingTokenOptions {
  /** Optional label override for the device token; defaults to the pairing label. */
  label?: string;
}

export interface RedeemedPairingToken {
  /** Plaintext of the new device token. Returned exactly once; never persisted. */
  token: string;
  /** Metadata of the new device token (new id, same label, kind `'device'`, no `expiresAt`). */
  record: GatewayTokenRecord;
}

/** Cached summary of an old undelivered receipt (for `dsh_pending_receipts`). */
export interface ReceiptSummaryRecord {
  delegationId: string;
  taskId: string;
  targetTitle: string;
  status: TaskStatus;
  result: string;
  summary: string;
  createdAt: number;
  deliveredAt?: number;
}

export interface ReceiptSummaryInput {
  delegationId: string;
  taskId: string;
  targetTitle?: string;
  status: TaskStatus;
  result?: string;
  summary: string;
  createdAt?: number;
  deliveredAt?: number;
}

/**
 * Outbox frame as persisted. Frames that are past the 30-day TTL are kept in
 * minimal form: `content` is cleared to `''`, `ackedAt` is removed and
 * `expiredAt` records when expiry happened. The remaining fields are the
 * minimum needed to describe the old receipt in a summary.
 */
export interface StoredOutboxFrame extends OutboxFrame {
  expiredAt?: number;
}

export interface CallPatch {
  startedAt?: number;
  endedAt?: number;
  targetSessionIds?: string[];
  taskIds?: string[];
  /**
   * @deprecated Replace the persisted per-call diagnostics summary. Routed to
   * `diagnostics/<callId>.json` (never stored inline in calls.json anymore).
   */
  diagnostics?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cpLen(text: string): number {
  return Array.from(text).length;
}

function cloneDefaultSettings(): PluginSettings {
  return cloneJson(DEFAULT_SETTINGS);
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

function normalizeNonNegative(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function defaultDataDir(): string {
  return path.join(os.homedir(), '.dsh', 'moss-concertante');
}

export { defaultDataDir };

/** Convenience factory for the real data directory (`~/.dsh/moss-concertante`). */
export function createDefaultStore(): JsonStore {
  return new JsonStore({ dataDir: defaultDataDir() });
}

// ---------------------------------------------------------------------------
// Data-directory process lock (shared by all instances in this process)
// ---------------------------------------------------------------------------

interface DirLockState {
  /** Number of live JsonStore instances in this process currently holding a ref. */
  refs: number;
  /** Serialized operation queue shared by every store instance for this dataDir. */
  tail: Promise<void>;
  /** Serializes lock-file create/remove operations inside this process. */
  lockChain: Promise<void>;
  /** Lock-file token owned by this process while refs > 0. */
  token: string | null;
  lockPath: string;
}

const DIR_LOCK_STATES = new Map<string, DirLockState>();

/**
 * Canonical key for a data directory: resolved, Windows drive letter / whole
 * path case-folded, trailing separators removed (root and UNC share roots are
 * preserved). Two spellings of the same directory map to one lock.
 */
function normalizeDataDirKey(dataDir: string): string {
  let resolved = path.resolve(dataDir);
  if (process.platform === 'win32') resolved = resolved.toLowerCase();
  const root = path.parse(resolved).root;
  let out = resolved;
  while (out.length > root.length && (out.endsWith(path.sep) || out.endsWith('/'))) {
    out = out.slice(0, -1);
  }
  return out;
}

function lockFilePath(key: string): string {
  return path.join(os.tmpdir(), 'moss-concertante-store-locks', `store-${sha256Hex(key)}.lock`);
}

function dirLockState(key: string): DirLockState {
  let state = DIR_LOCK_STATES.get(key);
  if (state === undefined) {
    state = {
      refs: 0,
      tail: Promise.resolve(),
      lockChain: Promise.resolve(),
      token: null,
      lockPath: lockFilePath(key),
    };
    DIR_LOCK_STATES.set(key, state);
  }
  return state;
}

function withLockChain<T>(state: DirLockState, fn: () => Promise<T>): Promise<T> {
  const run = state.lockChain.then(fn, fn);
  state.lockChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function delayMs(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const handle = setTimeout(resolve, ms);
    (handle as unknown as { unref?: () => void }).unref?.();
  });
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Create the lock file exclusively; wait for live holders, reclaim stale (dead-pid) locks. */
async function acquireFileLockLocked(state: DirLockState, timeoutMs: number): Promise<void> {
  await fs.mkdir(path.dirname(state.lockPath), { recursive: true });
  const token = randomBytes(16).toString('hex');
  const payload = `${JSON.stringify({ pid: process.pid, token, startedAt: Date.now() })}\n`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fs.writeFile(state.lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      state.token = token;
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let holderPid: number | null = null;
      try {
        const raw = await fs.readFile(state.lockPath, 'utf8');
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isRecord(parsed) && typeof parsed.pid === 'number') holderPid = parsed.pid;
        } catch {
          /* partially written or foreign file */
        }
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === 'ENOENT') continue;
      }
      let stale = false;
      if (holderPid === null) {
        try {
          const stat = await fs.stat(state.lockPath);
          stale = Date.now() - stat.mtimeMs > 1000;
        } catch {
          continue;
        }
      } else if (holderPid === process.pid) {
        // No live in-process ref holds it (refs was 0), so this is a leftover
        // from an earlier store lifetime in this same process.
        stale = true;
      } else if (!isProcessAlive(holderPid)) {
        stale = true;
      }
      if (stale) {
        try {
          await fs.unlink(state.lockPath);
        } catch {
          /* best effort; another process may have removed it first */
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `moss-concertante store data directory is locked by another process (pid ${holderPid ?? 'unknown'})`,
        );
      }
      await delayMs(20);
    }
  }
}

/** Remove the lock file only when it still carries this process's token. */
async function releaseFileLockLocked(state: DirLockState): Promise<void> {
  const token = state.token;
  state.token = null;
  if (token === null) return;
  try {
    const raw = await fs.readFile(state.lockPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.token !== token) return;
  } catch {
    return;
  }
  try {
    await fs.unlink(state.lockPath);
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// Settings validation / normalisation
// ---------------------------------------------------------------------------

function settingsError(message: string): never {
  throw new Error(`Invalid settings: ${message}`);
}

function checkStringField(
  value: unknown,
  field: string,
  opts: { allowEmpty?: boolean; maxChars?: number } = {},
): void {
  if (typeof value !== 'string') settingsError(`${field} must be a string`);
  if (opts.allowEmpty === false && value.trim().length === 0) {
    settingsError(`${field} must not be empty`);
  }
  if (opts.maxChars !== undefined && cpLen(value) > opts.maxChars) {
    settingsError(`${field} must be at most ${opts.maxChars} characters`);
  }
}

function checkEnumField<T extends string | number>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): void {
  if (!allowed.includes(value as T)) {
    settingsError(`${field} must be one of ${allowed.map(String).join(', ')}`);
  }
}

/**
 * Normalize `sessionCreatePermission`: only the three documented values are
 * accepted; any missing / illegal value becomes the default `'auto'` (this
 * field never rejects a settings document).
 */
export function normalizeSessionCreatePermission(
  value: unknown,
): PluginSettings['sessionCreatePermission'] {
  return typeof value === 'string' && (SESSION_CREATE_PERMISSION_MODES as readonly string[]).includes(value)
    ? (value as PluginSettings['sessionCreatePermission'])
    : 'auto';
}

/**
 * Normalize `sessionCreatePreset`: only the two documented values are
 * accepted; any missing / illegal value becomes the default `'standard'` (this
 * field never rejects a settings document).
 */
export function normalizeSessionCreatePreset(
  value: unknown,
): PluginSettings['sessionCreatePreset'] {
  return typeof value === 'string' && (SESSION_CREATE_PRESETS as readonly string[]).includes(value)
    ? (value as PluginSettings['sessionCreatePreset'])
    : 'standard';
}

/**
 * Normalize `llmReview`: any non-object becomes the full default block; a
 * partial object is merged field-by-field over the defaults and every unknown
 * / illegal field value falls back to its default (`model: 'moss'`,
 * `watchdog: 'off'`, `prevoice: 'off'`). This field never rejects a settings
 * document.
 */
export function normalizeLlmReviewSettings(value: unknown): PluginSettings['llmReview'] {
  const source: UnknownRecord = isRecord(value) ? value : {};
  return {
    model:
      typeof source.model === 'string' && (LLM_REVIEW_MODELS as readonly string[]).includes(source.model)
        ? (source.model as PluginSettings['llmReview']['model'])
        : 'moss',
    watchdog:
      typeof source.watchdog === 'string' && (LLM_REVIEW_MODES as readonly string[]).includes(source.watchdog)
        ? (source.watchdog as PluginSettings['llmReview']['watchdog'])
        : 'off',
    prevoice:
      typeof source.prevoice === 'string' && (LLM_REVIEW_MODES as readonly string[]).includes(source.prevoice)
        ? (source.prevoice as PluginSettings['llmReview']['prevoice'])
        : 'off',
  };
}

function checkNumberRange(value: unknown, field: string, min: number, max: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    settingsError(`${field} must be a finite number in ${min}..${max}`);
  }
}

/** `null` means "follow the server default" (the field is not sent); anything else must be in range. */
function checkNullableNumberRange(value: unknown, field: string, min: number, max: number): void {
  if (value === null) return;
  checkNumberRange(value, field, min, max);
}

/**
 * P15: legacy `profile.volume` was a 0..1 linear gain with no valid mapping to
 * the protocol's `volume_db` (-20..16 dB). It is dropped (read as null = follow
 * the server default) and never converted; every other field is kept.
 */
export function dropLegacyVolumeField(profile: Record<string, unknown>): void {
  if (Object.prototype.hasOwnProperty.call(profile, 'volume')) delete profile.volume;
}

function validateVoiceProfile(profile: UnknownRecord): void {
  const L = PROFILE_LIMITS;
  checkStringField(profile.personaName, 'profile.personaName', {
    allowEmpty: false,
    maxChars: L.personaNameMaxChars,
  });
  if (!Array.isArray(profile.aliases)) settingsError('profile.aliases must be an array of strings');
  if (profile.aliases.length > L.aliasMaxCount) {
    settingsError(`profile.aliases must contain at most ${L.aliasMaxCount} entries`);
  }
  profile.aliases.forEach((alias: unknown, index: number) => {
    checkStringField(alias, `profile.aliases[${index}]`, {
      allowEmpty: false,
      maxChars: L.aliasMaxChars,
    });
  });
  checkStringField(profile.personaPrompt, 'profile.personaPrompt', {
    allowEmpty: true,
    maxChars: L.personaPromptMaxChars,
  });
  checkStringField(profile.replyRules, 'profile.replyRules', {
    allowEmpty: true,
    maxChars: L.replyRulesMaxChars,
  });
  checkEnumField(profile.scenarioPreset, 'profile.scenarioPreset', SCENARIO_PRESETS);
  checkStringField(profile.scenarioDescription, 'profile.scenarioDescription', {
    allowEmpty: true,
    maxChars: L.scenarioDescriptionMaxChars,
  });
  checkStringField(profile.replyLanguage, 'profile.replyLanguage', {
    allowEmpty: false,
    maxChars: L.replyLanguageMaxChars,
  });
  checkStringField(profile.voiceId, 'profile.voiceId', {
    allowEmpty: true,
    maxChars: L.voiceIdMaxChars,
  });
  // Optional connect-greeting switch (default true when absent; manager reads it as an optional profile field).
  if (profile.greetingEnabled !== undefined && typeof profile.greetingEnabled !== 'boolean') {
    settingsError('profile.greetingEnabled must be a boolean when present');
  }
  checkNullableNumberRange(profile.speechRate, 'profile.speechRate', L.speechRate.min, L.speechRate.max);
  checkNullableNumberRange(profile.volumeDb, 'profile.volumeDb', L.volumeDb.min, L.volumeDb.max);
  checkNumberRange(profile.idleTimeoutS, 'profile.idleTimeoutS', L.idleTimeoutS.min, L.idleTimeoutS.max);
  checkEnumField(profile.wakePolicy, 'profile.wakePolicy', WAKE_POLICIES);
  checkEnumField(profile.outputSampleRate, 'profile.outputSampleRate', OUTPUT_SAMPLE_RATES);
  checkNullableNumberRange(
    profile.deliveryLeadMs,
    'profile.deliveryLeadMs',
    L.deliveryLeadMs.min,
    L.deliveryLeadMs.max,
  );
  if (profile.memoryScope !== 'user') settingsError("profile.memoryScope must be 'user'");
  checkStringField(profile.stableUserId, 'profile.stableUserId', {
    allowEmpty: true,
    maxChars: L.stableUserIdMaxChars,
  });
}

/**
 * Basic validation of a `PluginSettings` value before it is persisted.
 * Throws `Error('Invalid settings: ...')` on the first violation.
 */
export function validateSettings(settings: unknown): void {
  if (!isRecord(settings)) settingsError('root must be an object');

  const allowed = settings.allowedSessionIds;
  if (!Array.isArray(allowed)) settingsError('allowedSessionIds must be an array of strings');
  allowed.forEach((id: unknown, index: number) => {
    if (typeof id !== 'string' || id.length === 0) {
      settingsError(`allowedSessionIds[${index}] must be a non-empty string`);
    }
  });

  if (!isRecord(settings.profile)) settingsError('profile must be an object');
  validateVoiceProfile(settings.profile);

  const gateway = settings.gateway;
  if (!isRecord(gateway)) settingsError('gateway must be an object');
  if (
    typeof gateway.port !== 'number' ||
    !Number.isInteger(gateway.port) ||
    gateway.port < 1 ||
    gateway.port > 65535
  ) {
    settingsError('gateway.port must be an integer in 1..65535');
  }
  if (typeof gateway.tailscaleEnabled !== 'boolean') {
    settingsError('gateway.tailscaleEnabled must be a boolean');
  }
  checkStringField(gateway.tailscaleAddress, 'gateway.tailscaleAddress', {
    allowEmpty: true,
    maxChars: 255,
  });
  if (!Array.isArray(gateway.sourceAllowlist)) {
    settingsError('gateway.sourceAllowlist must be an array of strings');
  }
  gateway.sourceAllowlist.forEach((entry: unknown, index: number) => {
    checkStringField(entry, `gateway.sourceAllowlist[${index}]`, { allowEmpty: false, maxChars: 255 });
  });

  const summarizer = settings.summarizer;
  if (summarizer !== null) {
    if (!isRecord(summarizer)) settingsError('summarizer must be null or { provider, model }');
    checkStringField(summarizer.provider, 'summarizer.provider', { allowEmpty: false, maxChars: 128 });
    checkStringField(summarizer.model, 'summarizer.model', { allowEmpty: false, maxChars: 256 });
  }

  if (typeof settings.timelineReceipts !== 'boolean') {
    settingsError('timelineReceipts must be a boolean');
  }

  // Unknown / illegal values normalize to the default 'auto' instead of
  // rejecting the whole document (older files without the field get 'auto').
  settings.sessionCreatePermission = normalizeSessionCreatePermission(settings.sessionCreatePermission);

  // Unknown / illegal values normalize to the default 'standard' instead of
  // rejecting the whole document (older files without the field get 'standard').
  settings.sessionCreatePreset = normalizeSessionCreatePreset(settings.sessionCreatePreset);

  // Unknown / illegal values (and non-objects) normalize to the safe defaults
  // instead of rejecting the whole document; partial objects are filled in
  // field-by-field.
  settings.llmReview = normalizeLlmReviewSettings(settings.llmReview);

  const credentials = settings.credentials;
  if (!isRecord(credentials)) settingsError('credentials must be an object');
  for (const [key, entry] of Object.entries(credentials)) {
    if (key.length === 0) settingsError('credentials keys must be non-empty');
    if (!isRecord(entry) || typeof entry.allowBackendModelRead !== 'boolean') {
      settingsError(`credentials["${key}"].allowBackendModelRead must be a boolean`);
    }
  }

  // Direct tools: validate the container and normalise in place. Unknown keys
  // are dropped, tools de-duplicated/bounded, numbers rounded & clamped, and
  // the master switch stays off unless the stored value is literally `true`.
  // A missing field (older settings files) is filled with the safe defaults.
  const directTools = settings.directTools;
  if (directTools !== undefined && !isRecord(directTools)) {
    settingsError('directTools must be an object');
  }
  settings.directTools = normalizeDirectToolSettings(directTools);
}

/**
 * Merge a parsed settings document over the defaults (so older/partial files
 * keep working) and validate the result. Throws when the stored values are
 * invalid; the caller treats that like a corrupt file.
 */
function normalizeStoredSettings(raw: unknown): PluginSettings {
  if (!isRecord(raw)) throw new Error('settings root must be an object');
  if (raw.profile !== undefined && !isRecord(raw.profile)) throw new Error('settings.profile must be an object');
  if (raw.gateway !== undefined && !isRecord(raw.gateway)) throw new Error('settings.gateway must be an object');
  const defaults = cloneDefaultSettings();
  let profile: VoiceProfile;
  if (raw.profile === undefined) {
    profile = defaults.profile;
  } else {
    const stored = raw.profile as UnknownRecord;
    profile = { ...defaults.profile, ...stored } as VoiceProfile;
    dropLegacyVolumeField(profile as unknown as Record<string, unknown>);
    // Legacy settings files persisted the old defaults. Those values were legal
    // under the old schema but cannot be sent to `media.output.configure`:
    //  - deliveryLeadMs 0..299 (old default 0) is below the protocol minimum of 300
    //  - speechRate in (1.5, 2] is above the protocol maximum of 1.5
    // They become null (follow the server default) instead of turning the whole
    // file into "corrupt" and resetting the user's other profile fields. Values
    // that were already illegal before stay illegal (the file is quarantined).
    if (
      typeof profile.deliveryLeadMs === 'number' &&
      profile.deliveryLeadMs >= 0 &&
      profile.deliveryLeadMs < PROFILE_LIMITS.deliveryLeadMs.min
    ) {
      profile.deliveryLeadMs = null;
    }
    if (
      typeof profile.speechRate === 'number' &&
      profile.speechRate > PROFILE_LIMITS.speechRate.max &&
      profile.speechRate <= 2
    ) {
      profile.speechRate = null;
    }
  }
  const merged: PluginSettings = {
    allowedSessionIds:
      raw.allowedSessionIds === undefined
        ? defaults.allowedSessionIds
        : (raw.allowedSessionIds as string[]),
    profile,
    gateway:
      raw.gateway === undefined
        ? defaults.gateway
        : ({ ...defaults.gateway, ...(raw.gateway as UnknownRecord) } as PluginSettings['gateway']),
    summarizer:
      raw.summarizer === undefined
        ? defaults.summarizer
        : (raw.summarizer as PluginSettings['summarizer']),
    timelineReceipts:
      raw.timelineReceipts === undefined
        ? defaults.timelineReceipts
        : (raw.timelineReceipts as boolean),
    credentials:
      raw.credentials === undefined
        ? defaults.credentials
        : (raw.credentials as PluginSettings['credentials']),
    directTools:
      raw.directTools === undefined
        ? defaults.directTools
        : (isRecord(raw.directTools)
          ? ({ ...defaults.directTools, ...(raw.directTools as UnknownRecord) } as DirectToolSettings)
          : (raw.directTools as DirectToolSettings)),
    sessionCreatePermission:
      raw.sessionCreatePermission === undefined
        ? defaults.sessionCreatePermission
        : (raw.sessionCreatePermission as PluginSettings['sessionCreatePermission']),
    sessionCreatePreset:
      raw.sessionCreatePreset === undefined
        ? defaults.sessionCreatePreset
        : (raw.sessionCreatePreset as PluginSettings['sessionCreatePreset']),
    llmReview:
      raw.llmReview === undefined
        ? defaults.llmReview
        : normalizeLlmReviewSettings(raw.llmReview),
  };
  validateSettings(merged);
  return merged;
}

// ---------------------------------------------------------------------------
// Collection normalisers (validate parsed JSON; throw for wrong root shape)
// ---------------------------------------------------------------------------

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function filterStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry: unknown): entry is string => typeof entry === 'string');
}

function assertStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry: unknown) => typeof entry !== 'string')) {
    throw new TypeError(`${field} must be an array of strings`);
  }
  return value as string[];
}

// --- tasks ----------------------------------------------------------------

/**
 * Per-record read validation, aligned with `assertTaskRecordInput` on write.
 * A single damaged entry (missing ids, bad status, non-numeric timestamps,
 * non-array progress) is dropped in isolation; sibling valid tasks survive.
 */
function isTaskRecordLike(value: unknown): value is TaskRecord {
  return (
    isRecord(value) &&
    typeof value.taskId === 'string' &&
    value.taskId.length > 0 &&
    typeof value.delegationId === 'string' &&
    typeof value.targetSessionId === 'string' &&
    typeof value.status === 'string' &&
    TASK_STATUS_SET.has(value.status) &&
    isFiniteNumber(value.createdAt) &&
    isFiniteNumber(value.updatedAt) &&
    Array.isArray(value.progress)
  );
}

function normalizeTasks(raw: unknown): TaskRecord[] {
  if (!Array.isArray(raw)) throw new Error('tasks.json root must be an array');
  return raw.filter(isTaskRecordLike);
}

function assertTaskRecordInput(task: unknown): asserts task is TaskRecord {
  if (!isRecord(task)) throw new TypeError('TaskRecord must be an object');
  if (typeof task.taskId !== 'string' || task.taskId.length === 0) {
    throw new TypeError('TaskRecord.taskId must be a non-empty string');
  }
  if (typeof task.delegationId !== 'string') {
    throw new TypeError('TaskRecord.delegationId must be a string');
  }
  if (typeof task.targetSessionId !== 'string') {
    throw new TypeError('TaskRecord.targetSessionId must be a string');
  }
  if (typeof task.status !== 'string' || !TASK_STATUS_SET.has(task.status)) {
    throw new TypeError(`TaskRecord.status is invalid: ${String(task.status)}`);
  }
  if (!isFiniteNumber(task.createdAt) || !isFiniteNumber(task.updatedAt)) {
    throw new TypeError('TaskRecord.createdAt/updatedAt must be finite numbers (epoch ms)');
  }
  if (!Array.isArray(task.progress)) {
    throw new TypeError('TaskRecord.progress must be an array');
  }
}

// --- outbox ---------------------------------------------------------------

function isValidOutboxFrameRaw(value: unknown): value is UnknownRecord {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.eventId === 'string' &&
    value.eventId.length > 0 &&
    typeof value.delegationId === 'string' &&
    typeof value.kind === 'string' &&
    OUTBOX_KIND_SET.has(value.kind) &&
    typeof value.content === 'string' &&
    typeof value.status === 'string' &&
    OUTBOX_STATUS_SET.has(value.status) &&
    isFiniteNumber(value.createdAt) &&
    isFiniteNumber(value.tries)
  );
}

function normalizeOneOutboxFrame(raw: UnknownRecord): StoredOutboxFrame {
  const ackedAt = isFiniteNumber(raw.ackedAt) ? raw.ackedAt : undefined;
  const expiredAt = isFiniteNumber(raw.expiredAt) ? raw.expiredAt : undefined;
  const frame: StoredOutboxFrame = {
    id: raw.id as string,
    eventId: raw.eventId as string,
    delegationId: raw.delegationId as string,
    kind: raw.kind as OutboxKind,
    content: expiredAt === undefined ? (raw.content as string) : '',
    status: raw.status as OutboxFrame['status'],
    createdAt: raw.createdAt as number,
    tries: raw.tries as number,
    ...(ackedAt !== undefined ? { ackedAt } : {}),
    ...(expiredAt !== undefined ? { expiredAt } : {}),
  };
  return frame;
}

function normalizeOutbox(raw: unknown): StoredOutboxFrame[] {
  if (!Array.isArray(raw)) throw new Error('outbox.json root must be an array');
  const frames: StoredOutboxFrame[] = [];
  for (const item of raw) {
    if (isValidOutboxFrameRaw(item)) frames.push(normalizeOneOutboxFrame(item));
  }
  return frames;
}

function assertOutboxFrameInput(frame: unknown): asserts frame is OutboxFrame {
  if (!isValidOutboxFrameRaw(frame)) {
    throw new TypeError(
      'OutboxFrame requires id, eventId, delegationId, kind(thinking|commentary|final), ' +
        'content, status(in_progress|completed|failed), createdAt(number) and tries(number)',
    );
  }
}

// --- calls / transcripts --------------------------------------------------

function defaultTranscriptPath(callId: string): string {
  return `transcripts/${callId}.jsonl`;
}

/** Per-call diagnostics file (kept out of calls.json, M8). */
function defaultDiagnosticsPath(callId: string): string {
  return `diagnostics/${callId}.json`;
}

function isSafeStoredTranscriptPath(value: string): boolean {
  if (value.length === 0 || value.includes('\0')) return false;
  const normalized = value.replace(/\\/g, '/');
  if (!normalized.startsWith('transcripts/') || !normalized.endsWith('.jsonl')) return false;
  return !normalized.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');
}

function normalizeCalls(raw: unknown): CallRecord[] {
  if (!Array.isArray(raw)) throw new Error('calls.json root must be an array');
  const records: CallRecord[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.callId !== 'string' || !SAFE_CALL_ID.test(item.callId)) continue;
    if (!isFiniteNumber(item.startedAt)) continue;
    const record: CallRecord = {
      callId: item.callId,
      startedAt: item.startedAt,
      targetSessionIds: filterStringArray(item.targetSessionIds),
      taskIds: filterStringArray(item.taskIds),
      transcriptPath: defaultTranscriptPath(item.callId),
    };
    if (isFiniteNumber(item.endedAt)) record.endedAt = item.endedAt;
    if (typeof item.transcriptPath === 'string' && isSafeStoredTranscriptPath(item.transcriptPath)) {
      record.transcriptPath = item.transcriptPath.replace(/\\/g, '/');
    }
    if (isRecord(item.diagnostics)) {
      try {
        const cloned: unknown = JSON.parse(JSON.stringify(item.diagnostics));
        if (isRecord(cloned)) record.diagnostics = cloned;
      } catch {
        // A corrupt diagnostics blob must not hide the call record itself.
      }
    }
    records.push(record);
  }
  return records;
}

// --- tokens ---------------------------------------------------------------

function normalizeTokens(raw: unknown): GatewayTokenRecord[] {
  if (!Array.isArray(raw)) throw new Error('tokens.json root must be an array');
  const records: GatewayTokenRecord[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== 'string' || item.id.length === 0 || seenIds.has(item.id)) continue;
    if (typeof item.tokenHash !== 'string' || item.tokenHash.length === 0) continue;
    if (!isFiniteNumber(item.createdAt)) continue;
    const record: GatewayTokenRecord = {
      id: item.id,
      tokenHash: item.tokenHash,
      label: typeof item.label === 'string' ? item.label : '',
      createdAt: item.createdAt,
      // Legacy records (written before `kind` existed) are long-lived device tokens.
      kind: item.kind === 'pairing' ? 'pairing' : 'device',
    };
    if (isFiniteNumber(item.revokedAt)) record.revokedAt = item.revokedAt;
    if (isFiniteNumber(item.expiresAt)) record.expiresAt = item.expiresAt;
    if (isFiniteNumber(item.consumedAt)) record.consumedAt = item.consumedAt;
    seenIds.add(item.id);
    records.push(record);
  }
  return records;
}

/** True when a token record has a finite `expiresAt` at or before `now`. */
function isTokenExpired(record: GatewayTokenRecord, now: number): boolean {
  return typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt) && record.expiresAt <= now;
}

/** True for a pairing token that was already exchanged for a device token. */
function isConsumedPairingToken(record: GatewayTokenRecord): boolean {
  return record.kind === 'pairing' && typeof record.consumedAt === 'number' && Number.isFinite(record.consumedAt);
}

function normalizeTokenKind(raw: unknown): GatewayTokenKind {
  if (raw === undefined || raw === null) return 'device';
  if (raw === 'pairing' || raw === 'device') return raw;
  throw new TypeError("createToken.kind must be 'pairing' or 'device' when present");
}

function hashesEqual(storedHex: string, candidateHex: string): boolean {
  if (storedHex.length !== candidateHex.length) return false;
  try {
    const a = Buffer.from(storedHex, 'hex');
    const b = Buffer.from(candidateHex, 'hex');
    if (a.length === 0 || a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// --- summaries ------------------------------------------------------------

function normalizeSummaries(raw: unknown): ReceiptSummaryRecord[] {
  if (!Array.isArray(raw)) throw new Error('summaries.json root must be an array');
  const records: ReceiptSummaryRecord[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.delegationId !== 'string' || item.delegationId.length === 0) continue;
    if (typeof item.taskId !== 'string') continue;
    if (typeof item.status !== 'string' || !TASK_STATUS_SET.has(item.status)) continue;
    if (!isFiniteNumber(item.createdAt)) continue;
    const record: ReceiptSummaryRecord = {
      delegationId: item.delegationId,
      taskId: item.taskId,
      targetTitle: typeof item.targetTitle === 'string' ? item.targetTitle : '',
      status: item.status as TaskStatus,
      result: typeof item.result === 'string' ? item.result : '',
      summary: typeof item.summary === 'string' ? item.summary : '',
      createdAt: item.createdAt,
    };
    if (isFiniteNumber(item.deliveredAt)) record.deliveredAt = item.deliveredAt;
    records.push(record);
  }
  return records;
}

// ---------------------------------------------------------------------------
// JsonStore
// ---------------------------------------------------------------------------

export class JsonStore {
  readonly dataDir: string;
  readonly limits: StoreLimits;
  private readonly now: () => number;
  private readonly dirState: DirLockState;
  private readonly lockTimeoutMs: number;
  /** Whether this instance currently holds a reference on the process lock. */
  private lockHeld = false;
  /**
   * Monotonic revocation epoch for gateway tokens. Incremented synchronously
   * (before the disk write resolves) whenever a token is revoked or removed so
   * the gateway can cheaply detect "something changed" on every inbound frame
   * without re-hashing the presented token each time.
   */
  private tokenEpoch = 0;
  /** In-process listeners notified with the revoked token's sha256 hash. */
  private readonly tokenRevokedListeners = new Set<(tokenHash: string) => void>();

  constructor(options: JsonStoreOptions = {}) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('JsonStore options must be an object');
    }
    const dataDir = options.dataDir ?? defaultDataDir();
    if (typeof dataDir !== 'string' || dataDir.length === 0) {
      throw new TypeError('JsonStore.dataDir must be a non-empty string');
    }
    this.dataDir = path.resolve(dataDir);
    this.dirState = dirLockState(normalizeDataDirKey(dataDir));
    const now = options.now ?? Date.now;
    if (typeof now !== 'function') throw new TypeError('JsonStore.now must be a function');
    this.now = now;
    const lockTimeout = options.lockTimeoutMs;
    this.lockTimeoutMs =
      typeof lockTimeout === 'number' && Number.isFinite(lockTimeout) && lockTimeout >= 0
        ? Math.floor(lockTimeout)
        : STORE_LOCK_TIMEOUT_MS;
    const provided: Partial<StoreLimits> = options.limits ?? {};
    this.limits = {
      maxTasks: normalizePositiveInteger(provided.maxTasks, MAX_TASKS),
      maxOutboxFrames: normalizePositiveInteger(provided.maxOutboxFrames, MAX_OUTBOX_FRAMES),
      outboxTtlMs: normalizeNonNegative(provided.outboxTtlMs, OUTBOX_TTL_MS),
      maxCalls: normalizePositiveInteger(provided.maxCalls, MAX_CALLS),
      maxSummaries: normalizePositiveInteger(provided.maxSummaries, MAX_SUMMARIES),
    };
  }

  /**
   * Wait for every queued operation to settle (writes are flushed to disk by
   * the time their own promise resolves). Idempotent; no timers are used.
   */
  async dispose(): Promise<void> {
    const state = this.dirState;
    for (;;) {
      const current = state.tail;
      await current;
      if (current === state.tail) break;
    }
    await this.releaseDirLock();
  }

  /** Current token-revocation epoch (see {@link onTokenRevoked}). */
  get revocationEpoch(): number {
    return this.tokenEpoch;
  }

  /**
   * Subscribe to immediate token revocation notices. The listener receives the
   * revoked token's sha256 `tokenHash` (never the plaintext) so a gateway can
   * close every matching WebSocket right away instead of waiting for the next
   * periodic re-check. Returns an unsubscribe function.
   */
  onTokenRevoked(listener: (tokenHash: string) => void): () => void {
    if (typeof listener !== 'function') return () => undefined;
    this.tokenRevokedListeners.add(listener);
    return () => {
      this.tokenRevokedListeners.delete(listener);
    };
  }

  private touchTokenEpoch(tokenHash: string): void {
    this.tokenEpoch += 1;
    for (const listener of [...this.tokenRevokedListeners]) {
      try {
        listener(tokenHash);
      } catch {
        /* a broken listener must never break token revocation */
      }
    }
  }

  // -------------------------------------------------------------------------
  // Queue + low-level file helpers
  // -------------------------------------------------------------------------

  /**
   * Acquire (or share) the data-directory process lock for this instance.
   * All state transitions happen on the per-directory lock chain so acquires
   * and releases from several in-process instances cannot interleave.
   */
  private async ensureDirLock(state: DirLockState): Promise<void> {
    if (this.lockHeld) return;
    await withLockChain(state, async () => {
      if (this.lockHeld) return;
      if (state.refs === 0) {
        await acquireFileLockLocked(state, this.lockTimeoutMs);
      }
      state.refs += 1;
      this.lockHeld = true;
    });
  }

  private async releaseDirLock(): Promise<void> {
    if (!this.lockHeld) return;
    const state = this.dirState;
    this.lockHeld = false;
    await withLockChain(state, async () => {
      if (state.refs > 0) state.refs -= 1;
      if (state.refs === 0) {
        await releaseFileLockLocked(state);
      }
    });
  }

  /**
   * Run `task` after all previously queued operations for this dataDir (across
   * every JsonStore instance in this process) under the process lock; a
   * rejection does not poison the queue.
   */
  private run<T>(task: () => Promise<T>): Promise<T> {
    const state = this.dirState;
    const result = state.tail.then(async () => {
      await this.ensureDirLock(state);
      return task();
    });
    state.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private filePath(fileName: string): string {
    return path.join(this.dataDir, fileName);
  }

  /**
   * Move a corrupt file to `<file>.corrupt-<ts>` (suffix -1, -2, ... only on
   * collision). Best effort: never throws, so reads can always fall back.
   */
  private async quarantineCorrupt(fileName: string): Promise<void> {
    const source = this.filePath(fileName);
    const base = `${source}.corrupt-${this.now()}`;
    try {
      let target = base;
      for (let n = 1; ; n++) {
        try {
          await fs.access(target);
        } catch {
          break; // does not exist -> free name
        }
        target = `${base}-${n}`;
      }
      await fs.rename(source, target);
    } catch {
      // Best effort only: the caller still returns the collection default.
    }
  }

  /**
   * Read and parse `<dataDir>/<fileName>`.
   * - ENOENT -> `fallback()`.
   * - JSON.parse failure or `normalize` throwing -> quarantine the file and
   *   return `fallback()` (never throws for corrupt content).
   */
  private async readJsonFile<T>(
    fileName: string,
    fallback: () => T,
    normalize: (raw: unknown) => T,
  ): Promise<T> {
    const filePath = this.filePath(fileName);
    let text: string;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback();
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      return normalize(parsed);
    } catch {
      await this.quarantineCorrupt(fileName);
      return fallback();
    }
  }

  /**
   * Write a unique temp file next to `<file>`, fsync it, then atomically
   * rename it over `<file>`. The temp file is always unlinked on failure.
   * Creates the data dir on demand.
   */
  private async writeJsonAtomic(fileName: string, data: unknown): Promise<void> {
    const target = this.filePath(fileName);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const payload = `${JSON.stringify(data, null, 2)}\n`;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    let renamed = false;
    try {
      handle = await fs.open(tmp, 'w');
      await handle.writeFile(payload, 'utf8');
      // fsync before rename so the rename can never publish a partial file.
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(tmp, target);
      renamed = true;
      // Best-effort directory fsync (supported on POSIX; Windows may reject).
      try {
        const dirHandle = await fs.open(this.dataDir, 'r');
        try {
          await dirHandle.sync();
        } finally {
          await dirHandle.close();
        }
      } catch {
        /* directory fsync is not available on every platform */
      }
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close();
        } catch {
          /* ignore */
        }
      }
      if (!renamed) {
        try {
          await fs.unlink(tmp);
        } catch {
          /* best effort: the temp file may never have been created */
        }
      }
    }
  }

  private transcriptAbsPath(transcriptPath: string): string {
    const abs = path.resolve(this.dataDir, transcriptPath);
    const rel = path.relative(this.dataDir, abs);
    if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Unsafe transcript path: ${transcriptPath}`);
    }
    return abs;
  }

  // -------------------------------------------------------------------------
  // Settings: settings.json
  // -------------------------------------------------------------------------

  /** Load `PluginSettings`; missing or corrupt files yield defaults (corrupt ones are quarantined). */
  loadSettings(): Promise<PluginSettings> {
    return this.run(() =>
      this.readJsonFile<PluginSettings>('settings.json', cloneDefaultSettings, normalizeStoredSettings),
    );
  }

  /** Alias of `loadSettings()`. */
  load(): Promise<PluginSettings> {
    return this.loadSettings();
  }

  /**
   * Validate and persist `PluginSettings` atomically. Rejects without writing
   * anything when validation fails. Resolves with the saved snapshot.
   */
  saveSettings(settings: PluginSettings): Promise<PluginSettings> {
    return this.run(async () => {
      validateSettings(settings);
      const snapshot = cloneJson(settings);
      await this.writeJsonAtomic('settings.json', snapshot);
      return cloneJson(snapshot);
    });
  }

  /** Alias of `saveSettings(settings)`. */
  save(settings: PluginSettings): Promise<PluginSettings> {
    return this.saveSettings(settings);
  }

  // -------------------------------------------------------------------------
  // Tasks: tasks.json
  // -------------------------------------------------------------------------

  private loadTasks(): Promise<TaskRecord[]> {
    return this.readJsonFile<TaskRecord[]>('tasks.json', () => [], normalizeTasks);
  }

  /** Evict the oldest terminal (completed/failed/cancelled/ambiguous) tasks by updatedAt; never evicts active ones. */
  private trimTasks(tasks: TaskRecord[]): void {
    while (tasks.length > this.limits.maxTasks) {
      let victim = -1;
      let oldest = Number.POSITIVE_INFINITY;
      for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i] as TaskRecord;
        if (!TERMINAL_TASK_STATUSES.has(task.status)) continue;
        const rawStamp = Number.isFinite(task.updatedAt) ? task.updatedAt : task.createdAt;
        const stamp = Number.isFinite(rawStamp) ? rawStamp : 0;
        if (stamp < oldest) {
          oldest = stamp;
          victim = i;
        }
      }
      if (victim < 0) break; // only active tasks remain: keep them even above the cap
      tasks.splice(victim, 1);
    }
  }

  /** Insert or replace (matched by taskId) and flush. Enforces the rolling limit. */
  upsert(task: TaskRecord): Promise<TaskRecord> {
    return this.run(async () => {
      assertTaskRecordInput(task);
      const tasks = await this.loadTasks();
      const stored = cloneJson(task);
      const index = tasks.findIndex((entry) => entry.taskId === stored.taskId);
      if (index >= 0) tasks[index] = stored;
      else tasks.push(stored);
      this.trimTasks(tasks);
      await this.writeJsonAtomic('tasks.json', tasks);
      return cloneJson(stored);
    });
  }

  get(taskId: string): Promise<TaskRecord | undefined> {
    return this.run(async () => {
      const tasks = await this.loadTasks();
      const found = tasks.find((entry) => entry.taskId === taskId);
      return found === undefined ? undefined : cloneJson(found);
    });
  }

  /** All stored tasks in insertion order (oldest first). */
  list(): Promise<TaskRecord[]> {
    return this.run(async () => {
      const tasks = await this.loadTasks();
      return tasks.map((task) => cloneJson(task));
    });
  }

  /** Remove a task by id; resolves true when a record was removed. */
  remove(taskId: string): Promise<boolean> {
    return this.run(async () => {
      const tasks = await this.loadTasks();
      const index = tasks.findIndex((entry) => entry.taskId === taskId);
      if (index < 0) return false;
      tasks.splice(index, 1);
      await this.writeJsonAtomic('tasks.json', tasks);
      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Outbox: outbox.json
  // -------------------------------------------------------------------------

  private loadOutboxSwept(at: number): Promise<{ frames: StoredOutboxFrame[]; changed: boolean }> {
    return this.readJsonFile<StoredOutboxFrame[]>('outbox.json', () => [], normalizeOutbox).then(
      (frames) => ({ frames, changed: this.sweepOutbox(frames, at) }),
    );
  }

  /**
   * Apply outbox housekeeping in place: drop acked frames, expire unacked
   * frames older than the TTL (clearing heavy fields), and minimise any
   * already-expired frame. Returns whether anything changed.
   */
  private sweepOutbox(frames: StoredOutboxFrame[], at: number): boolean {
    let changed = false;
    for (let i = frames.length - 1; i >= 0; i--) {
      const frame = frames[i] as StoredOutboxFrame;
      if (frame.ackedAt !== undefined) {
        // Acked frames are deleted immediately; a leftover one is removed on load.
        frames.splice(i, 1);
        changed = true;
        continue;
      }
      if (frame.expiredAt !== undefined) {
        if (frame.content !== '') {
          frames[i] = {
            id: frame.id,
            eventId: frame.eventId,
            delegationId: frame.delegationId,
            kind: frame.kind,
            status: frame.status,
            createdAt: frame.createdAt,
            tries: frame.tries,
            content: '',
            expiredAt: frame.expiredAt,
          };
          changed = true;
        }
        continue;
      }
      if (at - frame.createdAt >= this.limits.outboxTtlMs) {
        frames[i] = {
          id: frame.id,
          eventId: frame.eventId,
          delegationId: frame.delegationId,
          kind: frame.kind,
          status: frame.status,
          createdAt: frame.createdAt,
          tries: frame.tries,
          content: '',
          expiredAt: at,
        };
        changed = true;
      }
    }
    return changed;
  }

  /** Enforce the frame cap: evict oldest expired frames first, then oldest pending frames. */
  private trimOutbox(frames: StoredOutboxFrame[]): void {
    const max = this.limits.maxOutboxFrames;
    while (frames.length > max) {
      let victim = -1;
      let victimTime = Number.POSITIVE_INFINITY;
      let victimExpired = false;
      for (let i = 0; i < frames.length; i++) {
        const frame = frames[i] as StoredOutboxFrame;
        const expired = frame.expiredAt !== undefined;
        const better =
          victim < 0 ||
          (expired && !victimExpired) ||
          (expired === victimExpired && frame.createdAt < victimTime);
        if (better) {
          victim = i;
          victimTime = frame.createdAt;
          victimExpired = expired;
        }
      }
      if (victim < 0) break;
      frames.splice(victim, 1);
    }
  }

  /**
   * Persist a frame. Appending a frame whose `id` already exists replaces it
   * in place (useful to persist an updated `tries` count); `ackedAt` and
   * `expiredAt` are never accepted from the caller. Resolves with the
   * post-sweep persisted shape (an already-stale frame comes back minimal with
   * `content:''` and `expiredAt` set).
   */
  append(frame: OutboxFrame): Promise<StoredOutboxFrame> {
    return this.run(async () => {
      assertOutboxFrameInput(frame);
      const at = this.now();
      const { frames } = await this.loadOutboxSwept(at);
      const stored = normalizeOneOutboxFrame({
        ...(frame as unknown as UnknownRecord),
        ackedAt: undefined,
        expiredAt: undefined,
      });
      const index = frames.findIndex((entry) => entry.id === stored.id);
      if (index >= 0) frames[index] = stored;
      else frames.push(stored);
      // A frame appended with an already-stale createdAt is expired right away.
      this.sweepOutbox(frames, at);
      this.trimOutbox(frames);
      await this.writeJsonAtomic('outbox.json', frames);
      // Return the post-sweep, post-trim persisted shape: an already-stale
      // appended frame comes back minimal (content cleared, expiredAt set)
      // rather than as the pre-sweep caller object.
      const persisted = frames.find((entry) => entry.id === stored.id);
      if (persisted !== undefined) return cloneJson(persisted);
      if (at - stored.createdAt >= this.limits.outboxTtlMs) {
        return cloneJson({
          id: stored.id,
          eventId: stored.eventId,
          delegationId: stored.delegationId,
          kind: stored.kind,
          status: stored.status,
          createdAt: stored.createdAt,
          tries: stored.tries,
          content: '',
          expiredAt: at,
        });
      }
      return cloneJson(stored);
    });
  }

  /**
   * Acknowledge every frame carrying `eventId`: they are deleted immediately.
   * Resolves with the number of frames removed.
   */
  ackByEventId(eventId: string): Promise<number> {
    return this.run(async () => {
      const { frames, changed } = await this.loadOutboxSwept(this.now());
      let removed = 0;
      for (let i = frames.length - 1; i >= 0; i--) {
        if ((frames[i] as StoredOutboxFrame).eventId === eventId) {
          frames.splice(i, 1);
          removed++;
        }
      }
      if (removed > 0 || changed) await this.writeJsonAtomic('outbox.json', frames);
      return removed;
    });
  }

  /** Unacked, unexpired frames for one delegation, oldest first. */
  pendingForDelegation(delegationId: string): Promise<OutboxFrame[]> {
    return this.run(async () => {
      const { frames, changed } = await this.loadOutboxSwept(this.now());
      if (changed) await this.writeJsonAtomic('outbox.json', frames);
      return frames
        .filter((frame) => frame.expiredAt === undefined && frame.delegationId === delegationId)
        .map((frame) => cloneJson(frame) as OutboxFrame);
    });
  }

  /** All unacked, unexpired frames in append order (oldest first) for ordered replay. */
  pendingAll(): Promise<OutboxFrame[]> {
    return this.run(async () => {
      const { frames, changed } = await this.loadOutboxSwept(this.now());
      if (changed) await this.writeJsonAtomic('outbox.json', frames);
      return frames
        .filter((frame) => frame.expiredAt === undefined)
        .map((frame) => cloneJson(frame) as OutboxFrame);
    });
  }

  /** Frames that passed the TTL and were reduced to their minimal summary form. */
  expiredAll(): Promise<StoredOutboxFrame[]> {
    return this.run(async () => {
      const { frames, changed } = await this.loadOutboxSwept(this.now());
      if (changed) await this.writeJsonAtomic('outbox.json', frames);
      return frames
        .filter((frame) => frame.expiredAt !== undefined)
        .map((frame) => cloneJson(frame));
    });
  }

  /** Every stored frame, pending and expired, in storage order. */
  listOutbox(): Promise<StoredOutboxFrame[]> {
    return this.run(async () => {
      const { frames, changed } = await this.loadOutboxSwept(this.now());
      if (changed) await this.writeJsonAtomic('outbox.json', frames);
      return frames.map((frame) => cloneJson(frame));
    });
  }

  /**
   * Remove a single outbox frame by its own `id` (pending or expired).
   * Named `removeFrame` because `tasks.remove(taskId)` already owns `remove`.
   */
  removeFrame(id: string): Promise<boolean> {
    return this.run(async () => {
      const { frames, changed } = await this.loadOutboxSwept(this.now());
      const index = frames.findIndex((frame) => frame.id === id);
      if (index < 0) {
        if (changed) await this.writeJsonAtomic('outbox.json', frames);
        return false;
      }
      frames.splice(index, 1);
      await this.writeJsonAtomic('outbox.json', frames);
      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Calls + transcripts: calls.json, transcripts/<callId>.jsonl
  // -------------------------------------------------------------------------

  private loadCalls(): Promise<CallRecord[]> {
    return (async () => {
      const calls = await this.readJsonFile<CallRecord[]>('calls.json', () => [], normalizeCalls);
      // M8 one-time migration: move legacy inline diagnostics out of calls.json
      // into the per-call file, then rewrite the (now small) index without them.
      let migrated = false;
      for (const record of calls) {
        if (record.diagnostics === undefined) continue;
        try {
          await this.writeJsonAtomic(defaultDiagnosticsPath(record.callId), record.diagnostics);
          delete record.diagnostics;
          migrated = true;
        } catch {
          // Best effort: keep the inline blob for a later attempt rather than lose it.
        }
      }
      if (migrated) {
        try {
          await this.writeJsonAtomic('calls.json', calls);
        } catch {
          /* best effort */
        }
      }
      return calls;
    })();
  }

  /** Remove excess calls (oldest startedAt first) and return the evicted records. */
  private trimCalls(calls: CallRecord[]): CallRecord[] {
    const evicted: CallRecord[] = [];
    while (calls.length > this.limits.maxCalls) {
      let victim = -1;
      let oldest = Number.POSITIVE_INFINITY;
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i] as CallRecord;
        const stamp = Number.isFinite(call.startedAt) ? call.startedAt : 0;
        if (stamp < oldest) {
          oldest = stamp;
          victim = i;
        }
      }
      if (victim < 0) break;
      evicted.push(...calls.splice(victim, 1));
    }
    return evicted;
  }

  private async deleteTranscriptFiles(records: CallRecord[]): Promise<void> {
    const seen = new Set<string>();
    for (const record of records) {
      if (!seen.has(record.transcriptPath)) {
        seen.add(record.transcriptPath);
        try {
          await fs.unlink(this.transcriptAbsPath(record.transcriptPath));
        } catch {
          // Best effort cleanup (ENOENT or a transient lock): the index is already trimmed.
        }
      }
      // M8: diagnostics retention follows the call index — evicting a call
      // removes its per-call diagnostics file as well.
      try {
        await fs.unlink(this.filePath(defaultDiagnosticsPath(record.callId)));
      } catch {
        /* best effort */
      }
    }
  }

  /**
   * Start (or re-start) a call: creates an index entry and an empty
   * `transcripts/<callId>.jsonl`, then enforces the 200-call rolling limit by
   * evicting the oldest calls together with their transcript files.
   */
  startCall(input: StartCallInput = {}): Promise<CallRecord> {
    return this.run(async () => {
      if (!isRecord(input)) throw new TypeError('startCall input must be an object');
      const callId = input.callId ?? randomUUID();
      if (typeof callId !== 'string' || !SAFE_CALL_ID.test(callId)) {
        throw new Error(`Invalid callId: ${String(callId)}`);
      }
      const startedAt = input.startedAt ?? this.now();
      if (!isFiniteNumber(startedAt)) throw new TypeError('startCall.startedAt must be a finite number');
      const targetSessionIds = assertStringArray(input.targetSessionIds ?? [], 'targetSessionIds');
      const taskIds = assertStringArray(input.taskIds ?? [], 'taskIds');

      const calls = await this.loadCalls();
      const transcriptPath = defaultTranscriptPath(callId);
      const record: CallRecord = {
        callId,
        startedAt,
        targetSessionIds: [...targetSessionIds],
        taskIds: [...taskIds],
        transcriptPath,
      };
      const existingIndex = calls.findIndex((entry) => entry.callId === callId);
      if (existingIndex >= 0) calls[existingIndex] = record;
      else calls.push(record);

      const absTranscript = this.transcriptAbsPath(transcriptPath);
      await fs.mkdir(path.dirname(absTranscript), { recursive: true });
      await fs.appendFile(absTranscript, '', 'utf8'); // create if missing, never truncate

      const evicted = this.trimCalls(calls);
      await this.writeJsonAtomic('calls.json', calls);
      if (evicted.length > 0) await this.deleteTranscriptFiles(evicted);
      return cloneJson(record);
    });
  }

  /** Mark a call ended (first `endedAt` wins). Resolves undefined for an unknown call. */
  endCall(callId: string, endedAt: number = this.now()): Promise<CallRecord | undefined> {
    return this.run(async () => {
      if (!isFiniteNumber(endedAt)) throw new TypeError('endCall.endedAt must be a finite number');
      const calls = await this.loadCalls();
      const record = calls.find((entry) => entry.callId === callId);
      if (record === undefined) return undefined;
      if (record.endedAt === undefined) record.endedAt = endedAt;
      await this.writeJsonAtomic('calls.json', calls);
      return cloneJson(record);
    });
  }

  /** Patch mutable call-index fields. Array fields replace the previous list. */
  updateCall(callId: string, patch: CallPatch): Promise<CallRecord | undefined> {
    return this.run(async () => {
      if (!isRecord(patch)) throw new TypeError('updateCall patch must be an object');
      if (patch.startedAt !== undefined && !isFiniteNumber(patch.startedAt)) {
        throw new TypeError('updateCall.startedAt must be a finite number');
      }
      if (patch.endedAt !== undefined && !isFiniteNumber(patch.endedAt)) {
        throw new TypeError('updateCall.endedAt must be a finite number');
      }
      const targetSessionIds =
        patch.targetSessionIds === undefined
          ? undefined
          : assertStringArray(patch.targetSessionIds, 'targetSessionIds');
      const taskIds =
        patch.taskIds === undefined ? undefined : assertStringArray(patch.taskIds, 'taskIds');
      let diagnostics: Record<string, unknown> | undefined;
      if (patch.diagnostics !== undefined) {
        if (!isRecord(patch.diagnostics)) throw new TypeError('updateCall.diagnostics must be an object');
        try {
          const cloned: unknown = JSON.parse(JSON.stringify(patch.diagnostics));
          if (!isRecord(cloned)) throw new TypeError('updateCall.diagnostics must be a JSON object');
          diagnostics = cloned;
        } catch (error) {
          if (error instanceof TypeError && error.message === 'updateCall.diagnostics must be a JSON object') throw error;
          throw new TypeError('updateCall.diagnostics must be JSON-serializable');
        }
      }

      const calls = await this.loadCalls();
      const record = calls.find((entry) => entry.callId === callId);
      if (record === undefined) return undefined;
      if (patch.startedAt !== undefined) record.startedAt = patch.startedAt;
      if (patch.endedAt !== undefined) record.endedAt = patch.endedAt;
      if (targetSessionIds !== undefined) record.targetSessionIds = [...targetSessionIds];
      if (taskIds !== undefined) record.taskIds = [...taskIds];
      if (diagnostics !== undefined) {
        // M8: diagnostics never live inline in calls.json anymore.
        await this.writeJsonAtomic(defaultDiagnosticsPath(callId), diagnostics);
        delete record.diagnostics;
      }
      await this.writeJsonAtomic('calls.json', calls);
      return cloneJson(record);
    });
  }

  /**
   * M8: write/overwrite the per-call diagnostics summary file
   * (`diagnostics/<callId>.json`). This is the hot path while a call is live
   * (throttled ~1/s) — it must never rewrite the whole calls.json index.
   * Returns false for an unknown call (no orphan file is created).
   */
  writeCallDiagnostics(callId: string, diagnostics: Record<string, unknown>): Promise<boolean> {
    return this.run(async () => {
      if (!isRecord(diagnostics)) throw new TypeError('writeCallDiagnostics diagnostics must be an object');
      let cloned: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(JSON.stringify(diagnostics));
        if (!isRecord(parsed)) throw new TypeError('writeCallDiagnostics diagnostics must be a JSON object');
        cloned = parsed;
      } catch (error) {
        if (error instanceof TypeError && error.message === 'writeCallDiagnostics diagnostics must be a JSON object') throw error;
        throw new TypeError('writeCallDiagnostics diagnostics must be JSON-serializable');
      }
      const calls = await this.loadCalls();
      const record = calls.find((entry) => entry.callId === callId);
      if (record === undefined) return false;
      await this.writeJsonAtomic(defaultDiagnosticsPath(callId), cloned);
      return true;
    });
  }

  /**
   * M8: read the per-call diagnostics summary. Falls back to a legacy inline
   * blob still attached to the record (not yet migrated) when the file is
   * missing. Returns undefined for unknown calls or when no diagnostics exist.
   */
  readCallDiagnostics(callId: string): Promise<Record<string, unknown> | undefined> {
    return this.run(async () => {
      const calls = await this.loadCalls();
      const record = calls.find((entry) => entry.callId === callId);
      if (record === undefined) return undefined;
      try {
        const text = await fs.readFile(this.filePath(defaultDiagnosticsPath(callId)), 'utf8');
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed)) return parsed;
      } catch {
        /* missing or corrupt file: fall back to legacy inline diagnostics */
      }
      return record.diagnostics === undefined ? undefined : cloneJson(record.diagnostics);
    });
  }

  getCall(callId: string): Promise<CallRecord | undefined> {
    return this.run(async () => {
      const calls = await this.loadCalls();
      const found = calls.find((entry) => entry.callId === callId);
      return found === undefined ? undefined : cloneJson(found);
    });
  }

  /** Call index records in insertion order (oldest first). */
  listCalls(): Promise<CallRecord[]> {
    return this.run(async () => {
      const calls = await this.loadCalls();
      return calls.map((call) => cloneJson(call));
    });
  }

  /** Remove a call from the index and delete its transcript file. */
  removeCall(callId: string): Promise<boolean> {
    return this.run(async () => {
      const calls = await this.loadCalls();
      const index = calls.findIndex((entry) => entry.callId === callId);
      if (index < 0) return false;
      const [removed] = calls.splice(index, 1);
      await this.writeJsonAtomic('calls.json', calls);
      if (removed !== undefined) await this.deleteTranscriptFiles([removed]);
      return true;
    });
  }

  /**
   * Append one redacted-by-caller text line to the call's JSONL transcript
   * immediately. Rejects for an unknown callId or invalid role. The JSONL file
   * is append-only: turn-keyed revisions append new lines (carrying
   * `turn`/`revision`) and `readTranscript` folds them into one logical line.
   */
  appendTranscript(callId: string, entry: TranscriptEntryInput): Promise<TranscriptLine> {
    return this.run(async () => {
      if (!isRecord(entry)) throw new TypeError('transcript entry must be an object');
      const role = entry.role;
      if (typeof role !== 'string' || !TRANSCRIPT_ROLE_SET.has(role)) {
        throw new Error(`Invalid transcript role: ${String(role)}`);
      }
      if (typeof entry.text !== 'string') throw new TypeError('transcript text must be a string');
      if (entry.taskId !== undefined && typeof entry.taskId !== 'string') {
        throw new TypeError('transcript taskId must be a string when present');
      }
      const at = entry.at ?? this.now();
      if (!isFiniteNumber(at)) throw new TypeError('transcript at must be a finite number');
      if (entry.turn !== undefined && (typeof entry.turn !== 'string' || entry.turn.trim().length === 0 || entry.turn.length > 64)) {
        throw new TypeError('transcript turn must be a non-empty string (≤64 chars) when present');
      }
      if (entry.revision !== undefined && (typeof entry.revision !== 'number' || !Number.isSafeInteger(entry.revision) || entry.revision < 0)) {
        throw new TypeError('transcript revision must be a non-negative safe integer when present');
      }

      const calls = await this.loadCalls();
      const call = calls.find((record) => record.callId === callId);
      if (call === undefined) throw new Error(`Unknown call: ${callId}`);

      const line: TranscriptLine = { at, role: role as TranscriptRole, text: entry.text };
      if (entry.taskId !== undefined) line.taskId = entry.taskId;
      if (entry.turn !== undefined) line.turn = entry.turn;
      if (entry.revision !== undefined) line.revision = entry.revision;

      const abs = this.transcriptAbsPath(call.transcriptPath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.appendFile(abs, `${JSON.stringify(line)}\n`, 'utf8');
      return line;
    });
  }

  /**
   * Read a call's transcript lines in file order and fold turn-keyed lines by
   * (role, turn): the highest `revision` wins and replaces the earlier entry
   * in place, so one user turn is always one logical line. L4: revision is
   * authoritative when both lines carry one (a stale lower-revision line
   * appended later never rolls a line back); when either line lacks a
   * revision, or revisions are equal, the later-appended line wins. Since
   * revision increases with every confirmed/revised append, the normal case
   * is identical to "newest wins". The JSONL file itself keeps every revision
   * (append-only audit trail). Lines without `turn` (legacy records, assistant
   * lines) are returned as-is in file order. Unknown calls or missing
   * transcript files yield `[]`; malformed lines are skipped.
   */
  readTranscript(callId: string): Promise<TranscriptLine[]> {
    return this.run(async () => {
      const calls = await this.loadCalls();
      const call = calls.find((record) => record.callId === callId);
      if (call === undefined) return [];
      const abs = this.transcriptAbsPath(call.transcriptPath);
      let text: string;
      try {
        text = await fs.readFile(abs, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const lines: TranscriptLine[] = [];
      const turnIndex = new Map<string, number>();
      for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) continue;
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (!isRecord(parsed)) continue;
          if (typeof parsed.role !== 'string' || !TRANSCRIPT_ROLE_SET.has(parsed.role)) continue;
          if (typeof parsed.text !== 'string') continue;
          if (!isFiniteNumber(parsed.at)) continue;
          const line: TranscriptLine = {
            at: parsed.at,
            role: parsed.role as TranscriptRole,
            text: parsed.text,
          };
          if (typeof parsed.taskId === 'string') line.taskId = parsed.taskId;
          if (typeof parsed.turn === 'string' && parsed.turn.trim().length > 0 && parsed.turn.length <= 64) {
            line.turn = parsed.turn;
            if (typeof parsed.revision === 'number' && Number.isSafeInteger(parsed.revision) && parsed.revision >= 0) {
              line.revision = parsed.revision;
            }
            const key = `${line.role}\u0000${line.turn}`;
            const existing = turnIndex.get(key);
            if (existing !== undefined) {
              const previous = lines[existing];
              const previousRevision = typeof previous?.revision === 'number' ? previous.revision : undefined;
              const nextRevision = line.revision;
              // Higher revision wins; equal/missing revisions fall back to
              // the later-appended line (append order is the tie-breaker).
              const keepPrevious = previousRevision !== undefined && nextRevision !== undefined
                && nextRevision < previousRevision;
              if (!keepPrevious) lines[existing] = line;
            } else {
              turnIndex.set(key, lines.length);
              lines.push(line);
            }
          } else {
            lines.push(line);
          }
        } catch {
          // Skip a malformed JSONL line rather than failing the whole read.
        }
      }
      return lines;
    });
  }

  // -------------------------------------------------------------------------
  // Gateway tokens: tokens.json
  // -------------------------------------------------------------------------

  private loadTokens(): Promise<GatewayTokenRecord[]> {
    return this.readJsonFile<GatewayTokenRecord[]>('tokens.json', () => [], normalizeTokens);
  }

  /**
   * Token metadata; plaintext is never present. By default revoked, expired and
   * consumed pairing tokens are hidden (H-2); audit callers pass
   * `includeRevoked` / `includeExpired`.
   */
  listTokens(options: ListTokensOptions = {}): Promise<GatewayTokenRecord[]> {
    return this.run(async () => {
      const tokens = await this.loadTokens();
      const now = this.now();
      const includeRevoked = options?.includeRevoked === true;
      const includeExpired = options?.includeExpired === true;
      return tokens
        .filter((record) => (includeRevoked || record.revokedAt === undefined)
          && (includeExpired || !isTokenExpired(record, now))
          && (includeRevoked || !isConsumedPairingToken(record)))
        .map((record) => cloneJson(record));
    });
  }

  /**
   * Generate a new high-entropy gateway token. The plaintext is returned only
   * here, exactly once; `tokens.json` stores only its sha256 hex digest.
   *
   * Options: `ttlMs` (positive finite number -> `expiresAt`), `kind`
   * (`'device'` default, or `'pairing'` which REQUIRES `ttlMs`) and `label`
   * (overrides the positional label). Pairing tokens are minted by
   * `pairing.qrcode` and later exchanged via {@link redeemPairingToken}.
   */
  createToken(label: string = 'default', options: CreateTokenOptions = {}): Promise<CreatedToken> {
    return this.run(async () => {
      if (typeof label !== 'string') throw new TypeError('token label must be a string');
      if (options === null || typeof options !== 'object') throw new TypeError('createToken options must be an object');
      const kind = normalizeTokenKind(options.kind);
      let labelSource = label;
      if (options.label !== undefined) {
        if (typeof options.label !== 'string') throw new TypeError('createToken.label must be a string when present');
        labelSource = options.label;
      }
      const rawTtl = options?.ttlMs;
      if (rawTtl !== undefined && (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl) || rawTtl <= 0)) {
        throw new TypeError('createToken.ttlMs must be a positive finite number when present');
      }
      if (kind === 'pairing' && rawTtl === undefined) {
        throw new TypeError("createToken: kind 'pairing' requires a positive ttlMs");
      }
      const normalizedLabel = Array.from(labelSource.trim()).slice(0, 128).join('') || 'default';
      const tokens = await this.loadTokens();
      const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      const createdAt = this.now();
      const record: GatewayTokenRecord = {
        id: randomUUID(),
        tokenHash: sha256Hex(token),
        label: normalizedLabel,
        createdAt,
        kind,
      };
      if (rawTtl !== undefined) record.expiresAt = createdAt + Math.max(1, Math.floor(rawTtl));
      tokens.push(record);
      await this.writeJsonAtomic('tokens.json', tokens);
      return { token, record: cloneJson(record) };
    });
  }

  /**
   * Exchange a short-lived pairing token for a long-lived device token.
   *
   * Atomically (single queued read-modify-write, one atomic `tokens.json`
   * write): verify the presented plaintext is an active, unexpired, unconsumed
   * `kind:'pairing'` record, mint a new `kind:'device'` token with a NEW id and
   * the same label (or `options.label` when given), no `expiresAt`, mark the
   * pairing record with `consumedAt` + `revokedAt` (immediately unusable), and
   * return the device plaintext exactly once.
   *
   * The pairing record keeps its own id; callers that revoke the pairing
   * record by its id can therefore never revoke the newly issued device token.
   * Failures throw {@link PairingRedeemError} with a stable `code`.
   */
  redeemPairingToken(
    pairingTokenValue: string,
    options: RedeemPairingTokenOptions = {},
  ): Promise<RedeemedPairingToken> {
    return this.run(async () => {
      if (typeof pairingTokenValue !== 'string' || pairingTokenValue.length === 0) {
        throw new PairingRedeemError('invalid-token', '配对令牌无效。');
      }
      if (options === null || typeof options !== 'object') {
        throw new TypeError('redeemPairingToken options must be an object');
      }
      const rawLabel = options.label;
      if (rawLabel !== undefined && typeof rawLabel !== 'string') {
        throw new TypeError('redeemPairingToken.label must be a string when present');
      }
      const tokens = await this.loadTokens();
      const now = this.now();
      const candidate = sha256Hex(pairingTokenValue);
      const index = tokens.findIndex((entry) => hashesEqual(entry.tokenHash, candidate));
      if (index < 0) throw new PairingRedeemError('invalid-token', '配对令牌无效。');
      const pairing = tokens[index] as GatewayTokenRecord;
      // Checked first: a redeemed pairing record carries BOTH consumedAt and
      // revokedAt, and a replay must be reported as already-consumed (410).
      if (isConsumedPairingToken(pairing)) {
        throw new PairingRedeemError('already-consumed', '该配对令牌已兑换过，请重新扫码配对。');
      }
      if (pairing.kind !== 'pairing') {
        throw new PairingRedeemError('not-pairing-token', '该令牌不是配对令牌。');
      }
      if (pairing.revokedAt !== undefined) {
        throw new PairingRedeemError('revoked', '配对令牌已吊销，请重新扫码配对。');
      }
      if (isTokenExpired(pairing, now)) {
        throw new PairingRedeemError('expired', '配对令牌已过期，请重新扫码配对。');
      }
      const labelSource = rawLabel !== undefined ? rawLabel : pairing.label;
      const normalizedLabel = Array.from(labelSource.trim()).slice(0, 128).join('') || 'default';
      const deviceToken = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      const deviceRecord: GatewayTokenRecord = {
        id: randomUUID(),
        tokenHash: sha256Hex(deviceToken),
        label: normalizedLabel,
        createdAt: now,
        kind: 'device',
      };
      // Consume the pairing record in place; the device record is a new entry.
      pairing.consumedAt = now;
      if (pairing.revokedAt === undefined) pairing.revokedAt = now;
      tokens.push(deviceRecord);
      await this.writeJsonAtomic('tokens.json', tokens);
      // Notify after the exchange is durable so a cached "valid" pairing-token
      // outcome can never outlive the redemption (and any socket bound to the
      // old pairing token is closed at once).
      this.touchTokenEpoch(pairing.tokenHash);
      return { token: deviceToken, record: cloneJson(deviceRecord) };
    });
  }

  /** Revoke a token (idempotent; the first revocation time is kept). False for an unknown id. */
  revokeToken(id: string, revokedAt: number = this.now()): Promise<boolean> {
    return this.run(async () => {
      if (!isFiniteNumber(revokedAt)) throw new TypeError('revokeToken.revokedAt must be a finite number');
      const tokens = await this.loadTokens();
      const record = tokens.find((entry) => entry.id === id);
      if (record === undefined) return false;
      if (record.revokedAt === undefined) {
        record.revokedAt = revokedAt;
        await this.writeJsonAtomic('tokens.json', tokens);
        // Notify after the revocation is durable so a reconnecting client can
        // never re-authenticate with a token that is still valid on disk.
        this.touchTokenEpoch(record.tokenHash);
      }
      return true;
    });
  }

  /**
   * Check a presented plaintext token: hashes it and compares in constant
   * time against active (non-revoked, non-expired, non-consumed) records.
   * Returns the metadata record or undefined. Expired tokens are rejected even
   * before any cleanup touches tokens.json (H-2). A pairing token verifies
   * here only until it is consumed; the gateway additionally accepts pairing
   * tokens exclusively on `POST /pairing/redeem` and requires `kind:'device'`
   * everywhere else. `consumedAt` never affects device tokens.
   */
  verifyToken(token: string): Promise<GatewayTokenRecord | undefined> {
    return this.run(async () => {
      if (typeof token !== 'string' || token.length === 0) return undefined;
      const tokens = await this.loadTokens();
      const candidate = sha256Hex(token);
      const now = this.now();
      for (const record of tokens) {
        if (record.revokedAt !== undefined) continue;
        if (isTokenExpired(record, now)) continue;
        if (isConsumedPairingToken(record)) continue;
        if (hashesEqual(record.tokenHash, candidate)) return cloneJson(record);
      }
      return undefined;
    });
  }

  /** Permanently remove a token record. */
  removeToken(id: string): Promise<boolean> {
    return this.run(async () => {
      const tokens = await this.loadTokens();
      const index = tokens.findIndex((entry) => entry.id === id);
      if (index < 0) return false;
      const [removed] = tokens.splice(index, 1);
      await this.writeJsonAtomic('tokens.json', tokens);
      if (removed !== undefined) this.touchTokenEpoch(removed.tokenHash);
      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Old-receipt summary cache: summaries.json
  // -------------------------------------------------------------------------

  private loadSummaries(): Promise<ReceiptSummaryRecord[]> {
    return this.readJsonFile<ReceiptSummaryRecord[]>('summaries.json', () => [], normalizeSummaries);
  }

  /**
   * Enforce the summary cap: delivered summaries are evicted before pending
   * ones (so old undelivered receipts survive), oldest `createdAt` first inside
   * each class, ties by earliest insertion.
   */
  private trimSummaries(records: ReceiptSummaryRecord[]): void {
    while (records.length > this.limits.maxSummaries) {
      let victim = -1;
      let oldest = Number.POSITIVE_INFINITY;
      let victimDelivered = false;
      for (let i = 0; i < records.length; i++) {
        const record = records[i] as ReceiptSummaryRecord;
        const stamp = Number.isFinite(record.createdAt) ? record.createdAt : 0;
        const delivered = record.deliveredAt !== undefined;
        const better =
          victim < 0 ||
          (delivered && !victimDelivered) ||
          (delivered === victimDelivered && stamp < oldest);
        if (better) {
          oldest = stamp;
          victim = i;
          victimDelivered = delivered;
        }
      }
      if (victim < 0) break;
      records.splice(victim, 1);
    }
  }

  /**
   * Insert or update a cached summary keyed by `delegationId`. An update
   * keeps the original `createdAt`; `deliveredAt` is kept unless the input
   * supplies a new value. New records default `result` to `''` and
   * `createdAt` to now. Enforces the 200-entry rolling limit.
   */
  upsertSummary(input: ReceiptSummaryInput): Promise<ReceiptSummaryRecord> {
    return this.run(async () => {
      if (!isRecord(input)) throw new TypeError('summary input must be an object');
      if (typeof input.delegationId !== 'string' || input.delegationId.length === 0) {
        throw new TypeError('summary delegationId must be a non-empty string');
      }
      if (typeof input.taskId !== 'string') throw new TypeError('summary taskId must be a string');
      if (typeof input.status !== 'string' || !TASK_STATUS_SET.has(input.status)) {
        throw new TypeError(`Invalid summary status: ${String(input.status)}`);
      }
      if (input.targetTitle !== undefined && typeof input.targetTitle !== 'string') {
        throw new TypeError('summary targetTitle must be a string when present');
      }
      if (input.result !== undefined && typeof input.result !== 'string') {
        throw new TypeError('summary result must be a string when present');
      }
      if (typeof input.summary !== 'string') throw new TypeError('summary summary must be a string');
      if (input.createdAt !== undefined && !isFiniteNumber(input.createdAt)) {
        throw new TypeError('summary createdAt must be a finite number when present');
      }
      if (input.deliveredAt !== undefined && !isFiniteNumber(input.deliveredAt)) {
        throw new TypeError('summary deliveredAt must be a finite number when present');
      }

      const records = await this.loadSummaries();
      const existingIndex = records.findIndex((entry) => entry.delegationId === input.delegationId);
      const existing = existingIndex >= 0 ? (records[existingIndex] as ReceiptSummaryRecord) : undefined;
      const createdAt = existing !== undefined ? existing.createdAt : (input.createdAt ?? this.now());
      const deliveredAt = input.deliveredAt ?? existing?.deliveredAt;
      const record: ReceiptSummaryRecord = {
        delegationId: input.delegationId,
        taskId: input.taskId,
        targetTitle: input.targetTitle ?? existing?.targetTitle ?? '',
        status: input.status,
        result: input.result ?? existing?.result ?? '',
        summary: input.summary,
        createdAt,
      };
      if (deliveredAt !== undefined) record.deliveredAt = deliveredAt;

      if (existingIndex >= 0) records[existingIndex] = record;
      else records.push(record);
      this.trimSummaries(records);
      await this.writeJsonAtomic('summaries.json', records);
      return cloneJson(record);
    });
  }

  getSummary(delegationId: string): Promise<ReceiptSummaryRecord | undefined> {
    return this.run(async () => {
      const records = await this.loadSummaries();
      const found = records.find((entry) => entry.delegationId === delegationId);
      return found === undefined ? undefined : cloneJson(found);
    });
  }

  /** All cached summaries in storage order (oldest first), delivered or not. */
  listSummaries(): Promise<ReceiptSummaryRecord[]> {
    return this.run(async () => {
      const records = await this.loadSummaries();
      return records.map((record) => cloneJson(record));
    });
  }

  /** Cached summaries not yet handed to a new MOSS session (`deliveredAt` unset). */
  pendingSummaries(): Promise<ReceiptSummaryRecord[]> {
    return this.run(async () => {
      const records = await this.loadSummaries();
      return records
        .filter((record) => record.deliveredAt === undefined)
        .map((record) => cloneJson(record));
    });
  }

  /** Mark a cached summary delivered (first delivery time wins). Undefined for an unknown delegationId. */
  markSummaryDelivered(
    delegationId: string,
    deliveredAt: number = this.now(),
  ): Promise<ReceiptSummaryRecord | undefined> {
    return this.run(async () => {
      if (!isFiniteNumber(deliveredAt)) {
        throw new TypeError('markSummaryDelivered.deliveredAt must be a finite number');
      }
      const records = await this.loadSummaries();
      const record = records.find((entry) => entry.delegationId === delegationId);
      if (record === undefined) return undefined;
      if (record.deliveredAt === undefined) {
        record.deliveredAt = deliveredAt;
        await this.writeJsonAtomic('summaries.json', records);
      }
      return cloneJson(record);
    });
  }

  /**
   * Clear the delivered marker of a cached summary (Bug3: content/status
   * changed since delivery, so the re-summarized record must be deliverable
   * again). Atomic write. Resolves the updated record, or undefined for an
   * unknown delegationId.
   */
  resetSummaryDelivery(delegationId: string): Promise<ReceiptSummaryRecord | undefined> {
    return this.run(async () => {
      if (typeof delegationId !== 'string' || delegationId.length === 0) return undefined;
      const records = await this.loadSummaries();
      const record = records.find((entry) => entry.delegationId === delegationId);
      if (record === undefined) return undefined;
      if (record.deliveredAt !== undefined) {
        delete record.deliveredAt;
        await this.writeJsonAtomic('summaries.json', records);
      }
      return cloneJson(record);
    });
  }

  /** Remove one cached summary by delegationId. */
  removeSummary(delegationId: string): Promise<boolean> {
    return this.run(async () => {
      const records = await this.loadSummaries();
      const index = records.findIndex((entry) => entry.delegationId === delegationId);
      if (index < 0) return false;
      records.splice(index, 1);
      await this.writeJsonAtomic('summaries.json', records);
      return true;
    });
  }
}
