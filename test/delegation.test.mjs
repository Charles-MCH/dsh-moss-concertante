// Unit tests for src/delegation/manager.ts (DelegationStateManager + Outbox driver).
// Uses only self-written fake ports; imports the TypeScript source directly via
// Node's built-in type stripping (no build needed).
//
//   node --test --test-concurrency=4 test/delegation.test.mjs
//
import test from 'node:test';
import assert from 'node:assert/strict';
// Registers the resolve hook that remaps the sources' `.js` specifiers to `.ts`
// (the same helper the other source-importing suites use); it must run before
// the dynamic import of the manager below.
import './helpers/mock-dsh.mjs';

const {
  DelegationStateManager,
  APPEND_MAX_CHARS,
  NO_TARGET_MESSAGE,
  QUEUE_FULL_MESSAGE,
  COMPLETED_FALLBACK_MESSAGE,
  FAILED_FALLBACK_MESSAGE,
  CANCELLED_FALLBACK_MESSAGE,
  AMBIGUOUS_FALLBACK_MESSAGE,
  TASK_CANCELLED_CODE,
  MANAGER_DISPOSED_CODE,
  createTaskCancelledError,
  isTaskCancelledError,
  RESTORED_AMBIGUOUS_REASON,
  RESTORE_FAILED_MESSAGE,
  EXECUTION_TIMEOUT_REASON,
  CANCEL_GRACE_REASON,
  DRAIN_TIMEOUT_REASON,
  MAX_FRAME_TRIES,
  TOMBSTONE_TASK_PREFIX,
  DEFAULT_MIN_SPOKEN_INTERVAL_MS,
  DEFAULT_SPOKEN_PROGRESS_HOLD_MS,
  APPEND_TRUNCATION_MARKER,
  FINAL_TRUNCATION_HINT_MAX_CHARS,
  buildFinalTruncationHint,
} = await import('../src/delegation/manager.ts');

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return () => {
    t += 7;
    return t;
  };
}

class FakeOutbox {
  constructor(shared = []) {
    this.frames = new Map();
    this.shared = shared;
    this.calls = [];
    this.failAppend = false;
    this.failAppendTimes = 0;
    this.reversePending = false;
  }

  _record(entry) {
    this.calls.push(entry);
    this.shared.push({ source: 'outbox', ...entry });
  }

  async append(frame) {
    this._record({ op: 'append', id: frame.id, eventId: frame.eventId, tries: frame.tries, content: frame.content });
    if (this.failAppend) throw new Error('disk full');
    if (this.failAppendTimes > 0) {
      this.failAppendTimes -= 1;
      throw new Error('transient disk error');
    }
    // upsert by frame.id, exactly like the real store
    this.frames.set(frame.id, { ...frame });
    return { ...frame };
  }

  async ackByEventId(eventId) {
    this._record({ op: 'ack', eventId });
    let removed = 0;
    for (const [id, frame] of [...this.frames]) {
      if (frame.eventId === eventId) {
        this.frames.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  async pendingAll() {
    const list = [...this.frames.values()].map((f) => ({ ...f }));
    return this.reversePending ? list.reverse() : list;
  }

  async pendingForDelegation(delegationId) {
    return [...this.frames.values()].filter((f) => f.delegationId === delegationId).map((f) => ({ ...f }));
  }

  async removeFrame(id) {
    this._record({ op: 'removeFrame', id });
    return this.frames.delete(id);
  }

  // test helpers
  all() {
    return [...this.frames.values()].map((f) => ({ ...f }));
  }
  byEventId(eventId) {
    return this.all().find((f) => f.eventId === eventId);
  }
  byDelegation(delegationId) {
    return this.all().filter((f) => f.delegationId === delegationId);
  }
  seed(frame) {
    this.frames.set(frame.id, { ...frame });
  }
}

/** FakeOutbox whose append() can be paused so a concurrent ack arrives while it yields. */
class GatedOutbox extends FakeOutbox {
  constructor(shared = []) {
    super(shared);
    this.gate = null;
  }

  armGate(predicate) {
    let release;
    let enteredResolve;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    const entered = new Promise((resolve) => {
      enteredResolve = resolve;
    });
    this.gate = { predicate, promise, enteredResolve, release };
    return { entered, release: () => release() };
  }

  async append(frame) {
    const gate = this.gate;
    if (gate && gate.predicate(frame)) {
      this.gate = null;
      gate.enteredResolve();
      await gate.promise;
    }
    return super.append(frame);
  }
}

class FakeTasks {
  constructor(shared = []) {
    this.map = new Map();
    this.shared = shared;
    this.calls = [];
  }

  async upsert(task) {
    this.calls.push({ op: 'upsert', taskId: task.taskId, status: task.status });
    if (this.shared) this.shared.push({ source: 'tasks', op: 'upsert', taskId: task.taskId, status: task.status });
    const copy = structuredClone(task);
    this.map.set(task.taskId, copy);
    return structuredClone(copy);
  }

  async get(taskId) {
    const found = this.map.get(taskId);
    return found ? structuredClone(found) : undefined;
  }

  async list() {
    return [...this.map.values()].map((t) => structuredClone(t));
  }

  all() {
    return [...this.map.values()].map((t) => structuredClone(t));
  }

  byDelegation(delegationId) {
    const found = [...this.map.values()].find((t) => t.delegationId === delegationId);
    return found ? structuredClone(found) : undefined;
  }
}

class FakeConnection {
  constructor(shared = []) {
    this.shared = shared;
    this.handlers = new Map();
    this.sent = [];
    this.cancelRequests = [];
    this.onCalls = [];
    this.offCalls = [];
    this.sendImpl = null;
    this.cancelImpl = null;
  }

  on(event, handler) {
    this.onCalls.push(event);
    const set = this.handlers.get(event) ?? new Set();
    set.add(handler);
    this.handlers.set(event, set);
  }

  off(event, handler) {
    this.offCalls.push(event);
    const set = this.handlers.get(event);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this.handlers.delete(event);
  }

  async sendAppend(request) {
    this.sent.push({ ...request });
    if (this.shared) {
      this.shared.push({
        source: 'connection',
        op: 'sendAppend',
        eventId: request.eventId,
        delegationId: request.delegationId,
        kind: request.kind,
        status: request.status,
        content: request.content,
      });
    }
    if (this.sendImpl) return await this.sendImpl(request);
    return undefined;
  }

  async sendDelegationCancel(delegationId) {
    this.cancelRequests.push(delegationId);
    if (this.cancelImpl) return await this.cancelImpl(delegationId);
    return true;
  }

  emit(event, payload) {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const handler of [...set]) handler(payload);
  }

  listenerCount() {
    let count = 0;
    for (const set of this.handlers.values()) count += set.size;
    return count;
  }

  sentFor(delegationId) {
    return this.sent.filter((f) => f.delegationId === delegationId);
  }
}

function createExecutor(handler) {
  const calls = [];
  return {
    calls,
    run(task, context) {
      const call = {
        task,
        taskId: task.taskId,
        delegationId: task.delegationId,
        signal: context.signal,
        reportProgress: context.reportProgress,
        onStatus: context.onStatus,
        resolve: undefined,
        reject: undefined,
      };
      calls.push(call);
      if (handler) return handler(call, context);
      return new Promise((resolve, reject) => {
        call.resolve = resolve;
        call.reject = reject;
      });
    },
  };
}

function setup(overrides = {}) {
  const shared = overrides.shared ?? [];
  const outbox = overrides.outbox ?? new FakeOutbox(shared);
  const tasks = overrides.tasks ?? new FakeTasks(shared);
  const connection = overrides.connection ?? new FakeConnection(shared);
  const executor = overrides.executor ?? createExecutor();
  let target = overrides.target === undefined ? { sessionId: 'sess-A', title: '会话A标题' } : overrides.target;
  const manager = new DelegationStateManager({
    outbox,
    tasks,
    connection,
    executor,
    currentTargetProvider: overrides.currentTargetProvider ?? (() => target),
    logger: overrides.logger,
    maxQueue: overrides.maxQueue,
    allowedSessionIds: overrides.allowedSessionIds,
    isTargetAllowed: overrides.isTargetAllowed,
    scrubText: overrides.scrubText,
    restoreMaxAttempts: overrides.restoreMaxAttempts,
    restoreRetryDelayMs: overrides.restoreRetryDelayMs,
    executionTimeoutMs: overrides.executionTimeoutMs,
    cancelGraceMs: overrides.cancelGraceMs,
    maxFrameTries: overrides.maxFrameTries,
    finalAppendMaxAttempts: overrides.finalAppendMaxAttempts,
    minSpokenIntervalMs: overrides.minSpokenIntervalMs,
    // Bug2: legacy tests observe spoken commentary frames immediately, so the hold buffer is
    // disabled by default here. Pass `defaultHold: true` to exercise the production default
    // (omitted option -> 1500ms) or `spokenProgressHoldMs: N` for an explicit window.
    ...(overrides.defaultHold === true
      ? {}
      : { spokenProgressHoldMs: overrides.spokenProgressHoldMs === undefined ? 0 : overrides.spokenProgressHoldMs }),
    ...(overrides.timers !== undefined ? { timers: overrides.timers } : {}),
    ...(overrides.summaries !== undefined ? { summaries: overrides.summaries } : {}),
    // Dispatch-receipt fix: the legacy tests in this file count every Outbox
    // frame, so the one-time "任务已创建" receipt is opt-in here via
    // `taskCreatedReceipt: true` (test/dispatch-receipt.test.mjs covers it).
    taskCreatedReceipt: overrides.taskCreatedReceipt === true,
    now: overrides.now ?? makeClock(),
  });
  const events = { taskUpdated: [], needsSummary: [] };
  manager.on('task-updated', (t) => events.taskUpdated.push(structuredClone(t)));
  manager.on('needs-summary', (p) => events.needsSummary.push(structuredClone(p)));
  return {
    manager,
    outbox,
    tasks,
    connection,
    executor,
    events,
    shared,
    setTarget(value) {
      target = value;
    },
  };
}

const created = (delegationId, objective = 'do the thing') => ({ delegationId, objective });
const ack = (connection, eventId) => connection.emit('append-acked', { eventId });
const reject = (connection, eventId, code) => connection.emit('append-rejected', { eventId, code });
const timeout = (connection, eventId) => connection.emit('append-timeout', { eventId });
const reconnectSame = (connection, sessionId = 'moss-1') =>
  connection.emit('reconnected', { sessionId, sameSession: true });
const reconnectNew = (connection, sessionId = 'moss-new') =>
  connection.emit('reconnected', { sessionId, sameSession: false });
const cancelled = (connection, delegationId, reason = 'cancelled_by_user') =>
  connection.emit('delegation-cancelled', { delegation_id: delegationId, reason });

/** Let promise microtasks run and wait for the manager's serialised persistence/send chain. */
async function drain(manager, rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await manager.flush();
  }
}

async function waitFor(predicate, { timeoutMs = 1500, intervalMs = 5, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function persistSendOrder(shared, eventId) {
  return shared
    .filter((e) => (e.op === 'append' || e.op === 'sendAppend') && e.eventId === eventId)
    .map((e) => `${e.source}:${e.op}`);
}

const isTombstone = (task) => task?.tombstone === true || String(task?.taskId ?? '').startsWith('vt-tombstone-');
/** Runnable/real TaskRecords only (M6 tombstones are dedupe markers, not tasks). */
const realTasks = (tasks) => tasks.all().filter((task) => !isTombstone(task));
const tombstoneFor = (tasks, delegationId) => tasks.all().find((task) => task.delegationId === delegationId && isTombstone(task));

// ---------------------------------------------------------------------------
// 1. Target snapshot / no target
// ---------------------------------------------------------------------------

test('no selected target: failed final "未选择目标会话" persisted then sent, no task, no execution', async () => {
  const h = setup({ target: null });
  h.connection.emit('delegation-created', created('dlg-none', '不该执行'));
  await drain(h.manager);

  assert.equal(h.executor.calls.length, 0, 'executor must not run');
  assert.equal(realTasks(h.tasks).length, 0, 'no runnable TaskRecord without a target');
  const tombstone = tombstoneFor(h.tasks, 'dlg-none');
  assert.ok(tombstone, 'M6: immediate failure persists a tombstone for restart dedupe');
  assert.equal(tombstone.status, 'failed');
  assert.equal(tombstone.result, NO_TARGET_MESSAGE);
  assert.equal(h.events.taskUpdated.length, 0);

  assert.equal(h.connection.sent.length, 1);
  const frame = h.connection.sent[0];
  assert.equal(frame.kind, 'commentary');
  assert.equal(frame.status, 'failed');
  assert.equal(frame.content, NO_TARGET_MESSAGE);
  assert.equal(frame.delegationId, 'dlg-none');
  assert.match(frame.eventId, /^evt_/);

  // frame is in the outbox (visible for replay / summary) and appended before sendAppend
  const pending = h.outbox.all();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].eventId, frame.eventId);
  assert.equal(pending[0].content, NO_TARGET_MESSAGE);
  assert.equal(pending[0].status, 'failed');
  assert.equal(pending[0].kind, 'commentary');
  assert.equal(pending[0].tries, 1);
  assert.deepEqual(persistSendOrder(h.shared, frame.eventId), ['outbox:append', 'connection:sendAppend']);

  // ack deletes it
  ack(h.connection, frame.eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
});

test('whitelist re-check: target outside allowedSessionIds / failing isTargetAllowed / throwing provider is refused', async () => {
  // allowedSessionIds as static list
  let h = setup({ target: { sessionId: 'sess-X', title: 'X' }, allowedSessionIds: ['sess-A'] });
  h.connection.emit('delegation-created', created('dlg-x', 'x'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 0);
  assert.equal(realTasks(h.tasks).length, 0);
  assert.equal(tombstoneFor(h.tasks, 'dlg-x')?.status, 'failed');
  assert.equal(h.connection.sent.length, 1);
  assert.equal(h.connection.sent[0].content, NO_TARGET_MESSAGE);
  assert.equal(h.connection.sent[0].status, 'failed');

  // allowedSessionIds as getter: once the target is allowed, the next delegation runs
  const allowed = ['sess-A'];
  h = setup({ target: { sessionId: 'sess-A', title: 'A' }, allowedSessionIds: () => allowed });
  h.connection.emit('delegation-created', created('dlg-ok', 'ok'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);
  assert.equal(realTasks(h.tasks).length, 1);

  // isTargetAllowed predicate
  h = setup({
    target: { sessionId: 'sess-A', title: 'A' },
    isTargetAllowed: (target) => target.sessionId === 'sess-B',
  });
  h.connection.emit('delegation-created', created('dlg-pred', 'p'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 0);
  assert.equal(h.connection.sent[0].content, NO_TARGET_MESSAGE);

  // an explicitly empty whitelist rejects every target
  h = setup({ target: { sessionId: 'sess-A', title: 'A' }, allowedSessionIds: [] });
  h.connection.emit('delegation-created', created('dlg-empty-list', 'p'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 0);
  assert.equal(h.connection.sent[0].content, NO_TARGET_MESSAGE);

  // throwing provider is treated as "no target"
  h = setup({
    currentTargetProvider: () => {
      throw new Error('selection store unavailable');
    },
  });
  h.connection.emit('delegation-created', created('dlg-throw', 'p'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 0);
  assert.equal(realTasks(h.tasks).length, 0);
  assert.equal(tombstoneFor(h.tasks, 'dlg-throw')?.status, 'failed');
  assert.equal(h.connection.sent[0].content, NO_TARGET_MESSAGE);
});

test('target is snapshotted at delegation-created; later select does not rewrite a running or queued task', async () => {
  const h = setup({ target: { sessionId: 'sess-A', title: 'A标题' } });
  h.connection.emit('delegation-created', created('d1', 'first'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);

  // user selects another session while d1 runs
  h.setTarget({ sessionId: 'sess-B', title: 'B标题' });
  h.connection.emit('delegation-created', created('d2', 'second'));
  await drain(h.manager);

  assert.equal(h.executor.calls.length, 1, 'd2 waits behind d1');
  const t1 = h.tasks.byDelegation('d1');
  const t2 = h.tasks.byDelegation('d2');
  assert.equal(t1.targetSessionId, 'sess-A');
  assert.equal(t1.targetTitle, 'A标题');
  assert.equal(t1.status, 'running');
  assert.equal(t2.targetSessionId, 'sess-B');
  assert.equal(t2.targetTitle, 'B标题');
  assert.equal(t2.status, 'queued');
  assert.notEqual(t1.taskId, t2.taskId);
  assert.match(t1.taskId, /^vt-/);
  assert.equal(t1.delegationId, 'd1');
  assert.equal(t1.objective, 'first');
  assert.equal(t1.result, undefined);

  // d1 finishes -> task record keeps its original snapshot; d2 starts with its own
  h.executor.calls[0].resolve({ status: 'completed', result: 'r1' });
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 2);
  assert.equal(h.executor.calls[1].task.delegationId, 'd2');
  assert.equal(h.executor.calls[1].task.targetSessionId, 'sess-B');
  assert.equal(h.tasks.byDelegation('d1').targetSessionId, 'sess-A');
  assert.equal(h.tasks.byDelegation('d1').status, 'completed');
  assert.equal(h.tasks.byDelegation('d2').status, 'running');

  h.executor.calls[1].resolve({ status: 'completed', result: 'r2' });
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d2').status, 'completed');
  assert.equal(h.tasks.byDelegation('d2').targetSessionId, 'sess-B');
});

// ---------------------------------------------------------------------------
// 2. Serial queue + limits
// ---------------------------------------------------------------------------

test('global serial queue: 1 running + 8 waiting (default maxQueue 8), 10th rejected with failed final, FIFO drain', async () => {
  const h = setup();
  const ids = Array.from({ length: 10 }, (_, i) => `d${i}`);
  for (const id of ids) h.connection.emit('delegation-created', created(id, `objective ${id}`));
  await drain(h.manager);

  assert.equal(h.executor.calls.length, 1, 'maxConcurrency 1');
  assert.equal(h.executor.calls[0].delegationId, 'd0');
  const stored = realTasks(h.tasks);
  assert.equal(stored.length, 9, 'd0..d8 accepted, d9 rejected');
  assert.equal(stored.find((t) => t.delegationId === 'd0').status, 'running');
  for (let i = 1; i <= 8; i += 1) {
    assert.equal(stored.find((t) => t.delegationId === `d${i}`).status, 'queued', `d${i} queued`);
  }
  assert.equal(stored.find((t) => t.delegationId === 'd9'), undefined, 'rejected delegation gets no runnable TaskRecord');
  const rejectedTombstone = tombstoneFor(h.tasks, 'd9');
  assert.ok(rejectedTombstone, 'M6: rejected delegation persists a tombstone');
  assert.equal(rejectedTombstone.status, 'failed');
  assert.equal(rejectedTombstone.result, QUEUE_FULL_MESSAGE);

  // the rejected 10th delegation is answered with a failed final, persisted before sending
  const rejected = h.connection.sentFor('d9');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].kind, 'commentary');
  assert.equal(rejected[0].status, 'failed');
  assert.equal(rejected[0].content, QUEUE_FULL_MESSAGE);
  assert.equal(h.outbox.byDelegation('d9').length, 1);
  assert.deepEqual(persistSendOrder(h.shared, rejected[0].eventId), ['outbox:append', 'connection:sendAppend']);

  // resolve one at a time: the next queued task starts only after the previous settled (FIFO)
  for (let i = 0; i < 9; i += 1) {
    assert.equal(h.executor.calls.length, i + 1, `no overlap before resolving d${i}`);
    assert.equal(h.executor.calls[i].delegationId, `d${i}`);
    assert.equal(h.tasks.byDelegation(`d${i}`).status, 'running');
    h.executor.calls[i].resolve({ status: 'completed', result: `result ${i}` });
    await drain(h.manager);
  }
  assert.equal(h.executor.calls.length, 9, 'rejected d9 never runs');
  assert.equal(realTasks(h.tasks).find((t) => t.delegationId === 'd9'), undefined);
  assert.equal(tombstoneFor(h.tasks, 'd9')?.status, 'failed');
  for (let i = 0; i < 9; i += 1) {
    assert.equal(h.tasks.byDelegation(`d${i}`).status, 'completed');
    assert.equal(h.tasks.byDelegation(`d${i}`).result, `result ${i}`);
  }
});

test('maxQueue option is honoured: 0 allows no waiting task; custom maxQueue 2 accepts 1 running + 2 waiting', async () => {
  let h = setup({ maxQueue: 0 });
  h.connection.emit('delegation-created', created('a1'));
  h.connection.emit('delegation-created', created('a2'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);
  assert.equal(realTasks(h.tasks).length, 1);
  assert.equal(realTasks(h.tasks).find((t) => t.delegationId === 'a2'), undefined);
  assert.equal(tombstoneFor(h.tasks, 'a2')?.status, 'failed');
  assert.equal(tombstoneFor(h.tasks, 'a2')?.result, QUEUE_FULL_MESSAGE);
  const rejected = h.connection.sentFor('a2');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].content, QUEUE_FULL_MESSAGE);
  assert.equal(rejected[0].status, 'failed');

  h = setup({ maxQueue: 2 });
  for (const id of ['b0', 'b1', 'b2', 'b3', 'b4']) h.connection.emit('delegation-created', created(id));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);
  assert.deepEqual(
    realTasks(h.tasks).map((t) => `${t.delegationId}:${t.status}`),
    ['b0:running', 'b1:queued', 'b2:queued'],
  );
  assert.equal(tombstoneFor(h.tasks, 'b3')?.status, 'failed');
  assert.equal(tombstoneFor(h.tasks, 'b4')?.status, 'failed');
  assert.equal(h.connection.sentFor('b3').length, 1);
  assert.equal(h.connection.sentFor('b3')[0].content, QUEUE_FULL_MESSAGE);
  assert.equal(h.connection.sentFor('b4').length, 1);
  assert.equal(h.connection.sentFor('b4')[0].content, QUEUE_FULL_MESSAGE);
});

// ---------------------------------------------------------------------------
// 3. Persist first, send second; ack deletion
// ---------------------------------------------------------------------------

test('progress and final frames: outbox.append strictly before sendAppend, correct kinds/status, ack deletes, task updated', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1', '写一首诗'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  assert.equal(call.signal.aborted, false);

  assert.equal(call.reportProgress('进度一'), true);
  assert.equal(call.reportProgress('进度二（口播）', { spoken: true }), true);
  await drain(h.manager);

  assert.equal(h.connection.sent.length, 2);
  const [p1, p2] = h.connection.sent;
  assert.equal(p1.kind, 'thinking');
  assert.equal(p1.status, 'in_progress');
  assert.equal(p1.content, '进度一');
  assert.equal(p1.delegationId, 'd1');
  assert.equal(p2.kind, 'commentary');
  assert.equal(p2.status, 'in_progress');
  assert.equal(p2.content, '进度二（口播）');
  assert.notEqual(p1.eventId, p2.eventId);
  assert.match(p1.eventId, /^evt_/);
  assert.match(p2.eventId, /^evt_/);

  // every frame persisted before it was emitted
  assert.deepEqual(persistSendOrder(h.shared, p1.eventId), ['outbox:append', 'connection:sendAppend']);
  assert.deepEqual(persistSendOrder(h.shared, p2.eventId), ['outbox:append', 'connection:sendAppend']);
  // global append order matches send order
  const appended = h.shared.filter((e) => e.source === 'outbox' && e.op === 'append').map((e) => e.eventId);
  assert.deepEqual(appended.slice(0, 2), [p1.eventId, p2.eventId]);

  const pendingProgress = h.outbox.all();
  assert.equal(pendingProgress.length, 2);
  for (const frame of pendingProgress) {
    assert.equal(frame.status, 'in_progress');
    assert.equal(frame.delegationId, 'd1');
    assert.equal(frame.tries, 1);
    assert.match(frame.id, /^ob_/);
    assert.equal(typeof frame.createdAt, 'number');
    assert.equal(frame.ackedAt, undefined);
  }
  // task progress entries recorded in order
  let task = h.tasks.byDelegation('d1');
  assert.deepEqual(task.progress.map((p) => p.text), ['进度一', '进度二（口播）']);
  assert.ok(task.progress.every((p) => p.source === 'backend-tool'));
  assert.equal(task.status, 'running');

  // final result
  call.resolve({ status: 'completed', result: '诗写好了。' });
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 3);
  const final = h.connection.sent[2];
  assert.equal(final.kind, 'commentary');
  assert.equal(final.status, 'completed');
  assert.equal(final.content, '诗写好了。');
  assert.equal(final.delegationId, 'd1');
  assert.notEqual(final.eventId, p2.eventId);
  assert.deepEqual(persistSendOrder(h.shared, final.eventId), ['outbox:append', 'connection:sendAppend']);
  assert.equal(h.outbox.all().length, 3);

  task = h.tasks.byDelegation('d1');
  assert.equal(task.status, 'completed');
  assert.equal(task.result, '诗写好了。');
  assert.equal(task.uncertainty, undefined);
  assert.ok(task.updatedAt > task.createdAt);
  // task-updated emitted for queued, running, each progress and terminal
  assert.deepEqual(
    h.events.taskUpdated.map((t) => t.status),
    ['queued', 'running', 'running', 'running', 'completed'],
  );

  // acks delete by eventId; duplicate ack is harmless
  ack(h.connection, p1.eventId);
  ack(h.connection, p1.eventId);
  ack(h.connection, p2.eventId);
  await drain(h.manager);
  assert.deepEqual(h.outbox.all().map((f) => f.eventId), [final.eventId]);
  ack(h.connection, final.eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);

  // ack for an unknown event id is harmless
  ack(h.connection, 'evt_unknown');
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
  assert.equal(h.connection.sent.length, 3);
});

test('outbox.append failure: the frame is NOT sent (persist-before-send); later frames still work', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];

