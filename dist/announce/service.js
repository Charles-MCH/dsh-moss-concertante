/**
 * Inbound MOSS announcement pipeline (`moss_announce`).
 *
 * Fixed order (contract):
 *   readiness → authorization → parameter validation → scrub (fail closed) →
 *   code-point clamp to 300 (suffix included) → source prefix → rate limit
 *   (per session 5 s, global 2 s) → dedupe (same dedupeKey in the same session
 *   within 10 min) → persist (24 h TTL, at most 50 queued, oldest dropped) →
 *   deliver.
 *
 * Before a caller is authorized, the optional readiness port (`ensureReady`)
 * must confirm that settings AND the active secret set are loaded; while not
 * ready (or timed out) the call fails with `not-ready` and touches nothing.
 * The persisted queue must load cleanly as well: a read failure is reported
 * and retried on the next call, never written over; a corrupt JSON file is
 * quarantined; invalid / expired entries are dropped at load with metadata-only
 * diagnostics.
 *
 * Delivery only happens while a call is `attached`: `sendCommentary` is tried
 * exactly once. `true` → mark `sent` and remove from the queue; `false`, a
 * throw, or no call → stay `queued` and bump `tries` (no retries, no timers,
 * no polling). Queued notifications are replayed only by `flush()`, which the
 * manager calls after a call has been attached and configured: createdAt
 * order, expired records dropped, at most 5 per scan; a refused send stops
 * the batch and keeps the rest for the next call, except that a record whose
 * `tries` reached 3 is evicted as undeliverable and the scan continues.
 *
 * If writing the queue after a successful send fails, the latest in-memory
 * queue is kept and marked dirty; the next `announce()` / `flush()` /
 * `dispose()` retries the write (no timers). Residual window: a process crash
 * between "spoken" and "deletion durably written" may replay that notification
 * once after the next load.
 *
 * Diagnostics are metadata only (`id`, `sessionId`, `chars`, `status`,
 * `tries`, `outcome`); the notification body, title, dedupeKey and raw
 * scrub/persist error text are never logged or returned.
 */
import { randomUUID } from 'node:crypto';
import { AnnounceFileStore } from './store.js';
/** Tool name (DSH name contract: `[A-Za-z0-9_-]`, ≤64 chars). */
export const MOSS_ANNOUNCE_TOOL_NAME = 'concertante_backend_announce';
export const ANNOUNCE_TEXT_INPUT_MAX_CHARS = 500;
export const ANNOUNCE_SPOKEN_TEXT_MAX_CHARS = 300;
export const ANNOUNCE_TRUNCATION_SUFFIX = '…（已截断）';
export const ANNOUNCE_DEDUPE_KEY_MAX_CHARS = 64;
export const ANNOUNCE_TTL_MS = 24 * 60 * 60 * 1000;
export const ANNOUNCE_MAX_QUEUED = 50;
export const ANNOUNCE_MAX_REPLAY_PER_SCAN = 5;
export const ANNOUNCE_PER_SESSION_INTERVAL_MS = 5_000;
export const ANNOUNCE_GLOBAL_INTERVAL_MS = 2_000;
export const ANNOUNCE_DEDUPE_WINDOW_MS = 10 * 60 * 1000;
/** Defensive cap for the session label used inside the source prefix. */
export const ANNOUNCE_SESSION_LABEL_MAX_CHARS = 60;
/** Maximum wait for the readiness gate in the manager adapter (ms). */
export const ANNOUNCE_READY_TIMEOUT_MS = 5_000;
/** Replay failures after which a record is considered undeliverable and evicted. */
export const ANNOUNCE_MAX_REPLAY_TRIES = 3;
/** Load-time sanity cap for a persisted message body (MOSS append limit, code points). */
export const ANNOUNCE_QUEUE_TEXT_MAX_CHARS = 2000;
export const ANNOUNCE_NOT_WHITELISTED_MESSAGE = '当前会话不在 MOSS 白名单内，无法让 MOSS 口播';
export const ANNOUNCE_RATE_LIMITED_MESSAGE = '发送太频繁，请稍后再试';
export const ANNOUNCE_DUPLICATE_MESSAGE = '已发送过相同通知';
export const ANNOUNCE_SCRUB_FAILED_MESSAGE = '通知内容脱敏失败，未发送';
export const ANNOUNCE_PERSIST_FAILED_MESSAGE = '通知队列保存失败，未发送';
export const ANNOUNCE_NOT_READY_MESSAGE = 'MOSS 尚未就绪，请稍后再试';
export const ANNOUNCE_QUEUE_READ_FAILED_MESSAGE = '通知队列读取失败，未发送';
export const ANNOUNCE_DISPOSED_MESSAGE = '插件已卸载，无法发送通知';
export const ANNOUNCE_CANCELLED_MESSAGE = '操作已取消：请求已中止，未发送通知。';
export const ANNOUNCE_INVALID_ARGS_MESSAGE = '参数错误：参数必须是对象。';
export const ANNOUNCE_INVALID_TEXT_MESSAGE = '参数错误：text 必须是 1–500 个码点的非空字符串。';
export const ANNOUNCE_INVALID_URGENT_MESSAGE = '参数错误：urgent 必须是布尔值。';
export const ANNOUNCE_INVALID_DEDUPE_KEY_MESSAGE = '参数错误：dedupeKey 必须是 1–64 个字符的字符串。';
export const ANNOUNCE_INVALID_EXTRA_MESSAGE = '参数错误：包含不支持的参数。';
export const ANNOUNCE_SENT_MESSAGE = '已交给 MOSS 语音前台口播。';
export const ANNOUNCE_QUEUED_MESSAGE = '当前没有已接通的通话，通知已排队，通话接通后会补播。';
/** Prefix of every metadata-only announce audit log line. */
export const ANNOUNCE_AUDIT_MESSAGE = 'dsh-moss-concertante announce audit';
/** Error raised by the service; the DSH tool rejects with it → pipeline `isError: true`. */
export class AnnounceError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'AnnounceError';
        this.code = code;
    }
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Unicode code-point length (surrogate pairs count as one). */
export function countCodePoints(text) {
    return Array.from(text).length;
}
/**
 * In-memory dedupe table key: the same dedupeKey is scoped to the calling
 * session (`sessionId + '\u0000' + dedupeKey`), so two sessions that both use
 * a generic key such as `daily` never suppress each other.
 */
