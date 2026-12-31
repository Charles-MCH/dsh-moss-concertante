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
import type { OutboxFrame, PluginSettings, TaskRecord, TaskStatus } from './types.js';
export declare const MAX_TASKS = 500;
export declare const MAX_OUTBOX_FRAMES = 2000;
/** Unacked outbox frames older than this are marked expired (30 days). */
export declare const OUTBOX_TTL_MS: number;
export declare const MAX_CALLS = 200;
export declare const MAX_SUMMARIES = 200;
/** Default wait for another process holding the same dataDir lock. */
export declare const STORE_LOCK_TIMEOUT_MS = 2000;
export interface StoreLimits {
    maxTasks: number;
    maxOutboxFrames: number;
    outboxTtlMs: number;
    maxCalls: number;
    maxSummaries: number;
}
export declare const DEFAULT_STORE_LIMITS: Readonly<StoreLimits>;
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
export declare const PROFILE_LIMITS: Readonly<{
    speechRate: Readonly<{
        min: 0.5;
        max: 1.5;
        default: 1;
    }>;
    volumeDb: Readonly<{
        min: -20;
        max: 16;
        default: 0;
    }>;
    idleTimeoutS: Readonly<{
        min: 5;
        max: 600;
    }>;
    deliveryLeadMs: Readonly<{
        min: 300;
        max: 10000;
        default: 2000;
    }>;
    personaNameMaxChars: 64;
    aliasMaxCount: 32;
    aliasMaxChars: 64;
    personaPromptMaxChars: 8000;
    replyRulesMaxChars: 8000;
    scenarioDescriptionMaxChars: 4000;
    replyLanguageMaxChars: 32;
    voiceIdMaxChars: 128;
    stableUserIdMaxChars: 128;
}>;
export declare const OUTPUT_SAMPLE_RATES: readonly [16000, 24000, 48000];
export declare const SCENARIO_PRESETS: readonly ["normal", "eager", "cautious"];
export declare const WAKE_POLICIES: readonly ["speech", "none"];
/** Selectable modes for `sessionCreatePermission` (default `'auto'`). */
export declare const SESSION_CREATE_PERMISSION_MODES: readonly ["auto", "workspace-write", "default"];
/** Selectable values for `sessionCreatePreset` (default `'standard'`). */
export declare const SESSION_CREATE_PRESETS: readonly ["standard", "default"];
/** Selectable review model backends for `settings.llmReview.model` (default `'moss'`). */
export declare const LLM_REVIEW_MODELS: readonly ["moss", "dsh-auxiliary"];
/** Selectable per-feature switches for `settings.llmReview.watchdog` / `.prevoice` (default `'off'`). */
export declare const LLM_REVIEW_MODES: readonly ["off", "shadow", "on"];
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
export type PairingRedeemErrorCode = 'invalid-token' | 'already-consumed' | 'expired' | 'revoked' | 'not-pairing-token';
/**
 * Typed failure raised by `redeemPairingToken`. The gateway reads the `code`
 * (duck-typed, so it needs no runtime import of this module) to answer
 * `410 already-consumed` vs `401 invalid-token`.
 */
