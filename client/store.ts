/**
 * Shared client state: one poll loop over the Host `state` endpoint, one
 * snapshot for every mounted surface.
 *
 * DSH has no third-party event-forwarding allowlist, so the overlay and the
 * settings page observe this store instead of subscribing to Host events. A
 * poll never overlaps another, a mutation always re-reads the snapshot, and
 * an unchanged snapshot keeps its identity so React does not re-render on
 * every tick.
 */
import { normalizeState } from './pure';
import type { VoiceApi } from './api';
import type { ApiResult, VoiceState } from './types';

export interface StoreSnapshot {
  /** `loading` until the first successful read. */
  phase: 'loading' | 'ready';
  state: VoiceState | null;
  /** Last transport-level failure; the previous good state is kept. */
  transportError: string | null;
  /** When the snapshot last changed (not when it was last polled). */
  changedAt: number;
  /** Key of the mutation in flight, or null. */
  busy: string | null;
}

export interface VoiceStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): StoreSnapshot;
  /** Re-read `state`; polls coalesce, a forced read waits for the running one. */
  refresh(force?: boolean): Promise<void>;
  /** Run one mutation, then re-read `state`; `key` is exposed as `busy`. */
  run<T>(key: string, operation: () => Promise<ApiResult<T>>): Promise<ApiResult<T>>;
  dispose(): void;
}

export interface VoiceStoreOptions {
  /** Poll interval in milliseconds (2000 by default). */
  pollMs?: number;
}

export function createVoiceStore(api: VoiceApi, options: VoiceStoreOptions = {}): VoiceStore {
  const pollMs = typeof options.pollMs === 'number' && options.pollMs > 0 ? options.pollMs : 2000;
  const listeners = new Set<() => void>();
  let snapshot: StoreSnapshot = { phase: 'loading', state: null, transportError: null, changedAt: 0, busy: null };
  let fingerprint = '';
  let inFlight: Promise<void> | null = null;
  /** A forced re-read was requested while the current chain was running. */
  let forcedQueued = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  /** One AbortController per in-flight `state` RPC so dispose() can cancel it (P3-5). */
  const inflightControllers = new Set<AbortController>();

  const publish = (next: StoreSnapshot): void => {
    if (next === snapshot) return;
    snapshot = next;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        /* one failing subscriber must not strand the others */
      }
    }
  };

  const read = async (): Promise<void> => {
    if (disposed) return;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller !== null) inflightControllers.add(controller);
    let result: Awaited<ReturnType<VoiceApi['state']>>;
    try {
      result = await api.state(controller?.signal);
    } catch (error) {
      result = { ok: false, code: 'transport', message: error instanceof Error ? error.message : String(error) };
    } finally {
      if (controller !== null) inflightControllers.delete(controller);
    }
    if (disposed) return;
    if (!result.ok) {
      publish({ ...snapshot, transportError: result.message });
      return;
    }
    const state = normalizeState(result.value);
    if (state === null) {
      publish({ ...snapshot, transportError: 'state response is not an object' });
      return;
    }
    const nextFingerprint = JSON.stringify(state);
    if (nextFingerprint === fingerprint && snapshot.state !== null) {
      if (snapshot.transportError !== null) publish({ ...snapshot, transportError: null });
      return;
    }
    fingerprint = nextFingerprint;
    publish({ ...snapshot, phase: 'ready', state, transportError: null, changedAt: Date.now() });
  };

  /**
   * One serialized chain for every `state` read. A poll or forced refresh that
   * arrives while a read is running never starts a second, overlapping read:
   * polls coalesce onto the chain, and forced callers share one queued re-read
   * that starts after the currently running one. The chain stays in `inFlight`
   * until the queued read (if any) finishes, so out-of-order responses can
   * never publish an older snapshot over a newer one and `inFlight` cannot be
   * cleared by a read that is no longer the tail.
   */
  const drainReads = async (): Promise<void> => {
    try {
      do {
        forcedQueued = false;
        await read();
      } while (forcedQueued && !disposed);
    } finally {
      inFlight = null;
    }
  };

  const refresh = (force = false): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (inFlight === null) {
      inFlight = drainReads();
      return inFlight;
    }
    if (!force) return inFlight;
    forcedQueued = true;
    return inFlight;
  };

  const onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') void refresh(true);
  };

  const startPolling = (): void => {
    if (timer !== null || disposed) return;
    timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void refresh();
    }, pollMs);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    void refresh();
  };

  const stopPolling = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      startPolling();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stopPolling();
      };
    },
    getSnapshot: () => snapshot,
    refresh,
    async run(key, operation) {
      publish({ ...snapshot, busy: key });
      try {
        const result = await operation();
        await refresh(true);
        return result;
      } finally {
        if (!disposed) publish({ ...snapshot, busy: null });
      }
    },
    dispose() {
      disposed = true;
      for (const controller of [...inflightControllers]) {
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
      }
      inflightControllers.clear();
      stopPolling();
      listeners.clear();
    },
  };
}
