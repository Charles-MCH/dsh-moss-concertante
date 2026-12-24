/**
 * Timeline auto-receipts.
 *
 * Only active while a voice task is running on a target session AND
 * `settings.timelineReceipts === true` AND the target session actually exposes
 * the core `timeline` projection (`getProjections(session,['timeline'])`
 * returns a value and its meta carries no error). There is no Timeline
 * dependency / no `plugin:timeline/*` writing: when the projection is absent,
 * failed, or Timeline was disabled, receipts are skipped completely.
 *
 * Change source (DSH 0.3.0-rc.4):
 *  - live Session: `ctx.sessionProjections.onChanged(listener)` (global feed;
 *    `listener(session, key, value, seq)`) filtered to the active target
 *    session + key `timeline`;
 *  - cold / no live Agent: `sessionController.observeProjections({sessionId})`
 *    is started (and buffered) BEFORE `sessionController.projections` reads
 *    the baseline, because a cold observation does not read a baseline itself.
 *    A `sequenced` baseline carries `asOfSeq`; only ordered frames with
 *    `seq > asOfSeq` are applied. A `migration-required` baseline carries
 *    sequence-free cached `values`; the timeline map is rebuilt from
 *    `values.timeline` and ordered live frames are applied on top.
 *
 * Task completion: DSH's real view schema stores `done` as a
 * `[completed, total]` tuple (`records.ts`: nonnegative, positive). Both the
 * completed count and total are kept and progress changes are diffed; a task
 * is done when `status === 'done'` or `completed >= total`. Legacy boolean
 * `done: true` is only honoured when no valid tuple is present.
 *
 * Only task id / status / done / progress changes produce a receipt (never
 * bare activity or note changes). The complete receipt text is scrubbed by the
 * injected Host scrubber BEFORE any clamping/whitespace collapse; a scrub
 * failure fails closed (no receipt is emitted). Receipts pass through
 * `RateLimiter(minIntervalMs=5000, burst=2)` and are reported as progress on
 * the active run. Whether a receipt is spoken is conditional (L-1): it is
 * silent thinking when the agent already spoke recently, and may be delivered
 * as spoken commentary by the Host's fallback when no recent spoken progress
 * exists (see `reportProgress` and the Host's Timeline delivery policy).
 * Pending changes stay dirty until a report is
 * actually accepted (aggregated from the last delivered state to the latest
 * observed state); a failed report refunds its rate token. A low-frequency
 * self-check (60s) re-reads the projection so a disabled/removed Timeline
 * stops receipts even when no further change frame is broadcast, and retries
 * pending dirty receipts.
 */

import { RateLimiter, clampAppendContent, shortId } from './util.js';

/** Minimal structural projection registry surface (DSH 0.3.0-rc.4). */
export interface ProjectionRegistryLike {
  getProjections?(subject: unknown, keys?: readonly string[]): unknown;
  onChanged?(listener: (session: any, key: string, value: unknown, seq: number) => void): (() => void) | void;
}

export interface ControllerProjectionSource {
  projections?(request: { sessionId: string }, signal: AbortSignal): Promise<any>;
  observeProjections?(request: { sessionId: string }, signal: AbortSignal): AsyncIterable<any>;
}

export interface TimelineTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface TimelineLogger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface TimelineReceiptsOptions {
  /** settings.timelineReceipts at call time. */
  enabled: () => boolean;
  /**
   * Manager callback: report one Timeline receipt on the active run and return
   * true when accepted. Delivery is conditional (L-1), not always silent: the
   * Host routes it to silent thinking when the agent spoke recently, or to the
   * spoken-commentary fallback when no recent spoken progress exists.
   */
  reportProgress: (text: string) => boolean;
  /** Live Session object for a target session id (`ctx.agents.get(sessionId)?.session`), if any. */
  getLiveSession: (sessionId: string) => unknown;
  /** ctx.sessionProjections (optional). */
  projections?: ProjectionRegistryLike | undefined;
  /** ctx.sessionController (optional; cold `projections`/`observeProjections`). */
  controller?: ControllerProjectionSource | undefined;
  /**
   * Host secret scrubber applied to the complete receipt text BEFORE any
   * truncation/whitespace collapse. A thrown error or non-string result fails
   * closed (the receipt is suppressed and stays dirty for a later retry).
   */
  scrub?: ((text: string) => string) | undefined;
  logger?: TimelineLogger;
  /** Rate limiter refill interval; default 5000ms. */
  minIntervalMs?: number;
  /** Rate limiter burst; default 2. */
  burst?: number;
  /** Low-frequency availability self-check; default 60000ms; 0 disables it. */
  selfCheckMs?: number;
  now?: () => number;
  timers?: TimelineTimers;
}