  h.outbox.failAppend = true;
  assert.equal(call.reportProgress('cannot persist'), true, 'accepted synchronously, persistence happens in the chain');
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 0, 'sendAppend must not be called when the outbox write failed');
  assert.equal(h.outbox.all().length, 0);
  assert.deepEqual(h.tasks.byDelegation('d1').progress.map((p) => p.text), ['cannot persist']);

  h.outbox.failAppend = false;
  assert.equal(call.reportProgress('persisted now'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 1);
  assert.equal(h.connection.sent[0].content, 'persisted now');
  assert.equal(h.outbox.all().length, 1);

  // failing final persistence: task still settles locally, no sendAppend for the final
  h.outbox.failAppend = true;
  call.resolve({ status: 'completed', result: 'final text' });
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 1, 'final was not sent without persistence');
  assert.equal(h.outbox.all().length, 1);
  assert.equal(h.tasks.byDelegation('d1').status, 'completed');
  assert.equal(h.tasks.byDelegation('d1').result, 'final text');
});

// ---------------------------------------------------------------------------
// 4. Content guard: clamp 2000 code points, reject empty, dedupe
// ---------------------------------------------------------------------------

test('length guard: every append is clamped to 2000 Unicode code points (Array.from), empty is never appended', async () => {
  assert.equal(APPEND_MAX_CHARS, 2000);
  const h = setup();
  h.connection.emit('delegation-created', created('d1', 'long'));
  await drain(h.manager);
  const call = h.executor.calls[0];

  assert.equal(call.reportProgress(''), false, 'empty progress dropped');
  assert.equal(call.reportProgress(undefined), false);
  assert.equal(call.reportProgress(null), false);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 0);
  assert.equal(h.outbox.all().length, 0);

  // exactly 2000 CJK chars: unchanged
  const cjk2000 = '进'.repeat(2000);
  assert.equal(call.reportProgress(cjk2000), true);
  // 2001 ASCII chars -> 1994 body code points + `…（已截断）` marker, total 2000
  assert.equal(call.reportProgress('a'.repeat(2001)), true);
  // 2100 astral-plane emoji -> whole code points only (no broken surrogate pair), marker inside the budget
  const emoji = '😀'.repeat(2100);
  assert.equal(call.reportProgress(emoji, { spoken: true }), true);
  // mixed: 1999 CJK + 10 ASCII -> marked 2000-code-point frame
  const mixed = '想'.repeat(1999) + '0123456789';
  assert.equal(call.reportProgress(mixed), true);
  await drain(h.manager);

  const marker = '…（已截断）';
  const markerLen = Array.from(marker).length;
  assert.equal(markerLen, 6);
  assert.equal(APPEND_TRUNCATION_MARKER, marker);
  const bodyKeep = 2000 - markerLen; // code points of body kept before the marker
  const frames = h.connection.sent;
  assert.equal(frames.length, 4);
  assert.equal(frames[0].content, cjk2000);
  assert.equal(Array.from(frames[0].content).length, 2000);
  assert.equal(frames[0].content.endsWith(marker), false, 'exactly 2000 code points is not truncated');
  assert.equal(frames[1].content, 'a'.repeat(bodyKeep) + marker);
  assert.equal(Array.from(frames[1].content).length, 2000);
  assert.equal(frames[2].content, '😀'.repeat(bodyKeep) + marker);
  assert.equal(Array.from(frames[2].content).length, 2000);
  assert.equal(frames[2].content.length, bodyKeep * 2 + markerLen, 'astral body keeps two UTF-16 units per code point; the marker is BMP');
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(frames[2].content), false, 'no lone high surrogate at the cut');
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(frames[2].content), false, 'no lone low surrogate at the cut');
  assert.equal(frames[2].kind, 'commentary');
  assert.equal(frames[3].content, '想'.repeat(bodyKeep) + marker);
  assert.equal(Array.from(frames[3].content).length, 2000);
  for (const frame of frames) assert.ok(Array.from(frame.content).length <= 2000);
  // persisted frames carry the marked, clamped content too
  assert.equal(h.outbox.byEventId(frames[1].eventId).content, 'a'.repeat(bodyKeep) + marker);
  assert.equal(h.outbox.byEventId(frames[2].eventId).content, '😀'.repeat(bodyKeep) + marker);

  // final result: pointer hint reserved inside the same 2000-code-point budget
  // (default target title 会话A标题 -> hint is 29 code points, body keeps 1971)
  const hint = '……（回执较长已截断，完整结果在目标会话《会话A标题》里）';
  assert.equal(Array.from(hint).length, 29);
  const finalBody = 2000 - Array.from(hint).length;
  const longFinal = '好'.repeat(2500);
  call.resolve({ status: 'completed', result: longFinal });
  await drain(h.manager);
  const final = h.connection.sent.at(-1);
  assert.equal(final.status, 'completed');
  assert.equal(final.kind, 'commentary');
  assert.equal(final.content, '好'.repeat(finalBody) + hint);
  assert.equal(Array.from(final.content).length, 2000);
  assert.equal(h.outbox.byEventId(final.eventId).content, '好'.repeat(finalBody) + hint);
  assert.equal(h.tasks.byDelegation('d1').result, longFinal, 'local task.result keeps the full pre-clamp result');
});

test('long final receipt: pointer hint names the target session inside the 2000 code point budget; task.result stays complete; truncation logs metadata only', async () => {
  const body = '好'.repeat(2500);
  const hint = '……（回执较长已截断，完整结果在目标会话《会话A标题》里）';
  const warnCalls = [];
  const logger = { warn: (...args) => warnCalls.push(args), info: () => {}, debug: () => {}, error: () => {} };
  const h = setup({ logger });
  h.connection.emit('delegation-created', created('dlg-long-final'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  assert.equal(warnCalls.length, 0, 'nothing is logged before a truncation happens');
  call.resolve({ status: 'completed', result: body });
  await drain(h.manager);

  const task = h.tasks.byDelegation('dlg-long-final');
  assert.equal(task.status, 'completed');
  assert.equal(task.result, body, 'task.result keeps the complete pre-truncation result');

  const final = h.connection.sent.find((f) => f.status === 'completed');
  assert.ok(final);
  const expected = '好'.repeat(2000 - Array.from(hint).length) + hint;
  assert.equal(final.kind, 'commentary');
  assert.equal(final.content, expected);
  assert.equal(Array.from(final.content).length, 2000, 'hint is budgeted inside the 2000 code point limit');
  assert.equal(final.content.endsWith(hint), true, 'pointer hint is at the tail');
  assert.equal(final.content.startsWith('好'.repeat(100)), true, 'body prefix is preserved as far as the budget allows');
  assert.equal(h.outbox.byEventId(final.eventId).content, expected, 'persisted final frame carries the same hinted content');

  // One metadata-only warning: taskId, original code points, final code points. Never the body.
  const truncationWarn = warnCalls.filter((args) => args[0] === 'final receipt truncated');
  assert.equal(truncationWarn.length, 1, 'exactly one truncation warning for this run');
  assert.deepEqual(truncationWarn[0][1], { taskId: task.taskId, originalChars: 2500, finalChars: 2000 });
  assert.equal(JSON.stringify(truncationWarn[0]).includes('好'), false, 'logger never receives the receipt body');
  h.manager.dispose();
});

test('long final receipt with attributionWarning: warning stays at the very front, body + pointer hint still total 2000 code points, raw task.result complete', async () => {
  const WARNING = '注意：任务运行期间检测到本任务之外的输入，以下结果可能包含归属不确定的文本。';
  const result = '结'.repeat(2600);
  const executor = createExecutor(() => ({ status: 'completed', result, attributionWarning: WARNING }));
  const h = setup({ executor });
  h.connection.emit('delegation-created', created('dlg-long-warned'));
  await drain(h.manager);

  const task = h.tasks.byDelegation('dlg-long-warned');
  assert.equal(task.result, result, 'task.result keeps the full raw result');
  assert.equal(task.attributionWarning, WARNING);

  const final = h.connection.sent.find((f) => f.status === 'completed');
  assert.ok(final);
  const hint = '……（回执较长已截断，完整结果在目标会话《会话A标题》里）';
  const full = `${WARNING}\n\n${result}`;
  const expected = Array.from(full).slice(0, 2000 - Array.from(hint).length).join('') + hint;
  assert.equal(final.content, expected);
  assert.equal(final.content.startsWith(WARNING), true, 'attributionWarning remains at the very front');
  assert.equal(final.content.endsWith(hint), true, 'pointer hint is at the tail');
  assert.equal(Array.from(final.content).length, 2000);
  assert.ok(Array.from(final.content).length <= APPEND_MAX_CHARS);
  assert.equal(h.outbox.byEventId(final.eventId).content, expected, 'persisted final keeps warning first + hint');
  h.manager.dispose();
});

test('final receipt boundary: exactly 2000 code points is untouched (no hint, no warning); 2001 gets the pointer hint', async () => {
  const warnCalls = [];
  const logger = { warn: (...args) => warnCalls.push(args) };
  const h = setup({ logger });
  const exact = 'a'.repeat(2000);
  h.connection.emit('delegation-created', created('dlg-exact'));
  await drain(h.manager);
  h.executor.calls[0].resolve({ status: 'completed', result: exact });
  await drain(h.manager);

  const exactFinal = h.connection.sent.find((f) => f.status === 'completed');
  assert.ok(exactFinal);
  assert.equal(exactFinal.content, exact, 'exactly 2000 code points is not truncated');
  assert.equal(Array.from(exactFinal.content).length, 2000);
  assert.equal(exactFinal.content.includes('已截断'), false);
  assert.equal(exactFinal.content.includes('完整结果在'), false);
  assert.equal(h.tasks.byDelegation('dlg-exact').result, exact);
  assert.equal(
    warnCalls.filter((args) => args[0] === 'final receipt truncated').length,
    0,
    'no truncation warning at exactly 2000 code points',
  );

  // one code point over the limit -> pointer hint, still <= 2000 total
  const over = 'b'.repeat(2001);
  h.connection.emit('delegation-created', created('dlg-over'));
  await drain(h.manager);
  h.executor.calls[1].resolve({ status: 'completed', result: over });
  await drain(h.manager);

  const hint = '……（回执较长已截断，完整结果在目标会话《会话A标题》里）';
  const overFinal = h.connection.sent.filter((f) => f.status === 'completed' && f.delegationId === 'dlg-over');
  assert.equal(overFinal.length, 1);
  assert.equal(overFinal[0].content, 'b'.repeat(2000 - Array.from(hint).length) + hint);
  assert.equal(Array.from(overFinal[0].content).length, 2000);
  const overTask = h.tasks.byDelegation('dlg-over');
  assert.equal(overTask.result, over, 'full result preserved locally');
  const truncationWarn = warnCalls.filter((args) => args[0] === 'final receipt truncated');
  assert.equal(truncationWarn.length, 1);
  assert.deepEqual(truncationWarn[0][1], { taskId: overTask.taskId, originalChars: 2001, finalChars: 2000 });
  h.manager.dispose();
});

test('progress and "任务已创建" receipt use only the `…（已截断）` marker (never the final pointer hint)', async () => {
  const longTitle = '会'.repeat(2500);
  const h = setup({ taskCreatedReceipt: true, target: { sessionId: 'sess-A', title: longTitle } });
  h.connection.emit('delegation-created', created('dlg-marker-only'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  const marker = '…（已截断）';

  const receipt = h.connection.sent.find((f) => String(f.content).includes('任务已创建'));
  assert.ok(receipt, 'created receipt was sent');
  assert.equal(Array.from(receipt.content).length, APPEND_MAX_CHARS);
  assert.equal(receipt.content.endsWith(marker), true, 'created receipt carries only the generic marker');
  assert.equal(receipt.content.includes('回执较长'), false);
  assert.equal(receipt.content.includes('完整结果在'), false);

  // 2500 CJK progress -> marked prefix, no pointer hint
  assert.equal(call.reportProgress('进'.repeat(2500)), true);
  await drain(h.manager);
  const progress = h.connection.sent.find((f) => f.content.startsWith('进'));
  assert.ok(progress);
  assert.equal(progress.status, 'in_progress');
  assert.equal(progress.content, '进'.repeat(2000 - Array.from(marker).length) + marker);
  assert.equal(Array.from(progress.content).length, 2000);
  assert.equal(progress.content.includes('回执较长'), false, 'progress never carries the final pointer hint');
  assert.equal(progress.content.includes('完整结果在'), false);
  h.manager.dispose();
});

test('final receipt pointer hint without a target title uses the first 8 code points of the session id, then generic wording', async () => {
  assert.equal(
    buildFinalTruncationHint('', 'sess-1234567890'),
    '……（回执较长已截断，完整结果在目标会话《sess-123》里）',
  );
  assert.equal(
    buildFinalTruncationHint('   \n\t ', 'abc123456789'),
    '……（回执较长已截断，完整结果在目标会话《abc12345》里）',
  );
  assert.equal(
    buildFinalTruncationHint(undefined, undefined),
    '……（回执较长已截断，完整结果在目标会话里）',
  );
  assert.equal(buildFinalTruncationHint('', ''), '……（回执较长已截断，完整结果在目标会话里）');

  // A long title is clamped so the whole hint stays within FINAL_TRUNCATION_HINT_MAX_CHARS.
  const longHint = buildFinalTruncationHint('长'.repeat(100), 'sess-A');
  assert.equal(Array.from(longHint).length, FINAL_TRUNCATION_HINT_MAX_CHARS);
  assert.equal(FINAL_TRUNCATION_HINT_MAX_CHARS, 40);
  assert.equal(longHint.includes('长'.repeat(16)), false);
  assert.equal(longHint.endsWith('…》里）'), true);
  for (const hint of [
    buildFinalTruncationHint('会话A标题', 'sess-A'),
    buildFinalTruncationHint('', 'sess-1234567890'),
    buildFinalTruncationHint(undefined, undefined),
    longHint,
  ]) {
    assert.ok(Array.from(hint).length <= FINAL_TRUNCATION_HINT_MAX_CHARS, `hint <= 40 code points: ${Array.from(hint).length}`);
  }

  // End-to-end: no title -> session id fallback inside the final frame.
  const executor = createExecutor(() => ({ status: 'completed', result: '果'.repeat(2400) }));
  const h = setup({ executor, target: { sessionId: 'sess-1234567890', title: '' } });
  h.connection.emit('delegation-created', created('dlg-no-title'));
  await drain(h.manager);
  const final = h.connection.sent.find((f) => f.status === 'completed');
  assert.ok(final);
  const hint = '……（回执较长已截断，完整结果在目标会话《sess-123》里）';
  assert.equal(final.content, '果'.repeat(2000 - Array.from(hint).length) + hint);
  assert.equal(Array.from(final.content).length, 2000);
  assert.equal(h.tasks.byDelegation('dlg-no-title').result, '果'.repeat(2400));
  h.manager.dispose();
});

test('same-task identical progress text is deduped; different tasks are independent; final is not deduped; late calls after terminal are dropped', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1', 'one'));
  h.connection.emit('delegation-created', created('d2', 'two'));
  await drain(h.manager);
  const call1 = h.executor.calls[0];

  assert.equal(call1.reportProgress('相同文本'), true);
  assert.equal(call1.reportProgress('相同文本'), false, 'exact duplicate dropped');
  assert.equal(call1.reportProgress('相同文本', { spoken: true }), false, 'dedupe is per text, regardless of spoken flag');
  assert.equal(call1.reportProgress('其他文本'), true);
  assert.equal(call1.reportProgress('相同文本 '), true, 'different text is not a duplicate');
  await drain(h.manager);
  assert.deepEqual(h.connection.sent.map((f) => f.content), ['相同文本', '其他文本', '相同文本 ']);
  assert.deepEqual(h.tasks.byDelegation('d1').progress.map((p) => p.text), ['相同文本', '其他文本', '相同文本 ']);

  // final result equal to a progress text is still sent as the final frame
  call1.resolve({ status: 'completed', result: '其他文本' });
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 4);
  assert.equal(h.connection.sent[3].content, '其他文本');
  assert.equal(h.connection.sent[3].status, 'completed');
  assert.equal(h.connection.sent[3].kind, 'commentary');

  // terminal task: late reportProgress calls (captured callback) are dropped, no append, no send
  assert.equal(call1.reportProgress('太晚了'), false);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 4);
  assert.equal(h.outbox.all().length, 4);
  assert.deepEqual(h.tasks.byDelegation('d1').progress.map((p) => p.text), ['相同文本', '其他文本', '相同文本 ']);

  // next task starts; same text as task 1 is allowed for task 2
  assert.equal(h.executor.calls.length, 2);
  const call2 = h.executor.calls[1];
  assert.equal(call2.delegationId, 'd2');
  assert.equal(call2.reportProgress('相同文本'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 5);
  assert.equal(h.connection.sent[4].delegationId, 'd2');
  assert.equal(h.connection.sent[4].content, '相同文本');
  assert.equal(h.tasks.byDelegation('d1').progress.length, 3);
  assert.deepEqual(h.tasks.byDelegation('d2').progress.map((p) => p.text), ['相同文本']);
});

// ---------------------------------------------------------------------------
// 5. Rejections: content_too_long retry once; other rejects / timeouts retained
// ---------------------------------------------------------------------------

test('content_too_long: truncate and retry exactly once; second rejection drops the frame; stale rejection of old eventId is ignored', async () => {
  const h = setup();
  let rejectLongOnWire = true;
  h.connection.sendImpl = (req) => {
    if (rejectLongOnWire && req.content.length > 1200) {
      // server rejects synchronously through the event channel (ack path)
      h.connection.emit('append-rejected', { eventId: req.eventId, code: 'content_too_long' });
    }
    return undefined;
  };
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];

  const longText = 'x'.repeat(2000);
  assert.equal(call.reportProgress(longText), true);
  await drain(h.manager, 10);

  // first attempt (2000) rejected -> truncated to 1000 and sent once more
  assert.equal(h.connection.sent.length, 2);
  const [first, retry] = h.connection.sent;
  assert.equal(first.content, 'x'.repeat(2000));
  assert.equal(retry.content, 'x'.repeat(1000), 'truncated to half of the code points');
  assert.notEqual(retry.eventId, first.eventId, 'retry uses a fresh event id');
  assert.equal(retry.delegationId, 'd1');
  assert.equal(retry.kind, 'thinking');
  assert.equal(retry.status, 'in_progress');

  // the outbox holds only the retried frame, under the same frame id, persisted BEFORE its send
  const pending = h.outbox.all();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id.length > 0, true);
  assert.equal(pending[0].eventId, retry.eventId);
  assert.equal(pending[0].content, 'x'.repeat(1000));
  assert.equal(pending[0].tries, 2);
  const retryOrder = h.shared
    .filter((e) => e.eventId === retry.eventId && (e.op === 'append' || e.op === 'sendAppend'))
    .map((e) => `${e.source}:${e.op}`);
  assert.deepEqual(retryOrder, ['outbox:append', 'connection:sendAppend']);

  // a late duplicate rejection for the first event id must not touch the retried frame
  reject(h.connection, first.eventId, 'content_too_long');
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 1);
  assert.equal(h.outbox.all()[0].eventId, retry.eventId);
  assert.equal(h.connection.sent.length, 2, 'no additional send from the stale rejection');

  // retry is rejected again: no third attempt, frame dropped from the outbox
  reject(h.connection, retry.eventId, 'content_too_long');
  await drain(h.manager, 10);
  assert.equal(h.connection.sent.length, 2, 'only one truncation retry');
  assert.equal(h.outbox.all().length, 0);

  // ack for the already dropped retry id is harmless
  ack(h.connection, retry.eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
  assert.equal(h.tasks.byDelegation('d1').status, 'running');
});

