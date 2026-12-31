import { VOICE_EVENTS_HEADERS, VOICE_EVENTS_HEARTBEAT_FRAME, VOICE_EVENTS_HEARTBEAT_MS, VOICE_EVENTS_MAX_QUEUE, formatVoiceActivityFrame, } from '../voice-activity-sse.js';
function positiveInt(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}
/** One open `GET /events` response. */
export class GatewayVoiceEventConnection {
    token;
    tokenHash;
    source;
    res;
    heartbeatMs;
    maxQueue;
    onClosed;
    closedFlag = false;
    blocked = false;
    queue = [];
    needsSnapshot = false;
    heartbeatDue = false;
    heartbeatTimer = null;
    flushHandle = null;
    unsubscribe = null;
    droppedDeltaCount = 0;
    handleResClose = () => {
        this.close();
    };
    handleResError = () => {
        this.close();
    };
    handleResDrain = () => {
        if (this.closedFlag)
            return;
        this.blocked = false;
        this.scheduleFlush();
    };
    constructor(source, res, auth, options, onClosed) {
        this.source = source;
        this.res = res;
        this.token = auth.token;
        this.tokenHash = auth.tokenHash;
        this.heartbeatMs = options.heartbeatMs;
        this.maxQueue = options.maxQueue;
        this.onClosed = onClosed;
        this.start();
    }
    get closed() {
        return this.closedFlag;
    }
    /** Number of deltas currently waiting in the bounded queue (diagnostics / tests). */
    get pendingDeltas() {
        return this.queue.length;
    }
    /** True when the next frame will be a fresh snapshot resync (diagnostics / tests). */
    get awaitingSnapshot() {
        return this.needsSnapshot;
    }
    /** Deltas evicted by queue overflow (diagnostics / tests). */
    get droppedDeltas() {
        return this.droppedDeltaCount;
    }
    start() {
        this.res.on('close', this.handleResClose);
        this.res.on('error', this.handleResError);
        this.res.on('drain', this.handleResDrain);
        if (this.res.destroyed || this.res.writableEnded) {
            this.close();
            return;
        }
        try {
            this.res.writeHead(200, { ...VOICE_EVENTS_HEADERS });
        }
        catch {
            this.close();
            return;
        }
        // Subscribe BEFORE taking the snapshot: a delta emitted after the snapshot
        // was taken can then never be lost. Both calls are synchronous, so no
        // event can interleave between them.
        try {
            this.unsubscribe = this.source.onVoiceActivity((event) => {
                this.push(event);
            });
        }
        catch {
            this.unsubscribe = null;
        }
        let snapshot = null;
        try {
            snapshot = this.source.getVoiceActivitySnapshot();
        }
        catch {
            snapshot = null;
        }
        if (snapshot !== null) {
            let accepted;
            try {
                accepted = this.res.write(formatVoiceActivityFrame(snapshot));
            }
            catch {
                this.close();
                return;
            }
            if (!accepted)
                this.blocked = true;
        }
        try {
            this.heartbeatTimer = setInterval(() => {
                if (this.closedFlag)
                    return;
                this.heartbeatDue = true;
                this.scheduleFlush();
            }, this.heartbeatMs);
            this.heartbeatTimer.unref?.();
        }
        catch {
            this.heartbeatTimer = null;
        }
    }
    /**
     * Publisher side (called synchronously from the Manager's listener): bounded
     * append + O(1) flag set + schedule. Never waits for the consumer and never
     * writes to the socket in this call.
     */
    push(event) {
        if (this.closedFlag)
            return;
        this.queue.push(event);
        if (this.queue.length > this.maxQueue) {
            this.queue.shift(); // drop the oldest pending delta
            this.droppedDeltaCount += 1;
            this.needsSnapshot = true;
        }
        this.scheduleFlush();
    }
    scheduleFlush() {
        if (this.closedFlag || this.blocked)
            return;
        if (this.flushHandle !== null)
            return;
        this.flushHandle = setImmediate(() => {
            this.flushHandle = null;
            this.flush();
        });
        this.flushHandle.unref?.();
    }
    /**
     * Write queued frames until the queue is empty, a fresh snapshot resync has
     * been sent, the heartbeat is due, or the socket applies backpressure
     * (`res.write` returned false — resume on `drain`).
     */
    flush() {
        if (this.closedFlag)
            return;
        while (!this.closedFlag && !this.blocked) {
            if (this.res.destroyed || this.res.writableEnded) {
                this.close();
                return;
            }
            let frame = null;
            if (this.needsSnapshot) {
                this.needsSnapshot = false;
                let snapshot = null;
                try {
                    snapshot = this.source.getVoiceActivitySnapshot();
                }
                catch {
                    snapshot = null;
                }
                if (snapshot !== null) {
                    const seq = snapshot.seq;
                    // Anything the fresh snapshot already covers is stale for this
                    // connection; keep only deltas that happened after it was taken.
                    this.queue = this.queue.filter((event) => event.seq > seq);
                    frame = formatVoiceActivityFrame(snapshot);
                }
            }
            if (frame === null) {
                const next = this.queue.shift();
                if (next !== undefined)
                    frame = formatVoiceActivityFrame(next);
            }
            if (frame === null && this.heartbeatDue) {
                this.heartbeatDue = false;
                frame = VOICE_EVENTS_HEARTBEAT_FRAME;
            }
            if (frame === null)
                return;
            let accepted;
            try {
                accepted = this.res.write(frame);
            }
            catch {
                this.close();
                return;
            }
            if (!accepted) {
                this.blocked = true;
                return;
            }
        }
    }
    /**
     * End this SSE response (client disconnect, token revocation, periodic
     * re-check failure, gateway dispose): unsubscribe, clear timers, drop queued
     * frames and release the token association. Idempotent.
     */
    close() {
        if (this.closedFlag)
            return;
        this.closedFlag = true;
        try {
            this.res.removeListener('close', this.handleResClose);
            this.res.removeListener('error', this.handleResError);
            this.res.removeListener('drain', this.handleResDrain);
        }
        catch {
            /* ignore */
        }
        const unsubscribe = this.unsubscribe;
        this.unsubscribe = null;
        if (unsubscribe !== null) {
            try {
                unsubscribe();
            }
            catch {
                /* ignore */
            }
        }
        const timer = this.heartbeatTimer;
        this.heartbeatTimer = null;
        if (timer !== null) {
            try {
                clearInterval(timer);
            }
            catch {
                /* ignore */
            }
        }
        const handle = this.flushHandle;
        this.flushHandle = null;
        if (handle !== null) {
            try {
                clearImmediate(handle);
            }
            catch {
                /* ignore */
            }
        }
        this.queue.length = 0;
        this.needsSnapshot = false;
        this.heartbeatDue = false;
        this.blocked = false;
        try {
            if (!this.res.writableEnded && !this.res.destroyed)
                this.res.end();
        }
        catch {
            try {
                this.res.destroy();
            }
            catch {
                /* ignore */
            }
        }
        try {
            this.onClosed(this);
        }
        catch {
            /* ignore */
        }
    }
}
/**
 * Owns every open gateway `/events` connection of one RemoteGateway instance.
 * The gateway calls `closeByTokenHash` from its token-revocation listener,
 * re-verifies `list()` entries on the existing periodic tick, and `closeAll()`
 * from `dispose()`.
 */
