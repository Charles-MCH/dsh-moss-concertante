import type { AnnounceRecord } from './ports.js';
export declare const ANNOUNCE_QUEUE_FILE = "announce-queue.json";
export declare const ANNOUNCE_STORE_VERSION = 1;
/** Same default directory as JsonStore: `~/.dsh/moss-concertante`. */
export declare function defaultAnnounceDataDir(): string;
export interface AnnounceStoreOptions {
    /** Defaults to `~/.dsh/moss-concertante` (the manager passes `store.dataDir`). */
    readonly dataDir?: string;
    /**
     * Test-only injection point for the atomic queue-file rename; defaults to
     * `node:fs/promises` `rename` (same file-system semantics).
     */
    readonly rename?: (oldPath: string, newPath: string) => Promise<void>;
}
/**
 * Result of reading the queue file. `entries` are the raw persisted entries
 * (not yet validated); `corrupt` is true when the file was not a valid queue
 * document and has been quarantined as `announce-queue.json.corrupt-<ms>`.
 * Any other filesystem error propagates (read failure → caller reports it and
 * retries later without writing on top of the unreadable file).
 */
export interface AnnounceLoadedFile {
    readonly entries: readonly unknown[];
    readonly corrupt: boolean;
}
export declare class AnnounceFileStore {
    /** Resolved data directory (the announce file lives directly inside it). */
    readonly dataDir: string;
    private readonly rename;
    private saveTail;
    constructor(options?: AnnounceStoreOptions);
    get filePath(): string;
    /**
     * Read the persisted queue. A missing (ENOENT) file reads as an empty queue.
     * A corrupt file (invalid JSON or not a `{records:[...]}` / array document)
     * is renamed to `announce-queue.json.corrupt-<Date.now()>` and reported as
     * `corrupt: true` with no entries, so the next save starts a fresh queue.
     * Other filesystem errors (including a failed quarantine rename) propagate;
     * the caller must not mark the queue loaded or write in that state.
     */
    load(): Promise<AnnounceLoadedFile>;
    /** Move a corrupt queue document aside so fresh saves never overwrite it. */
    private quarantineCorrupt;
    /** Persist the queue atomically. Calls are serialized; the payload is snapshotted synchronously. */
    save(records: readonly AnnounceRecord[]): Promise<void>;
    /**
     * Rename the temp file over the target. Transient Windows sharing errors are
     * retried a bounded number of times; any other error, or the last transient
     * failure, rethrows the original error (atomic rename semantics are kept).
     */
    private renameWithRetry;
    /** Write a unique temp file next to `<file>`, fsync it, then atomically rename it over `<file>`. */
    private writeAtomic;
}