test('content_too_long retry also applies to a final frame (persisted before sending the truncated retry)', async () => {
  const h = setup();
  let rejectOnce = true;
  h.connection.sendImpl = (req) => {
    if (rejectOnce && req.status === 'completed' && req.content.length > 1000) {
      rejectOnce = false;
      h.connection.emit('append-rejected', { eventId: req.eventId, code: 'content_too_long' });
    }
    return undefined;
  };
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  h.executor.calls[0].resolve({ status: 'completed', result: 'y'.repeat(2000) });
  await drain(h.manager, 10);

  const finals = h.connection.sent.filter((f) => f.status === 'completed');
  assert.equal(finals.length, 2);
  assert.equal(finals[0].content, 'y'.repeat(2000));
  assert.equal(finals[1].content, 'y'.repeat(1000));
  assert.equal(finals[1].kind, 'commentary');
  assert.equal(h.outbox.all().length, 1);
  assert.equal(h.outbox.all()[0].eventId, finals[1].eventId);
  assert.equal(h.outbox.all()[0].status, 'completed');
  assert.equal(h.tasks.byDelegation('d1').status, 'completed');
  assert.equal(h.tasks.byDelegation('d1').result, 'y'.repeat(2000), 'local record keeps the full result');
});

test('other rejection codes keep the frame for reconnect; append-timeout degrades gracefully (no immediate resend, late ack still deletes)', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];

  assert.equal(call.reportProgress('p1'), true);
  await drain(h.manager);
  const e1 = h.connection.sent[0].eventId;

  // non-retryable rejection: keep frame, wait for reconnect
  reject(h.connection, e1, 'internal_error');
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 1);
  assert.equal(h.outbox.all()[0].eventId, e1);
  assert.equal(h.connection.sent.length, 1, 'no automatic immediate resend');

  // reconnect -> replay same eventId, tries incremented
  reconnectSame(h.connection);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 2);
  assert.equal(h.connection.sent[1].eventId, e1);
  assert.equal(h.connection.sent[1].content, 'p1');
  assert.equal(h.outbox.all()[0].tries, 2);

  // timeout: frame retained, no immediate resend; a late ack still removes it
  timeout(h.connection, e1);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 2, 'timeout does not trigger an immediate retry');
  assert.equal(h.outbox.all().length, 1);
  assert.equal(h.outbox.all()[0].eventId, e1);
  ack(h.connection, e1);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);

  // another frame: timeout then reconnect replays it
  assert.equal(call.reportProgress('p2', { spoken: true }), true);
  await drain(h.manager);
  const e2 = h.connection.sent[2].eventId;
  timeout(h.connection, e2);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 1);
  assert.equal(h.outbox.all()[0].tries, 1);
  reconnectSame(h.connection);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 4);
  assert.equal(h.connection.sent[3].eventId, e2);
  assert.equal(h.connection.sent[3].kind, 'commentary');
  assert.equal(h.outbox.all()[0].tries, 2);
});

// ---------------------------------------------------------------------------
// 6. Reconnect replay / new session summary
// ---------------------------------------------------------------------------

test('same-session reconnect replays every unacked frame in createdAt order with original eventId and tries++ (no re-execution)', async () => {
  const h = setup();
  h.outbox.reversePending = true; // pendingAll order is deliberately reversed: manager must sort by createdAt
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];

  // while the transport is down, sendAppend rejects; frames stay persisted
  h.connection.sendImpl = () => {
    throw new Error('socket offline');
  };
  assert.equal(call.reportProgress('p1'), true);
  assert.equal(call.reportProgress('p2'), true);
  assert.equal(call.reportProgress('p3', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 3);
  assert.equal(call.signal.aborted, false, 'transport failure never aborts the executor');
  assert.equal(h.tasks.byDelegation('d1').status, 'running');

  const [p1, p2, p3] = h.connection.sent;
  // p1 gets acked before the reconnect -> must NOT be replayed
  ack(h.connection, p1.eventId);
  await drain(h.manager);
  assert.deepEqual(h.outbox.all().map((f) => f.eventId), [p2.eventId, p3.eventId]);

  // final result completed while still offline: persisted, not delivered
  call.resolve({ status: 'completed', result: '最终结果' });
  await drain(h.manager);
  assert.equal(call.signal.aborted, false);
  assert.equal(h.tasks.byDelegation('d1').status, 'completed');
  assert.equal(h.tasks.byDelegation('d1').result, '最终结果');
  assert.equal(h.connection.sent.length, 4);
  const final = h.connection.sent[3];
  assert.equal(final.status, 'completed');
  assert.equal(final.kind, 'commentary');
  assert.equal(final.content, '最终结果');
  assert.equal(h.connection.sent.length, 4, 'final was attempted while offline but is not delivered until reconnect');
  assert.equal(h.outbox.all().length, 3);

  // transport is back: same MOSS session id restored
  h.connection.sendImpl = null;
  const marker = h.shared.length;
  reconnectSame(h.connection, 'moss-1');
  await drain(h.manager);

  const replayed = h.connection.sent.slice(4);
  assert.deepEqual(
    replayed.map((f) => f.eventId),
    [p2.eventId, p3.eventId, final.eventId],
    'replayed in createdAt order (even though pendingAll returned reverse order) with the original event ids',
  );
  assert.deepEqual(replayed.map((f) => f.content), ['p2', 'p3', '最终结果']);
  assert.deepEqual(replayed.map((f) => f.kind), ['thinking', 'commentary', 'commentary']);
  assert.deepEqual(replayed.map((f) => f.status), ['in_progress', 'in_progress', 'completed']);
  assert.ok(!replayed.some((f) => f.eventId === p1.eventId), 'acked frame not replayed');

  // tries incremented and persisted BEFORE each replay send; content/eventId unchanged
  const afterReplay = h.outbox.all();
  assert.deepEqual(
    afterReplay.sort((a, b) => a.createdAt - b.createdAt).map((f) => f.tries),
    [2, 2, 2],
  );
  for (const frame of replayed) {
    const persisted = h.outbox.byEventId(frame.eventId);
    assert.equal(persisted.tries, 2);
    assert.equal(persisted.content, frame.content);
    const order = h.shared
      .slice(marker)
      .filter((e) => e.eventId === frame.eventId && (e.op === 'append' || e.op === 'sendAppend'))
      .map((e) => `${e.source}:${e.op}`);
    assert.deepEqual(order, ['outbox:append', 'connection:sendAppend'], `tries persisted before replay send for ${frame.eventId}`);
  }

  // task was never re-executed
  assert.equal(h.executor.calls.length, 1);

  // ack all -> outbox empty; another same-session reconnect sends nothing
  for (const frame of replayed) ack(h.connection, frame.eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
  const countAfterAcks = h.connection.sent.length;
  reconnectSame(h.connection, 'moss-1');
  await drain(h.manager);
  assert.equal(h.connection.sent.length, countAfterAcks, 'nothing left to replay');
});

test('offline disconnect: executor keeps running, frames persist, final/result land locally, reconnect replays both without re-running', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1', 'long task'));
  await drain(h.manager);
  const call = h.executor.calls[0];

  // call state becomes offline; sendAppend rejects
  h.connection.emit('state', 'offline');
  h.connection.sendImpl = () => Promise.reject(new Error('not connected'));
  assert.equal(call.reportProgress('断线期间的进度', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(call.signal.aborted, false);
  assert.equal(h.tasks.byDelegation('d1').status, 'running');
  assert.equal(h.outbox.all().length, 1);
  assert.equal(h.outbox.all()[0].content, '断线期间的进度');

  // executor finishes while still offline
  call.resolve({ status: 'completed', result: '断线期间完成的结果' });
  await drain(h.manager);
  assert.equal(call.signal.aborted, false);
  let task = h.tasks.byDelegation('d1');
  assert.equal(task.status, 'completed');
  assert.equal(task.result, '断线期间完成的结果');
  const pending = h.outbox.all().sort((a, b) => a.createdAt - b.createdAt);
  assert.equal(pending.length, 2);
  assert.equal(pending[0].content, '断线期间的进度');
  assert.equal(pending[0].status, 'in_progress');
  assert.equal(pending[1].content, '断线期间完成的结果');
  assert.equal(pending[1].status, 'completed');
  assert.equal(h.executor.calls.length, 1);

  // reconnect: both frames replayed in order, same event ids, tries 2; task not re-executed
  h.connection.sendImpl = null;
  const before = h.connection.sent.length;
  reconnectSame(h.connection);
  await drain(h.manager);
  const replayed = h.connection.sent.slice(before);
  assert.deepEqual(replayed.map((f) => f.eventId), pending.map((f) => f.eventId));
  assert.deepEqual(replayed.map((f) => f.content), ['断线期间的进度', '断线期间完成的结果']);
  assert.equal(h.executor.calls.length, 1, 'no re-execution after reconnect');
  assert.equal(h.tasks.byDelegation('d1').status, 'completed');
  assert.equal(h.tasks.byDelegation('d1').result, '断线期间完成的结果');
  for (const frame of replayed) {
    assert.equal(h.outbox.byEventId(frame.eventId).tries, 2);
    ack(h.connection, frame.eventId);
  }
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
});

test('releaseReplay race: a held frame sent by its own path after release is not resent by _resendPending (no duplicate event_id); a frame in flight on the old socket is replayed once', async () => {
  const shared = [];
  const outbox = new GatedOutbox(shared);
  const h = setup({ outbox, shared });
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];

  // Frame #1 was sent on the old socket and is still unacked when the socket drops.
  assert.equal(call.reportProgress('before disconnect'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 1);
  const oldEventId = h.connection.sent[0].eventId;
  assert.equal(h.outbox.byEventId(oldEventId).tries, 1);

  // Same-session reattach: 'attached' arms the replay barrier; the paired
  // 'reconnected' is a no-op while the barrier is armed.
  h.connection.emit('attached', { sessionId: 'moss-1', requestedSessionId: 'moss-1', sameSession: true });
  h.connection.emit('reconnected', { sessionId: 'moss-1', sameSession: true });
  assert.equal(h.manager.replayHeld(), true);
  assert.equal(h.connection.sent.length, 1, 'nothing replayed before releaseReplay()');

  // Frame #2 arrives while the barrier is armed. Pause its outbox.append so
  // releaseReplay() runs while its own _persistAndSendNow() path is yielding;
  // after the release that path resumes with holdReplay=false and sends it.
  const gate = outbox.armGate((frame) => frame.content === 'racing frame after release');
  assert.equal(call.reportProgress('racing frame after release'), true);
  await gate.entered;
  h.manager.releaseReplay();
  assert.equal(h.manager.replayHeld(), false);
  gate.release();
  await drain(h.manager, 12);

  const sent = h.connection.sentFor('d1');
  const racing = sent.filter((frame) => frame.content === 'racing frame after release');
  assert.equal(racing.length, 1, 'frame sent by its own path must not be resent with the same event_id by _resendPending');
  assert.equal(h.outbox.all().find((f) => f.content === 'racing frame after release').tries, 1, 'own-path frame keeps tries=1 (never replayed)');
  assert.equal(shared.filter((e) => e.op === 'sendAppend' && e.eventId === racing[0].eventId).length, 1);

  // The old frame had inFlight cleared on attach, so it is replayed exactly once.
  const oldSends = sent.filter((frame) => frame.eventId === oldEventId);
  assert.equal(oldSends.length, 2, 'old in-flight frame: original send + exactly one replay on the new socket');
  assert.equal(oldSends[1].content, 'before disconnect');
  assert.equal(h.outbox.byEventId(oldEventId).tries, 2, 'replayed old frame tries incremented once (1 -> 2)');
  assert.equal(sent.length, 3, 'exactly: old original, racing own-path send, old replay');

  // Late acks clear both frames; no further duplicates are produced.
  ack(h.connection, oldEventId);
  ack(h.connection, racing[0].eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
  h.manager.dispose();
});

test('new MOSS session (reconnected sameSession=false): old frames are NOT replayed, needs-summary is emitted, tasks keep running locally, new delegations work', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1', 'old one'));
  await drain(h.manager);
  const call1 = h.executor.calls[0];
  h.connection.emit('delegation-created', created('d2', 'old two')); // queued, no frames yet
  await drain(h.manager);
  assert.equal(call1.reportProgress('旧会话进度1'), true);
  assert.equal(call1.reportProgress('旧会话进度2'), true);
  await drain(h.manager);
  const [p1, p2] = h.connection.sent;
  ack(h.connection, p1.eventId); // one acked, one pending
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 1);
  const tasksBefore = h.tasks.all();
  const taskId1 = tasksBefore.find((t) => t.delegationId === 'd1').taskId;
  const taskId2 = tasksBefore.find((t) => t.delegationId === 'd2').taskId;
  const sentBeforeBoundary = h.connection.sent.length;
  assert.equal(sentBeforeBoundary, 2);

  // the server assigned a different session id on reattach
  reconnectNew(h.connection, 'moss-NEW');
  await drain(h.manager);

  assert.equal(h.connection.sent.length, sentBeforeBoundary, 'old-delegation frames are never replayed into the new session');
  assert.equal(h.events.needsSummary.length, 1);
  assert.deepEqual([...h.events.needsSummary[0].taskIds].sort(), [taskId1, taskId2].sort());
  assert.equal(h.executor.calls[0].signal.aborted, false, 'running executor is not aborted by a session change');
  assert.equal(h.tasks.byDelegation('d1').status, 'running');
  assert.equal(h.tasks.byDelegation('d2').status, 'queued');
  assert.deepEqual(h.outbox.all().map((f) => f.eventId), [p2.eventId], 'pending old receipt kept locally');

  // progress produced after the session change is persisted to the outbox but never sent
  assert.equal(call1.reportProgress('旧任务在新会话期间的进度'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentBeforeBoundary);
  const d1Frames = h.outbox.byDelegation('d1');
  assert.equal(d1Frames.length, 2);
  assert.ok(d1Frames.some((f) => f.content === '旧任务在新会话期间的进度'));
  assert.equal(h.events.needsSummary.length, 1, 'task was already reported, no duplicate needs-summary');
  assert.deepEqual(h.tasks.byDelegation('d1').progress.map((p) => p.text), [
    '旧会话进度1',
    '旧会话进度2',
    '旧任务在新会话期间的进度',
  ]);

  // d1 completes after the session change: final receipt persisted, not sent
  call1.resolve({ status: 'completed', result: '旧任务在断线期间完成' });
  await drain(h.manager);
  let task1 = h.tasks.byDelegation('d1');
  assert.equal(task1.status, 'completed');
  assert.equal(task1.result, '旧任务在断线期间完成');
  assert.equal(h.connection.sent.length, sentBeforeBoundary);
  const final1 = h.outbox.byDelegation('d1').find((f) => f.status === 'completed');
  assert.ok(final1, 'final receipt stored locally');
  assert.equal(final1.content, '旧任务在断线期间完成');
  assert.equal(h.events.needsSummary.length, 1);

  // queued old-session task d2 still runs locally (decoupling), its frames are persisted not sent
  assert.equal(h.executor.calls.length, 2);
  const call2 = h.executor.calls[1];
  assert.equal(call2.delegationId, 'd2');
  assert.equal(call2.reportProgress('旧任务2进度'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentBeforeBoundary);
  assert.equal(h.outbox.byDelegation('d2').length, 1);
  call2.resolve({ status: 'completed', result: '旧任务2结果' });
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d2').status, 'completed');
  assert.equal(h.connection.sent.length, sentBeforeBoundary);
  assert.equal(h.outbox.byDelegation('d2').length, 2);
  assert.equal(h.events.needsSummary.length, 1);

  // a delegation created on the new session is delivered normally
  h.connection.emit('delegation-created', created('d3-new', 'new session task'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 3);
  const call3 = h.executor.calls[2];
  assert.equal(call3.delegationId, 'd3-new');
  assert.equal(call3.signal.aborted, false);
  assert.equal(call3.reportProgress('新会话进度'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentBeforeBoundary + 1);
  assert.equal(h.connection.sent.at(-1).delegationId, 'd3-new');
  assert.equal(h.connection.sent.at(-1).content, '新会话进度');
  call3.resolve({ status: 'completed', result: '新会话结果' });
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentBeforeBoundary + 2);
  assert.equal(h.connection.sent.at(-1).content, '新会话结果');
  assert.equal(h.connection.sent.at(-1).status, 'completed');

  // even a later sameSession=true reconnect never replays the abandoned delegations;
  // only the new-session task's own unacked frames (d3-new) are replayed with their original eventIds
  const d3Original = h.connection.sent.slice(sentBeforeBoundary);
  reconnectSame(h.connection, 'moss-NEW');
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentBeforeBoundary + 4);
  for (const frame of h.connection.sent.slice(sentBeforeBoundary)) {
    assert.equal(frame.delegationId, 'd3-new');
  }
  const d3Replayed = h.connection.sent.slice(sentBeforeBoundary + 2);
  assert.deepEqual(
    d3Replayed.map((f) => f.eventId),
    d3Original.map((f) => f.eventId),
    'new-session delegation frames replay with their original event ids',
  );
  // ack new-session frames -> only the old undelivered receipts remain
  ack(h.connection, d3Replayed[0].eventId);
  ack(h.connection, d3Replayed[1].eventId);
  await drain(h.manager);
  assert.ok(h.outbox.all().every((f) => f.delegationId === 'd1' || f.delegationId === 'd2'));
  // d1: pending progress p2 + post-change progress + final; d2: progress + final
  assert.equal(h.outbox.byDelegation('d1').length, 3);
  assert.equal(h.outbox.byDelegation('d2').length, 2);
  assert.equal(h.outbox.all().length, 5);
});

test('session-changed event behaves as a session boundary: no replay of old delegations, needs-summary once, later frames persisted not sent', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  assert.equal(call.reportProgress('p1'), true);
  assert.equal(call.reportProgress('p2'), true);
  await drain(h.manager);
  const [p1, p2] = h.connection.sent;
  ack(h.connection, p1.eventId);
  await drain(h.manager);
  const taskId = h.tasks.byDelegation('d1').taskId;
  const sentBefore = h.connection.sent.length;

  h.connection.emit('session-changed', { requested: 'moss-1', actual: 'moss-2' });
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentBefore, 'pending old frame not replayed after session-changed');
  assert.equal(h.events.needsSummary.length, 1);
  assert.deepEqual(h.events.needsSummary[0], { taskIds: [taskId] });

  // a second session-changed does not duplicate the already-reported task id
  h.connection.emit('session-changed', { requested: 'moss-2', actual: 'moss-3' });
  await drain(h.manager);
  assert.equal(h.events.needsSummary.length, 1);
  assert.equal(h.connection.sent.length, sentBefore);

  // same-session reconnect of the new session still must not replay the old delegation frame
  reconnectSame(h.connection, 'moss-2');
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentBefore);

  // new frames for the abandoned delegation are persisted but not sent, no extra needs-summary
  assert.equal(call.reportProgress('p3 after change'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentBefore);
  assert.equal(h.events.needsSummary.length, 1);
  assert.ok(h.outbox.byDelegation('d1').some((f) => f.content === 'p3 after change'));

  call.resolve({ status: 'completed', result: 'done after change' });
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'completed');
  assert.equal(h.tasks.byDelegation('d1').result, 'done after change');
  assert.equal(h.connection.sent.length, sentBefore);
  assert.ok(h.outbox.byDelegation('d1').some((f) => f.status === 'completed' && f.content === 'done after change'));
  assert.equal(h.events.needsSummary.length, 1);
});

test('needs-summary is emitted for a task that finishes after the session boundary without earlier pending frames; later frames from an abandoned delegation trigger it once', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  assert.equal(call.reportProgress('p1'), true);
  await drain(h.manager);
  const p1 = h.connection.sent[0];
  ack(h.connection, p1.eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
  const taskId = h.tasks.byDelegation('d1').taskId;

  // boundary while the task is still running with no pending frames: non-terminal task is reported
  h.connection.emit('session-changed', {});
  await drain(h.manager);
  assert.deepEqual(h.events.needsSummary, [{ taskIds: [taskId] }]);

  // a brand-new delegation created on the new session belongs to the new session; it is reported normally
  h.connection.emit('delegation-created', created('d2'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1, 'd2 queued behind d1');
});

test('no-target failed final frame stays in the outbox: replayed on same-session reconnect, never sent after session change, still visible for summary', async () => {
  const h = setup({ target: null });
  h.connection.emit('delegation-created', created('dlg-none'));
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 1);
  const original = h.connection.sent[0];
  assert.equal(h.outbox.all().length, 1);

  // same session restored -> failed final replayed with the same eventId, tries 2
  reconnectSame(h.connection);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 2);
  assert.equal(h.connection.sent[1].eventId, original.eventId);
  assert.equal(h.connection.sent[1].content, NO_TARGET_MESSAGE);
  assert.equal(h.connection.sent[1].status, 'failed');
  assert.equal(h.outbox.all()[0].tries, 2);

  // new session -> abandoned; frame is kept (not deleted) for local visibility, no replay, no task to summarize
  h.connection.emit('session-changed', {});
  await drain(h.manager);
  assert.equal(h.events.needsSummary.length, 0, 'no TaskRecord exists for this failed delegation');
  assert.equal(h.outbox.all().length, 1);
  assert.equal(h.outbox.all()[0].content, NO_TARGET_MESSAGE);
  const sentBefore = h.connection.sent.length;
  reconnectSame(h.connection, 'moss-new');
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentBefore);
  assert.equal(h.outbox.all().length, 1);

  // acked later (e.g. server duplicate) it is removed normally
  ack(h.connection, original.eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
});

// ---------------------------------------------------------------------------
// 7. Cancellation
// ---------------------------------------------------------------------------

