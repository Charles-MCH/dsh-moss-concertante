export const VOICE_EVENTS_PATH = '/api/moss-concertante/events';
export const VOICE_EVENTS_HEARTBEAT_MS = 15_000;
export const VOICE_EVENTS_MAX_QUEUE = 64;
export const VOICE_EVENTS_HEARTBEAT_FRAME = ': ping\n\n';
export const VOICE_EVENTS_HEADERS = Object.freeze({
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'connection': 'keep-alive',
});
const DEFAULT_SSE_TIMERS = {
    setInterval(callback, ms) {
        const handle = globalThis.setInterval(callback, ms);
        handle.unref?.();
        return handle;
    },
    clearInterval(handle) {
        globalThis.clearInterval(handle);
    },
};
const ENCODER = new TextEncoder();
function finitePositive(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}
/** One SSE frame: `event: voice`, `id: <seq>`, `data: <json>`, blank line. */
export function formatVoiceActivityFrame(event) {
    return `event: voice\nid: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
}
class VoiceActivitySseConnection {
    stream;
    closed = false;
    controller = null;
    unsubscribe = null;
    abortListener = null;
    heartbeatTimer = null;
    heartbeatDue = false;
    queue = [];
    needsSnapshot = false;
    pendingPull = null;
    signal;
    source;
    options;
    onClosed;
    constructor(source, request, options, onClosed) {
        this.source = source;
        this.options = options;
        this.onClosed = onClosed;
        this.signal = request.signal;
        this.stream = new ReadableStream({
            start: (controller) => {
                this.start(controller);
            },
            pull: () => new Promise((resolve) => {
                this.pendingPull = resolve;
                this.pump();
            }),
            cancel: () => {
                this.close();
            },
        });
    }
    /** Called synchronously by the ReadableStream constructor. */
    start(controller) {
        this.controller = controller;
        if (this.signal?.aborted) {
            this.close();
            return;
        }
        if (this.signal !== undefined) {
            this.abortListener = () => {
                this.close();
            };
            try {
                this.signal.addEventListener('abort', this.abortListener, { once: true });
            }
            catch {
                this.abortListener = null;
            }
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
            try {
                controller.enqueue(ENCODER.encode(formatVoiceActivityFrame(snapshot)));
            }
            catch {
                this.close();
                return;
            }
        }
        try {
            this.heartbeatTimer = this.options.timers.setInterval(() => {
                if (this.closed)
                    return;
                this.heartbeatDue = true;
                this.pump();
            }, this.options.heartbeatMs);
        }
        catch {
            this.heartbeatTimer = null;
        }
    }
    /** Publisher side: bounded append + O(1) flag set, never waits for the consumer. */
    push(event) {
        if (this.closed)
            return;
        this.queue.push(event);
        if (this.queue.length > this.options.maxQueue) {
            this.queue.shift(); // drop the oldest pending delta
            this.needsSnapshot = true;
        }
        this.pump();
    }
    /** Emit at most one frame to the single pending pull (if any). */
    pump() {
        if (this.closed)
            return;
        const controller = this.controller;
        const resolve = this.pendingPull;
        if (controller === null || resolve === null)
            return;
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
        this.pendingPull = null;
        try {
            controller.enqueue(ENCODER.encode(frame));
            resolve();
        }
        catch {
            this.close();
        }
    }
    /** Abort / cancel / closeAll: unsubscribe, clear heartbeat, close controller (idempotent). */
    close() {
        if (this.closed)
            return;
        this.closed = true;
        if (this.abortListener !== null && this.signal !== undefined) {
            try {
                this.signal.removeEventListener('abort', this.abortListener);
            }
            catch {
                /* ignore */
            }
        }
        this.abortListener = null;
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
                this.options.timers.clearInterval(timer);
            }
            catch {
                /* ignore */
            }
        }
        this.queue.length = 0;
        this.needsSnapshot = false;
        const controller = this.controller;
        this.controller = null;
        const resolve = this.pendingPull;
        this.pendingPull = null;
        if (controller !== null) {
            try {
                controller.close();
            }
            catch {
                /* already closed/cancelled */
            }
        }
        if (resolve !== null) {
            try {
                resolve();
            }
            catch {
                /* ignore */
            }
        }
        try {
            this.onClosed();
        }
        catch {
            /* ignore */
        }
    }
}
/**
 * Tracks every open SSE connection of one plugin instance so plugin unload
 * (`ctx.effect`) can close them all before the manager is disposed. Also a
 * small factory for tests that want the exact transport without the DSH route.
 */
export class VoiceActivityStreamSet {
    options;
    streams = new Set();
    /** Permanent gate: once `closeAll()` ran (plugin unload) no new connection can be registered. */
    closed = false;
    constructor(options = {}) {
        this.options = {
            heartbeatMs: finitePositive(options.heartbeatMs, VOICE_EVENTS_HEARTBEAT_MS),
            maxQueue: Math.max(1, Math.floor(finitePositive(options.maxQueue, VOICE_EVENTS_MAX_QUEUE))),
            timers: options.timers ?? DEFAULT_SSE_TIMERS,
        };
    }
    /** Number of currently open connections (diagnostics / tests). */
    get size() {
        return this.streams.size;
    }
    /** Open one SSE response for `request`. Never throws for an aborted request. */
    open(source, request) {
        if (this.closed) {
            // The stream set was closed for good (plugin unload): do not subscribe,
            // do not schedule a heartbeat, do not register — hand back a closed stream.
            const empty = new ReadableStream({
                start(controller) {
                    controller.close();
                },
            });
            return new Response(empty, { status: 200, headers: { ...VOICE_EVENTS_HEADERS } });
        }
        let connection;
        const onClosed = () => {
            if (connection !== undefined)
                this.streams.delete(connection);
        };
        connection = new VoiceActivitySseConnection(source, request, this.options, onClosed);
        if (!connection.closed)
            this.streams.add(connection);
        return new Response(connection.stream, { status: 200, headers: { ...VOICE_EVENTS_HEADERS } });
    }
    /** Close every open connection (plugin unload). Idempotent. */
    closeAll() {
        this.closed = true;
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
//# sourceMappingURL=voice-activity-sse.js.map