export declare class PairingRedeemError extends Error {
    readonly code: PairingRedeemErrorCode;
    constructor(code: PairingRedeemErrorCode, message: string);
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
declare function defaultDataDir(): string;
export { defaultDataDir };
/** Convenience factory for the real data directory (`~/.dsh/moss-concertante`). */
export declare function createDefaultStore(): JsonStore;
/**
 * Normalize `sessionCreatePermission`: only the three documented values are
 * accepted; any missing / illegal value becomes the default `'auto'` (this
 * field never rejects a settings document).
 */
export declare function normalizeSessionCreatePermission(value: unknown): PluginSettings['sessionCreatePermission'];
/**
 * Normalize `sessionCreatePreset`: only the two documented values are
 * accepted; any missing / illegal value becomes the default `'standard'` (this
 * field never rejects a settings document).
 */
export declare function normalizeSessionCreatePreset(value: unknown): PluginSettings['sessionCreatePreset'];
/**
 * Normalize `llmReview`: any non-object becomes the full default block; a
 * partial object is merged field-by-field over the defaults and every unknown
 * / illegal field value falls back to its default (`model: 'moss'`,
 * `watchdog: 'off'`, `prevoice: 'off'`). This field never rejects a settings
 * document.
 */
export declare function normalizeLlmReviewSettings(value: unknown): PluginSettings['llmReview'];
/**
 * P15: legacy `profile.volume` was a 0..1 linear gain with no valid mapping to
 * the protocol's `volume_db` (-20..16 dB). It is dropped (read as null = follow
 * the server default) and never converted; every other field is kept.
 */
export declare function dropLegacyVolumeField(profile: Record<string, unknown>): void;
/**
 * Basic validation of a `PluginSettings` value before it is persisted.
 * Throws `Error('Invalid settings: ...')` on the first violation.
 */
export declare function validateSettings(settings: unknown): void;
export declare class JsonStore {
    readonly dataDir: string;
    readonly limits: StoreLimits;
    private readonly now;
    private readonly dirState;
    private readonly lockTimeoutMs;
    /** Whether this instance currently holds a reference on the process lock. */
    private lockHeld;
    /**
     * Monotonic revocation epoch for gateway tokens. Incremented synchronously
     * (before the disk write resolves) whenever a token is revoked or removed so
     * the gateway can cheaply detect "something changed" on every inbound frame
     * without re-hashing the presented token each time.
     */
    private tokenEpoch;
    /** In-process listeners notified with the revoked token's sha256 hash. */
    private readonly tokenRevokedListeners;
    constructor(options?: JsonStoreOptions);
    /**
     * Wait for every queued operation to settle (writes are flushed to disk by
     * the time their own promise resolves). Idempotent; no timers are used.
     */
    dispose(): Promise<void>;
    /** Current token-revocation epoch (see {@link onTokenRevoked}). */
    get revocationEpoch(): number;
    /**
     * Subscribe to immediate token revocation notices. The listener receives the
     * revoked token's sha256 `tokenHash` (never the plaintext) so a gateway can
     * close every matching WebSocket right away instead of waiting for the next
     * periodic re-check. Returns an unsubscribe function.
     */
    onTokenRevoked(listener: (tokenHash: string) => void): () => void;
    private touchTokenEpoch;
    /**
     * Acquire (or share) the data-directory process lock for this instance.
     * All state transitions happen on the per-directory lock chain so acquires
     * and releases from several in-process instances cannot interleave.
     */
    private ensureDirLock;
    private releaseDirLock;
    /**
     * Run `task` after all previously queued operations for this dataDir (across
     * every JsonStore instance in this process) under the process lock; a
     * rejection does not poison the queue.
     */
    private run;
    private filePath;
    /**
     * Move a corrupt file to `<file>.corrupt-<ts>` (suffix -1, -2, ... only on
     * collision). Best effort: never throws, so reads can always fall back.
     */
    private quarantineCorrupt;
    /**
     * Read and parse `<dataDir>/<fileName>`.
     * - ENOENT -> `fallback()`.
     * - JSON.parse failure or `normalize` throwing -> quarantine the file and
     *   return `fallback()` (never throws for corrupt content).
     */
    private readJsonFile;
    /**
     * Write a unique temp file next to `<file>`, fsync it, then atomically
     * rename it over `<file>`. The temp file is always unlinked on failure.
     * Creates the data dir on demand.
     */
    private writeJsonAtomic;
    private transcriptAbsPath;
    /** Load `PluginSettings`; missing or corrupt files yield defaults (corrupt ones are quarantined). */
    loadSettings(): Promise<PluginSettings>;
    /** Alias of `loadSettings()`. */
    load(): Promise<PluginSettings>;
    /**
     * Validate and persist `PluginSettings` atomically. Rejects without writing
     * anything when validation fails. Resolves with the saved snapshot.
     */
    saveSettings(settings: PluginSettings): Promise<PluginSettings>;
    /** Alias of `saveSettings(settings)`. */
    save(settings: PluginSettings): Promise<PluginSettings>;
    private loadTasks;
    /** Evict the oldest terminal (completed/failed/cancelled/ambiguous) tasks by updatedAt; never evicts active ones. */
    private trimTasks;
    /** Insert or replace (matched by taskId) and flush. Enforces the rolling limit. */
    upsert(task: TaskRecord): Promise<TaskRecord>;
    get(taskId: string): Promise<TaskRecord | undefined>;
    /** All stored tasks in insertion order (oldest first). */
    list(): Promise<TaskRecord[]>;
    /** Remove a task by id; resolves true when a record was removed. */
    remove(taskId: string): Promise<boolean>;
    private loadOutboxSwept;
    /**
     * Apply outbox housekeeping in place: drop acked frames, expire unacked
     * frames older than the TTL (clearing heavy fields), and minimise any
     * already-expired frame. Returns whether anything changed.
     */
    private sweepOutbox;
    /** Enforce the frame cap: evict oldest expired frames first, then oldest pending frames. */
    private trimOutbox;
    /**
     * Persist a frame. Appending a frame whose `id` already exists replaces it
     * in place (useful to persist an updated `tries` count); `ackedAt` and
     * `expiredAt` are never accepted from the caller. Resolves with the
     * post-sweep persisted shape (an already-stale frame comes back minimal with
     * `content:''` and `expiredAt` set).
     */
    append(frame: OutboxFrame): Promise<StoredOutboxFrame>;
    /**
     * Acknowledge every frame carrying `eventId`: they are deleted immediately.
     * Resolves with the number of frames removed.
     */
    ackByEventId(eventId: string): Promise<number>;
    /** Unacked, unexpired frames for one delegation, oldest first. */
    pendingForDelegation(delegationId: string): Promise<OutboxFrame[]>;
    /** All unacked, unexpired frames in append order (oldest first) for ordered replay. */
    pendingAll(): Promise<OutboxFrame[]>;
    /** Frames that passed the TTL and were reduced to their minimal summary form. */
    expiredAll(): Promise<StoredOutboxFrame[]>;
    /** Every stored frame, pending and expired, in storage order. */
    listOutbox(): Promise<StoredOutboxFrame[]>;
    /**
     * Remove a single outbox frame by its own `id` (pending or expired).
     * Named `removeFrame` because `tasks.remove(taskId)` already owns `remove`.
     */
    removeFrame(id: string): Promise<boolean>;
    private loadCalls;
    /** Remove excess calls (oldest startedAt first) and return the evicted records. */
    private trimCalls;
    private deleteTranscriptFiles;
    /**
     * Start (or re-start) a call: creates an index entry and an empty
     * `transcripts/<callId>.jsonl`, then enforces the 200-call rolling limit by
     * evicting the oldest calls together with their transcript files.
     */
    startCall(input?: StartCallInput): Promise<CallRecord>;
    /** Mark a call ended (first `endedAt` wins). Resolves undefined for an unknown call. */
    endCall(callId: string, endedAt?: number): Promise<CallRecord | undefined>;
    /** Patch mutable call-index fields. Array fields replace the previous list. */
    updateCall(callId: string, patch: CallPatch): Promise<CallRecord | undefined>;
    /**
     * M8: write/overwrite the per-call diagnostics summary file
     * (`diagnostics/<callId>.json`). This is the hot path while a call is live
     * (throttled ~1/s) — it must never rewrite the whole calls.json index.
     * Returns false for an unknown call (no orphan file is created).
     */
    writeCallDiagnostics(callId: string, diagnostics: Record<string, unknown>): Promise<boolean>;
    /**
     * M8: read the per-call diagnostics summary. Falls back to a legacy inline
     * blob still attached to the record (not yet migrated) when the file is
     * missing. Returns undefined for unknown calls or when no diagnostics exist.
     */
    readCallDiagnostics(callId: string): Promise<Record<string, unknown> | undefined>;
    getCall(callId: string): Promise<CallRecord | undefined>;
    /** Call index records in insertion order (oldest first). */
    listCalls(): Promise<CallRecord[]>;
    /** Remove a call from the index and delete its transcript file. */
    removeCall(callId: string): Promise<boolean>;
    /**
     * Append one redacted-by-caller text line to the call's JSONL transcript
     * immediately. Rejects for an unknown callId or invalid role. The JSONL file
     * is append-only: turn-keyed revisions append new lines (carrying
     * `turn`/`revision`) and `readTranscript` folds them into one logical line.
     */
    appendTranscript(callId: string, entry: TranscriptEntryInput): Promise<TranscriptLine>;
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
    readTranscript(callId: string): Promise<TranscriptLine[]>;
    private loadTokens;
    /**
     * Token metadata; plaintext is never present. By default revoked, expired and
     * consumed pairing tokens are hidden (H-2); audit callers pass
     * `includeRevoked` / `includeExpired`.
     */
    listTokens(options?: ListTokensOptions): Promise<GatewayTokenRecord[]>;
    /**
     * Generate a new high-entropy gateway token. The plaintext is returned only
     * here, exactly once; `tokens.json` stores only its sha256 hex digest.
     *
     * Options: `ttlMs` (positive finite number -> `expiresAt`), `kind`
     * (`'device'` default, or `'pairing'` which REQUIRES `ttlMs`) and `label`
     * (overrides the positional label). Pairing tokens are minted by
     * `pairing.qrcode` and later exchanged via {@link redeemPairingToken}.
     */
    createToken(label?: string, options?: CreateTokenOptions): Promise<CreatedToken>;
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
    redeemPairingToken(pairingTokenValue: string, options?: RedeemPairingTokenOptions): Promise<RedeemedPairingToken>;
    /** Revoke a token (idempotent; the first revocation time is kept). False for an unknown id. */
    revokeToken(id: string, revokedAt?: number): Promise<boolean>;
    /**
     * Check a presented plaintext token: hashes it and compares in constant
     * time against active (non-revoked, non-expired, non-consumed) records.
     * Returns the metadata record or undefined. Expired tokens are rejected even
     * before any cleanup touches tokens.json (H-2). A pairing token verifies
     * here only until it is consumed; the gateway additionally accepts pairing
     * tokens exclusively on `POST /pairing/redeem` and requires `kind:'device'`
     * everywhere else. `consumedAt` never affects device tokens.
     */
    verifyToken(token: string): Promise<GatewayTokenRecord | undefined>;
    /** Permanently remove a token record. */
    removeToken(id: string): Promise<boolean>;
    private loadSummaries;
    /**
     * Enforce the summary cap: delivered summaries are evicted before pending
     * ones (so old undelivered receipts survive), oldest `createdAt` first inside
     * each class, ties by earliest insertion.
     */
    private trimSummaries;
    /**
     * Insert or update a cached summary keyed by `delegationId`. An update
     * keeps the original `createdAt`; `deliveredAt` is kept unless the input
     * supplies a new value. New records default `result` to `''` and
     * `createdAt` to now. Enforces the 200-entry rolling limit.
     */
    upsertSummary(input: ReceiptSummaryInput): Promise<ReceiptSummaryRecord>;
    getSummary(delegationId: string): Promise<ReceiptSummaryRecord | undefined>;
    /** All cached summaries in storage order (oldest first), delivered or not. */
    listSummaries(): Promise<ReceiptSummaryRecord[]>;
    /** Cached summaries not yet handed to a new MOSS session (`deliveredAt` unset). */
    pendingSummaries(): Promise<ReceiptSummaryRecord[]>;
    /** Mark a cached summary delivered (first delivery time wins). Undefined for an unknown delegationId. */
    markSummaryDelivered(delegationId: string, deliveredAt?: number): Promise<ReceiptSummaryRecord | undefined>;
    /**
     * Clear the delivered marker of a cached summary (Bug3: content/status
     * changed since delivery, so the re-summarized record must be deliverable
     * again). Atomic write. Resolves the updated record, or undefined for an
     * unknown delegationId.
     */
    resetSummaryDelivery(delegationId: string): Promise<ReceiptSummaryRecord | undefined>;
    /** Remove one cached summary by delegationId. */
    removeSummary(delegationId: string): Promise<boolean>;
}