test('queued task cancellation: cancelTask sends session.delegation.cancel; echoed cancelled removes it before it ever runs; final cancelled is best-effort and delegation_terminal cleans it', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1', 'running'));
  h.connection.emit('delegation-created', created('d2', 'queued'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);
  assert.equal(h.tasks.byDelegation('d2').status, 'queued');
  const taskId2 = h.tasks.byDelegation('d2').taskId;

  // user asks to cancel the queued task -> only the cancel request is sent before the echo
  assert.equal(await h.manager.cancelTask(taskId2), true);
  assert.deepEqual(h.connection.cancelRequests, ['d2']);
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d2').status, 'queued', 'not cancelled until the server echoes');
  assert.equal(h.executor.calls.length, 1);

  const updatesBefore = h.events.taskUpdated.length;
  cancelled(h.connection, 'd2', 'cancelled_by_user');
  // queued task is removed synchronously: a later-created delegation can take the free slot
  h.connection.emit('delegation-created', created('d3', 'next'));
  await drain(h.manager);

  assert.equal(h.executor.calls.length, 1, 'cancelled queued task never runs; d3 still waits behind d1');
  const task2 = h.tasks.byDelegation('d2');
  assert.equal(task2.status, 'cancelled');
  assert.equal(task2.result, CANCELLED_FALLBACK_MESSAGE);
  assert.ok(task2.updatedAt > task2.createdAt);
  assert.ok(h.events.taskUpdated.length > updatesBefore);
  assert.equal(h.events.taskUpdated.at(-1).taskId, h.tasks.byDelegation('d3').taskId, 'd3 queued update follows d2 cancelled update');
  assert.ok(h.events.taskUpdated.slice(updatesBefore).some((t) => t.taskId === taskId2 && t.status === 'cancelled'));

  // final cancelled was attempted as commentary failed (persisted before send)
  const d2Sent = h.connection.sentFor('d2');
  assert.equal(d2Sent.length, 1);
  assert.equal(d2Sent[0].kind, 'commentary');
  assert.equal(d2Sent[0].status, 'failed');
  assert.equal(d2Sent[0].content, CANCELLED_FALLBACK_MESSAGE);
  assert.equal(h.outbox.byDelegation('d2').length, 1);
  assert.deepEqual(persistSendOrder(h.shared, d2Sent[0].eventId), ['outbox:append', 'connection:sendAppend']);

  // server already considers the delegation terminal -> rejection removes the frame locally, task stays cancelled
  reject(h.connection, d2Sent[0].eventId, 'delegation_terminal');
  await drain(h.manager);
  assert.equal(h.outbox.byDelegation('d2').length, 0);
  assert.equal(h.tasks.byDelegation('d2').status, 'cancelled');
  assert.equal(h.tasks.byDelegation('d2').result, CANCELLED_FALLBACK_MESSAGE);
  const sentAfterReject = h.connection.sent.length;

  // duplicate cancelled event for the already-terminal task is ignored
  cancelled(h.connection, 'd2');
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentAfterReject);
  assert.equal(h.tasks.byDelegation('d2').status, 'cancelled');

  // d1 completes -> d3 (not d2) runs next; d2 never executed
  h.executor.calls[0].resolve({ status: 'completed', result: 'r1' });
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 2);
  assert.equal(h.executor.calls[1].delegationId, 'd3');
  assert.equal(h.tasks.byDelegation('d2').status, 'cancelled');
});

test('running task cancellation: cancelTask -> echoed delegation-cancelled aborts signal with TASK_CANCELLED, executor returned -> cancelled + failed final, terminal rejection stays local', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1', 'slow task'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  const taskId = h.tasks.byDelegation('d1').taskId;
  assert.equal(call.signal.aborted, false);

  assert.equal(await h.manager.cancelTask(taskId), true);
  assert.deepEqual(h.connection.cancelRequests, ['d1']);
  await drain(h.manager);
  assert.equal(call.signal.aborted, false, 'abort only after the server echoes cancelled');
  assert.equal(h.tasks.byDelegation('d1').status, 'running');
  assert.equal(call.reportProgress('still running'), true);
  await drain(h.manager);
  const progressFrame = h.connection.sent[0];
  assert.equal(progressFrame.content, 'still running');
  ack(h.connection, progressFrame.eventId);
  await drain(h.manager);

  cancelled(h.connection, 'd1', 'cancelled_by_user');
  // the abort is synchronous in the event handler
  assert.equal(call.signal.aborted, true);
  assert.equal(call.signal.reason.code, TASK_CANCELLED_CODE);
  assert.equal(call.signal.reason.name, 'LiveError');
  assert.equal(call.signal.reason.message, 'TASK_CANCELLED');
  assert.equal(call.signal.reason.reason, 'cancelled_by_user');
  assert.equal(isTaskCancelledError(call.signal.reason), true);
  // no progress is emitted after cancellation was requested
  assert.equal(call.reportProgress('late progress', { spoken: true }), false);
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'running', 'terminal state is set once the executor returns');
  assert.equal(h.connection.sent.length, 1);

  // executor observes the abort and settles as cancelled
  call.resolve({ status: 'cancelled' });
  await drain(h.manager);
  const task = h.tasks.byDelegation('d1');
  assert.equal(task.status, 'cancelled');
  assert.equal(task.result, CANCELLED_FALLBACK_MESSAGE);
  assert.equal(h.events.taskUpdated.at(-1).status, 'cancelled');
  assert.equal(h.connection.sent.length, 2);
  const final = h.connection.sent[1];
  assert.equal(final.kind, 'commentary');
  assert.equal(final.status, 'failed');
  assert.equal(final.content, CANCELLED_FALLBACK_MESSAGE);
  assert.equal(h.outbox.byDelegation('d1').length, 1);

  // server rejects the final after cancel -> frame removed, task remains cancelled locally, no fatal
  reject(h.connection, final.eventId, 'delegation_terminal');
  await drain(h.manager);
  assert.equal(h.outbox.byDelegation('d1').length, 0);
  assert.equal(h.tasks.byDelegation('d1').status, 'cancelled');
  assert.equal(h.tasks.byDelegation('d1').result, CANCELLED_FALLBACK_MESSAGE);
  const sentAfterFinal = h.connection.sent.length;

  // late/duplicate events and API calls after the terminal state are harmless
  cancelled(h.connection, 'd1');
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentAfterFinal);
  assert.equal(await h.manager.cancelTask(taskId), false);
  assert.equal(await h.manager.cancelTask('vt-does-not-exist'), false);
  assert.deepEqual(h.connection.cancelRequests, ['d1']);
});

test('executor rejecting after the TASK_CANCELLED abort is recorded as cancelled; cancelTask reports false when the connection refuses or throws', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  const taskId = h.tasks.byDelegation('d1').taskId;

  // connection refuses to send the cancel request (e.g. offline): cancelTask returns false, nothing is aborted
  h.connection.cancelImpl = () => false;
  assert.equal(await h.manager.cancelTask(taskId), false);
  assert.equal(call.signal.aborted, false);
  assert.equal(h.tasks.byDelegation('d1').status, 'running');

  // connection throws: cancelTask returns false, still nothing aborted
  h.connection.cancelImpl = () => {
    throw new Error('socket closed');
  };
  assert.equal(await h.manager.cancelTask(taskId), false);
  assert.equal(call.signal.aborted, false);

  // works again -> echo -> abort
  h.connection.cancelImpl = null;
  assert.equal(await h.manager.cancelTask(taskId), true);
  cancelled(h.connection, 'd1', 'cancelled_by_user');
  assert.equal(call.signal.aborted, true);

  // executor rejects with the TASK_CANCELLED error (as the official bridge does)
  const err = createTaskCancelledError('cancelled_by_user');
  assert.equal(isTaskCancelledError(err), true);
  call.reject(err);
  await drain(h.manager);
  const task = h.tasks.byDelegation('d1');
  assert.equal(task.status, 'cancelled');
  assert.equal(task.uncertainty, undefined, 'an aborted executor rejection is a cancellation, not a failure');
  assert.equal(task.result, CANCELLED_FALLBACK_MESSAGE);
  assert.equal(h.connection.sent.at(-1).content, CANCELLED_FALLBACK_MESSAGE);
  assert.equal(h.connection.sent.at(-1).status, 'failed');
});

// ---------------------------------------------------------------------------
// 8. delegation_terminal on progress (transport terminal, local execution continues)
// ---------------------------------------------------------------------------

test('delegation_terminal on a progress frame: all pending frames of that delegation are dropped, no further sends/progress, local executor is NOT aborted, result recorded without a final frame', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1', 'long task'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  assert.equal(call.reportProgress('p1'), true);
  assert.equal(call.reportProgress('p2', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 2);
  const [p1, p2] = h.connection.sent;
  assert.equal(h.outbox.byDelegation('d1').length, 2);
  const taskId = h.tasks.byDelegation('d1').taskId;

  // the server says the delegation is already terminal
  reject(h.connection, p1.eventId, 'delegation_terminal');
  await drain(h.manager);
  assert.equal(h.outbox.byDelegation('d1').length, 0, 'all pending frames of the terminal delegation are removed, incl. p2');
  assert.equal(call.signal.aborted, false, 'executor is not aborted by a server-side terminal delegation');
  assert.equal(h.tasks.byDelegation('d1').status, 'running');

  // late progress is refused locally and never persisted or sent
  assert.equal(call.reportProgress('p3 too late'), false);
  assert.equal(call.reportProgress('p3 too late', { spoken: true }), false);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 2);
  assert.equal(h.outbox.byDelegation('d1').length, 0);
  assert.deepEqual(h.tasks.byDelegation('d1').progress.map((p) => p.text), ['p1', 'p2']);

  // the executor finishes locally; the record is stored, the final frame is not produced/sent
  call.resolve({ status: 'completed', result: 'local result only' });
  await drain(h.manager);
  const task = h.tasks.byDelegation('d1');
  assert.equal(task.taskId, taskId);
  assert.equal(task.status, 'completed');
  assert.equal(task.result, 'local result only');
  assert.equal(h.connection.sent.length, 2);
  assert.equal(h.outbox.byDelegation('d1').length, 0);
  assert.equal(h.events.taskUpdated.at(-1).status, 'completed');

  // ack of the rejected frames or a later reconnect never causes more sends
  ack(h.connection, p2.eventId);
  reconnectSame(h.connection);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 2);
  assert.equal(h.outbox.all().length, 0);
  assert.equal(h.executor.calls.length, 1);
});

// ---------------------------------------------------------------------------
// 8b. Executor-reported intermediate status (onStatus) + executor-owned task fields
// ---------------------------------------------------------------------------

test('onStatus(waiting_user/running) persists intermediate status without affecting queue or appends; executor-owned rpcId/turn are preserved', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1', 'interactive task'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  assert.equal(typeof call.onStatus, 'function', 'manager supplies onStatus');
  const taskId = h.tasks.byDelegation('d1').taskId;

  // executor records its prompt/turn attribution on the shared TaskRecord
  call.task.rpcId = 'voice-11111111-2222-3333-4444-555555555555';
  call.onStatus('waiting_user', 'approval pending');
  await drain(h.manager);

  let task = h.tasks.byDelegation('d1');
  assert.equal(task.status, 'waiting_user');
  assert.equal(task.rpcId, 'voice-11111111-2222-3333-4444-555555555555', 'rpcId preserved by manager upsert');
  assert.equal(h.events.taskUpdated.at(-1).status, 'waiting_user');
  assert.equal(h.executor.calls.length, 1);

  // waiting_user is not terminal: progress is still accepted, persisted and sent
  assert.equal(call.reportProgress('需要你处理一个审批', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 1);
  assert.equal(h.connection.sent[0].status, 'in_progress');
  assert.equal(h.connection.sent[0].kind, 'commentary');
  assert.equal(h.connection.sent[0].content, '需要你处理一个审批');
  assert.equal(h.tasks.byDelegation('d1').status, 'waiting_user');

  // it still occupies the single execution slot: a new delegation waits in the queue
  h.connection.emit('delegation-created', created('d2', 'queued behind waiting task'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);
  assert.equal(h.tasks.byDelegation('d2').status, 'queued');

  // blocked interaction resolved: executor reports running again; turn attribution arrives
  call.task.turn = 7;
  call.onStatus('running');
  await drain(h.manager);
  task = h.tasks.byDelegation('d1');
  assert.equal(task.status, 'running');
  assert.equal(task.rpcId, 'voice-11111111-2222-3333-4444-555555555555');
  assert.equal(task.turn, 7, 'turn preserved by manager upsert');
  assert.equal(h.events.taskUpdated.at(-1).status, 'running');

  // unsupported statuses from the executor are ignored
  const updatesBefore = h.events.taskUpdated.length;
  call.onStatus('queued');
  call.onStatus('completed');
  call.onStatus('failed');
  call.onStatus('cancelled');
  call.onStatus('ambiguous');
  call.onStatus('weird');
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'running');
  assert.equal(h.events.taskUpdated.length, updatesBefore);

  // waiting_credential is also an accepted intermediate state
  call.onStatus('waiting_credential', 'needs credential');
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'waiting_credential');
  call.onStatus('running');
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'running');

  // terminal settlement still owns the final status; rpcId/turn are stored with it; late onStatus ignored
  call.reportProgress('恢复了，继续处理');
  call.resolve({ status: 'completed', result: 'all good' });
  await drain(h.manager);
  task = h.tasks.byDelegation('d1');
  assert.equal(task.status, 'completed');
  assert.equal(task.result, 'all good');
  assert.equal(task.rpcId, 'voice-11111111-2222-3333-4444-555555555555');
  assert.equal(task.turn, 7);
  const updatesAfterTerminal = h.events.taskUpdated.length;
  call.onStatus('waiting_user');
  call.onStatus('running');
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'completed');
  assert.equal(h.events.taskUpdated.length, updatesAfterTerminal);

  // d2 now starts
  assert.equal(h.executor.calls.length, 2);
  assert.equal(h.executor.calls[1].delegationId, 'd2');
  assert.equal(h.tasks.byDelegation('d2').status, 'running');

  // a cancellation request stops onStatus from changing the status while the executor unwinds
  h.manager.cancelTask(h.tasks.byDelegation('d2').taskId);
  cancelled(h.connection, 'd2');
  h.executor.calls[1].onStatus('waiting_user');
  assert.equal(h.tasks.byDelegation('d2').status, 'running');
  await drain(h.manager);
});

// ---------------------------------------------------------------------------
// 9. Executor outcome mapping
// ---------------------------------------------------------------------------

test('executor outcomes: throw -> failed(uncertainty), ambiguous, empty fallbacks, invalid, completed result; final frame statuses/texts', async () => {
  const executor = createExecutor((call) => {
    switch (call.task.objective) {
      case 'throw':
        throw new Error('boom');
      case 'reject':
        return Promise.reject(new Error('async boom'));
      case 'ambig':
        return { status: 'ambiguous', uncertainty: '无法确认结果归属' };
      case 'empty-complete':
        return { status: 'completed' };
      case 'empty-fail':
        return { status: 'failed' };
      case 'invalid':
        return { status: 'weird' };
      case 'reject-undef':
        return Promise.reject(undefined);
      default:
        return { status: 'completed', result: 'ok:done' };
    }
  });
  const h = setup({ executor });
  const cases = [
    ['throw', 'failed', 'boom', 'boom'],
    ['reject', 'failed', 'async boom', 'async boom'],
    ['reject-undef', 'failed', 'undefined', 'undefined'],
    ['ambig', 'ambiguous', '无法确认结果归属', '无法确认结果归属'],
    ['empty-complete', 'completed', COMPLETED_FALLBACK_MESSAGE, undefined],
    ['empty-fail', 'failed', FAILED_FALLBACK_MESSAGE, undefined],
    ['invalid', 'failed', '执行器返回了无效结果', '执行器返回了无效结果'],
    ['complete', 'completed', 'ok:done', undefined],
  ];
  for (const [objective, expectedStatus, expectedContent, expectedUncertainty] of cases) {
    const delegationId = `dlg-${objective}`;
    h.connection.emit('delegation-created', created(delegationId, objective));
    await drain(h.manager);
    const task = h.tasks.byDelegation(delegationId);
    assert.equal(task.status, expectedStatus, `${objective}: task status`);
    assert.equal(task.objective, objective);
    if (expectedUncertainty !== undefined) {
      assert.equal(task.uncertainty, expectedUncertainty, `${objective}: uncertainty`);
    } else {
      assert.equal(task.uncertainty, undefined, `${objective}: no uncertainty`);
    }
    if (expectedStatus === 'completed') {
      assert.equal(task.result, objective === 'complete' ? 'ok:done' : undefined, `${objective}: result field`);
    } else if (expectedStatus === 'ambiguous') {
      assert.equal(task.result, undefined);
    }
    const finals = h.connection.sentFor(delegationId);
    assert.equal(finals.length, 1, `${objective}: exactly one final frame`);
    assert.equal(finals[0].kind, 'commentary');
    assert.equal(finals[0].status, expectedStatus === 'completed' ? 'completed' : 'failed', `${objective}: final frame status`);
    assert.equal(finals[0].content, expectedContent, `${objective}: final content`);
    assert.equal(finals[0].status === 'completed' || expectedStatus !== 'completed', true);
    assert.equal(h.outbox.byDelegation(delegationId).length, 1);
    assert.notEqual(finals[0].status, 'in_progress');
    // ack the final so the outbox stays clean
    ack(h.connection, finals[0].eventId);
    await drain(h.manager);
  }
  assert.equal(h.executor.calls.length, cases.length);
  const allTasks = h.tasks.all();
  assert.equal(allTasks.length, cases.length);
});

test('soft attribution warning: completed outcome delivers warning + original result in the final commentary, keeps task.result raw, and ignores warnings on non-completed statuses', async () => {
  const WARNING = '注意：任务运行期间检测到本任务之外的输入，以下结果可能包含归属不确定的文本。';
  const longResult = '结'.repeat(1500);
  const executor = createExecutor((call) => {
    switch (call.task.objective) {
      case 'warned':
        return { status: 'completed', result: '原始最终结果正文', attributionWarning: WARNING, attributionSources: ['agent-message', 'user(rpcId=voice-foreign-777)'] };
      case 'warned-empty':
        return { status: 'completed', attributionWarning: WARNING };
      case 'warned-long':
        return { status: 'completed', result: longResult, attributionWarning: WARNING };
      case 'warned-ambiguous':
        return { status: 'ambiguous', result: '部分文本', uncertainty: '无法确认结果归属', attributionWarning: WARNING };
      case 'warned-failed':
        return { status: 'failed', uncertainty: '执行失败原因', attributionWarning: WARNING };
      case 'warned-cancelled':
        return { status: 'cancelled', result: '部分文本', uncertainty: '已取消', attributionWarning: WARNING };
      default:
        return { status: 'completed', result: '普通完成' };
    }
  });
  const h = setup({ executor });
  const cases = [
    {
      objective: 'warned', taskStatus: 'completed', frameStatus: 'completed',
      taskResult: '原始最终结果正文', taskUncertainty: undefined, warning: WARNING,
      content: `${WARNING}\n\n原始最终结果正文`, sources: ['agent-message', 'user(rpcId=voice-foreign-777)'],
    },
    {
      objective: 'warned-empty', taskStatus: 'completed', frameStatus: 'completed',
      taskResult: undefined, taskUncertainty: undefined, warning: WARNING,
      content: `${WARNING}\n\n${COMPLETED_FALLBACK_MESSAGE}`, sources: undefined,
    },
    {
      objective: 'warned-long', taskStatus: 'completed', frameStatus: 'completed',
      taskResult: longResult, taskUncertainty: undefined, warning: WARNING,
      content: `${WARNING}\n\n${longResult}`, sources: undefined,
    },
    {
      objective: 'warned-ambiguous', taskStatus: 'ambiguous', frameStatus: 'failed',
      taskResult: '部分文本', taskUncertainty: '无法确认结果归属', warning: undefined,
      content: '无法确认结果归属', sources: undefined,
    },
    {
      objective: 'warned-failed', taskStatus: 'failed', frameStatus: 'failed',
      taskResult: undefined, taskUncertainty: '执行失败原因', warning: undefined,
      content: '执行失败原因', sources: undefined,
    },
    {
      objective: 'warned-cancelled', taskStatus: 'cancelled', frameStatus: 'failed',
      taskResult: '部分文本', taskUncertainty: '已取消', warning: undefined,
      content: '部分文本', sources: undefined,
    },
    {
      objective: 'plain', taskStatus: 'completed', frameStatus: 'completed',
      taskResult: '普通完成', taskUncertainty: undefined, warning: undefined,
      content: '普通完成', sources: undefined,
    },
  ];
  for (const item of cases) {
    const delegationId = `dlg-${item.objective}`;
    h.connection.emit('delegation-created', created(delegationId, item.objective));
    await drain(h.manager);
    const task = h.tasks.byDelegation(delegationId);
    assert.equal(task.status, item.taskStatus, `${item.objective}: task status`);
    assert.equal(task.result, item.taskResult, `${item.objective}: raw task.result unchanged`);
    assert.equal(task.uncertainty, item.taskUncertainty, `${item.objective}: uncertainty`);
    assert.equal(task.attributionWarning, item.warning, `${item.objective}: persisted attributionWarning`);
    if (item.warning === undefined) {
      assert.equal('attributionWarning' in task, false, `${item.objective}: no warning field on non-completed/plain tasks`);
    }
    if (item.sources !== undefined) {
      assert.deepEqual(task.attributionSources, item.sources, `${item.objective}: diagnostic sources persisted`);
    }
    if (item.warning !== undefined) {
      // The warning must never pollute the raw result field.
      assert.equal(String(task.result ?? '').includes('注意：'), false, `${item.objective}: task.result stays raw`);
    }
    const frames = h.connection.sentFor(delegationId);
    assert.equal(frames.length, 1, `${item.objective}: exactly one final frame`);
    assert.equal(frames[0].kind, 'commentary');
    assert.equal(frames[0].status, item.frameStatus, `${item.objective}: final frame status`);
    assert.equal(frames[0].content, item.content, `${item.objective}: final content`);
    if (item.warning !== undefined) {
      assert.equal(frames[0].content.startsWith(item.warning), true, `${item.objective}: warning comes first`);
      assert.equal(frames[0].content.includes(item.content.slice(item.warning.length + 2)), true, `${item.objective}: original result preserved`);
    }
    const persisted = h.outbox.byDelegation(delegationId);
    assert.equal(persisted.length, 1, `${item.objective}: outbox persisted the final frame`);
    assert.equal(persisted[0].content, item.content, `${item.objective}: outbox content carries warning + result`);
    ack(h.connection, frames[0].eventId);
    await drain(h.manager);
  }
});