export function announceDedupeScopeKey(sessionId, dedupeKey) {
    return `${sessionId}\u0000${dedupeKey}`;
}
/** First 8 code points of an id. */
export function announceShortId(id) {
    return Array.from(id).slice(0, 8).join('');
}
/** Truncate to `maxChars` code points, marking the tail with `…（已截断）` INSIDE the budget. */
export function truncateAnnounceText(text, maxChars = ANNOUNCE_SPOKEN_TEXT_MAX_CHARS) {
    if (typeof text !== 'string' || text.length === 0)
        return '';
    const chars = Array.from(text);
    if (!Number.isFinite(maxChars) || maxChars <= 0)
        return '';
    if (chars.length <= maxChars)
        return text;
    const suffixChars = Array.from(ANNOUNCE_TRUNCATION_SUFFIX);
    const keep = Math.max(0, Math.floor(maxChars) - suffixChars.length);
    if (keep === 0)
        return suffixChars.slice(0, Math.floor(maxChars)).join('');
    return chars.slice(0, keep).join('') + ANNOUNCE_TRUNCATION_SUFFIX;
}
function clampCodePoints(text, maxChars) {
    const chars = Array.from(text);
    if (chars.length <= maxChars)
        return text;
    if (maxChars <= 0)
        return '';
    if (maxChars === 1)
        return '…';
    return chars.slice(0, maxChars - 1).join('') + '…';
}
/**
 * Parameter validation. `text` is trimmed and must be 1–500 code points;
 * `urgent` is an optional boolean; `dedupeKey` is an optional non-empty string
 * of at most 64 characters (trimmed). Unknown properties are rejected.
 */