export interface TaskEntry {
  title: string;
  status: string;
  done: boolean;
  /** Completed units from the real `[completed, total]` done tuple, or null when absent/invalid. */
  completed: number | null;
  /** Total units from the real `[completed, total]` done tuple, or null when absent/invalid. */
  total: number | null;
}

interface ActiveTask {
  taskId: string;
  sessionId: string;
  /** Monotonic task generation; bound to every async self-check/cold attach. */
  gen: number;
}

interface ColdObservation {
  iterator: AsyncIterator<any>;
  buffer: any[];
  done: boolean;
  error: unknown;
  notify: (() => void) | null;
}

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['running', 'waiting_user', 'waiting_credential']);
const RECEIPT_MAX_CHARS = 600;

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when a Timeline wire view is usable (exists and carries no error). */
export function isUsableTimelineValue(value: unknown): value is Record<string, any> {
  if (!isRecord(value)) return false;
  const error = (value as { error?: unknown }).error;
  if (error !== undefined && error !== null && error !== false && error !== '') return false;
  return Array.isArray(value.trees);
}

/** Snapshot usability from `getProjections(session, ['timeline'])`: value exists and meta has no error. */
export function snapshotTimelineValue(snapshot: unknown): { usable: boolean; value?: Record<string, any> } {
  if (!isRecord(snapshot)) return { usable: false };
  if (snapshot.error !== undefined && snapshot.error !== null) return { usable: false };
  const values = snapshot.values;
  if (!isRecord(values)) return { usable: false };
  const value = values.timeline;
  if (value === undefined || value === null) return { usable: false };
  const meta = snapshot.meta;
  if (isRecord(meta)) {
    const tm = meta.timeline;
    if (isRecord(tm) && tm.error === true) return { usable: false };
  }
  if (!isUsableTimelineValue(value)) return { usable: false };
  return { usable: true, value };
}

/**
 * Parse a Timeline task's `done` field.
 * Real DSH shape: `[completed, total]` (nonnegative number, positive number).
 * Completion is `status === 'done' || completed >= total`.
 */
function parseTaskDone(
  rawDone: unknown,
  status: string,
): { done: boolean; completed: number | null; total: number | null } {
  let completed: number | null = null;
  let total: number | null = null;
  let tupleDone = false;
  if (Array.isArray(rawDone) && rawDone.length === 2) {
    const a: unknown = rawDone[0];
    const b: unknown = rawDone[1];
    if (
      typeof a === 'number' && Number.isFinite(a) && a >= 0 &&
      typeof b === 'number' && Number.isFinite(b) && b > 0
    ) {
      completed = a;
      total = b;
      tupleDone = a >= b;
    }
  }
  // Legacy boolean is ignored whenever a valid tuple is present.
  const legacyDone = completed === null && rawDone === true;
  return { done: status === 'done' || tupleDone || legacyDone, completed, total };
}