test('soft attribution warning: final frame persisted offline and replayed on reconnect still carries warning + original result', async () => {
  const WARNING = '注意：任务运行期间检测到本任务之外的输入，以下结果可能包含归属不确定的文本。';
  const executor = createExecutor();
  const h = setup({ executor });
  h.connection.emit('delegation-created', created('dlg-offline-warning', 'offline warned task'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  // Transport is down: the final frame is attempted, rejected, and must stay persisted.
  h.connection.sendImpl = () => {
    throw new Error('socket offline');
  };
  call.resolve({ status: 'completed', result: '离线期间的最终答复正文', attributionWarning: WARNING, attributionSources: ['agent-message'] });
  await drain(h.manager);
  const task = h.tasks.byDelegation('dlg-offline-warning');
  assert.equal(task.status, 'completed');
  assert.equal(task.result, '离线期间的最终答复正文');
  assert.equal(task.attributionWarning, WARNING);
  assert.deepEqual(task.attributionSources, ['agent-message']);
  assert.equal(h.connection.sent.length, 1);
  const attemptedFinal = h.connection.sent[0];
  assert.equal(attemptedFinal.kind, 'commentary');
  assert.equal(attemptedFinal.status, 'completed');
  assert.equal(attemptedFinal.content, `${WARNING}\n\n离线期间的最终答复正文`);
  const pending = h.outbox.byDelegation('dlg-offline-warning');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].content, `${WARNING}\n\n离线期间的最终答复正文`);
  assert.equal(pending[0].status, 'completed');
  // Transport is back on the same MOSS session: replay the persisted final verbatim.
  h.connection.sendImpl = null;
  reconnectSame(h.connection, 'moss-1');
  await drain(h.manager);
  const replayed = h.connection.sent.slice(1);
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].eventId, attemptedFinal.eventId, 'same event id on replay');
  assert.equal(replayed[0].kind, 'commentary');
  assert.equal(replayed[0].status, 'completed');
  assert.equal(replayed[0].content, `${WARNING}\n\n离线期间的最终答复正文`);
  assert.equal(h.outbox.byEventId(replayed[0].eventId).content, `${WARNING}\n\n离线期间的最终答复正文`);
  assert.equal(h.executor.calls.length, 1, 'task is never re-executed on replay');
  ack(h.connection, replayed[0].eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
});

// ---------------------------------------------------------------------------
// 10. Event normalisation / duplicate create
// ---------------------------------------------------------------------------

test('delegation-created payload normalisation (raw MOSS data / wrapped data / flat), duplicates ignored, malformed ignored', async () => {
  const h = setup();
  // raw MOSS `data` shape
  h.connection.emit('delegation-created', {
    delegation: { id: 'dlg-raw', target: 'client', type: 'delegation' },
    objective: '原始目标',
    purpose: 'task',
    event_id: 'evt_server_1',
    context: [{ role: 'user', content: 'hi' }],
  });
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);
  assert.equal(h.executor.calls[0].task.delegationId, 'dlg-raw');
  assert.equal(h.executor.calls[0].task.objective, '原始目标');
  assert.equal(h.executor.calls[0].task.targetSessionId, 'sess-A');

  // duplicate create for the same delegation is ignored (no second task, no second execution)
  h.connection.emit('delegation-created', { delegation: { id: 'dlg-raw' }, objective: '重复' });
  h.connection.emit('delegation-created', { delegationId: 'dlg-raw', objective: '重复2' });
  await drain(h.manager);
  assert.equal(h.tasks.all().length, 1);
  assert.equal(h.executor.calls.length, 1);
  assert.equal(h.tasks.byDelegation('dlg-raw').objective, '原始目标');

  // wrapped `{data: ...}` shape (flat inside)
  h.connection.emit('delegation-created', {
    action: 'session.delegation.created',
    data: { delegation: { id: 'dlg-wrapped' }, objective: '被包裹的目标' },
  });
  await drain(h.manager);
  assert.equal(h.tasks.all().length, 2);
  assert.equal(h.tasks.byDelegation('dlg-wrapped').objective, '被包裹的目标');
  assert.equal(h.tasks.byDelegation('dlg-wrapped').status, 'queued');

  // malformed payloads are ignored without throwing
  for (const bad of [null, undefined, {}, { objective: 'no id' }, { delegation: {} }, { delegation: null }, 'nope']) {
    h.connection.emit('delegation-created', bad);
  }
  await drain(h.manager);
  assert.equal(h.tasks.all().length, 2);
  assert.equal(h.executor.calls.length, 1);

  // snake_case cancellation payload is accepted (flat or wrapped)
  cancelled(h.connection, 'dlg-raw', 'cancelled_by_user');
  assert.equal(h.executor.calls[0].signal.aborted, true);
  assert.equal(h.executor.calls[0].signal.reason.code, TASK_CANCELLED_CODE);
  h.executor.calls[0].resolve({ status: 'cancelled' });
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('dlg-raw').status, 'cancelled');

  // dlg-wrapped starts and can be cancelled via a wrapped camelCase payload too
  assert.equal(h.executor.calls.length, 2);
  h.connection.emit('delegation-cancelled', {
    data: { delegationId: 'dlg-wrapped', reason: 'cancelled_by_user' },
  });
  assert.equal(h.executor.calls[1].signal.aborted, true);
  h.executor.calls[1].resolve({ status: 'cancelled' });
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('dlg-wrapped').status, 'cancelled');
});

// ---------------------------------------------------------------------------
// 11. dispose
// ---------------------------------------------------------------------------

test('dispose aborts the active signal with MANAGER_DISPOSED, removes queued tasks (never run), unsubscribes all listeners, stops sending, is idempotent', async () => {
  const h = setup();
  assert.equal(h.connection.onCalls.length, 9); // + 'attached' (H7 attach reconciliation)
  assert.equal(h.connection.listenerCount(), 9);
  h.connection.emit('delegation-created', created('d1', 'active'));
  h.connection.emit('delegation-created', created('d2', 'queued 1'));
  h.connection.emit('delegation-created', created('d3', 'queued 2'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  assert.equal(call.reportProgress('pending before dispose'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 1);
  assert.equal(h.outbox.all().length, 1);
  const taskId1 = h.tasks.byDelegation('d1').taskId;
  const taskId2 = h.tasks.byDelegation('d2').taskId;
  const taskId3 = h.tasks.byDelegation('d3').taskId;
  const sentBeforeDispose = h.connection.sent.length;
  const updatesBefore = h.events.taskUpdated.length;

  h.manager.dispose();

  // synchronous effects
  assert.equal(call.signal.aborted, true);
  assert.equal(call.signal.reason.code, MANAGER_DISPOSED_CODE);
  assert.equal(h.connection.listenerCount(), 0, 'every connection event unsubscribed');
  assert.equal(h.connection.offCalls.length, 9);
  assert.equal(new Set(h.connection.offCalls).size, 9);
  // queued tasks were settled as cancelled synchronously and announced before listeners were dropped
  assert.deepEqual(
    h.events.taskUpdated.slice(updatesBefore).map((t) => `${t.taskId}:${t.status}`),
    [`${taskId2}:cancelled`, `${taskId3}:cancelled`],
  );

  // late progress through the captured callback is refused
  assert.equal(call.reportProgress('after dispose'), false);

  await drain(h.manager);
  // queued tasks never execute
  assert.equal(h.executor.calls.length, 1);
  assert.equal(h.tasks.byDelegation('d2').status, 'cancelled');
  assert.equal(h.tasks.byDelegation('d3').status, 'cancelled');
  assert.equal(h.tasks.byDelegation('d2').result, CANCELLED_FALLBACK_MESSAGE);
  assert.equal(h.tasks.byDelegation('d3').result, CANCELLED_FALLBACK_MESSAGE);
  assert.equal(h.connection.sent.length, sentBeforeDispose, 'no frames sent during/after dispose');
  // the pending frame persisted before dispose is kept locally for the next call/summary
  assert.equal(h.outbox.all().length, 1);
  assert.equal(h.outbox.all()[0].content, 'pending before dispose');

  // connection events after dispose are ignored (all handlers removed)
  h.connection.emit('delegation-created', created('d-late'));
  h.connection.emit('append-acked', { eventId: h.outbox.all()[0].eventId });
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d-late'), undefined);
  assert.equal(h.outbox.all().length, 1);

  // the active executor settles after dispose -> task record is updated locally, no final frame is produced/sent, next task never starts
  call.resolve({ status: 'cancelled' });
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'cancelled');
  assert.equal(h.tasks.byDelegation('d1').result, CANCELLED_FALLBACK_MESSAGE);
  assert.equal(h.connection.sent.length, sentBeforeDispose);
  assert.equal(h.outbox.byDelegation('d1').length, 1);
  assert.equal(h.connection.sentFor('d1').length, 1);
  assert.equal(h.executor.calls.length, 1);

  // listener list was cleared: no task-updated after dispose
  const updatesAfterSettle = h.events.taskUpdated.length;
  assert.equal(updatesAfterSettle, updatesBefore + 2);

  // idempotent
  h.manager.dispose();
  assert.equal(h.connection.offCalls.length, 9);
  assert.equal(h.connection.listenerCount(), 0);
  assert.equal(await h.manager.cancelTask(taskId1), false);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, sentBeforeDispose);
  assert.equal(h.tasks.byDelegation('d1').status, 'cancelled');
});

test('dispose while the executor rejects after abort: recorded as cancelled locally; queued tasks are persisted cancelled', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1'));
  h.connection.emit('delegation-created', created('d2'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  h.manager.dispose();
  assert.equal(call.signal.aborted, true);
  // executor rejects like the official bridge (TASK_CANCELLED-like error) after seeing the abort
  call.reject(createTaskCancelledError('manager_disposed'));
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'cancelled');
  assert.equal(h.tasks.byDelegation('d1').uncertainty, undefined);
  assert.equal(h.tasks.byDelegation('d2').status, 'cancelled');
  assert.equal(h.executor.calls.length, 1);
  assert.equal(h.connection.sent.length, 0);
  assert.equal(h.outbox.all().length, 0, 'no final frame for disposed tasks');
});

// ---------------------------------------------------------------------------
// 12. State from an earlier process (pre-existing outbox frames, expired frames)
// ---------------------------------------------------------------------------

test('pre-existing outbox frames are adopted on reconnect: same eventId replay, tries from storage, ack deletes; expired frames are skipped', async () => {
  const shared = [];
  const outbox = new FakeOutbox(shared);
  const live = {
    id: 'ob-legacy',
    eventId: 'evt-legacy',
    delegationId: 'dlg-legacy',
    kind: 'commentary',
    content: 'old result',
    status: 'completed',
    createdAt: 1000,
    tries: 1,
  };
  const expired = {
    id: 'ob-expired',
    eventId: 'evt-expired',
    delegationId: 'dlg-legacy',
    kind: 'thinking',
    content: '',
    status: 'in_progress',
    createdAt: 900,
    tries: 3,
    expiredAt: 5000,
  };
  outbox.seed(live);
  outbox.seed(expired);
  // new manager instance over the same store, no knowledge of the old delegation
  const h = setup({ outbox, shared });
  assert.equal(h.executor.calls.length, 0);

  reconnectSame(h.connection, 'moss-restored');
  await drain(h.manager);

  assert.equal(h.connection.sent.length, 1, 'only the unexpired frame is replayed');
  const replayed = h.connection.sent[0];
  assert.equal(replayed.eventId, 'evt-legacy');
  assert.equal(replayed.delegationId, 'dlg-legacy');
  assert.equal(replayed.content, 'old result');
  assert.equal(replayed.kind, 'commentary');
  assert.equal(replayed.status, 'completed');
  assert.equal(outbox.byEventId('evt-legacy').tries, 2, 'tries incremented from the persisted value before replay');
  assert.deepEqual(persistSendOrder(shared, 'evt-legacy'), ['outbox:append', 'connection:sendAppend']);
  // expired frame untouched
  assert.ok(outbox.all().some((f) => f.id === 'ob-expired' && f.expiredAt === 5000));

  // ack for a frame this manager never tracked still deletes it from the store
  ack(h.connection, 'evt-legacy');
  await drain(h.manager);
  assert.equal(outbox.byEventId('evt-legacy'), undefined);
  assert.ok(outbox.byEventId('evt-expired') === undefined || outbox.byEventId('evt-expired').expiredAt === 5000);
  assert.equal(outbox.all().length, 1);

  // ack for an untracked event id also works directly
  h.connection.emit('append-acked', { eventId: 'evt-expired' });
  await drain(h.manager);
  assert.equal(outbox.all().length, 0, 'ackByEventId deletes whatever carries the event id');

  // reconnect again: nothing left to send
  reconnectSame(h.connection, 'moss-restored');
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 1);
});

// ---------------------------------------------------------------------------
// 13. Constructor validation / helper exports
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 12b. Restart restore (H8 / M6)
// ---------------------------------------------------------------------------

test('H8 restart restore: non-terminal tasks converge to ambiguous with reason, persist, emit needs-summary, never re-run', async () => {
  const tasks = new FakeTasks();
  const seeded = (taskId, delegationId, status) => ({
    taskId,
    delegationId,
    targetSessionId: 'sess-A',
    targetTitle: '会话A',
    objective: `obj-${delegationId}`,
    status,
    createdAt: 1000,
    updatedAt: 1000,
    progress: [],
  });
  const stored = [
    seeded('vt-q', 'd-q', 'queued'),
    seeded('vt-r', 'd-r', 'running'),
    seeded('vt-wu', 'd-wu', 'waiting_user'),
    seeded('vt-wc', 'd-wc', 'waiting_credential'),
    seeded('vt-done', 'd-done', 'completed'),
    seeded('vt-fail', 'd-fail', 'failed'),
  ];
  for (const task of stored) tasks.map.set(task.taskId, structuredClone(task));

  const h = setup({ tasks });
  await drain(h.manager, 10);
  await waitFor(() => h.events.needsSummary.length > 0, { label: 'needs-summary after restore' });

  assert.equal(h.executor.calls.length, 0, 'restore never re-prompts / re-executes');
  for (const original of stored.slice(0, 4)) {
    const persisted = h.tasks.byDelegation(original.delegationId);
    assert.equal(persisted.status, 'ambiguous', `${original.delegationId} converged to ambiguous`);
    assert.equal(persisted.uncertainty, RESTORED_AMBIGUOUS_REASON);
    assert.equal(persisted.result, RESTORED_AMBIGUOUS_REASON);
    assert.equal(RESTORED_AMBIGUOUS_REASON, '进程已重启，执行结果不确定');
    assert.ok(persisted.updatedAt > original.updatedAt, 'convergence persisted with a fresh updatedAt');
  }
  assert.equal(h.tasks.byDelegation('d-done').status, 'completed', 'terminal tasks are untouched');
  assert.equal(h.tasks.byDelegation('d-done').result, undefined);
  assert.equal(h.tasks.byDelegation('d-fail').status, 'failed');
  assert.deepEqual(
    h.events.needsSummary.flatMap((payload) => payload.taskIds).sort(),
    ['vt-q', 'vt-r', 'vt-wc', 'vt-wu'].sort(),
    'only the converged tasks are handed to needs-summary',
  );

  // redelivered delegation-created for restored delegations is deduped, never re-run
  for (const id of ['d-q', 'd-r', 'd-wu', 'd-wc', 'd-done', 'd-fail']) {
    h.connection.emit('delegation-created', created(id, 'redelivered'));
  }
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 0);
  assert.equal(realTasks(h.tasks).length, 6);
  assert.equal(h.connection.sent.length, 0);
  assert.equal(h.events.needsSummary.length, 1, 'no duplicate summary event');
  assert.equal(h.tasks.byDelegation('d-q').status, 'ambiguous');

  // a genuinely new delegation is accepted (restored queued tasks are not replayed)
  h.connection.emit('delegation-created', created('d-new', 'fresh'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);
  assert.equal(h.executor.calls[0].delegationId, 'd-new');
  assert.equal(h.tasks.byDelegation('d-new').status, 'running');
  h.manager.dispose();
  await h.manager.drain(10);
});

test('M6 restore retry: a transient tasks.list failure is retried; the delegation is processed only after restore succeeds', async () => {
  const tasks = new FakeTasks();
  const originalList = tasks.list.bind(tasks);
  let listCalls = 0;
  tasks.list = async () => {
    listCalls += 1;
    if (listCalls <= 2) throw new Error('transient store failure');
    return originalList();
  };
  tasks.map.set('vt-old', {
    taskId: 'vt-old',
    delegationId: 'dlg-old',
    targetSessionId: 'sess-A',
    targetTitle: 'A',
    objective: 'old',
    status: 'completed',
    createdAt: 1,
    updatedAt: 2,
    progress: [],
    result: 'old result',
  });
  const h = setup({ tasks, restoreMaxAttempts: 3, restoreRetryDelayMs: 1 });
  h.connection.emit('delegation-created', created('dlg-old', 'redelivered'));
  h.connection.emit('delegation-created', created('dlg-new', 'fresh'));
  await drain(h.manager, 10);

  assert.equal(listCalls, 3, 'two failures then a successful restore');
  assert.equal(h.executor.calls.length, 1, 'only the new delegation runs');
  assert.equal(h.executor.calls[0].delegationId, 'dlg-new');
  assert.equal(h.tasks.byDelegation('dlg-new').status, 'running');
  assert.equal(realTasks(h.tasks).length, 2);
  assert.equal(h.events.needsSummary.length, 0);
  h.manager.dispose();
  await h.manager.drain(10);
});

test('M6 restore failure: never fails open — new delegations are refused with a failed final + tombstone, no execution, no duplicate', async () => {
  const tasks = new FakeTasks();
  tasks.list = async () => {
    throw new Error('store unreadable');
  };
  const h = setup({ tasks, restoreMaxAttempts: 2, restoreRetryDelayMs: 1 });
  h.connection.emit('delegation-created', created('dlg-a', 'must not run'));
  await drain(h.manager, 10);

  assert.equal(h.executor.calls.length, 0, 'fail-closed: nothing executes without a successful restore');
  const sent = h.connection.sentFor('dlg-a');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 'failed');
  assert.equal(sent[0].content, RESTORE_FAILED_MESSAGE);
  assert.equal(tombstoneFor(h.tasks, 'dlg-a')?.status, 'failed');

  // redelivery while restore is still failing is deduped (no duplicate failed final)
  h.connection.emit('delegation-created', created('dlg-a', 'redelivered'));
  await drain(h.manager, 10);
  assert.equal(h.connection.sentFor('dlg-a').length, 1);
  assert.equal(h.executor.calls.length, 0);

  // a different delegation is also refused, never run
  h.connection.emit('delegation-created', created('dlg-b', 'also must not run'));
  await drain(h.manager, 10);
  assert.equal(h.executor.calls.length, 0);
  assert.equal(h.connection.sentFor('dlg-b')[0]?.content, RESTORE_FAILED_MESSAGE);
  h.manager.dispose();
  await h.manager.drain(10);
});