export function parseAnnounceArgs(raw) {
    if (!isRecord(raw))
        throw new AnnounceError('invalid-args', ANNOUNCE_INVALID_ARGS_MESSAGE);
    for (const key of Object.keys(raw)) {
        if (key !== 'text' && key !== 'urgent' && key !== 'dedupeKey') {
            throw new AnnounceError('invalid-args', ANNOUNCE_INVALID_EXTRA_MESSAGE);
        }
    }
    if (typeof raw.text !== 'string')
        throw new AnnounceError('invalid-args', ANNOUNCE_INVALID_TEXT_MESSAGE);
    const text = raw.text.trim();
    const textChars = countCodePoints(text);
    if (textChars < 1 || textChars > ANNOUNCE_TEXT_INPUT_MAX_CHARS) {
        throw new AnnounceError('invalid-args', ANNOUNCE_INVALID_TEXT_MESSAGE);
    }
    if (raw.urgent !== undefined && typeof raw.urgent !== 'boolean') {
        throw new AnnounceError('invalid-args', ANNOUNCE_INVALID_URGENT_MESSAGE);
    }
    let dedupeKey;
    if (raw.dedupeKey !== undefined) {
        if (typeof raw.dedupeKey !== 'string')
            throw new AnnounceError('invalid-args', ANNOUNCE_INVALID_DEDUPE_KEY_MESSAGE);
        const key = raw.dedupeKey.trim();
        const keyChars = countCodePoints(key);
        if (keyChars < 1 || keyChars > ANNOUNCE_DEDUPE_KEY_MAX_CHARS) {
            throw new AnnounceError('invalid-args', ANNOUNCE_INVALID_DEDUPE_KEY_MESSAGE);
        }
        dedupeKey = key;
    }
    return { text, urgent: raw.urgent === true, dedupeKey };
}
/**
 * Validate one persisted entry at load time. Wrong field types, a status other
 * than `queued`, an empty/whitespace-only text, a text over 2000 code points,
 * or an already expired `expiresAt` all drop the entry (the caller audits
 * `dropped-invalid`).
 */