/** Flatten the Timeline wire task list into key -> {title,status,done,completed,total}. */
export function buildTimelineTaskMap(value: unknown): Map<string, TaskEntry> {
  const map = new Map<string, TaskEntry>();
  if (!isUsableTimelineValue(value)) return map;
  const trees = Array.isArray(value.trees) ? value.trees : [];
  for (let ti = 0; ti < trees.length; ti += 1) {
    const tree = trees[ti];
    if (!isRecord(tree)) continue;
    const treeKey = typeof tree.id === 'string' && tree.id.length > 0 ? tree.id : `#${ti}`;
    const tasks = Array.isArray(tree.tasks) ? tree.tasks : [];
    for (const raw of tasks) {
      if (!isRecord(raw)) continue;
      const rawId = raw.id ?? raw.taskId ?? raw.key;
      if (rawId === undefined || rawId === null) continue;
      const id = String(rawId);
      if (id.length === 0) continue;
      const key = `${treeKey}\u0000${id}`;
      if (map.has(key)) continue;
      const rawTitle = typeof raw.title === 'string' && raw.title.trim().length > 0
        ? raw.title.trim()
        : (typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : '');
      const title = rawTitle || shortId(id) || '未命名任务';
      const rawStatus = typeof raw.status === 'string' && raw.status.trim().length > 0 ? raw.status.trim() : '';
      const parsed = parseTaskDone(raw.done, rawStatus);
      const status = rawStatus || (parsed.done ? 'done' : 'pending');
      map.set(key, {
        title,
        status,
        done: parsed.done,
        completed: parsed.completed,
        total: parsed.total,
      });
    }
  }
  return map;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function hasProgress(entry: TaskEntry): entry is TaskEntry & { completed: number; total: number } {
  return entry.completed !== null && entry.total !== null;
}

/**
 * Compute receipt lines from two task maps. Only id / status / done / tuple
 * progress matter; note, timeShare, remaining and other activity fields are
 * ignored.
 */
export function diffTimelineTasks(previous: Map<string, TaskEntry> | null, current: Map<string, TaskEntry>): string[] {
  if (previous === null) return [];
  const lines: string[] = [];
  for (const [key, task] of current) {
    const before = previous.get(key);
    if (!before) {
      const suffix = task.done || task.status === 'done' ? '（已完成）' : `（${task.status}）`;
      lines.push(`新增任务「${task.title}」${suffix}`);
      continue;
    }
    if (before.status !== task.status) {
      lines.push(`任务「${task.title}」状态：${before.status}→${task.status}`);
      continue;
    }
    if (before.done !== task.done) {
      lines.push(task.done ? `任务「${task.title}」已完成` : `任务「${task.title}」恢复未完成`);
      continue;
    }
    if (hasProgress(before) && hasProgress(task) &&
      (before.completed !== task.completed || before.total !== task.total)) {
      lines.push(`任务「${task.title}」进度：${before.completed}/${before.total}→${task.completed}/${task.total}`);
      continue;
    }
    if (before.title !== task.title) {
      lines.push(`任务「${task.title}」已更新`);
    }
  }
  for (const [key, before] of previous) {
    if (!current.has(key)) lines.push(`任务「${before.title}」已从进度清单移除`);
  }
  return lines;
}

/**
 * Extract the timeline timeline value from a cold controller baseline.
 * `sequenced` => exact values at `asOfSeq`; `migration-required` => sequence-free
 * cached values that must be rebuilt and then followed by live frames.
 */
function parseProjectionBaseline(
  baseline: unknown,
): { value: unknown; lastSeq: number } | null {
  if (!isRecord(baseline)) return null;
  const values = baseline.values;
  if (!isRecord(values)) return null;
  if (baseline.kind === 'sequenced') {
    const asOfSeq = baseline.asOfSeq;
    if (typeof asOfSeq !== 'number' || !Number.isFinite(asOfSeq)) return null;
    if (!isUsableTimelineValue(values.timeline)) return null;
    return { value: values.timeline, lastSeq: asOfSeq };
  }
  if (baseline.kind === 'migration-required') {
    if (!isUsableTimelineValue(values.timeline)) return null;
    // Sequence-free rebuild: ordered live frames may start anywhere.
    return { value: values.timeline, lastSeq: Number.NEGATIVE_INFINITY };
  }
  return null;
}

export class TimelineReceipts {
  private readonly enabled: () => boolean;
  private readonly reportProgress: (text: string) => boolean;
  private readonly getLiveSession: (sessionId: string) => unknown;
  private readonly projections: ProjectionRegistryLike | undefined;
  private readonly controller: ControllerProjectionSource | undefined;
  private readonly scrub: ((text: string) => string) | null;
  private readonly logger: TimelineLogger | undefined;
  private readonly limiter: RateLimiter;
  private readonly selfCheckMs: number;
  private readonly timers: TimelineTimers;
  private readonly now: () => number;

  private active: ActiveTask | null = null;
  private disposed = false;
  private generation = 0;

  /** Latest observed task map for the active task (null before a baseline is read). */
  private diff: Map<string, TaskEntry> | null = null;
  /** Task map of the last receipt that was actually accepted (or the baseline). */
  private ackDiff: Map<string, TaskEntry> | null = null;
  /** True while observed state differs from `ackDiff` and has not been delivered yet. */
  private dirty = false;
  /** Whether a baseline has been established for the active task. */
  private watching = false;
  private liveSubscribed = false;
  private unsubscribeLive: (() => void) | null = null;
  private coldAbort: AbortController | null = null;
  private coldAttached = false;
  /** Last applied/ignored cold sequence watermark (baseline asOfSeq or live frame seq). */
  private coldLastSeq: number | null = null;
  /** Cancellable signal for an in-flight cold self-check baseline refresh. */
  private selfCheckAbort: AbortController | null = null;

  private selfCheckHandle: unknown;
  private selfCheckRunning = false;
  private receiptsEmitted = 0;
  private receiptsSuppressed = 0;

  constructor(options: TimelineReceiptsOptions) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('TimelineReceipts requires an options object');
    }
    this.enabled = options.enabled;
    this.reportProgress = options.reportProgress;
    this.getLiveSession = options.getLiveSession;
    this.projections = options.projections;
    this.controller = options.controller;
    this.scrub = typeof options.scrub === 'function' ? options.scrub : null;
    this.logger = options.logger;
    const minIntervalMs = options.minIntervalMs ?? 5000;
    const burst = options.burst ?? 2;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.limiter = new RateLimiter({ minIntervalMs, burst, now: this.now });
    const selfCheckMs = options.selfCheckMs ?? 60_000;
    this.selfCheckMs = typeof selfCheckMs === 'number' && Number.isFinite(selfCheckMs) && selfCheckMs > 0 ? selfCheckMs : 0;
    this.timers = options.timers ?? {
      setInterval: (fn, ms) => {
        const handle = setInterval(fn, ms);
        (handle as unknown as { unref?: () => void }).unref?.();
        return handle;
      },
      clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Manager feed                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * Called for every `task-updated` emitted by the delegation layer. Starts
   * watching the target session when the task becomes active; stops on a
   * terminal status or when receipts are disabled.
   */
  onTaskUpdated(task: { taskId?: unknown; targetSessionId?: unknown; status?: unknown } | null | undefined): void {
    if (this.disposed || !isRecord(task)) return;
    const taskId = typeof task.taskId === 'string' ? task.taskId : '';
    const sessionId = typeof task.targetSessionId === 'string' ? task.targetSessionId : '';
    const status = typeof task.status === 'string' ? task.status : '';
    if (taskId.length === 0 || sessionId.length === 0) return;

    if (!ACTIVE_STATUSES.has(status)) {
      if (this.active?.taskId === taskId) this.stopWatching();
      return;
    }
    if (!this.safeEnabled()) {
      if (this.active !== null) this.stopWatching();
      return;
    }
    if (this.active !== null && (this.active.taskId !== taskId || this.active.sessionId !== sessionId)) {
      this.stopWatching();
    }
    if (this.active === null) {
      this.generation += 1;
      this.active = { taskId, sessionId, gen: this.generation };
    }
    // Already attached (or a cold attach is in flight) for this exact task.
    if (this.watching || this.coldAbort !== null || this.coldAttached) {
      this.ensureSelfCheck();
      return;
    }
    // Try the live Session synchronously first; otherwise go through the controller.
    const attached = this.tryAttachLive(sessionId);
    if (!attached) void this.attachCold(sessionId, taskId);
    this.ensureSelfCheck();
  }

  /* ---------------------------------------------------------------------- */
  /* Live projection source                                                 */
  /* ---------------------------------------------------------------------- */

  private tryAttachLive(sessionId: string): boolean {
    const sp = this.projections;
    if (!sp || typeof sp.getProjections !== 'function') return false;
    let session: unknown;
    try {
      session = this.getLiveSession(sessionId);
    } catch {
      session = undefined;
    }
    if (!session) return false;
    let snapshot: unknown;
    try {
      snapshot = sp.getProjections(session, ['timeline']);
    } catch (error) {
      this.logger?.debug?.('dsh-moss-concertante: timeline projection read failed', error);
      return false;
    }
    const { usable, value } = snapshotTimelineValue(snapshot);
    if (!usable || value === undefined) return false;
    if (!this.liveSubscribed && typeof sp.onChanged === 'function') {
      try {
        const dispose = sp.onChanged((changedSession: any, key: string, changedValue: unknown) => {
          this.onLiveChanged(changedSession, key, changedValue);
        });
        if (typeof dispose === 'function') this.unsubscribeLive = dispose;
        this.liveSubscribed = true;
      } catch (error) {
        this.logger?.debug?.('dsh-moss-concertante: timeline onChanged subscription failed', error);
      }
    }
    this.baseline(value);
    return true;
  }

  private onLiveChanged(session: any, key: string, value: unknown): void {
    if (this.disposed || !this.active || key !== 'timeline') return;
    const id = isRecord(session) ? (session.id ?? session.sessionId) : undefined;
    if (id !== this.active.sessionId) return;
    if (!this.safeEnabled()) {
      this.stopWatching();
      return;
    }
    this.handleValue(value);
  }

  /* ---------------------------------------------------------------------- */
  /* Cold projection source (controller)                                    */
  /* ---------------------------------------------------------------------- */

  private async attachCold(sessionId: string, taskId: string): Promise<void> {
    const controller = this.controller;
    if (!controller || typeof controller.projections !== 'function' || typeof controller.observeProjections !== 'function') return;
    if (this.coldAttached || this.coldAbort) return;
    const active = this.active;
    if (!active || active.taskId !== taskId || active.sessionId !== sessionId) return;
    const abort = new AbortController();
    this.coldAbort = abort;
    const isCurrent = (): boolean =>
      !this.disposed && !abort.signal.aborted && this.active === active && this.coldAbort === abort;

    let iterator: AsyncIterator<any>;
    try {
      const iterable = controller.observeProjections({ sessionId }, abort.signal);
      if (!iterable || typeof (iterable as any)[Symbol.asyncIterator] !== 'function') {
        if (this.coldAbort === abort) this.coldAbort = null;
        return;
      }
      iterator = (iterable as AsyncIterable<any>)[Symbol.asyncIterator]();
    } catch (error) {
      this.logger?.debug?.('dsh-moss-concertante: timeline observation start failed', error);
      if (this.coldAbort === abort) this.coldAbort = null;
      return;
    }

    const obs: ColdObservation = { iterator, buffer: [], done: false, error: undefined, notify: null };
    const wake = (): void => {
      const notify = obs.notify;
      obs.notify = null;
      notify?.();
    };
    try {
      abort.signal.addEventListener('abort', wake, { once: true });
    } catch {
      /* ignore */
    }

    // Start observing (and buffering frames) BEFORE reading the baseline so no
    // change between baseline read and subscription can be missed.
    const pump = (async (): Promise<void> => {
      try {
        for (;;) {
          if (abort.signal.aborted) break;
          const step = await obs.iterator.next();
          if (step.done) break;
          if (abort.signal.aborted) break;
          obs.buffer.push(step.value);
          wake();
        }
      } catch (error) {
        obs.error = error;
      } finally {
        obs.done = true;
        wake();
      }
    })();
    // The pump owns rejection handling; this reference only keeps it alive.
    void pump;

    let baseline: unknown;
    try {
      baseline = await controller.projections({ sessionId }, abort.signal);
    } catch (error) {
      if (!abort.signal.aborted) this.logger?.debug?.('dsh-moss-concertante: timeline baseline read failed', error);
      this.abortColdObservation(obs, abort, wake);
      if (this.coldAbort === abort) this.coldAbort = null;
      return;
    }
    if (!isCurrent()) {
      this.abortColdObservation(obs, abort, wake);
      if (this.coldAbort === abort) this.coldAbort = null;
      return;
    }
    const parsed = parseProjectionBaseline(baseline);
    if (parsed === null) {
      this.abortColdObservation(obs, abort, wake);
      if (this.coldAbort === abort) this.coldAbort = null;
      return;
    }
    this.coldAttached = true;
    this.coldLastSeq = parsed.lastSeq;
    this.baseline(parsed.value);
    void this.coldLoop(controller, sessionId, abort, active, obs, wake);
  }

  /** Best-effort stop of a cold observation whose baseline was not usable. */
  private abortColdObservation(obs: ColdObservation, abort: AbortController, wake: () => void): void {
    try {
      abort.abort();
    } catch {
      /* ignore */
    }
    wake();
    try {
      abort.signal.removeEventListener('abort', wake);
    } catch {
      /* ignore */
    }
    if (!obs.done) {
      try {
        const returned = obs.iterator.return?.();
        if (returned && typeof (returned as Promise<unknown>).catch === 'function') {
          (returned as Promise<unknown>).catch(() => undefined);
        }
      } catch {
        /* ignore */
      }
    }
  }

  private async coldLoop(
    _controller: ControllerProjectionSource,
    _sessionId: string,
    abort: AbortController,
    active: ActiveTask,
    obs: ColdObservation,
    wake: () => void,
  ): Promise<void> {
    try {
      for (;;) {
        if (this.disposed || abort.signal.aborted || this.active !== active || this.coldAbort !== abort) return;
        if (obs.buffer.length === 0) {
          if (obs.done) break;
          await new Promise<void>((resolve) => {
            obs.notify = resolve;
          });
          continue;
        }
        const frame = obs.buffer.shift();
        if (!isRecord(frame) || frame.type !== 'projection') continue;
        // Only ordered, strictly increasing projection frames with a numeric
        // seq newer than the baseline watermark are consumed.
        const seq = frame.seq;
        if (typeof seq !== 'number' || !Number.isFinite(seq)) continue;
        if (this.coldLastSeq === null || seq <= this.coldLastSeq) continue;
        this.coldLastSeq = seq;
        if (!Array.isArray(frame.changes)) continue;
        for (const change of frame.changes) {
          if (!isRecord(change) || change.key !== 'timeline') continue;
          if (this.disposed || abort.signal.aborted || this.active !== active) break;
          if (!this.safeEnabled()) {
            this.stopWatching();
            break;
          }
          this.handleValue(change.val);
        }
        if (this.disposed || abort.signal.aborted || this.active !== active) break;
      }
    } catch (error) {
      if (!abort.signal.aborted) this.logger?.debug?.('dsh-moss-concertante: timeline projection observation ended', error);
    } finally {
      if (obs.error !== undefined && !abort.signal.aborted) {
        this.logger?.debug?.('dsh-moss-concertante: timeline projection observation ended', obs.error);
      }
      try {
        abort.signal.removeEventListener('abort', wake);
      } catch {
        /* ignore */
      }
      wake();
      if (!obs.done) {
        try {
          const returned = obs.iterator.return?.();
          if (returned && typeof (returned as Promise<unknown>).catch === 'function') {
            (returned as Promise<unknown>).catch(() => undefined);
          }
        } catch {
          /* ignore */
        }
      }
      if (this.coldAbort === abort) {
        // Reclaim all cold attachment state so a later self-check can reattach.
        this.coldAbort = null;
        this.coldAttached = false;
        this.coldLastSeq = null;
        if (this.active === active) {
          this.watching = false;
          this.diff = null;
          this.ackDiff = null;
          this.dirty = false;
        }
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Diff -> rate limit -> progress                                         */
  /* ---------------------------------------------------------------------- */

  private baseline(value: unknown): void {
    const map = buildTimelineTaskMap(value);
    this.diff = map;
    this.ackDiff = map;
    this.dirty = false;
    this.watching = true;
  }

  private handleValue(value: unknown): void {
    if (this.disposed || !this.watching) return;
    if (!isUsableTimelineValue(value)) return;
    const current = buildTimelineTaskMap(value);
    this.diff = current;
    const ack = this.ackDiff;
    if (ack === null) {
      this.ackDiff = current;
      this.dirty = false;
      return;
    }
    const changes = diffTimelineTasks(ack, current);
    if (changes.length === 0) {
      // Nothing outstanding relative to what was last delivered (this also
      // covers activity-only/no-op frames that arrive while dirty is false).
      this.ackDiff = current;
      this.dirty = false;
      return;
    }
    this.dirty = true;
    this.flushPending();
  }

  /**
   * Try to deliver the aggregated change from the last accepted map (`ackDiff`)
   * to the latest observed map. The token is only consumed on success; a
   * rate-limited / failed / scrub-failed attempt keeps `dirty` so the final
   * state is retried on the next frame or self-check tick instead of being lost.
   */
  private flushPending(): void {
    if (this.disposed || !this.watching) return;
    const ack = this.ackDiff;
    const current = this.diff;
    if (ack === null || current === null) return;
    const changes = diffTimelineTasks(ack, current);
    if (changes.length === 0) {
      this.ackDiff = current;
      this.dirty = false;
      return;
    }
    this.dirty = true;
    const shown = changes.slice(0, 4);
    let raw = `[Timeline] ${shown.join('；')}`;
    if (changes.length > shown.length) raw += `；等共 ${changes.length} 项变化`;
    // M1: scrub the COMPLETE receipt text before any trimming/clamping.
    let scrubbed = raw;
    if (this.scrub !== null) {
      let cleaned: unknown;
      try {
        cleaned = this.scrub(raw);
      } catch (error) {
        this.logger?.debug?.('dsh-moss-concertante: timeline receipt scrub failed; suppressing receipt', error);
        this.receiptsSuppressed += 1;
        return;
      }
      if (typeof cleaned !== 'string') {
        this.receiptsSuppressed += 1;
        return;
      }
      scrubbed = cleaned;
    }
    const text = clampAppendContent(oneLine(scrubbed), RECEIPT_MAX_CHARS);
    if (text.length === 0) {
      this.receiptsSuppressed += 1;
      return;
    }
    if (!this.limiter.tryAcquire()) {
      this.receiptsSuppressed += 1;
      return;
    }
    let accepted = false;
    try {
      accepted = this.reportProgress(text) === true;
    } catch (error) {
      this.logger?.debug?.('dsh-moss-concertante: timeline receipt report failed', error);
      accepted = false;
    }
    if (accepted) {
      this.receiptsEmitted += 1;
      this.ackDiff = current;
      this.dirty = false;
    } else {
      // Refund the token: a failed report must not spend rate budget.
      this.limiter.refund();
      this.receiptsSuppressed += 1;
    }
  }

  /**
   * Apply a self-check refresh: silently rebaseline when nothing is pending;
   * when a dirty receipt is outstanding, keep the last delivered map and retry
   * delivering the aggregated final state against the refreshed observation.
   */
  private applyRefresh(current: Map<string, TaskEntry>): void {
    this.diff = current;
    if (!this.dirty) {
      this.ackDiff = current;
      return;
    }
    const ack = this.ackDiff;
    if (ack === null) {
      this.ackDiff = current;
      this.dirty = false;
      return;
    }
    if (diffTimelineTasks(ack, current).length === 0) {
      this.ackDiff = current;
      this.dirty = false;
      return;
    }
    this.flushPending();
  }

  /* ---------------------------------------------------------------------- */
  /* Self-check + lifecycle                                                 */
  /* ---------------------------------------------------------------------- */

  private safeEnabled(): boolean {
    try {
      return this.enabled() === true;
    } catch {
      return false;
    }
  }

  private ensureSelfCheck(): void {
    if (this.selfCheckMs <= 0 || this.selfCheckHandle !== undefined || this.disposed) return;
    this.selfCheckHandle = this.timers.setInterval(() => {
      void this.selfCheck();
    }, this.selfCheckMs);
  }

  private clearSelfCheck(): void {
    if (this.selfCheckHandle === undefined) return;
    try {
      this.timers.clearInterval(this.selfCheckHandle);
    } catch {
      /* ignore */
    }
    this.selfCheckHandle = undefined;
  }

  /** Low-frequency re-check: receipts stop when settings disable them or the projection disappears. */
  private async selfCheck(): Promise<void> {
    if (this.disposed || this.selfCheckRunning) return;
    const active = this.active;
    if (!active) {
      this.clearSelfCheck();
      return;
    }
    this.selfCheckRunning = true;
    let refreshAbort: AbortController | null = null;
    try {
      if (!this.safeEnabled()) {
        this.stopWatching();
        return;
      }
      if (this.watching) {
        // Re-read the projection: a disabled/failed Timeline must not keep broadcasting.
        if (this.projections && typeof this.projections.getProjections === 'function') {
          let session: unknown;
          try {
            session = this.getLiveSession(active.sessionId);
          } catch {
            session = undefined;
          }
          if (session) {
            let snapshot: unknown;
            try {
              snapshot = this.projections.getProjections(session, ['timeline']);
            } catch {
              snapshot = undefined;
            }
            if (this.disposed || this.active !== active) return;
            const { usable, value } = snapshotTimelineValue(snapshot);
            if (!usable || value === undefined) {
              this.stopWatching();
              return;
            }
            // Refresh the baseline without emitting routine activity-only changes.
            this.applyRefresh(buildTimelineTaskMap(value));
            return;
          }
        }
        if (this.coldAttached && this.controller && typeof this.controller.projections === 'function') {
          const attachAbort = this.coldAbort;
          refreshAbort = new AbortController();
          this.selfCheckAbort = refreshAbort;
          const signal = refreshAbort.signal;
          try {
            const baseline = await this.controller.projections({ sessionId: active.sessionId }, signal);
            // Bind the write to the task generation + cancellable signal: a
            // stale or cancelled refresh must never overwrite the current diff.
            const nowActive = this.active;
            if (
              this.disposed ||
              signal.aborted ||
              nowActive === null ||
              nowActive !== active ||
              nowActive.taskId !== active.taskId ||
              nowActive.sessionId !== active.sessionId ||
              nowActive.gen !== active.gen ||
              !this.coldAttached ||
              this.coldAbort !== attachAbort
            ) {
              return;
            }
            const parsed = parseProjectionBaseline(baseline);
            if (parsed === null) {
              this.stopWatching();
              return;
            }
            if (
              Number.isFinite(parsed.lastSeq) &&
              this.coldLastSeq !== null &&
              parsed.lastSeq > this.coldLastSeq
            ) {
              this.coldLastSeq = parsed.lastSeq;
            }
            this.applyRefresh(buildTimelineTaskMap(parsed.value));
          } catch {
            // A transient read failure is not proof of removal; keep the current state.
          }
        }
        return;
      }
      // Not yet watching (projection appeared later or the live session became available).
      const attached = this.tryAttachLive(active.sessionId);
      if (!attached) await this.attachCold(active.sessionId, active.taskId);
    } finally {
      if (refreshAbort !== null && this.selfCheckAbort === refreshAbort) this.selfCheckAbort = null;
      this.selfCheckRunning = false;
    }
  }

  /** Stop watching the current task: unsubscribe, abort cold observation, clear the timer. */
  stopWatching(): void {
    this.active = null;
    this.watching = false;
    this.diff = null;
    this.ackDiff = null;
    this.dirty = false;
    this.coldAttached = false;
    this.coldLastSeq = null;
    if (this.coldAbort) {
      try {
        this.coldAbort.abort();
      } catch {
        /* ignore */
      }
      this.coldAbort = null;
    }
    if (this.selfCheckAbort) {
      try {
        this.selfCheckAbort.abort();
      } catch {
        /* ignore */
      }
      this.selfCheckAbort = null;
    }
    if (this.unsubscribeLive) {
      try {
        this.unsubscribeLive();
      } catch {
        /* ignore */
      }
      this.unsubscribeLive = null;
    }
    this.liveSubscribed = false;
    this.clearSelfCheck();
  }

  /** True while a target session is being watched (tests/diagnostics). */
  isWatching(): boolean {
    return this.watching && this.active !== null;
  }

  /** Test/diagnostic counters. */
  stats(): {
    emitted: number;
    suppressed: number;
    watching: boolean;
    activeTaskId: string | null;
    timerActive: boolean;
    dirty: boolean;
    coldAttached: boolean;
  } {
    return {
      emitted: this.receiptsEmitted,
      suppressed: this.receiptsSuppressed,
      watching: this.watching,
      activeTaskId: this.active?.taskId ?? null,
      timerActive: this.selfCheckHandle !== undefined,
      dirty: this.dirty,
      coldAttached: this.coldAttached,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopWatching();
  }
}