test('M6 unified dispatcher: created/cancel/reconnected arriving before restore all wait and apply in order', async () => {
  const tasks = new FakeTasks();
  tasks.map.set('vt-old', {
    taskId: 'vt-old',
    delegationId: 'dlg-old',
    targetSessionId: 'sess-A',
    targetTitle: 'A',
    objective: 'old',
    status: 'running',
    createdAt: 1,
    updatedAt: 1,
    progress: [],
  });
  const outbox = new FakeOutbox();
  outbox.seed({
    id: 'ob-old',
    eventId: 'evt-old',
    delegationId: 'dlg-old',
    kind: 'commentary',
    content: 'pending receipt',
    status: 'in_progress',
    createdAt: 1,
    tries: 3,
  });
  let releaseList;
  const gate = new Promise((resolve) => {
    releaseList = resolve;
  });
  tasks.list = async () => {
    await gate;
    return [...tasks.map.values()].map((task) => structuredClone(task));
  };
  const h = setup({ tasks, outbox });

  // every inbound kind arrives BEFORE the restore finishes
  h.connection.emit('delegation-created', created('dlg-new', 'new'));
  h.connection.emit('delegation-cancelled', { delegation_id: 'dlg-old', reason: 'cancelled_by_user' });
  h.connection.emit('reconnected', { sessionId: 'moss-1', sameSession: true });
  h.connection.emit('delegation-created', created('dlg-old', 'redelivered'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.executor.calls.length, 0, 'nothing runs before restore finishes');
  assert.equal(h.connection.sent.length, 0, 'nothing is replayed before restore finishes');

  releaseList();
  await drain(h.manager, 12);

  const oldTask = h.tasks.byDelegation('dlg-old');
  assert.equal(oldTask.status, 'ambiguous', 'restore converged the old running task, cancellation did not resurrect it');
  assert.equal(oldTask.uncertainty, RESTORED_AMBIGUOUS_REASON);
  assert.deepEqual(h.events.needsSummary.flatMap((payload) => payload.taskIds), ['vt-old']);
  assert.equal(h.executor.calls.length, 1);
  assert.equal(h.executor.calls[0].delegationId, 'dlg-new');
  assert.equal(h.tasks.byDelegation('dlg-new').status, 'running');
  assert.equal(realTasks(h.tasks).length, 2, 'redelivered dlg-old created no second task');
  const replayed = h.connection.sent.find((frame) => frame.eventId === 'evt-old');
  assert.ok(replayed, 'same-session reconnect replayed the persisted frame after restore');
  assert.equal(outbox.byEventId('evt-old').tries, 4);
  h.manager.dispose();
  await h.manager.drain(10);
});

test('M6 unified dispatcher: a session boundary arriving before restore is deferred, abandons restored delegations, and never replays their frames', async () => {
  const tasks = new FakeTasks();
  tasks.map.set('vt-old', {
    taskId: 'vt-old',
    delegationId: 'dlg-old',
    targetSessionId: 'sess-A',
    targetTitle: 'A',
    objective: 'old',
    status: 'waiting_user',
    createdAt: 1,
    updatedAt: 1,
    progress: [],
  });
  const outbox = new FakeOutbox();
  outbox.seed({
    id: 'ob-old',
    eventId: 'evt-old',
    delegationId: 'dlg-old',
    kind: 'commentary',
    content: 'old pending',
    status: 'in_progress',
    createdAt: 1,
    tries: 1,
  });
  let releaseList;
  const gate = new Promise((resolve) => {
    releaseList = resolve;
  });
  tasks.list = async () => {
    await gate;
    return [...tasks.map.values()].map((task) => structuredClone(task));
  };
  const h = setup({ tasks, outbox });
  h.connection.emit('attached', { sessionId: 'moss-new', requestedSessionId: 'moss-old', sameSession: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.connection.sent.length, 0);

  releaseList();
  await drain(h.manager, 12);
  const oldTask = h.tasks.byDelegation('dlg-old');
  assert.equal(oldTask.status, 'ambiguous');
  assert.equal(oldTask.uncertainty, RESTORED_AMBIGUOUS_REASON);
  assert.equal(h.connection.sent.length, 0, 'old-delegation frame never replayed into the new session');
  assert.ok(outbox.byEventId('evt-old'), 'pending receipt kept locally');
  assert.deepEqual(h.events.needsSummary.flatMap((payload) => payload.taskIds), ['vt-old']);

  // a new delegation on the new session still runs and sends normally
  h.connection.emit('delegation-created', created('dlg-new', 'fresh'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);
  assert.equal(h.executor.calls[0].delegationId, 'dlg-new');
  assert.equal(h.executor.calls[0].reportProgress('new progress'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 1);
  assert.equal(h.connection.sent[0].delegationId, 'dlg-new');
  assert.equal(h.connection.sent[0].content, 'new progress');
  h.manager.dispose();
  await h.manager.drain(10);
});

test('M6 immediate-failure tombstone: restart rebuilds dedupe so a redelivered delegation never duplicates the failed final', async () => {
  const h1 = setup({ target: null });
  h1.connection.emit('delegation-created', created('dlg-none', 'x'));
  await drain(h1.manager);
  assert.equal(h1.connection.sent.length, 1);
  const tombstone = tombstoneFor(h1.tasks, 'dlg-none');
  assert.ok(tombstone);
  assert.equal(tombstone.tombstone, true);
  assert.match(tombstone.taskId, /^vt-tombstone-/);
  assert.ok(tombstone.taskId.startsWith(TOMBSTONE_TASK_PREFIX));
  h1.manager.dispose();

  // process restart: new manager over the same persisted tasks, fresh outbox/connection/executor
  const h2 = setup({ tasks: h1.tasks, target: null });
  await drain(h2.manager, 10);
  h2.connection.emit('delegation-created', created('dlg-none', 'redelivered'));
  await drain(h2.manager);
  assert.equal(h2.executor.calls.length, 0);
  assert.equal(h2.connection.sent.length, 0, 'no duplicate failed final after restart');
  assert.equal(h2.outbox.all().length, 0);
  assert.equal(h2.events.needsSummary.length, 0, 'tombstones are dedupe markers, never summarized');
  assert.equal(tombstoneFor(h2.tasks, 'dlg-none')?.result, NO_TARGET_MESSAGE);

  // a different delegation is still handled normally
  h2.connection.emit('delegation-created', created('dlg-other', 'x'));
  await drain(h2.manager);
  assert.equal(h2.connection.sent.length, 1);
  assert.equal(h2.connection.sent[0].delegationId, 'dlg-other');
  h2.manager.dispose();
});

// ---------------------------------------------------------------------------
// 12c. content_too_long concurrent ack (H14)
// ---------------------------------------------------------------------------

test('H14 content_too_long: an ack arriving while the truncated replacement is being persisted wins — replacement cleaned, never sent, ack never cleared', async () => {
  const shared = [];
  const outbox = new GatedOutbox(shared);
  const h = setup({ outbox, shared });
  let rejectFirst = true;
  h.connection.sendImpl = (req) => {
    if (rejectFirst && req.content.length > 1200) {
      rejectFirst = false;
      h.connection.emit('append-rejected', { eventId: req.eventId, code: 'content_too_long' });
    }
    return undefined;
  };
  const gate = outbox.armGate((frame) => frame.content.length === 1000);
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];

  assert.equal(call.reportProgress('x'.repeat(2000)), true);
  await gate.entered; // the truncated replacement append is now in flight (yielding)
  assert.equal(h.connection.sent.length, 1);
  const firstEventId = h.connection.sent[0].eventId;
  ack(h.connection, firstEventId); // concurrent ack for the old eventId during the append yield
  gate.release();
  await drain(h.manager, 12);

  assert.equal(h.connection.sent.length, 1, 'truncated replacement must NOT be sent after the old ack');
  assert.equal(h.outbox.all().length, 0, 'persisted replacement (same frame id) was cleaned up');
  assert.equal(h.tasks.byDelegation('d1').status, 'running');

  // later frames and the final still work normally
  assert.equal(call.reportProgress('later progress'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 2);
  assert.equal(h.connection.sent[1].content, 'later progress');
  call.resolve({ status: 'completed', result: 'done after concurrent ack' });
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).content, 'done after concurrent ack');
  assert.equal(h.tasks.byDelegation('d1').status, 'completed');
  h.manager.dispose();
});

test('H14 late ack of the superseded eventId after the retry swap still removes the replacement and prevents any replay', async () => {
  const h = setup();
  let rejectFirst = true;
  h.connection.sendImpl = (req) => {
    if (rejectFirst && req.content.length > 1200) {
      rejectFirst = false;
      h.connection.emit('append-rejected', { eventId: req.eventId, code: 'content_too_long' });
    }
    return undefined;
  };
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  assert.equal(call.reportProgress('x'.repeat(2000)), true);
  await drain(h.manager, 10);
  assert.equal(h.connection.sent.length, 2);
  const [first, retry] = h.connection.sent;
  assert.notEqual(first.eventId, retry.eventId);
  assert.equal(h.outbox.all().length, 1);
  assert.equal(h.outbox.all()[0].eventId, retry.eventId);

  // late ack for the OLD eventId arrives AFTER the tracked frame swapped to the replacement
  ack(h.connection, first.eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0, 'late old ack removes the replacement persisted under the new eventId');

  // reconnect must not replay the acked replacement
  reconnectSame(h.connection);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 2, 'no replay of a frame cleared by the old ack');

  // a stale rejection of the superseded eventId or the retry must not re-create or re-send anything
  reject(h.connection, first.eventId, 'content_too_long');
  reject(h.connection, retry.eventId, 'content_too_long');
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
  assert.equal(h.connection.sent.length, 2);
  h.manager.dispose();
  await h.manager.drain(10);
});

// ---------------------------------------------------------------------------
// 12d. final persistence + timers (M7 / Low)
// ---------------------------------------------------------------------------

test('M7 final persistence: a transient outbox.append failure is retried; finalEmitted only after durable persistence', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  h.outbox.failAppendTimes = 2; // first two final append attempts fail, third succeeds
  call.resolve({ status: 'completed', result: 'persisted after retry' });
  await drain(h.manager, 10);

  const finals = h.connection.sent.filter((frame) => frame.status === 'completed');
  assert.equal(finals.length, 1);
  assert.equal(finals[0].content, 'persisted after retry');
  const pending = h.outbox.byDelegation('d1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].eventId, finals[0].eventId);
  assert.equal(h.events.needsSummary.length, 0, 'no summary fallback needed when the retry succeeds');
  assert.equal(h.tasks.byDelegation('d1').status, 'completed');

  // reconnect replays the SAME final eventId (tries++) instead of emitting a second final
  reconnectSame(h.connection);
  await drain(h.manager);
  const allFinals = h.connection.sent.filter((frame) => frame.status === 'completed');
  assert.equal(allFinals.length, 2);
  assert.equal(allFinals[1].eventId, finals[0].eventId);
  assert.equal(h.outbox.byDelegation('d1')[0].tries, 2);
  h.manager.dispose();
});

test('M7 final persistence: after bounded append failures the tracked final is kept, handed to needs-summary, retried on reconnect, result never lost', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  const taskId = h.tasks.byDelegation('d1').taskId;
  h.outbox.failAppend = true;
  call.resolve({ status: 'completed', result: 'must not be lost' });
  await drain(h.manager, 12);

  assert.equal(h.connection.sent.filter((frame) => frame.status === 'completed').length, 0, 'final not sent without persistence');
  assert.equal(h.outbox.byDelegation('d1').length, 0);
  const task = h.tasks.byDelegation('d1');
  assert.equal(task.status, 'completed');
  assert.equal(task.result, 'must not be lost');
  assert.deepEqual(h.events.needsSummary.flatMap((payload) => payload.taskIds), [taskId], 'result handed to summary fallback');

  // reconnect while the outbox is still broken: tracked final retained, still no send
  reconnectSame(h.connection);
  await drain(h.manager, 12);
  assert.equal(h.connection.sent.filter((frame) => frame.status === 'completed').length, 0);

  // outbox recovers: the tracked final is persisted + sent on the next reconnect
  h.outbox.failAppend = false;
  reconnectSame(h.connection);
  await drain(h.manager, 12);
  const finals = h.connection.sent.filter((frame) => frame.status === 'completed');
  assert.equal(finals.length, 1);
  assert.equal(finals[0].content, 'must not be lost');
  assert.equal(finals[0].delegationId, 'd1');
  const pending = h.outbox.byDelegation('d1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].eventId, finals[0].eventId);

  // later reconnect replays the persisted final with the same eventId; no duplicate final frame
  reconnectSame(h.connection);
  await drain(h.manager, 12);
  const allFinals = h.connection.sent.filter((frame) => frame.status === 'completed');
  assert.equal(allFinals.length, 2);
  assert.equal(allFinals[1].eventId, finals[0].eventId);
  assert.equal(h.outbox.byDelegation('d1')[0].tries, 2);
  h.manager.dispose();
});

test('M7 execution timeout: a hung executor is converged to ambiguous, its signal aborted, and the queue keeps moving', async () => {
  // Drive the 20ms execution timeout from injected timers instead of the wall
  // clock: under parallel suite load a real 20ms timer can lose the race with
  // the executor snapshot/persistence drain, making the transition load-sensitive.
  const ft = makeFakeTimers();
  const h = setup({ executionTimeoutMs: 20, cancelGraceMs: 0, timers: ft.timers });
  h.connection.emit('delegation-created', created('d1', 'hang'));
  h.connection.emit('delegation-created', created('d2', 'next'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);
  const call1 = h.executor.calls[0];
  assert.equal(h.tasks.byDelegation('d1')?.status, 'running', 'd1 is running before its execution timeout fires');
  assert.deepEqual(ft.delays(), [20], 'the hung run armed exactly the injected execution-timeout timer');

  // Fire the timeout deterministically; nothing should have converged before it.
  assert.equal(ft.fireDelay(20), true, 'the execution-timeout timer is pending');
  // flush() settles the serialised persistence/send chain without polling wall time.
  await drain(h.manager, 10);
  await h.manager.flush();
  assert.equal(h.executor.calls.length, 2, 'next task starts after execution timeout');
  assert.equal(h.tasks.byDelegation('d1')?.status, 'ambiguous', 'd1 terminal persisted');
  assert.equal(h.tasks.byDelegation('d2')?.status, 'running', 'd2 running persisted');
  const task1 = h.tasks.byDelegation('d1');
  assert.equal(task1.status, 'ambiguous');
  assert.equal(task1.uncertainty, EXECUTION_TIMEOUT_REASON);
  assert.equal(task1.result, EXECUTION_TIMEOUT_REASON);
  assert.equal(call1.signal.aborted, true, 'timed-out run signal is aborted');
  const finals = h.connection.sentFor('d1');
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, 'failed');
  assert.equal(finals[0].content, EXECUTION_TIMEOUT_REASON);

  // late settle of the timed-out executor is ignored; the slot already belongs to d2
  call1.resolve({ status: 'completed', result: 'late result' });
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'ambiguous');
  assert.equal(h.tasks.byDelegation('d1').result, EXECUTION_TIMEOUT_REASON);
  assert.equal(h.executor.calls[1].delegationId, 'd2');
  assert.equal(h.tasks.byDelegation('d2').status, 'running');
  h.manager.dispose();
  await h.manager.drain(10);
});

test('M7 cancel grace: a cancelled run that never settles is converged to ambiguous after the grace and releases the slot', async () => {
  const h = setup({ executionTimeoutMs: 0, cancelGraceMs: 20 });
  h.connection.emit('delegation-created', created('d1'));
  h.connection.emit('delegation-created', created('d2'));
  await drain(h.manager);
  const call1 = h.executor.calls[0];
  const taskId = h.tasks.byDelegation('d1').taskId;
  assert.equal(await h.manager.cancelTask(taskId), true);
  cancelled(h.connection, 'd1', 'cancelled_by_user');
  assert.equal(call1.signal.aborted, true);

  await waitFor(() => h.executor.calls.length === 2, { label: 'next task starts after cancel grace' });
  await waitFor(() => h.tasks.byDelegation('d1')?.status === 'ambiguous', { label: 'd1 terminal persisted (grace)' });
  await waitFor(() => h.tasks.byDelegation('d2')?.status === 'running', { label: 'd2 running persisted (grace)' });
  await drain(h.manager, 10);
  const task1 = h.tasks.byDelegation('d1');
  assert.equal(task1.status, 'ambiguous');
  assert.equal(task1.uncertainty, CANCEL_GRACE_REASON);
  assert.equal(task1.result, CANCEL_GRACE_REASON);
  const finals = h.connection.sentFor('d1');
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, 'failed');
  assert.equal(finals[0].content, CANCEL_GRACE_REASON);

  // a late settle after the grace cannot overwrite the terminal state
  call1.resolve({ status: 'cancelled' });
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'ambiguous');
  assert.equal(h.executor.calls[1].delegationId, 'd2');
  h.manager.dispose();
  await h.manager.drain(10);
});

test('Low drain timeout: the hung active task is converged to a persisted terminal record before closePersistence; late settle cannot overwrite it', async () => {
  const h = setup({ executionTimeoutMs: 0, cancelGraceMs: 0 });
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  h.manager.dispose();
  assert.equal(call.signal.aborted, true);
  const settledInTime = await h.manager.drain(20);
  assert.equal(settledInTime, false, 'executor did not settle within the budget');
  h.manager.closePersistence();
  const task = h.tasks.byDelegation('d1');
  assert.equal(task.status, 'ambiguous');
  assert.equal(task.uncertainty, DRAIN_TIMEOUT_REASON);
  assert.equal(task.result, DRAIN_TIMEOUT_REASON);
  assert.equal(h.manager.isPersistenceClosed(), true);

  const upsertsBefore = h.tasks.calls.length;
  call.resolve({ status: 'completed', result: 'late' });
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'ambiguous');
  assert.equal(h.tasks.calls.length, upsertsBefore, 'no write after closePersistence');
});

test('Low _finishRun finally: a throw while finishing releases the active slot and keeps the queue moving', async () => {
  let tick = 1_700_000_000_000;
  let throwOnce = false;
  const now = () => {
    if (throwOnce) {
      throwOnce = false;
      throw new Error('clock failure');
    }
    tick += 7;
    return tick;
  };
  const h = setup({ now });
  h.connection.emit('delegation-created', created('d1'));
  h.connection.emit('delegation-created', created('d2'));
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 1);
  throwOnce = true;
  h.executor.calls[0].resolve({ status: 'completed', result: 'first' });
  await drain(h.manager, 12);

  assert.equal(h.executor.calls.length, 2, 'queue not wedged after _finishRun threw');
  assert.equal(h.executor.calls[1].delegationId, 'd2');
  const task1 = h.tasks.byDelegation('d1');
  assert.equal(task1.status, 'failed');
  assert.ok(typeof task1.uncertainty === 'string' && task1.uncertainty.length > 0);
  await waitFor(() => h.tasks.byDelegation('d2')?.status === 'running', { label: 'd2 running' });
  h.manager.dispose();
  await h.manager.drain(10);
});

// ---------------------------------------------------------------------------
// 12e. Low: tries cap, log scrubbing, raw MOSS append events, cancel failure values
// ---------------------------------------------------------------------------

test('Low tries cap: a frame at the replay limit is not replayed again and is handed to needs-summary', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  const taskId = h.tasks.byDelegation('d1').taskId;
  assert.equal(call.reportProgress('limited replay'), true);
  await drain(h.manager);

  for (let attempt = 2; attempt <= MAX_FRAME_TRIES; attempt += 1) {
    reconnectSame(h.connection);
    await drain(h.manager, 10);
    assert.equal(h.connection.sent.length, attempt, `replay attempt ${attempt} sent`);
    assert.equal(h.outbox.all()[0].tries, attempt);
  }
  assert.equal(h.connection.sent.length, MAX_FRAME_TRIES);
  assert.equal(h.events.needsSummary.length, 0);

  // next reconnect: tries already at the limit -> no append/send, frame removed, summary emitted
  const appendsBefore = h.outbox.calls.filter((call) => call.op === 'append').length;
  reconnectSame(h.connection);
  await drain(h.manager, 10);
  assert.equal(h.connection.sent.length, MAX_FRAME_TRIES, 'no replay beyond the tries limit');
  assert.equal(h.outbox.calls.filter((call) => call.op === 'append').length, appendsBefore);
  assert.equal(h.outbox.all().length, 0, 'exhausted frame removed from the outbox');
  assert.deepEqual(h.events.needsSummary.flatMap((payload) => payload.taskIds), [taskId]);

  // further reconnects neither replay nor duplicate the summary
  reconnectSame(h.connection);
  await drain(h.manager, 10);
  assert.equal(h.connection.sent.length, MAX_FRAME_TRIES);
  assert.equal(h.events.needsSummary.length, 1);
  assert.equal(h.tasks.byDelegation('d1').status, 'running', 'the task itself is unaffected');
  h.manager.dispose();
  await h.manager.drain(10);
});

test('waiting_credential + Low log scrub: raw payloads, status details and error objects are scrubbed before reaching the logger', async () => {
  const entries = [];
  const logger = {
    debug: (...args) => entries.push(['debug', args]),
    info: (...args) => entries.push(['info', args]),
    warn: (...args) => entries.push(['warn', args]),
    error: (...args) => entries.push(['error', args]),
  };
  const SECRET = 'SECRET-TOKEN-123';
  const scrubText = (text) => String(text).split(SECRET).join('<redacted>');
  const render = () =>
    entries
      .map(([, args]) =>
        args
          .map((arg) => {
            if (typeof arg === 'string') return arg;
            if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
            try {
              return JSON.stringify(arg);
            } catch {
              return String(arg);
            }
          })
          .join(' '),
      )
      .join('\n');
  const h = setup({ logger, scrubText });

  // raw payloads without a delegation id are logged by the warning path
  h.connection.emit('delegation-created', { note: `raw ${SECRET}` });
  h.connection.emit('delegation-cancelled', { note: `raw ${SECRET}` });
  await drain(h.manager);

  h.connection.emit('delegation-created', created('d1', 'obj'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  const taskId = h.tasks.byDelegation('d1').taskId;
  // waiting_credential is accepted as an intermediate status (credential reminder chain target)
  call.onStatus('waiting_credential', `ref=GITHUB_TOKEN detail=${SECRET}`);
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'waiting_credential');
  assert.equal(h.events.taskUpdated.at(-1).taskId, taskId);
  assert.equal(h.events.taskUpdated.at(-1).status, 'waiting_credential');
  // waiting_credential is not terminal: progress still flows and running resumes
  assert.equal(call.reportProgress('仍在等待凭据，但可继续报告进度'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).content, '仍在等待凭据，但可继续报告进度');
  call.onStatus('waiting_credential', `again ${SECRET}`); // same status, detail only logged
  call.onStatus('running');
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'running');

  // bridge for the Host credential reminder chain (global tool -> current active task)
  assert.equal(h.manager.reportActiveStatus('queued'), false, 'unsupported status rejected by the bridge');
  assert.equal(h.manager.reportActiveStatus('waiting_credential', 'ref=GITHUB_TOKEN'), true);
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'waiting_credential');
  assert.equal(h.manager.reportActiveStatus('running'), true);
  await drain(h.manager);
  assert.equal(h.tasks.byDelegation('d1').status, 'running');

  // error object message containing the secret from a thrown executor outcome
  call.reject(new Error(`executor failure ${SECRET}`));
  await drain(h.manager);
  assert.ok(entries.length > 0);
  assert.equal(render().includes(SECRET), false, 'logger must never receive raw secret text');
  assert.ok(render().includes('<redacted>'), 'scrubbed placeholder is logged instead');
  const task = h.tasks.byDelegation('d1');
  assert.equal(task.status, 'failed');
  assert.equal(task.uncertainty.includes(SECRET), false);
  assert.equal(JSON.stringify(h.outbox.all()).includes(SECRET), false);
  h.manager.dispose();
});

test('Low raw MOSS append events: nested data/error shapes are parsed for content_too_long, ack and timeout', async () => {
  const h = setup();
  let rejectFirst = true;
  h.connection.sendImpl = (req) => {
    if (rejectFirst && req.content.length > 1200) {
      rejectFirst = false;
      // raw MOSS error frame: code + client_event_id nested under data.error
      h.connection.emit('append-rejected', {
        action: 'error',
        data: { type: 'error', error: { code: 'content_too_long', message: 'too long', client_event_id: req.eventId } },
      });
    }
    return undefined;
  };
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  assert.equal(call.reportProgress('r'.repeat(2000)), true);
  await drain(h.manager, 10);
  assert.equal(h.connection.sent.length, 2);
  const [first, retry] = h.connection.sent;
  assert.equal(retry.content, 'r'.repeat(1000), 'raw error frame eventId/code parsed');
  assert.notEqual(retry.eventId, first.eventId);

  // raw ack shape: {action, data:{client_event_id}}
  h.connection.emit('append-acked', { action: 'session.thinking.appended', data: { client_event_id: retry.eventId } });
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0, 'raw ack deletes the persisted frame');

  // raw timeout shape uses data.client_event_id; frame kept for replay, no immediate resend
  assert.equal(call.reportProgress('second progress'), true);
  await drain(h.manager);
  const third = h.connection.sent[2];
  h.connection.emit('append-timeout', { action: 'session.thinking.append.timeout', data: { client_event_id: third.eventId } });
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 3);
  assert.equal(h.outbox.byEventId(third.eventId)?.tries, 1);
  reconnectSame(h.connection);
  await drain(h.manager);
  assert.equal(h.connection.sent.length, 4);
  assert.equal(h.connection.sent[3].eventId, third.eventId);
  h.manager.dispose();
  await h.manager.drain(10);
});

test('Low cancel dispatch failure: any explicit failure value (not only literal false) makes cancelTask return false', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('d1'));
  await drain(h.manager);
  const taskId = h.tasks.byDelegation('d1').taskId;
  const failures = [
    false,
    null,
    undefined,
    0,
    '',
    { ok: false },
    { success: false },
    { sent: false },
    { dispatched: false },
    { accepted: false },
    { error: 'not connected' },
    new Error('offline'),
  ];
  for (const value of failures) {
    h.connection.cancelImpl = () => value;
    assert.equal(await h.manager.cancelTask(taskId), false, `failure value ${String(value)} must be reported as not dispatched`);
  }
  assert.equal(h.connection.cancelRequests.length, failures.length);
  assert.equal(h.tasks.byDelegation('d1').status, 'running');
  h.connection.cancelImpl = () => true;
  assert.equal(await h.manager.cancelTask(taskId), true);
  h.connection.cancelImpl = () => ({ ok: true });
  assert.equal(await h.manager.cancelTask(taskId), true);
  assert.equal(h.connection.cancelRequests.length, failures.length + 2);
  h.manager.dispose();
  await h.manager.drain(10);
});

