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

export const VOICE_EVENTS_PATH = '/api/moss-concertante/events';
export const VOICE_EVENTS_HEARTBEAT_MS = 15_000;
export const VOICE_EVENTS_MAX_QUEUE = 64;
export const VOICE_EVENTS_HEARTBEAT_FRAME = ': ping\n\n';
export const VOICE_EVENTS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  'connection': 'keep-alive',
});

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

const DEFAULT_SSE_TIMERS: VoiceActivitySseTimers = {
  setInterval(callback: () => void, ms: number): unknown {
    const handle = globalThis.setInterval(callback, ms);
    (handle as unknown as { unref?: () => void }).unref?.();
    return handle;
  },
  clearInterval(handle: unknown): void {
    globalThis.clearInterval(handle as unknown as ReturnType<typeof setInterval>);
  },
};

const ENCODER = new TextEncoder();

function finitePositive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** One SSE frame: `event: voice`, `id: <seq>`, `data: <json>`, blank line. */
export function formatVoiceActivityFrame(event: VoiceActivityEvent): string {
  return `event: voice\nid: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
}

interface ResolvedSseOptions {
  heartbeatMs: number;
  maxQueue: number;
  timers: VoiceActivitySseTimers;
}

class VoiceActivitySseConnection {
  readonly stream: ReadableStream<Uint8Array>;
  closed = false;

  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private unsubscribe: (() => void) | null = null;
  private abortListener: (() => void) | null = null;
  private heartbeatTimer: unknown = null;
  private heartbeatDue = false;
  private queue: VoiceActivityEvent[] = [];
  private needsSnapshot = false;
  private pendingPull: (() => void) | null = null;

  private readonly signal: AbortSignal | undefined;
  private readonly source: VoiceActivitySource;
  private readonly options: ResolvedSseOptions;
  private readonly onClosed: () => void;

  constructor(
    source: VoiceActivitySource,
    request: Request,
    options: ResolvedSseOptions,
    onClosed: () => void,
  ) {
    this.source = source;
    this.options = options;
    this.onClosed = onClosed;
    this.signal = request.signal;
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.start(controller);
      },
      pull: () => new Promise<void>((resolve) => {
        this.pendingPull = resolve;
        this.pump();
      }),
      cancel: () => {
        this.close();
      },
    });
  }

  /** Called synchronously by the ReadableStream constructor. */
  private start(controller: ReadableStreamDefaultController<Uint8Array>): void {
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
      } catch {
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
    } catch {
      this.unsubscribe = null;
    }
    let snapshot: VoiceActivityEvent | null = null;
    try {
      snapshot = this.source.getVoiceActivitySnapshot();
    } catch {
      snapshot = null;
    }
    if (snapshot !== null) {
      try {
        controller.enqueue(ENCODER.encode(formatVoiceActivityFrame(snapshot)));
      } catch {
        this.close();
        return;
      }
    }
    try {
      this.heartbeatTimer = this.options.timers.setInterval(() => {
        if (this.closed) return;
        this.heartbeatDue = true;
        this.pump();
      }, this.options.heartbeatMs);
    } catch {
      this.heartbeatTimer = null;
    }
  }

  /** Publisher side: bounded append + O(1) flag set, never waits for the consumer. */
  private push(event: VoiceActivityEvent): void {
    if (this.closed) return;
    this.queue.push(event);
    if (this.queue.length > this.options.maxQueue) {
      this.queue.shift(); // drop the oldest pending delta
      this.needsSnapshot = true;
    }
    this.pump();
  }

  /** Emit at most one frame to the single pending pull (if any). */
  private pump(): void {
    if (this.closed) return;
    const controller = this.controller;
    const resolve = this.pendingPull;
    if (controller === null || resolve === null) return;
    let frame: string | null = null;
    if (this.needsSnapshot) {
      this.needsSnapshot = false;
      let snapshot: VoiceActivityEvent | null = null;
      try {
        snapshot = this.source.getVoiceActivitySnapshot();
      } catch {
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
      if (next !== undefined) frame = formatVoiceActivityFrame(next);
    }
    if (frame === null && this.heartbeatDue) {
      this.heartbeatDue = false;
      frame = VOICE_EVENTS_HEARTBEAT_FRAME;
    }
    if (frame === null) return;
    this.pendingPull = null;
    try {
      controller.enqueue(ENCODER.encode(frame));
      resolve();
    } catch {
      this.close();
    }
  }

  /** Abort / cancel / closeAll: unsubscribe, clear heartbeat, close controller (idempotent). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.abortListener !== null && this.signal !== undefined) {
      try {
        this.signal.removeEventListener('abort', this.abortListener);
      } catch {
        /* ignore */
      }
    }
    this.abortListener = null;
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        /* ignore */
      }
    }
    const timer = this.heartbeatTimer;
    this.heartbeatTimer = null;
    if (timer !== null) {
      try {
        this.options.timers.clearInterval(timer);
      } catch {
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
      } catch {
        /* already closed/cancelled */
      }
    }
    if (resolve !== null) {
      try {
        resolve();
      } catch {
        /* ignore */
      }
    }
    try {
      this.onClosed();
    } catch {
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
  private readonly options: ResolvedSseOptions;
  private readonly streams = new Set<VoiceActivitySseConnection>();
  /** Permanent gate: once `closeAll()` ran (plugin unload) no new connection can be registered. */
  private closed = false;

  constructor(options: VoiceActivitySseOptions = {}) {
    this.options = {
      heartbeatMs: finitePositive(options.heartbeatMs, VOICE_EVENTS_HEARTBEAT_MS),
      maxQueue: Math.max(1, Math.floor(finitePositive(options.maxQueue, VOICE_EVENTS_MAX_QUEUE))),
      timers: options.timers ?? DEFAULT_SSE_TIMERS,
    };
  }

  /** Number of currently open connections (diagnostics / tests). */
  get size(): number {
    return this.streams.size;
  }

  /** Open one SSE response for `request`. Never throws for an aborted request. */
  open(source: VoiceActivitySource, request: Request): Response {
    if (this.closed) {
      // The stream set was closed for good (plugin unload): do not subscribe,
      // do not schedule a heartbeat, do not register — hand back a closed stream.
      const empty = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
      return new Response(empty, { status: 200, headers: { ...VOICE_EVENTS_HEADERS } });
    }
    let connection: VoiceActivitySseConnection | undefined;
    const onClosed = (): void => {
      if (connection !== undefined) this.streams.delete(connection);
    };
    connection = new VoiceActivitySseConnection(source, request, this.options, onClosed);
    if (!connection.closed) this.streams.add(connection);
    return new Response(connection.stream, { status: 200, headers: { ...VOICE_EVENTS_HEADERS } });
  }

  /** Close every open connection (plugin unload). Idempotent. */
  closeAll(): void {
    this.closed = true;
    for (const connection of [...this.streams]) {
      try {
        connection.close();
      } catch {
        /* ignore */
      }
    }
    this.streams.clear();
  }
}
