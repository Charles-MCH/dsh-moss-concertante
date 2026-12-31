/**
 * Independent, tiny persistence for the inbound MOSS announcement queue.
 *
 * Deliberately NOT part of `JsonStore`: the delegation Outbox is acked-and-
 * deleted and every frame requires a delegationId, while announcements are
 * unbound commentary with their own 24 h TTL and bounded queue. One JSON
 * document (`<dataDir>/announce-queue.json`) written atomically: unique temp
 * file → fsync → rename (same pattern as JsonStore.writeJsonAtomic). The
 * existing store collections are untouched. A corrupt JSON document is moved
 * aside as `announce-queue.json.corrupt-<timestamp>` (never overwritten in
 * place); record validation lives in the service so it can audit metadata.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
export const ANNOUNCE_QUEUE_FILE = 'announce-queue.json';
export const ANNOUNCE_STORE_VERSION = 1;
/** Same default directory as JsonStore: `~/.dsh/moss-concertante`. */
export function defaultAnnounceDataDir() {
    return path.join(os.homedir(), '.dsh', 'moss-concertante');
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Windows transient rename errors seen under concurrent load (EPERM / EACCES /
 * EBUSY). Retried with a bounded, increasing backoff; every other error is
 * thrown immediately.
 */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** Waits between rename attempts; 4 waits → at most 5 attempts, 120 ms total. */
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 50];
function isTransientRenameError(error) {
    const code = error?.code;
    return typeof code === 'string' && TRANSIENT_RENAME_CODES.has(code);
}
function waitForRetry(delayMs) {
    return new Promise((resolve) => {
        setTimeout(resolve, delayMs);
    });
}
export class AnnounceFileStore {
    /** Resolved data directory (the announce file lives directly inside it). */
    dataDir;
    rename;
    saveTail = Promise.resolve();
    constructor(options = {}) {
        const dataDir = options.dataDir ?? defaultAnnounceDataDir();
        if (typeof dataDir !== 'string' || dataDir.length === 0) {
            throw new TypeError('AnnounceFileStore.dataDir must be a non-empty string');
        }
        this.dataDir = path.resolve(dataDir);
        this.rename = typeof options.rename === 'function'
            ? options.rename
            : (oldPath, newPath) => fs.rename(oldPath, newPath);
    }
    get filePath() {
        return path.join(this.dataDir, ANNOUNCE_QUEUE_FILE);
    }
    /**
     * Read the persisted queue. A missing (ENOENT) file reads as an empty queue.
     * A corrupt file (invalid JSON or not a `{records:[...]}` / array document)
     * is renamed to `announce-queue.json.corrupt-<Date.now()>` and reported as
     * `corrupt: true` with no entries, so the next save starts a fresh queue.
     * Other filesystem errors (including a failed quarantine rename) propagate;
     * the caller must not mark the queue loaded or write in that state.
     */
    async load() {
        let rawText;
        try {
            rawText = await fs.readFile(this.filePath, 'utf8');
        }
        catch (error) {
            if (error?.code === 'ENOENT')
                return { entries: [], corrupt: false };
            throw error;
        }
        let parsed;
        try {
            parsed = JSON.parse(rawText);
        }
        catch {
            await this.quarantineCorrupt();
            return { entries: [], corrupt: true };
        }
        if (isRecord(parsed) && Array.isArray(parsed.records)) {
            return { entries: parsed.records, corrupt: false };
        }
        if (Array.isArray(parsed))
            return { entries: parsed, corrupt: false };
        await this.quarantineCorrupt();
        return { entries: [], corrupt: true };
    }
    /** Move a corrupt queue document aside so fresh saves never overwrite it. */
    async quarantineCorrupt() {
        await fs.rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
    }
    /** Persist the queue atomically. Calls are serialized; the payload is snapshotted synchronously. */
    save(records) {
        let payload;
        try {
            payload = `${JSON.stringify({ version: ANNOUNCE_STORE_VERSION, records }, null, 2)}\n`;
        }
        catch (error) {
            return Promise.reject(error);
        }
        const write = this.saveTail.then(() => this.writeAtomic(payload), () => this.writeAtomic(payload));
        this.saveTail = write.then(() => undefined, () => undefined);
        return write;
    }
    /**
     * Rename the temp file over the target. Transient Windows sharing errors are
     * retried a bounded number of times; any other error, or the last transient
     * failure, rethrows the original error (atomic rename semantics are kept).
     */
    async renameWithRetry(tmp, target) {
        for (let attempt = 0;; attempt += 1) {
            try {
                await this.rename(tmp, target);
                return;
            }
            catch (error) {
                if (!isTransientRenameError(error) || attempt >= RENAME_RETRY_DELAYS_MS.length)
                    throw error;
                await waitForRetry(RENAME_RETRY_DELAYS_MS[attempt]);
            }
        }
    }
    /** Write a unique temp file next to `<file>`, fsync it, then atomically rename it over `<file>`. */
    async writeAtomic(payload) {
        const target = this.filePath;
        await fs.mkdir(path.dirname(target), { recursive: true });
        const tmp = `${target}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
        let handle;
        let renamed = false;
        try {
            handle = await fs.open(tmp, 'w');
            await handle.writeFile(payload, 'utf8');
            // fsync before rename so the rename can never publish a partial file.
            await handle.sync();
            await handle.close();
            handle = undefined;
            await this.renameWithRetry(tmp, target);
            renamed = true;
            // Best-effort directory fsync (supported on POSIX; Windows may reject).
            try {
                const dirHandle = await fs.open(path.dirname(target), 'r');
                try {
                    await dirHandle.sync();
                }
                finally {
                    await dirHandle.close();
                }
            }
            catch {
                /* directory fsync is not available on every platform */
            }
        }
        finally {
            if (handle !== undefined) {
                try {
                    await handle.close();
                }
                catch {
                    /* ignore */
                }
            }
            if (!renamed) {
                try {
                    await fs.unlink(tmp);
                }
                catch {
                    /* best effort: the temp file may never have been created */
                }
            }
        }
    }
}
//# sourceMappingURL=store.js.map