export function normalizeLoadedRecord(raw, now) {
    if (!isRecord(raw))
        return undefined;
    const { id, eventId, sessionId, sessionTitle, text, urgent, createdAt, expiresAt, status, tries } = raw;
    if (typeof id !== 'string' || id.length === 0)
        return undefined;
    if (typeof eventId !== 'string' || eventId.length === 0)
        return undefined;
    if (typeof sessionId !== 'string')
        return undefined;
    if (typeof sessionTitle !== 'string')
        return undefined;
    if (typeof text !== 'string')
        return undefined;
    const textChars = countCodePoints(text);
    if (text.trim().length === 0 || textChars > ANNOUNCE_QUEUE_TEXT_MAX_CHARS)
        return undefined;
    if (typeof urgent !== 'boolean')
        return undefined;
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt))
        return undefined;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))
        return undefined;
    if (status !== 'queued')
        return undefined;
    if (typeof tries !== 'number' || !Number.isFinite(tries) || tries < 0)
        return undefined;
    if (expiresAt <= now)
        return undefined;
    return {
        id,
        eventId,
        sessionId,
        sessionTitle,
        text,
        urgent,
        createdAt,
        expiresAt,
        status,
        tries: Math.floor(tries),
    };
}
/** Safe metadata for a dropped-invalid audit: fixed outcome + whatever metadata fields are well-typed. */
function invalidRecordAuditFields(raw) {
    if (!isRecord(raw))
        return { status: 'failed' };
    const fields = {
        status: 'failed',
    };
    if (typeof raw.id === 'string' && raw.id.length > 0)
        fields.id = raw.id;
    if (typeof raw.sessionId === 'string' && raw.sessionId.length > 0)
        fields.sessionId = raw.sessionId;
    if (typeof raw.text === 'string')
        fields.chars = countCodePoints(raw.text);
    if (typeof raw.tries === 'number' && Number.isFinite(raw.tries) && raw.tries >= 0)
        fields.tries = Math.floor(raw.tries);
    return fields;
}
export class AnnounceService {
    ports;
    store;
    /** In-memory view of the persisted queue (insertion order is kept sorted by createdAt). */
    records = [];
    /** `sessionId + '\u0000' + dedupeKey` → time of the last accepted (persisted) announcement carrying it. */
    dedupeAt = new Map();
    /** sessionId → time of its last rate-limit-passing call. */
    lastSessionAt = new Map();
    lastGlobalAt = null;
    loaded = false;
    disposed = false;
    /** True while the latest in-memory queue has not been written successfully yet (retried on next call / dispose). */
    persistDirty = false;
    disposePromise = null;
    /** Serializes every mutation so concurrent tool calls / replay scans cannot interleave. */
    tail = Promise.resolve();
    constructor(ports, store) {
        this.ports = ports;
        this.store = store;
    }
    /** Begin loading persisted queued announcements (never rejects). No timer / polling. */
    warmUp() {
        return this.runExclusive(async () => {
            if (this.disposed)
                return;
            try {
                await this.ensureLoaded();
            }
            catch {
                /* ensureLoaded already audited load-failed; the next call retries the read */
            }
        }).then(() => undefined, () => undefined);
    }
    /**
     * Release every in-memory structure owned by this service. When the latest
     * queue could not be written yet (a sent record's deletion, or an updated
     * `tries`, failed to persist), this performs one final best-effort save so
     * the next load does not replay a notification that was already spoken.
     * There are no timers/listeners to clear; later announce/flush calls become
     * no-ops/errors. The persisted queue file stays on disk as the durable queue
     * for the next plugin load.
     */
    dispose() {
        if (this.disposePromise !== null)
            return this.disposePromise;
        this.disposed = true;
        this.disposePromise = this.runExclusive(async () => {
            try {
                if (this.persistDirty) {
                    const saved = await this.persistQueue(this.records);
                    this.audit(saved ? 'info' : 'warn', saved ? 'persist-retried' : 'persist-failed', {});
                }
            }
            catch {
                /* the final best-effort save must never reject dispose */
            }
            this.records = [];
            this.dedupeAt.clear();
            this.lastSessionAt.clear();
            this.lastGlobalAt = null;
        }).then(() => undefined, () => undefined);
        return this.disposePromise;
    }
    /** True once dispose() was called (tool registration is released separately by the plugin effect). */
    get isDisposed() {
        return this.disposed;
    }
    /** True while the latest in-memory queue has not been written successfully (retried on next call / dispose). */
    get needsPersist() {
        return this.persistDirty;
    }
    /** Run one tool call: authorize, validate, scrub, clamp, prefix, rate-limit, dedupe, persist, deliver. */
    announce(sessionIdRaw, rawArgs, signal) {
        return this.runExclusive(() => this.announceOnce(sessionIdRaw, rawArgs, signal));
    }
    /**
     * Replay queued announcements for a call that is attached and configured.
     * Called by the manager once on first attach and once after each successful
     * reconnect configure; never scheduled on a timer.
     */
    flush() {
        return this.runExclusive(() => this.flushOnce());
    }
    runExclusive(task) {
        const run = this.tail.then(task, task);
        this.tail = run.then(() => undefined, () => undefined);
        return run;
    }
    async ensureLoaded() {
        if (this.loaded)
            return;
        let loaded;
        try {
            loaded = await this.store.load();
        }
        catch {
            // Read failure must NOT mark the queue loaded and must NOT lead to writes
            // on top of an unreadable file: report it and retry the read next call.
            this.audit('warn', 'load-failed', {});
            throw new AnnounceError('queue-read-failed', ANNOUNCE_QUEUE_READ_FAILED_MESSAGE);
        }
        if (this.disposed)
            return;
        if (loaded.corrupt)
            this.audit('warn', 'load-corrupt', {});
        const now = this.ports.now();
        // Validate every persisted entry: wrong types, non-queued status, empty or
        // oversized text, and already-expired records are dropped with metadata-only
        // diagnostics. Keep chronological order and the newest 50.
        const queued = [];
        for (const raw of loaded.entries) {
            const record = normalizeLoadedRecord(raw, now);
            if (record === undefined) {
                this.audit('warn', 'dropped-invalid', invalidRecordAuditFields(raw));
                continue;
            }
            queued.push(record);
        }
        queued.sort((a, b) => a.createdAt - b.createdAt);
        if (queued.length > ANNOUNCE_MAX_QUEUED) {
            const overflow = queued.length - ANNOUNCE_MAX_QUEUED;
            for (const dropped of queued.slice(0, overflow)) {
                this.audit('info', 'evicted', {
                    id: dropped.id,
                    sessionId: dropped.sessionId,
                    chars: countCodePoints(dropped.text),
                    status: 'failed',
                    tries: dropped.tries,
                });
            }
            this.records = queued.slice(overflow);
        }
        else {
            this.records = queued;
        }
        this.loaded = true;
    }
    /** Optional readiness gate (`ensureReady`): true when ready, false on timeout/failure. */
    async waitUntilReady() {
        const gate = this.ports.ensureReady;
        if (typeof gate !== 'function')
            return true;
        try {
            return (await gate()) === true;
        }
        catch {
            return false;
        }
    }
    /**
     * Write the already-accepted in-memory queue. On failure the latest queue is
     * kept in memory and the dirty flag is set, so the next announce()/flush()/
     * dispose() retries the write (no timers). A successful write always clears
     * the flag because the full latest queue is then on disk.
     */
    async persistQueue(records) {
        this.records = records;
        try {
            await this.store.save(records);
            this.persistDirty = false;
            return true;
        }
        catch {
            this.persistDirty = true;
            return false;
        }
    }
    /** Retry a previously failed queue write before doing new work (no-op when clean). */
    async retryPendingPersist() {
        if (!this.persistDirty)
            return;
        const persisted = await this.persistQueue(this.records);
        this.audit(persisted ? 'info' : 'warn', persisted ? 'persist-retried' : 'persist-failed', {});
    }
    throwIfCancelled(signal) {
        if (signal !== undefined && signal !== null && signal.aborted === true) {
            throw new AnnounceError('cancelled', ANNOUNCE_CANCELLED_MESSAGE);
        }
    }
    scrubSafely(text) {
        try {
            const cleaned = this.ports.scrub(text);
            return typeof cleaned === 'string' ? cleaned : null;
        }
        catch {
            return null;
        }
    }
    /** Scrubbed, single-line, clamped session label; falls back to the id prefix when unavailable. */
    async resolveLabel(sessionId) {
        let raw;
        try {
            raw = await this.ports.resolveSessionTitle(sessionId);
        }
        catch {
            raw = undefined;
        }
        if (typeof raw === 'string' && raw.trim().length > 0) {
            const cleaned = this.scrubSafely(raw.trim());
            if (cleaned !== null) {
                const flat = cleaned.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
                if (flat.length > 0) {
                    const title = clampCodePoints(flat, ANNOUNCE_SESSION_LABEL_MAX_CHARS);
                    return { title, label: title };
                }
            }
        }
        const fallback = announceShortId(sessionId);
        return { title: fallback, label: fallback };
    }
    async announceOnce(sessionIdRaw, rawArgs, signal) {
        const sessionId = typeof sessionIdRaw === 'string' ? sessionIdRaw : '';
        if (this.disposed) {
            this.audit('warn', 'disposed', { sessionId });
            throw new AnnounceError('disposed', ANNOUNCE_DISPOSED_MESSAGE);
        }
        this.throwIfCancelled(signal);
        // Readiness gate (Medium-1): settings AND the active secret set must be
        // loaded before the caller is authorized or its text is scrubbed/touched.
        // Not ready → fixed error; nothing is authorized, validated, persisted or
        // spoken, and no rate-limit/dedupe budget is consumed.
        const ready = await this.waitUntilReady();
        if (this.disposed) {
            this.audit('warn', 'disposed', { sessionId });
            throw new AnnounceError('disposed', ANNOUNCE_DISPOSED_MESSAGE);
        }
        if (!ready) {
            this.audit('info', 'not-ready', { sessionId });
            throw new AnnounceError('not-ready', ANNOUNCE_NOT_READY_MESSAGE);
        }
        this.throwIfCancelled(signal);
        // Authorization precondition: only an owner-whitelisted calling session may ask MOSS to speak.
        let whitelisted = false;
        try {
            whitelisted = sessionId.length > 0 && this.ports.isWhitelisted(sessionId) === true;
        }
        catch {
            whitelisted = false;
        }
        if (!whitelisted) {
            this.audit('info', 'not-whitelisted', { sessionId });
            throw new AnnounceError('not-whitelisted', ANNOUNCE_NOT_WHITELISTED_MESSAGE);
        }
        await this.ensureLoaded();
        if (this.disposed) {
            this.audit('warn', 'disposed', { sessionId });
            throw new AnnounceError('disposed', ANNOUNCE_DISPOSED_MESSAGE);
        }
        this.throwIfCancelled(signal);
        // Medium-2: before new work, retry a previously failed queue write (sent
        // record deletion / tries update) so a stale file is corrected as soon as
        // possible. A failed retry keeps the dirty flag; the new flow continues.
        await this.retryPendingPersist();
        if (this.disposed) {
            this.audit('warn', 'disposed', { sessionId });
            throw new AnnounceError('disposed', ANNOUNCE_DISPOSED_MESSAGE);
        }
        this.throwIfCancelled(signal);
        // 1. Parameter validation.
        let parsed;
        try {
            parsed = parseAnnounceArgs(rawArgs);
        }
        catch (error) {
            const rawText = isRecord(rawArgs) && typeof rawArgs.text === 'string' ? rawArgs.text.trim() : undefined;
            this.audit('info', 'invalid', {
                sessionId,
                ...(rawText !== undefined ? { chars: countCodePoints(rawText) } : {}),
            });
            throw error;
        }
        const inputChars = countCodePoints(parsed.text);
        // 2. Scrub — fail closed: null, throw or an empty result never speaks.
        const scrubbed = this.scrubSafely(parsed.text);
        if (scrubbed === null || scrubbed.trim().length === 0) {
            this.audit('warn', 'scrub-failed', { sessionId, chars: inputChars });
            throw new AnnounceError('scrub-failed', ANNOUNCE_SCRUB_FAILED_MESSAGE);
        }
        // 3. Code-point clamp to 300 (the "…（已截断）" marker is inside the budget).
        const body = truncateAnnounceText(scrubbed.trim());
        // 4. Source prefix: scrubbed title or the first 8 code points of the session id.
        const resolved = await this.resolveLabel(sessionId);
        if (this.disposed) {
            this.audit('warn', 'disposed', { sessionId });
            throw new AnnounceError('disposed', ANNOUNCE_DISPOSED_MESSAGE);
        }
        this.throwIfCancelled(signal);
        const spoken = `来自会话「${resolved.label}」：${body}`;
        const chars = countCodePoints(spoken);
        const now = this.ports.now();
        this.pruneState(now);
        // 5. Rate limit: per session 5 s / 1, global 2 s / 1. Both are checked before either timestamp moves.
        const lastForSession = this.lastSessionAt.get(sessionId);
        const sessionBlocked = lastForSession !== undefined && now - lastForSession < ANNOUNCE_PER_SESSION_INTERVAL_MS;
        const globalBlocked = this.lastGlobalAt !== null && now - this.lastGlobalAt < ANNOUNCE_GLOBAL_INTERVAL_MS;
        if (sessionBlocked || globalBlocked) {
            this.audit('info', 'rate-limited', { sessionId, chars });
            throw new AnnounceError('rate-limited', ANNOUNCE_RATE_LIMITED_MESSAGE);
        }
        this.lastSessionAt.set(sessionId, now);
        this.lastGlobalAt = now;
        // 6. Dedupe: the same dedupeKey in the SAME session within 10 minutes is rejected.
        //    The actual key is `sessionId + '\u0000' + dedupeKey`, so other sessions are unaffected.
        const dedupeScopeKey = parsed.dedupeKey === undefined
            ? undefined
            : announceDedupeScopeKey(sessionId, parsed.dedupeKey);
        if (dedupeScopeKey !== undefined) {
            const previous = this.dedupeAt.get(dedupeScopeKey);
            if (previous !== undefined && now - previous < ANNOUNCE_DEDUPE_WINDOW_MS) {
                this.audit('info', 'duplicate', { sessionId, chars });
                throw new AnnounceError('duplicate', ANNOUNCE_DUPLICATE_MESSAGE);
            }
        }
        // 7. Persist as queued (TTL 24 h, at most 50 queued, oldest dropped first).
        const record = {
            id: `ann_${randomUUID()}`,
            eventId: `evt_${randomUUID()}`,
            sessionId,
            sessionTitle: resolved.title,
            text: spoken,
            urgent: parsed.urgent,
            createdAt: now,
            expiresAt: now + ANNOUNCE_TTL_MS,
            status: 'queued',
            tries: 0,
        };
        const nextRecords = this.buildQueueForEnqueue(record, now);
        try {
            await this.store.save(nextRecords);
        }
        catch {
            this.audit('warn', 'persist-failed', { id: record.id, sessionId, chars, status: 'failed', tries: 0 });
            throw new AnnounceError('persist-failed', ANNOUNCE_PERSIST_FAILED_MESSAGE);
        }
        // The whole latest queue is now on disk, so any earlier dirty state is covered.
        this.persistDirty = false;
        this.records = nextRecords;
        // Low-1: the signal may abort while the enqueue write is in flight. Re-check
        // AFTER it resolved: undo the just-persisted record (best effort) and never
        // deliver; surface the existing cancellation message.
        if (signal !== undefined && signal !== null && signal.aborted === true) {
            const without = nextRecords.filter((entry) => entry.id !== record.id);
            const cleaned = await this.persistQueue(without);
            this.audit('info', 'cancelled', { id: record.id, sessionId, chars, status: 'failed', tries: 0 });
            if (!cleaned) {
                this.audit('warn', 'persist-failed', { id: record.id, sessionId, chars, status: 'failed', tries: 0 });
            }
            throw new AnnounceError('cancelled', ANNOUNCE_CANCELLED_MESSAGE);
        }
        if (this.disposed)
            return { id: record.id, status: 'queued', expiresAt: record.expiresAt };
        if (dedupeScopeKey !== undefined)
            this.dedupeAt.set(dedupeScopeKey, now);
        // 8. Deliver once while the call is attached; there are no retries and no timers.
        let attached = false;
        try {
            attached = this.ports.isCallAttached() === true;
        }
        catch {
            attached = false;
        }
        let sent = false;
        if (attached) {
            try {
                sent = this.ports.sendCommentary(record.text) === true;
            }
            catch {
                sent = false;
            }
        }
        if (sent) {
            record.status = 'sent';
            const remaining = this.records.filter((entry) => entry.id !== record.id);
            const persisted = await this.persistQueue(remaining);
            if (!persisted) {
                this.audit('warn', 'persist-failed', { id: record.id, sessionId, chars, status: 'sent', tries: record.tries });
            }
            this.audit('info', 'sent', { id: record.id, sessionId, chars, status: 'sent', tries: record.tries });
            return { id: record.id, status: 'sent', expiresAt: record.expiresAt };
        }
        record.status = 'queued';
        record.tries += 1;
        const persisted = await this.persistQueue(this.records);
        if (!persisted) {
            this.audit('warn', 'persist-failed', { id: record.id, sessionId, chars, status: 'queued', tries: record.tries });
        }
        this.audit('info', attached ? 'delivery-failed' : 'queued', {
            id: record.id,
            sessionId,
            chars,
            status: 'queued',
            tries: record.tries,
        });
        return { id: record.id, status: 'queued', expiresAt: record.expiresAt };
    }
    /** Build the next queued list: drop expired records, append, cap at 50 (oldest dropped). */
    buildQueueForEnqueue(record, now) {
        const kept = [];
        for (const existing of this.records) {
            if (existing.expiresAt <= now) {
                this.audit('info', 'expired', {
                    id: existing.id,
                    sessionId: existing.sessionId,
                    chars: countCodePoints(existing.text),
                    status: 'failed',
                    tries: existing.tries,
                });
                continue;
            }
            kept.push(existing);
        }
        kept.push(record);
        kept.sort((a, b) => a.createdAt - b.createdAt);
        if (kept.length > ANNOUNCE_MAX_QUEUED) {
            const overflow = kept.length - ANNOUNCE_MAX_QUEUED;
            for (const dropped of kept.slice(0, overflow)) {
                this.audit('info', 'evicted', {
                    id: dropped.id,
                    sessionId: dropped.sessionId,
                    chars: countCodePoints(dropped.text),
                    status: 'failed',
                    tries: dropped.tries,
                });
            }
            return kept.slice(overflow);
        }
        return kept;
    }
    /** Drop stale rate-limit and dedupe entries (bounded memory; a backwards clock stays blocked). */
    pruneState(now) {
        for (const [sessionId, at] of this.lastSessionAt) {
            if (now - at >= ANNOUNCE_PER_SESSION_INTERVAL_MS)
                this.lastSessionAt.delete(sessionId);
        }
        for (const [key, at] of this.dedupeAt) {
            if (now - at >= ANNOUNCE_DEDUPE_WINDOW_MS)
                this.dedupeAt.delete(key);
        }
    }
    async flushOnce() {
        const empty = { delivered: 0, expired: 0, remaining: 0, attempts: 0 };
        if (this.disposed)
            return { ...empty };
        // Same readiness gate as announce(): no replay scan while settings + the
        // active secret set are not loaded yet.
        const ready = await this.waitUntilReady();
        if (!ready || this.disposed)
            return { ...empty };
        await this.ensureLoaded();
        if (this.disposed)
            return { ...empty };
        // Medium-2: retry a previously failed queue write first, so a sent record
        // whose deletion did not persist is removed from disk before any replay.
        await this.retryPendingPersist();
        if (this.disposed)
            return { ...empty };
        const retryFailedAtStart = this.persistDirty;
        const now = this.ports.now();
        let expired = 0;
        const remaining = [];
        for (const record of this.records) {
            if (record.expiresAt <= now) {
                expired += 1;
                this.audit('info', 'expired', {
                    id: record.id,
                    sessionId: record.sessionId,
                    chars: countCodePoints(record.text),
                    status: 'failed',
                    tries: record.tries,
                });
            }
            else {
                remaining.push(record);
            }
        }
        let changed = expired > 0;
        let attempts = 0;
        let delivered = 0;
        const removedIds = new Set();
        // Array.prototype.sort is stable: equal createdAt keeps persisted (oldest-first) insertion order.
        const ordered = [...remaining].sort((a, b) => a.createdAt - b.createdAt);
        for (const record of ordered) {
            if (attempts >= ANNOUNCE_MAX_REPLAY_PER_SCAN)
                break;
            let attached = false;
            try {
                attached = this.ports.isCallAttached() === true;
            }
            catch {
                attached = false;
            }
            if (!attached || this.disposed)
                break;
            attempts += 1;
            let sent = false;
            try {
                sent = this.ports.sendCommentary(record.text) === true;
            }
            catch {
                sent = false;
            }
            if (sent) {
                delivered += 1;
                removedIds.add(record.id);
                record.status = 'sent';
                changed = true;
                this.audit('info', 'replayed', {
                    id: record.id,
                    sessionId: record.sessionId,
                    chars: countCodePoints(record.text),
                    status: 'sent',
                    tries: record.tries,
                });
                continue;
            }
            record.status = 'queued';
            record.tries += 1;
            changed = true;
            if (record.tries >= ANNOUNCE_MAX_REPLAY_TRIES) {
                // Low-2: a record that keeps failing delivery is poisoned for the
                // queue; evict it and keep scanning instead of blocking until TTL.
                removedIds.add(record.id);
                this.audit('info', 'evicted-undeliverable', {
                    id: record.id,
                    sessionId: record.sessionId,
                    chars: countCodePoints(record.text),
                    status: 'failed',
                    tries: record.tries,
                });
                continue;
            }
            this.audit('info', 'replay-failed', {
                id: record.id,
                sessionId: record.sessionId,
                chars: countCodePoints(record.text),
                status: 'queued',
                tries: record.tries,
            });
            // A refused send means the socket is not usable right now: keep the rest for the next call.
            break;
        }
        const next = remaining.filter((record) => !removedIds.has(record.id));
        if (changed || next.length !== this.records.length || (this.persistDirty && !retryFailedAtStart)) {
            const persisted = await this.persistQueue(next);
            if (!persisted) {
                this.audit('warn', 'persist-failed', {});
            }
        }
        else {
            this.records = next;
        }
        return { delivered, expired, remaining: next.length, attempts };
    }
    /**
     * Metadata-only diagnostics: fixed outcome label + id / sessionId / chars /
     * status / tries. NEVER the body, the title, the dedupeKey or raw errors.
     */
    audit(level, outcome, fields) {
        try {
            const meta = { audit: 'announce', outcome };
            if (fields.id !== undefined)
                meta.id = fields.id;
            if (fields.sessionId !== undefined && fields.sessionId.length > 0)
                meta.sessionId = fields.sessionId;
            if (fields.chars !== undefined)
                meta.chars = fields.chars;
            if (fields.status !== undefined)
                meta.status = fields.status;
            if (fields.tries !== undefined)
                meta.tries = fields.tries;
            const parts = [`outcome=${outcome}`];
            if (meta.id !== undefined)
                parts.push(`id=${String(meta.id)}`);
            if (meta.sessionId !== undefined)
                parts.push(`session=${String(meta.sessionId)}`);
            if (meta.chars !== undefined)
                parts.push(`chars=${String(meta.chars)}`);
            if (meta.status !== undefined)
                parts.push(`status=${String(meta.status)}`);
            if (meta.tries !== undefined)
                parts.push(`tries=${String(meta.tries)}`);
            const message = `${ANNOUNCE_AUDIT_MESSAGE} ${parts.join(' ')}`;
            const logger = this.ports.logger;
            const fn = level === 'warn' ? logger?.warn : level === 'debug' ? logger?.debug : logger?.info;
            if (typeof fn === 'function')
                fn.call(logger, message, meta);
        }
        catch {
            /* diagnostics must never break a tool call */
        }
    }
}
//# sourceMappingURL=service.js.map