test('constructor validates options; abort-reason helpers behave as documented', () => {
  const ports = {
    outbox: new FakeOutbox(),
    tasks: new FakeTasks(),
    connection: new FakeConnection(),
    executor: createExecutor(),
    currentTargetProvider: () => null,
  };
  assert.throws(() => new DelegationStateManager(null), TypeError);
  assert.throws(() => new DelegationStateManager({ ...ports, outbox: undefined }), TypeError);
  assert.throws(() => new DelegationStateManager({ ...ports, executor: {} }), TypeError);
  assert.throws(() => new DelegationStateManager({ ...ports, currentTargetProvider: null }), TypeError);
  assert.throws(() => new DelegationStateManager({ ...ports, maxQueue: -1 }), RangeError);
  assert.throws(() => new DelegationStateManager({ ...ports, maxQueue: 1.5 }), RangeError);
  assert.throws(() => new DelegationStateManager({ ...ports, now: 123 }), TypeError);
  assert.throws(() => new DelegationStateManager({ ...ports, minSpokenIntervalMs: -1 }), RangeError);
  assert.throws(() => new DelegationStateManager({ ...ports, minSpokenIntervalMs: Number.NaN }), RangeError);
  assert.throws(() => new DelegationStateManager({ ...ports, minSpokenIntervalMs: 'fast' }), RangeError);
  assert.doesNotThrow(() => new DelegationStateManager(ports).dispose());

  const cancelErr = createTaskCancelledError('cancelled_by_user');
  assert.equal(cancelErr.name, 'LiveError');
  assert.equal(cancelErr.code, TASK_CANCELLED_CODE);
  assert.equal(cancelErr.message, 'TASK_CANCELLED');
  assert.equal(cancelErr.reason, 'cancelled_by_user');
  assert.equal(isTaskCancelledError(cancelErr), true);
  assert.equal(isTaskCancelledError({ code: 'TASK_CANCELLED' }), true);
  assert.equal(isTaskCancelledError(new Error('nope')), false);
  assert.equal(isTaskCancelledError(undefined), false);
  assert.equal(AMBIGUOUS_FALLBACK_MESSAGE.length > 0, true);
});

// ---------------------------------------------------------------------------
// P1 spoken-progress budget
// ---------------------------------------------------------------------------

