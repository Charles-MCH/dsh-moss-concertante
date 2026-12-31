/**
 * Owner-only SSE transport for the read-only voice activity stream (contract v1).
 *
 * - `GET` only; the route is registered by `src/index.ts` through
 *   `ctx.connection.fetch.register`, which the DSH Host Connection enforces as
 *   owner-only (non-owner → 403).
 * - First frame is always a `type:'snapshot'` of the current state; subsequent
 *   frames are deltas. No history is replayed (the snapshot is the resync).
 * - Frame: `event: voice\nid: <seq>\ndata: <json>\n\n`; heartbeat: `: ping\n\n`
 *   every 15 s.
 * - Each connection has its own bounded delta queue (64). On overflow the
 *   oldest delta is dropped and the next send is preceded by a fresh snapshot
 *   (deltas it already covers are discarded). The publisher only appends to
 *   this queue synchronously: it never waits for a slow consumer.
 * - Backpressure comes from the ReadableStream pull model: one frame is
 *   enqueued per pull, so the internal stream queue stays at one chunk.
 * - `request.signal` abort or `ReadableStream.cancel()` unsubscribes, clears
 *   the heartbeat and closes the controller.
 */
import type { VoiceActivityEvent } from './voice-activity.js';
export declare const VOICE_EVENTS_PATH = "/api/moss-concertante/events";
export declare const VOICE_EVENTS_HEARTBEAT_MS = 15000;
export declare const VOICE_EVENTS_MAX_QUEUE = 64;
export declare const VOICE_EVENTS_HEARTBEAT_FRAME = ": ping\n\n";
export declare const VOICE_EVENTS_HEADERS: Readonly<Record<string, string>>;
/** The read-only surface a voice activity source must expose. */
export interface VoiceActivitySource {
    onVoiceActivity(listener: (event: VoiceActivityEvent) => void): () => void;
    getVoiceActivitySnapshot(): VoiceActivityEvent;
}
export interface VoiceActivitySseTimers {
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
}
export interface VoiceActivitySseOptions {
    heartbeatMs?: number;
    maxQueue?: number;
    timers?: VoiceActivitySseTimers;
}
/** One SSE frame: `event: voice`, `id: <seq>`, `data: <json>`, blank line. */
export declare function formatVoiceActivityFrame(event: VoiceActivityEvent): string;
/**
 * Tracks every open SSE connection of one plugin instance so plugin unload
 * (`ctx.effect`) can close them all before the manager is disposed. Also a
 * small factory for tests that want the exact transport without the DSH route.
 */
export declare class VoiceActivityStreamSet {
    private readonly options;
    private readonly streams;
    /** Permanent gate: once `closeAll()` ran (plugin unload) no new connection can be registered. */
    private closed;
    constructor(options?: VoiceActivitySseOptions);
    /** Number of currently open connections (diagnostics / tests). */
    get size(): number;
    /** Open one SSE response for `request`. Never throws for an aborted request. */
    open(source: VoiceActivitySource, request: Request): Response;
    /** Close every open connection (plugin unload). Idempotent. */
    closeAll(): void;
}