export class GatewayVoiceEventStreams {
    heartbeatMs;
    maxQueue;
    streams = new Set();
    constructor(options = {}) {
        this.heartbeatMs = positiveInt(options.heartbeatMs, VOICE_EVENTS_HEARTBEAT_MS);
        this.maxQueue = positiveInt(options.maxQueue, VOICE_EVENTS_MAX_QUEUE);
    }
    /** Number of currently open connections. */
    get size() {
        return this.streams.size;
    }
    /** Snapshot of open connections (for periodic token re-verification). */
    list() {
        return [...this.streams];
    }
    /**
     * Open one SSE response for an already-authenticated request. The caller has
     * validated the device Bearer token, allowlists and throttling already.
     */
    open(source, res, auth) {
        const connection = new GatewayVoiceEventConnection(source, res, auth, { heartbeatMs: this.heartbeatMs, maxQueue: this.maxQueue }, (closed) => {
            this.streams.delete(closed);
        });
        if (!connection.closed)
            this.streams.add(connection);
        return connection;
    }
    /** Close every connection authenticated with the given token hash (revocation). */
    closeByTokenHash(tokenHash) {
        if (typeof tokenHash !== 'string' || tokenHash.length === 0)
            return 0;
        let closed = 0;
        for (const connection of [...this.streams]) {
            if (connection.tokenHash !== tokenHash)
                continue;
            connection.close();
            closed += 1;
        }
        return closed;
    }
    /** Close every open connection (gateway dispose / plugin unload). Idempotent. */
    closeAll() {
        for (const connection of [...this.streams]) {
            try {
                connection.close();
            }
            catch {
                /* ignore */
            }
        }
        this.streams.clear();
    }
}
//# sourceMappingURL=events.js.map