test('P1 spoken-progress budget: spoken inside the 2500ms window degrades to thinking (still persisted/recorded/sent); window elapsed -> commentary; final is never budgeted', async () => {
  let clock = 50_000;
  const h = setup({ now: () => clock });
  assert.equal(DEFAULT_MIN_SPOKEN_INTERVAL_MS, 2500);
  h.connection.emit('delegation-created', created('d-budget'));
  await drain(h.manager);
  const call = h.executor.calls[0];

  assert.equal(call.reportProgress('a spoken', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'commentary');
  const lastSpokenAt = clock;

  // Inside the window: downgraded to a silent thinking frame, accepted:true semantics kept.
  clock = lastSpokenAt + 1000;
  assert.equal(call.reportProgress('b spoken too soon', { spoken: true }), true);
  await drain(h.manager);
  const downgraded = h.connection.sent.at(-1);
  assert.equal(downgraded.kind, 'thinking');
  assert.equal(downgraded.content, 'b spoken too soon');
  assert.equal(downgraded.status, 'in_progress');
  assert.equal(downgraded.delegationId, 'd-budget');
  // persisted first, then sent to MOSS (reaches MOSS) and recorded on the task
  assert.deepEqual(persistSendOrder(h.shared, downgraded.eventId), ['outbox:append', 'connection:sendAppend']);
  assert.equal(h.outbox.all().length, 2);
  assert.deepEqual(h.tasks.byDelegation('d-budget').progress.map((p) => p.text), ['a spoken', 'b spoken too soon']);
  assert.ok(h.tasks.byDelegation('d-budget').progress.every((p) => p.source === 'backend-tool'));

  // A plain thinking report does not consume/advance the spoken window.
  clock = lastSpokenAt + 1200;
  assert.equal(call.reportProgress('c thinking'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'thinking');

  // Still inside the window measured from the last SPOKEN frame (a), not from the downgraded ones.
  clock = lastSpokenAt + 2499;
  assert.equal(call.reportProgress('d just inside', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'thinking');

  // Exactly at the window boundary the report is spoken again and the window restarts.
  clock = lastSpokenAt + 2500;
  assert.equal(call.reportProgress('e window elapsed', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'commentary');

  clock += 10;
  assert.equal(call.reportProgress('f right after e', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'thinking');

  // Final never goes through the spoken budget: still commentary/completed right inside the window.
  const beforeFinal = h.connection.sent.length;
  call.resolve({ status: 'completed', result: '最终结果' });
  await drain(h.manager);
  const final = h.connection.sent[beforeFinal];
  assert.equal(final.kind, 'commentary');
  assert.equal(final.status, 'completed');
  assert.equal(final.content, '最终结果');
  // every frame (spoken, downgraded and final) was persisted before being sent
  for (const frame of h.connection.sent) {
    assert.deepEqual(persistSendOrder(h.shared, frame.eventId), ['outbox:append', 'connection:sendAppend']);
  }
  h.manager.dispose();
});

test('P1 spoken-progress budget: priority notices bypass the window (and restart it); minSpokenIntervalMs 0 disables the budget', async () => {
  let clock = 10_000;
  const h = setup({ now: () => clock });
  h.connection.emit('delegation-created', created('d-prio'));
  await drain(h.manager);
  const call = h.executor.calls[0];

  assert.equal(call.reportProgress('spoken one', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'commentary');

  // A question/approval/waiting_user notice with priority:true is spoken immediately inside the window.
  clock += 50;
  assert.equal(call.reportProgress('需要你回答的问题', { spoken: true, priority: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'commentary');
  assert.equal(h.connection.sent.at(-1).content, '需要你回答的问题');
  // ... and the priority speech restarts the window for non-priority reports.
  clock += 100;
  assert.equal(call.reportProgress('normal progress right after notice', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'thinking');
  clock += 2400; // exactly 2500ms after the priority notice
  assert.equal(call.reportProgress('normal progress at window end', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'commentary');

  // priority:true without spoken:true stays a thinking frame (priority only lifts the budget).
  clock += 10;
  assert.equal(call.reportProgress('thinking with priority flag', { priority: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'thinking');

  // A second run with the budget disabled (0) speaks every report back to back.
  let clock2 = 20_000;
  const h2 = setup({ now: () => clock2, minSpokenIntervalMs: 0 });
  h2.connection.emit('delegation-created', created('d-nobudget'));
  await drain(h2.manager);
  const call2 = h2.executor.calls[0];
  assert.equal(call2.reportProgress('one', { spoken: true }), true);
  clock2 += 1;
  assert.equal(call2.reportProgress('two', { spoken: true }), true);
  clock2 += 1;
  assert.equal(call2.reportProgress('three', { spoken: true }), true);
  await drain(h2.manager);
  assert.deepEqual(h2.connection.sent.map((f) => f.kind), ['commentary', 'commentary', 'commentary']);
  h.manager.dispose();
  h2.manager.dispose();
});

// ---------------------------------------------------------------------------
// P2 lastSpokenProgressAt query (auto-receipt fallback)
// ---------------------------------------------------------------------------

test('P2 lastSpokenProgressAt: reports the active run timestamp only for frames actually spoken (priority included, thinking/downgraded excluded); cleared when another run is active or the run settles', async () => {
  let clock = 40_000;
  const h = setup({ now: () => clock });
  assert.equal(h.manager.lastSpokenProgressAt('unknown-task'), undefined);

  h.connection.emit('delegation-created', created('d-last', 'first'));
  await drain(h.manager);
  const taskId = h.tasks.byDelegation('d-last').taskId;
  const call = h.executor.calls[0];
  assert.equal(h.manager.lastSpokenProgressAt('not-the-active-task'), undefined);
  assert.equal(h.manager.lastSpokenProgressAt(taskId), undefined, 'no spoken frame yet');

  // A plain thinking report never updates the timestamp.
  clock = 40_100;
  assert.equal(call.reportProgress('thinking only'), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'thinking');
  assert.equal(h.manager.lastSpokenProgressAt(taskId), undefined);

  // First spoken frame records the injected clock value.
  clock = 41_000;
  assert.equal(call.reportProgress('spoken one', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'commentary');
  assert.equal(h.manager.lastSpokenProgressAt(taskId), 41_000);

  // Spoken requested inside the 2500ms budget is downgraded to thinking and must NOT advance it.
  clock = 41_500;
  assert.equal(call.reportProgress('too soon', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'thinking');
  assert.equal(h.manager.lastSpokenProgressAt(taskId), 41_000);

  // Priority notices are actually spoken, bypass the budget and do advance it.
  clock = 42_000;
  assert.equal(call.reportProgress('needs an answer', { spoken: true, priority: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'commentary');
  assert.equal(h.manager.lastSpokenProgressAt(taskId), 42_000);

  // priority:true without spoken:true is still thinking and does not advance it.
  clock = 42_100;
  assert.equal(call.reportProgress('thinking with priority flag', { priority: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sent.at(-1).kind, 'thinking');
  assert.equal(h.manager.lastSpokenProgressAt(taskId), 42_000);

  // Queue a second task, then finish the first: only the active run answers.
  h.connection.emit('delegation-created', created('d-last-2', 'second'));
  await drain(h.manager);
  assert.equal(h.manager.lastSpokenProgressAt(taskId), 42_000, 'still the active run before settling');
  call.resolve({ status: 'completed', result: 'first done' });
  await drain(h.manager);
  const task2Id = h.tasks.byDelegation('d-last-2').taskId;
  assert.notEqual(task2Id, taskId);
  assert.equal(h.executor.calls.length, 2);
  assert.equal(h.manager.lastSpokenProgressAt(taskId), undefined, 'a non-active task id has no timestamp');
  assert.equal(h.manager.lastSpokenProgressAt(task2Id), undefined, 'the fresh run has not spoken yet');

  // The new run keeps its own timestamp.
  clock = 50_000;
  const call2 = h.executor.calls[1];
  assert.equal(call2.reportProgress('second spoken', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.manager.lastSpokenProgressAt(task2Id), 50_000);
  assert.equal(h.manager.lastSpokenProgressAt(taskId), undefined);

  // After the run settles no task id answers.
  call2.resolve({ status: 'completed', result: 'second done' });
  await drain(h.manager);
  assert.equal(h.manager.lastSpokenProgressAt(task2Id), undefined);
  assert.equal(h.manager.lastSpokenProgressAt(taskId), undefined);
  h.manager.dispose();
  assert.equal(h.manager.lastSpokenProgressAt(task2Id), undefined, 'disposed manager never reports a timestamp');
});

// ---------------------------------------------------------------------------
// P0-2/P0-3 terminal delegation (delegation_terminal / unknown_delegation_id)
// ---------------------------------------------------------------------------

test('P0-2/P0-3: unknown_delegation_id is terminal like delegation_terminal: pending frames dropped, never replayed, late progress refused, and the completed local task produces needs-summary exactly once', async () => {
  for (const code of ['delegation_terminal', 'unknown_delegation_id']) {
    const h = setup();
    h.connection.emit('delegation-created', created('d-term', 'terminal test'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    const taskId = h.tasks.byDelegation('d-term').taskId;
    assert.equal(call.reportProgress('p1'), true);
    assert.equal(call.reportProgress('p2', { spoken: true }), true);
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 2);
    const [p1, p2] = h.connection.sent;
    assert.equal(h.outbox.byDelegation('d-term').length, 2);

    reject(h.connection, p1.eventId, code);
    await drain(h.manager);
    assert.equal(h.outbox.byDelegation('d-term').length, 0, `${code}: pending frames incl. p2 are removed`);
    assert.equal(call.signal.aborted, false, `${code}: executor is not aborted`);
    assert.equal(h.tasks.byDelegation('d-term').status, 'running');
    assert.deepEqual(h.events.needsSummary, [], `${code}: no summary is consumed while the task is still running`);

    // Later appends for the terminal delegation are refused locally and never hit the wire.
    assert.equal(call.reportProgress('p3 too late'), false);
    assert.equal(call.reportProgress('p3 spoken too late', { spoken: true }), false);
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 2);
    assert.equal(h.outbox.all().length, 0);

    // Reconnect replays nothing for the terminal delegation.
    reconnectSame(h.connection);
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 2, `${code}: terminal delegation is never replayed`);

    // Local task finishes: result is recorded, no final frame is produced/sent, and the result enters the summary path once.
    call.resolve({ status: 'completed', result: 'local result only' });
    await drain(h.manager);
    const task = h.tasks.byDelegation('d-term');
    assert.equal(task.status, 'completed');
    assert.equal(task.result, 'local result only');
    assert.equal(h.connection.sent.length, 2);
    assert.equal(h.outbox.all().length, 0);
    assert.deepEqual(h.events.needsSummary, [{ taskIds: [taskId] }], `${code}: exactly one needs-summary for the completed local task`);

    // Late acks, duplicate rejections and extra reconnects never emit a second summary or send anything.
    ack(h.connection, p2.eventId);
    reject(h.connection, p1.eventId, code);
    reconnectSame(h.connection);
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 2);
    assert.equal(h.outbox.all().length, 0);
    assert.equal(h.events.needsSummary.length, 1);
    h.manager.dispose();
  }
});

// ---------------------------------------------------------------------------
// Bug2: spoken-progress hold buffer (progress + final no longer played twice)
// ---------------------------------------------------------------------------

function makeFakeTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    timers: {
      setTimeout(fn, ms) {
        seq += 1;
        pending.set(seq, { fn, ms });
        return seq;
      },
      clearTimeout(handle) {
        pending.delete(handle);
      },
    },
    count: () => pending.size,
    delays: () => [...pending.values()].map((entry) => entry.ms),
    fireDelay(ms) {
      for (const [id, entry] of [...pending]) {
        if (entry.ms !== ms) continue;
        pending.delete(id);
        entry.fn();
        return true;
      }
      return false;
    },
    fireAll() {
      for (const [id, entry] of [...pending]) {
        if (pending.get(id) !== entry) continue;
        pending.delete(id);
        entry.fn();
      }
    },
  };
}

test('Bug2 hold buffer: default 1500ms window records spoken progress immediately but appends commentary only when the window elapses on an active run', async () => {
  assert.equal(DEFAULT_SPOKEN_PROGRESS_HOLD_MS, 1500);
  const ft = makeFakeTimers();
  const h = setup({ defaultHold: true, timers: ft.timers, executionTimeoutMs: 0, cancelGraceMs: 0 });
  try {
    h.connection.emit('delegation-created', created('d-hold', '检索资料'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    assert.equal(call.reportProgress('阶段性进展：正在检索', { spoken: true }), true);
    await drain(h.manager);
    assert.deepEqual(ft.delays(), [1500], 'hold uses the production default window when spokenProgressHoldMs is omitted');
    assert.equal(h.connection.sent.length, 0, 'held: nothing sent yet');
    assert.equal(h.outbox.all().length, 0, 'held: nothing persisted into the outbox yet');
    assert.deepEqual(h.tasks.byDelegation('d-hold').progress.map((p) => p.text), ['阶段性进展：正在检索']);
    assert.equal(typeof h.manager.lastSpokenProgressAt(call.taskId), 'number', 'a held spoken report still counts as spoken progress');

    assert.equal(ft.fireDelay(1500), true);
    await drain(h.manager);
    assert.equal(ft.count(), 0);
    assert.equal(h.connection.sent.length, 1);
    assert.equal(h.connection.sent[0].kind, 'commentary');
    assert.equal(h.connection.sent[0].status, 'in_progress');
    assert.equal(h.connection.sent[0].content, '阶段性进展：正在检索');
    assert.equal(h.outbox.all().length, 1);
    assert.deepEqual(h.tasks.byDelegation('d-hold').progress.map((p) => p.text), ['阶段性进展：正在检索'], 'flush must not duplicate task.progress');
    ft.fireAll();
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 1, 'a flushed hold never fires twice');
  } finally {
    h.manager.dispose();
  }
});

test('Bug2 hold buffer: a final result resolving inside the window clears the pending timer and drops the spoken progress — only one completed commentary frame is ever sent', async () => {
  const ft = makeFakeTimers();
  const h = setup({ defaultHold: true, timers: ft.timers, executionTimeoutMs: 0, cancelGraceMs: 0 });
  try {
    h.connection.emit('delegation-created', created('d-early', '计算答案'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    assert.equal(call.reportProgress('结果：答案是 42', { spoken: true }), true);
    await drain(h.manager);
    assert.deepEqual(ft.delays(), [1500]);
    assert.equal(h.connection.sent.length, 0);

    call.resolve({ status: 'completed', result: '结果：答案是 42' });
    await drain(h.manager, 8);
    assert.equal(ft.count(), 0, 'pending hold timer cleared before enqueueing the final');
    assert.equal(h.connection.sent.length, 1);
    assert.equal(h.connection.sent[0].kind, 'commentary');
    assert.equal(h.connection.sent[0].status, 'completed');
    assert.equal(h.connection.sent[0].content, '结果：答案是 42');
    assert.equal(h.connection.sent.some((f) => f.status === 'in_progress'), false, 'held progress never becomes a second spoken frame');
    assert.equal(h.outbox.all().length, 1);
    assert.deepEqual(h.tasks.byDelegation('d-early').progress.map((p) => p.text), ['结果：答案是 42'], 'the progress entry stays recorded on the task');

    ft.fireAll();
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 1, 'dropped progress never reaches the transport later');
    assert.equal(h.connection.sent.some((f) => f.status === 'in_progress'), false);
  } finally {
    h.manager.dispose();
  }
});

test('Bug2 hold buffer: newer spoken progress replaces the pending one; priority notices are sent immediately and clear pending progress', async () => {
  const ft = makeFakeTimers();
  const h = setup({ defaultHold: true, timers: ft.timers, executionTimeoutMs: 0, cancelGraceMs: 0, minSpokenIntervalMs: 0 });
  try {
    h.connection.emit('delegation-created', created('d-replace', '多步任务'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    assert.equal(call.reportProgress('旧进度', { spoken: true }), true);
    await drain(h.manager);
    assert.deepEqual(ft.delays(), [1500]);

    assert.equal(call.reportProgress('新进度', { spoken: true }), true);
    await drain(h.manager);
    assert.deepEqual(ft.delays(), [1500], 'the old timer was cleared and replaced by exactly one new timer');
    assert.equal(h.connection.sent.length, 0);
    assert.equal(ft.fireDelay(1500), true);
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 1);
    assert.equal(h.connection.sent[0].content, '新进度');
    assert.equal(h.connection.sent.some((f) => f.content === '旧进度'), false, 'replaced pending progress is never sent');

    // A priority (interactive) notice inside an open window is sent at once and drops the pending progress.
    assert.equal(call.reportProgress('缓冲中的进度', { spoken: true }), true);
    await drain(h.manager);
    assert.equal(ft.count(), 1);
    assert.equal(call.reportProgress('需要你回答的问题', { spoken: true, priority: true }), true);
    await drain(h.manager);
    assert.equal(ft.count(), 0, 'priority clears the pending hold timer');
    assert.equal(h.connection.sent.length, 2);
    assert.equal(h.connection.sent[1].kind, 'commentary');
    assert.equal(h.connection.sent[1].status, 'in_progress');
    assert.equal(h.connection.sent[1].content, '需要你回答的问题');
    ft.fireAll();
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 2, 'superseded held progress is never sent');
    assert.equal(h.connection.sent.some((f) => f.content === '缓冲中的进度'), false);
    assert.deepEqual(
      h.tasks.byDelegation('d-replace').progress.map((p) => p.text),
      ['旧进度', '新进度', '缓冲中的进度', '需要你回答的问题'],
      'every report stays recorded on the task even when its spoken frame is dropped',
    );
  } finally {
    h.manager.dispose();
  }
});

test('Bug2 hold buffer: delegation-cancelled, dispose and drain each clear the pending timer (buffered progress is never spoken)', async () => {
  // delegation-cancelled
  {
    const ft = makeFakeTimers();
    const h = setup({ defaultHold: true, timers: ft.timers, executionTimeoutMs: 0, cancelGraceMs: 0 });
    try {
      h.connection.emit('delegation-created', created('d-cancel-hold', '取消任务'));
      await drain(h.manager);
      const call = h.executor.calls[0];
      assert.equal(call.reportProgress('将被取消的进度', { spoken: true }), true);
      await drain(h.manager);
      assert.equal(ft.count(), 1);
      cancelled(h.connection, 'd-cancel-hold');
      assert.equal(ft.count(), 0, 'cancel clears the hold timer');
      call.resolve({ status: 'cancelled' });
      await drain(h.manager, 8);
      assert.equal(h.connection.sent.some((f) => f.content === '将被取消的进度'), false);
      assert.equal(h.connection.sent.length, 1);
      assert.equal(h.connection.sent[0].kind, 'commentary');
      assert.equal(h.connection.sent[0].status, 'failed');
    } finally {
      h.manager.dispose();
    }
  }
  // dispose
  {
    const ft = makeFakeTimers();
    const h = setup({ defaultHold: true, timers: ft.timers, executionTimeoutMs: 0, cancelGraceMs: 0 });
    h.connection.emit('delegation-created', created('d-dispose-hold', '释放任务'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    assert.equal(call.reportProgress('将被释放的进度', { spoken: true }), true);
    await drain(h.manager);
    assert.equal(ft.count(), 1);
    h.manager.dispose();
    assert.equal(ft.count(), 0, 'dispose clears the hold timer');
    ft.fireAll();
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 0, 'nothing is flushed after dispose');
  }
  // drain
  {
    const ft = makeFakeTimers();
    const h = setup({ defaultHold: true, timers: ft.timers, executionTimeoutMs: 0, cancelGraceMs: 0 });
    try {
      h.connection.emit('delegation-created', created('d-drain-hold', '排空任务'));
      await drain(h.manager);
      const call = h.executor.calls[0];
      assert.equal(call.reportProgress('drain 前的进度', { spoken: true }), true);
      await drain(h.manager);
      assert.equal(ft.count(), 1);
      const settled = await h.manager.drain(20);
      assert.equal(settled, false, 'executor ignored the abort past the budget');
      assert.equal(ft.count(), 0, 'drain clears the hold timer');
      await drain(h.manager);
      ft.fireAll();
      await drain(h.manager);
      assert.equal(h.connection.sent.some((f) => f.content === 'drain 前的进度'), false);
      assert.equal(h.tasks.byDelegation('d-drain-hold').status, 'ambiguous');
    } finally {
      h.manager.dispose();
    }
  }
});

test('Bug2 hold buffer: execution timeout clears the pending hold timer and only the ambiguous final frame is sent', async () => {
  const ft = makeFakeTimers();
  const h = setup({ defaultHold: true, timers: ft.timers, executionTimeoutMs: 100, cancelGraceMs: 0 });
  try {
    h.connection.emit('delegation-created', created('d-timeout-hold', '超时任务'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    assert.equal(call.reportProgress('超时前的进度', { spoken: true }), true);
    await drain(h.manager);
    assert.deepEqual(ft.delays().sort((a, b) => a - b), [100, 1500]);
    assert.equal(ft.fireDelay(100), true);
    await drain(h.manager, 8);
    assert.equal(ft.count(), 0, 'timeout cleared the hold timer');
    assert.equal(h.connection.sent.length, 1);
    assert.equal(h.connection.sent[0].kind, 'commentary');
    assert.equal(h.connection.sent[0].status, 'failed');
    ft.fireAll();
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 1);
    assert.equal(h.connection.sent.some((f) => f.status === 'in_progress'), false);
    assert.equal(h.tasks.byDelegation('d-timeout-hold').status, 'ambiguous');
  } finally {
    h.manager.dispose();
  }
});

// ---------------------------------------------------------------------------
// Bug3: delivery retires the delegation; restart restore reads deliveredAt
// ---------------------------------------------------------------------------

class FakeSummaries {
  constructor(records = []) {
    this.records = new Map(records.map((record) => [record.delegationId, structuredClone(record)]));
  }
  async listSummaries() {
    return [...this.records.values()].map((record) => structuredClone(record));
  }
}

test('Bug3 retire after summary delivery: a terminal task parks/removes every pending frame (progress + final) and is never replayed or summarized again', async () => {
  const h = setup();
  try {
    h.connection.emit('delegation-created', created('d-retire', '整理结果'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    assert.equal(call.reportProgress('中间进度', { spoken: true }), true);
    await drain(h.manager);
    call.resolve({ status: 'completed', result: '最终结果' });
    await drain(h.manager, 8);
    const taskId = call.taskId;
    assert.equal(h.tasks.byDelegation('d-retire').status, 'completed');
    const pendingBefore = h.outbox.byDelegation('d-retire');
    assert.ok(pendingBefore.some((f) => f.status === 'in_progress'), JSON.stringify(pendingBefore));
    assert.ok(pendingBefore.some((f) => f.status === 'completed'), JSON.stringify(pendingBefore));
    const sentBefore = h.connection.sent.length;

    await h.manager.retireDelegationAfterSummaryDelivery('d-retire');
    await drain(h.manager);
    assert.deepEqual(h.outbox.byDelegation('d-retire'), [], 'every pending frame of the retired delegation is removed');
    assert.equal([...h.manager.frames.values()].some((t) => t.frame.delegationId === 'd-retire'), false, 'tracked frames are parked');
    assert.equal(h.manager.summaryDelivered.has('d-retire'), true);
    assert.equal(h.manager.summaryNotified.has(taskId), true);

    // same-session reconnect never replays a retired frame
    h.connection.emit('reconnected', { sameSession: true });
    h.manager.releaseReplay();
    await drain(h.manager, 6);
    // new-session boundary never asks for a summary again
    h.connection.emit('reconnected', { sameSession: false });
    await drain(h.manager, 6);
    assert.deepEqual(h.events.needsSummary, [], 'a retired delegation is never summarized again');
    assert.equal(h.connection.sent.length, sentBefore, 'retired frames are never sent again');
    // duplicate delegation for the retired id is still deduped
    h.connection.emit('delegation-created', created('d-retire', '重复'));
    await drain(h.manager);
    assert.equal(h.executor.calls.length, 1);
  } finally {
    h.manager.dispose();
  }
});

test('Bug3 retire is a no-op for a still-running task: its pending progress and later final frame are still delivered normally', async () => {
  const h = setup({ minSpokenIntervalMs: 0 });
  try {
    h.connection.emit('delegation-created', created('d-running', '运行中任务'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    assert.equal(call.reportProgress('早先进度', { spoken: true }), true);
    await drain(h.manager);
    await h.manager.retireDelegationAfterSummaryDelivery('d-running');
    await drain(h.manager);
    assert.equal(h.manager.summaryDelivered.has('d-running'), false, 'a non-terminal task is never retired');
    assert.equal(h.outbox.byDelegation('d-running').length, 1, 'its pending progress frame was not parked');
    assert.equal(call.reportProgress('后续进展', { spoken: true }), true);
    await drain(h.manager);
    assert.equal(h.connection.sent.filter((f) => f.content === '后续进展').length, 1);
    call.resolve({ status: 'completed', result: '最终答复' });
    await drain(h.manager, 8);
    const finals = h.connection.sent.filter((f) => f.status === 'completed');
    assert.equal(finals.length, 1);
    assert.equal(finals[0].content, '最终答复');
    assert.equal(h.outbox.byDelegation('d-running').some((f) => f.status === 'completed'), true);
    assert.deepEqual(h.events.needsSummary, []);
  } finally {
    h.manager.dispose();
  }
});

test('Bug3 restore reads deliveredAt: a delivered terminal delegation is marked notified, its residual outbox frames are cleared, replay/boundary emit nothing; an undelivered one still needs a summary', async () => {
  const outbox = new FakeOutbox();
  outbox.seed({ id: 'ob_del', eventId: 'evt_del_old', delegationId: 'dlg-delivered', kind: 'commentary', content: '已交付的结果', status: 'completed', createdAt: 1, tries: 1 });
  const tasks = new FakeTasks();
  await tasks.upsert({ taskId: 'vt-delivered', delegationId: 'dlg-delivered', targetSessionId: 'sess-A', targetTitle: '会话A标题', objective: '旧任务', status: 'completed', createdAt: 1, updatedAt: 2, progress: [], result: '已交付的结果' });
  const summaries = new FakeSummaries([{ delegationId: 'dlg-delivered', taskId: 'vt-delivered', deliveredAt: 999 }]);
  const h = setup({ outbox, tasks, summaries });
  try {
    await drain(h.manager, 8);
    assert.equal(h.outbox.byDelegation('dlg-delivered').length, 0, 'residual outbox frames cleared at restore');
    assert.equal(h.manager.summaryDelivered.has('dlg-delivered'), true);
    assert.equal(h.manager.summaryNotified.has('vt-delivered'), true);
    h.connection.emit('reconnected', { sameSession: true });
    await drain(h.manager, 4);
    h.connection.emit('reconnected', { sameSession: false });
    await drain(h.manager, 6);
    assert.deepEqual(h.events.needsSummary, [], 'delivered delegation never triggers needs-summary after restart');
    assert.equal(h.connection.sent.length, 0, 'nothing replayed');
    h.connection.emit('delegation-created', created('dlg-delivered', '重复投递'));
    await drain(h.manager);
    assert.equal(h.executor.calls.length, 0, 'restored dedupe still works');
    assert.equal(h.outbox.all().length, 0);
  } finally {
    h.manager.dispose();
  }

  // Contrast: without deliveredAt, the restored pending final still leads to needs-summary on a new session.
  const outbox2 = new FakeOutbox();
  outbox2.seed({ id: 'ob_undel', eventId: 'evt_undel_old', delegationId: 'dlg-undelivered', kind: 'commentary', content: '未交付的结果', status: 'completed', createdAt: 1, tries: 1 });
  const tasks2 = new FakeTasks();
  await tasks2.upsert({ taskId: 'vt-undel', delegationId: 'dlg-undelivered', targetSessionId: 'sess-A', targetTitle: '会话A标题', objective: '旧任务', status: 'completed', createdAt: 1, updatedAt: 2, progress: [], result: '未交付的结果' });
  const summaries2 = new FakeSummaries([{ delegationId: 'dlg-undelivered', taskId: 'vt-undel' }]);
  const h2 = setup({ outbox: outbox2, tasks: tasks2, summaries: summaries2 });
  try {
    await drain(h2.manager, 8);
    h2.connection.emit('reconnected', { sameSession: false });
    await drain(h2.manager, 6);
    assert.deepEqual(h2.events.needsSummary, [{ taskIds: ['vt-undel'] }]);
  } finally {
    h2.manager.dispose();
  }
});

test('P0-3: delegation_terminal/unknown_delegation_id rejecting an earlier progress frame AFTER the final was emitted still hands the terminal task to needs-summary', async () => {
  for (const code of ['delegation_terminal', 'unknown_delegation_id']) {
    const h = setup();
    h.connection.emit('delegation-created', created('d-final', 'final then terminal'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    const taskId = h.tasks.byDelegation('d-final').taskId;
    assert.equal(call.reportProgress('p1'), true);
    await drain(h.manager);
    const p1 = h.connection.sent[0];
    // Task completes while p1 is still unacked: the final is emitted, persisted and sent.
    call.resolve({ status: 'completed', result: 'final result' });
    await drain(h.manager);
    const final = h.connection.sent[1];
    assert.equal(final.status, 'completed');
    assert.equal(h.outbox.byDelegation('d-final').length, 2);
    assert.deepEqual(h.events.needsSummary, []);

    // The late rejection of the older progress frame drops every pending frame of the delegation...
    reject(h.connection, p1.eventId, code);
    await drain(h.manager);
    assert.equal(h.outbox.byDelegation('d-final').length, 0);
    assert.equal(h.tasks.byDelegation('d-final').status, 'completed');
    assert.equal(h.tasks.byDelegation('d-final').result, 'final result');
    // ...and the terminal task goes to summary exactly once even though the final had already been emitted.
    assert.deepEqual(h.events.needsSummary, [{ taskIds: [taskId] }]);

    // A later ack for the dropped final and another reconnect change nothing.
    ack(h.connection, final.eventId);
    reconnectSame(h.connection);
    await drain(h.manager);
    assert.equal(h.events.needsSummary.length, 1);
    assert.equal(h.outbox.all().length, 0);
    assert.equal(h.connection.sent.length, 2);
    h.manager.dispose();
  }
});

// ---------------------------------------------------------------------------
// Approval/question notice dedupe by structured noticeKey (requestId level)
// ---------------------------------------------------------------------------

test('approval dedup A: structured noticeKey dedupes priority interactive notices independent of text; different keys each speak once; budget/hold bypass kept; plain spoken never consumes a key', async () => {
  // --- hold-window scenario (production default hold, no budget)
  {
    const ft = makeFakeTimers();
    let clock = 70_000;
    const h = setup({ defaultHold: true, timers: ft.timers, executionTimeoutMs: 0, cancelGraceMs: 0, minSpokenIntervalMs: 0, now: () => clock });
    try {
      h.connection.emit('delegation-created', created('d-notice-hold', '审批去重'));
      await drain(h.manager);
      const call = h.executor.calls[0];
      const taskId = h.tasks.byDelegation('d-notice-hold').taskId;
      const key1 = 'interaction:approval:a_req_1';

      // First priority spoken notice for the request: immediate commentary, no hold timer.
      assert.equal(await call.reportProgress('需要审批：工具 bash 请求执行（执行命令）', { spoken: true, priority: true, noticeKind: 'approval', noticeKey: key1 }), true);
      await drain(h.manager);
      assert.equal(ft.count(), 0, 'priority notices bypass the hold buffer');
      assert.deepEqual(h.connection.sent.map((f) => [f.kind, f.content]), [['commentary', '需要审批：工具 bash 请求执行（执行命令）']]);
      const firstSpokenAt = h.manager.lastSpokenProgressAt(taskId);
      assert.equal(firstSpokenAt, clock);
      assert.equal(h.tasks.byDelegation('d-notice-hold').progress.length, 1);

      // Same key again with DIFFERENT text: dropped outright, no frame, no progress, no budget restart.
      clock += 50;
      assert.equal(call.reportProgress('需要你处理（权限审批）：目标会话正在等待你的回答或审批，任务尚未完成。', { spoken: true, priority: true, noticeKind: 'waiting_user', noticeKey: key1 }), false);
      await drain(h.manager);
      assert.equal(h.connection.sent.length, 1, 'same noticeKey never produces a second commentary');
      assert.equal(ft.count(), 0);
      assert.equal(h.tasks.byDelegation('d-notice-hold').progress.length, 1, 'dropped duplicate leaves no progress entry');
      assert.equal(h.manager.lastSpokenProgressAt(taskId), firstSpokenAt, 'dropped duplicate does not restart the spoken budget window');

      // Different requestId: its own single commentary even inside the budget/hold window.
      clock += 10;
      const key2 = 'interaction:approval:a_req_2';
      assert.equal(await call.reportProgress('需要审批：工具 write 请求执行（写入文件）', { spoken: true, priority: true, noticeKind: 'approval', noticeKey: key2 }), true);
      await drain(h.manager);
      assert.equal(ft.count(), 0);
      assert.equal(h.connection.sent.length, 2);
      assert.equal(h.connection.sent[1].kind, 'commentary');
      assert.equal(h.connection.sent[1].content, '需要审批：工具 write 请求执行（写入文件）');

      // priority:true WITHOUT spoken:true is only a thinking frame: it must not consume the key.
      clock += 10;
      const keyThink = 'interaction:question:q_think';
      assert.equal(call.reportProgress('thinking with priority flag', { priority: true, noticeKind: 'question', noticeKey: keyThink }), true);
      await drain(h.manager);
      assert.equal(h.connection.sent.at(-1).kind, 'thinking');
      assert.equal(await call.reportProgress('需要用户回答的问题（真正播报）', { spoken: true, priority: true, noticeKind: 'question', noticeKey: keyThink }), true);
      await drain(h.manager);
      assert.equal(h.connection.sent.at(-1).kind, 'commentary');
      assert.equal(h.connection.sent.at(-1).content, '需要用户回答的问题（真正播报）');

      // A plain spoken report carrying a noticeKey is held (not emitted now); it must not consume the key.
      const keyHeld = 'interaction:question:q_held';
      assert.equal(call.reportProgress('普通 spoken 进度（会被缓冲）', { spoken: true, noticeKey: keyHeld }), true);
      await drain(h.manager);
      assert.equal(ft.count(), 1, 'plain spoken report is held, not emitted');
      const sentBeforePriority = h.connection.sent.length;
      clock += 10;
      assert.equal(await call.reportProgress('需要用户回答的问题（缓冲期间的真实 priority）', { spoken: true, priority: true, noticeKind: 'question', noticeKey: keyHeld }), true);
      await drain(h.manager);
      assert.equal(ft.count(), 0, 'priority clears the pending held timer');
      assert.equal(h.connection.sent.length, sentBeforePriority + 1);
      assert.equal(h.connection.sent.at(-1).kind, 'commentary');
      assert.equal(h.connection.sent.at(-1).content, '需要用户回答的问题（缓冲期间的真实 priority）');
      ft.fireAll();
      await drain(h.manager);
      assert.equal(h.connection.sent.some((f) => f.content === '普通 spoken 进度（会被缓冲）'), false, 'the superseded plain spoken report is never sent');
    } finally {
      h.manager.dispose();
    }
  }

  // --- budget scenario: downgraded plain spoken reports never consume a key
  {
    let clock = 90_000;
    const h = setup({ now: () => clock, minSpokenIntervalMs: 2500, executionTimeoutMs: 0, cancelGraceMs: 0 });
    try {
      h.connection.emit('delegation-created', created('d-notice-budget', '审批去重预算'));
      await drain(h.manager);
      const call = h.executor.calls[0];
      const keyA = 'interaction:approval:a_budget_1';
      assert.equal(await call.reportProgress('需要审批：工具 bash', { spoken: true, priority: true, noticeKey: keyA }), true);
      await drain(h.manager);
      const spokenCount = h.connection.sent.length;
      // Ordinary spoken report with a noticeKey inside the 2500ms window: downgraded to thinking, key NOT consumed.
      clock += 100;
      assert.equal(call.reportProgress('普通进度（预算内降级）', { spoken: true, noticeKey: 'interaction:approval:a_budget_2' }), true);
      await drain(h.manager);
      assert.equal(h.connection.sent.at(-1).kind, 'thinking');
      assert.equal(h.connection.sent.length, spokenCount + 1);
      // The same key can still be spoken immediately as a priority notice inside the window.
      clock += 10;
      assert.equal(await call.reportProgress('需要审批：工具 write', { spoken: true, priority: true, noticeKey: 'interaction:approval:a_budget_2' }), true);
      await drain(h.manager);
      assert.equal(h.connection.sent.at(-1).kind, 'commentary');
      assert.equal(h.connection.sent.at(-1).content, '需要审批：工具 write');
      // ...and a repeat with the same key is dropped, leaving the budget window alone.
      const taskId = h.tasks.byDelegation('d-notice-budget').taskId;
      const lastSpoken = h.manager.lastSpokenProgressAt(taskId);
      clock += 100;
      assert.equal(call.reportProgress('需要审批：工具 write（重复播报）', { spoken: true, priority: true, noticeKey: 'interaction:approval:a_budget_2' }), false);
      await drain(h.manager);
      assert.equal(h.connection.sent.at(-1).content, '需要审批：工具 write');
      assert.equal(h.manager.lastSpokenProgressAt(taskId), lastSpoken);
    } finally {
      h.manager.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// H1: same run, two requestIds, IDENTICAL rendered approval text
// ---------------------------------------------------------------------------

test('H1 approval notice dedupe: two different requestIds of the same run with IDENTICAL text each produce their own commentary; same key still dropped; text dedupe for ordinary progress kept', async () => {
  const h = setup({ minSpokenIntervalMs: 0, executionTimeoutMs: 0, cancelGraceMs: 0 });
  try {
    h.connection.emit('delegation-created', created('d-h1-same-text', '同文审批'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    // Identical to what announceApproval renders for two bash approvals with the same (or no) reason.
    const sameText = '需要审批：工具 bash 请求执行（执行命令）。请在电脑或手机界面上亲自批准或拒绝；语音不能代答审批，也不要调用 concertante_voice_answer_question。';
    const notice = (requestId) => ({ spoken: true, priority: true, noticeKind: 'approval', noticeKey: `interaction:approval:${requestId}` });

    assert.equal(await call.reportProgress(sameText, notice('a_1')), true);
    await drain(h.manager);
    assert.deepEqual(h.connection.sent.map((f) => [f.kind, f.status, f.content]), [['commentary', 'in_progress', sameText]]);

    // Second approval request: different noticeKey, SAME rendered text.
    assert.equal(await call.reportProgress(sameText, notice('a_2')), true, 'a new noticeKey must not be blocked by the same-text dedupe');
    await drain(h.manager);
    const spoken = h.connection.sent.filter((f) => f.content === sameText);
    assert.equal(spoken.length, 2, 'both approval requests were spoken (one commentary each)');
    assert.ok(spoken.every((f) => f.kind === 'commentary' && f.status === 'in_progress'));
    assert.notEqual(spoken[0].eventId, spoken[1].eventId);
    assert.equal(h.tasks.byDelegation('d-h1-same-text').progress.filter((p) => p.text === sameText).length, 2);

    // Same requestId again (same OR different wording): still dropped by its key.
    assert.equal(call.reportProgress(sameText, notice('a_1')), false);
    assert.equal(call.reportProgress('需要审批：同一个请求改了文案', notice('a_1')), false);
    await drain(h.manager);
    assert.equal(h.connection.sent.filter((f) => f.content === sameText).length, 2);
    assert.equal(h.connection.sent.some((f) => f.content === '需要审批：同一个请求改了文案'), false);

    // Ordinary progress: same-text dedupe still applies (silent thinking).
    assert.equal(call.reportProgress('普通进度文本', { spoken: false }), true);
    await drain(h.manager);
    assert.equal(call.reportProgress('普通进度文本', { spoken: false }), false);
    assert.equal(call.reportProgress('普通进度文本', { spoken: false }), false);
    await drain(h.manager);
    assert.equal(h.connection.sent.filter((f) => f.content === '普通进度文本').length, 1);
    assert.equal(h.connection.sent.find((f) => f.content === '普通进度文本').kind, 'thinking');

    // Ordinary spoken progress is also text-deduped (the duplicate is dropped outright).
    assert.equal(call.reportProgress('普通口播进度', { spoken: true }), true);
    await drain(h.manager);
    assert.equal(call.reportProgress('普通口播进度', { spoken: true }), false);
    await drain(h.manager);
    assert.equal(h.connection.sent.filter((f) => f.content === '普通口播进度').length, 1);

    // A priority notice with a NEW key is not blocked even when an ordinary
    // progress report already claimed the exact same text.
    assert.equal(call.reportProgress('先作为普通进度出现的文本', { spoken: false }), true);
    await drain(h.manager);
    assert.equal(await call.reportProgress('先作为普通进度出现的文本', { spoken: true, priority: true, noticeKind: 'question', noticeKey: 'interaction:question:q_same_as_progress' }), true);
    await drain(h.manager);
    const mixed = h.connection.sent.filter((f) => f.content === '先作为普通进度出现的文本');
    assert.deepEqual(mixed.map((f) => f.kind), ['thinking', 'commentary']);
  } finally {
    h.manager.dispose();
  }
});

// ---------------------------------------------------------------------------
// L1: noticeKey is consumed only after durable persistence
// ---------------------------------------------------------------------------

test('L1 noticeKey persistence: a priority notice whose outbox.append fails does NOT consume its noticeKey; the same requestId can be retried and spoken once', async () => {
  const h = setup({ minSpokenIntervalMs: 0, executionTimeoutMs: 0, cancelGraceMs: 0 });
  try {
    h.connection.emit('delegation-created', created('d-l1-key', '审批重试'));
    await drain(h.manager);
    const call = h.executor.calls[0];
    const key = 'interaction:approval:a_retry';
    const text = '需要审批：工具 bash 请求执行（磁盘失败重试）。请在电脑或手机界面上亲自批准或拒绝；语音不能代答审批，也不要调用 concertante_voice_answer_question。';
    const opts = { spoken: true, priority: true, noticeKind: 'approval', noticeKey: key };

    // First attempt: Outbox append fails -> non-final frame is parked and never sent.
    // L2: the returned Promise resolves false only after the real append failed.
    h.outbox.failAppendTimes = 1;
    assert.equal(await call.reportProgress(text, opts), false, 'the notice only resolves true after durable persistence: failed append -> false');
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 0, 'append failure -> nothing reached the transport');
    assert.equal(h.outbox.all().length, 0);

    // Same requestId retried (identical text!): must NOT be mistaken for a duplicate.
    assert.equal(await call.reportProgress(text, opts), true, 'noticeKey claim was released after the failed append and the retry persisted');
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 1, 'retry is persisted and spoken exactly once');
    assert.equal(h.connection.sent[0].kind, 'commentary');
    assert.equal(h.connection.sent[0].content, text);
    assert.equal(h.outbox.all().length, 1);

    // Once durably persisted, the key IS consumed: same requestId again is dropped.
    assert.equal(call.reportProgress(text, opts), false);
    assert.equal(call.reportProgress('需要审批：同请求不同文案', opts), false);
    await drain(h.manager);
    assert.equal(h.connection.sent.length, 1);

    // A different requestId with the same text is still independent.
    assert.equal(await call.reportProgress(text, { ...opts, noticeKey: 'interaction:approval:a_retry_2' }), true);
    await drain(h.manager);
    assert.equal(h.connection.sent.filter((f) => f.content === text).length, 2);
  } finally {
    h.manager.dispose();
  }
});
