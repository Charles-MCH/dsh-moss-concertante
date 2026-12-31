/**
 * Remote gateway SSE transport for the read-only voice activity stream
 * (contract v1; see docs/voice-status.md).
 *
 * This is the `node:http` `ServerResponse` counterpart of the DSH fetch route
 * in `src/voice-activity-sse.ts`. It reuses that module's frame formatter,
 * header/constant definitions and read-only source interface, and keeps the
 * same delivery semantics:
 *
 * - first frame: the current `type:'snapshot'`; afterwards deltas only; no
 *   history replay (`Last-Event-ID` is ignored);
 * - frame: `event: voice\nid: <seq>\ndata: <json>\n\n`; heartbeat `: ping\n\n`
 *   every 15 s;
 * - per-connection bounded delta queue (64). Overflow drops the oldest pending
 *   delta and sets a resync flag: the next frame is a fresh snapshot and queued
 *   deltas it already covers are discarded;
 * - the publisher (Manager event dispatch) only appends / sets a flag and
 *   schedules a flush with `setImmediate` — it never awaits and never writes to
 *   the socket synchronously;
 * - `res.write()` returning false pauses the flush until `drain`; this is the
 *   backpressure signal. Node's own writable buffer is not grown beyond one
 *   frame past the high-water mark because queued events stay in our bounded
 *   queue;
 * - `res` close/error ends the connection: unsubscribe from the source, clear
 *   the heartbeat timer and pending flush, remove the token association.
 *
 * Authentication, source/Origin allowlists, auth-failure throttling, periodic
 * token re-verification and revocation are owned by `RemoteGateway` in
 * server.ts; this module only stores the verified token + hash for that
 * lifecycle wiring and never accepts an audio ticket.
 */
import type { ServerResponse } from 'node:http';
import type { VoiceActivitySource } from '../voice-activity-sse.js';
/** Verified device credential bound to one SSE response (never logged or serialized). */
export interface GatewayVoiceEventAuth {
    /** Device Bearer token, kept only for periodic re-verification. */
    readonly token: string;
    /** sha256(token), used for immediate revocation notices. */
    readonly tokenHash: string;
}
export interface GatewayVoiceEventStreamsOptions {
    /** Heartbeat interval in ms (default {@link VOICE_EVENTS_HEARTBEAT_MS}). */
    heartbeatMs?: number;
    /** Maximum pending deltas per connection (default {@link VOICE_EVENTS_MAX_QUEUE}). */
    maxQueue?: number;
}
/** One open `GET /events` response. */
export declare class GatewayVoiceEventConnection {
    readonly token: string;
    readonly tokenHash: string;
    private readonly source;
    private readonly res;
    private readonly heartbeatMs;
    private readonly maxQueue;
    private readonly onClosed;
    private closedFlag;
    private blocked;
    private queue;
    private needsSnapshot;
    private heartbeatDue;
    private heartbeatTimer;
    private flushHandle;
    private unsubscribe;
    private droppedDeltaCount;
    private readonly handleResClose;
    private readonly handleResError;
    private readonly handleResDrain;
    constructor(source: VoiceActivitySource, res: ServerResponse, auth: GatewayVoiceEventAuth, options: {
        heartbeatMs: number;
        maxQueue: number;
    }, onClosed: (connection: GatewayVoiceEventConnection) => void);
    get closed(): boolean;
    /** Number of deltas currently waiting in the bounded queue (diagnostics / tests). */
    get pendingDeltas(): number;
    /** True when the next frame will be a fresh snapshot resync (diagnostics / tests). */
    get awaitingSnapshot(): boolean;
    /** Deltas evicted by queue overflow (diagnostics / tests). */
    get droppedDeltas(): number;
    private start;
    /**
     * Publisher side (called synchronously from the Manager's listener): bounded
     * append + O(1) flag set + schedule. Never waits for the consumer and never
     * writes to the socket in this call.
     */
    private push;
    private scheduleFlush;
    /**
     * Write queued frames until the queue is empty, a fresh snapshot resync has
     * been sent, the heartbeat is due, or the socket applies backpressure
     * (`res.write` returned false — resume on `drain`).
     */
    private flush;
    /**
     * End this SSE response (client disconnect, token revocation, periodic
     * re-check failure, gateway dispose): unsubscribe, clear timers, drop queued
     * frames and release the token association. Idempotent.
     */
    close(): void;
}
/**
 * Owns every open gateway `/events` connection of one RemoteGateway instance.
 * The gateway calls `closeByTokenHash` from its token-revocation listener,
 * re-verifies `list()` entries on the existing periodic tick, and `closeAll()`
 * from `dispose()`.
 */
export declare class GatewayVoiceEventStreams {
    private readonly heartbeatMs;
    private readonly maxQueue;
    private readonly streams;
    constructor(options?: GatewayVoiceEventStreamsOptions);
    /** Number of currently open connections. */
    get size(): number;
    /** Snapshot of open connections (for periodic token re-verification). */
    list(): GatewayVoiceEventConnection[];
    /**
     * Open one SSE response for an already-authenticated request. The caller has
     * validated the device Bearer token, allowlists and throttling already.
     */
    open(source: VoiceActivitySource, res: ServerResponse, auth: GatewayVoiceEventAuth): GatewayVoiceEventConnection;
    /** Close every connection authenticated with the given token hash (revocation). */
    closeByTokenHash(tokenHash: string): number;
    /** Close every open connection (gateway dispose / plugin unload). Idempotent. */
    closeAll(): void;
}
