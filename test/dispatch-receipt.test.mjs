// Dispatch-receipt fix: delegation-layer tests for the one-time spoken
// "任务已创建" system receipt (independent per-task Outbox path, no hold
// buffer, no spoken budget, never folded into the final result).
//
//   npx tsc -p tsconfig.json && node --test test/dispatch-receipt.test.mjs
//
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import {
  DelegationStateManager,
  buildTaskCreatedReceipt,
  TASK_CREATED_RECEIPT_PREFIX,
  NO_TARGET_MESSAGE,
  QUEUE_FULL_MESSAGE,
  RESTORE_FAILED_MESSAGE,
  APPEND_MAX_CHARS,
  DEFAULT_MIN_SPOKEN_INTERVAL_MS,
} from '../dist/delegation/manager.js';

// ---------------------------------------------------------------------------
// Fakes (minimal ports; see test/delegation.test.mjs for the full suite)
// ---------------------------------------------------------------------------

class FakeOutbox {
  constructor() {
    this.frames = new Map();
    this.calls = [];
  }
  async append(frame) {
    this.calls.push({ op: 'append', id: frame.id, eventId: frame.eventId, tries: frame.tries });
    this.frames.set(frame.id, { ...frame });
    return { ...frame };
  }
  async ackByEventId(eventId) {
    this.calls.push({ op: 'ack', eventId });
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
    return [...this.frames.values()].map((f) => ({ ...f }));
  }
  async pendingForDelegation(delegationId) {
    return [...this.frames.values()].filter((f) => f.delegationId === delegationId).map((f) => ({ ...f }));
  }
  async removeFrame(id) {
    this.calls.push({ op: 'removeFrame', id });
    return this.frames.delete(id);
  }
  all() {
    return [...this.frames.values()].map((f) => ({ ...f }));
  }
}

class FakeTasks {
  constructor() {
    this.map = new Map();
    this.calls = [];
  }
  async upsert(task) {
    this.calls.push({ op: 'upsert', taskId: task.taskId, status: task.status });
    this.map.set(task.taskId, structuredClone(task));
    return structuredClone(task);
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
  constructor() {
    this.handlers = new Map();
    this.sent = [];
  }
  on(event, handler) {
    const set = this.handlers.get(event) ?? new Set();
    set.add(handler);
    this.handlers.set(event, set);
  }
  off(event, handler) {
    const set = this.handlers.get(event);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this.handlers.delete(event);
  }
  async sendAppend(request) {
    this.sent.push({ ...request });
  }
  async sendDelegationCancel() {
    return true;
  }
  emit(event, payload) {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const handler of [...set]) handler(payload);
  }
  sentFor(delegationId) {
    return this.sent.filter((frame) => frame.delegationId === delegationId);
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
  const outbox = overrides.outbox ?? new FakeOutbox();
  const tasks = overrides.tasks ?? new FakeTasks();
  const connection = overrides.connection ?? new FakeConnection();
  const executor = overrides.executor ?? createExecutor();
  let target = overrides.target === undefined ? { sessionId: 'sess-A', title: '查邮件会话' } : overrides.target;
  let t = 1_700_000_000_000;
  const now = overrides.now ?? (() => (t += 7));
  const manager = new DelegationStateManager({
    outbox,
    tasks,
    connection,
    executor,
    currentTargetProvider: () => target,
    allowedSessionIds: overrides.allowedSessionIds,
    scrubText: overrides.scrubText,
    spokenProgressHoldMs: overrides.spokenProgressHoldMs === undefined ? 0 : overrides.spokenProgressHoldMs,
    minSpokenIntervalMs: overrides.minSpokenIntervalMs,
    maxQueue: overrides.maxQueue,
    restoreMaxAttempts: overrides.restoreMaxAttempts,
    taskCreatedReceipt: overrides.taskCreatedReceipt,
    now,
  });
  const taskCreated = [];
  manager.on('task-created', (task) => taskCreated.push(structuredClone(task)));
  return {
    manager,
    outbox,
    tasks,
    connection,
    executor,
    taskCreated,
    setTarget(value) {
      target = value;
    },
  };
}

const created = (delegationId, objective = '查邮件') => ({ delegationId, objective });
const ack = (connection, eventId) => connection.emit('append-acked', { eventId });

async function drain(manager, rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await manager.flush();
  }
}

const receiptFrames = (connection, delegationId) =>
  connection.sentFor(delegationId).filter((f) => f.kind === 'commentary' && f.status === 'in_progress' && String(f.content).includes('任务已创建'));

const completedFinals = (connection, delegationId) =>
  connection.sentFor(delegationId).filter((f) => f.kind === 'commentary' && f.status === 'completed');

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

test('buildTaskCreatedReceipt: carries "任务已创建", target title and running/queued status', () => {
  const running = buildTaskCreatedReceipt('查邮件会话', 'running');
  assert.ok(running.startsWith(TASK_CREATED_RECEIPT_PREFIX));
  assert.match(running, /任务已创建/);
  assert.match(running, /目标会话《查邮件会话》/);
  assert.match(running, /当前状态：运行中/);
  // M2: facts only, no instruction addressed to the model, no "已派出" claim.
  assert.equal(running, '系统回执：任务已创建。目标会话《查邮件会话》，当前状态：运行中。');
  assert.equal(running.includes('可以告知'), false);
  assert.equal(running.includes('派出'), false);
  const queued = buildTaskCreatedReceipt('查邮件会话', 'queued');
  assert.match(queued, /当前状态：排队中/);
  assert.equal(queued, '系统回执：任务已创建。目标会话《查邮件会话》，当前状态：排队中。');
  // A queued task must never sound dispatched or already running.
  assert.equal(queued.includes('运行中'), false);
  assert.equal(queued.includes('正在跑'), false);
  assert.equal(queued.includes('已派出'), false);
  assert.equal(queued.includes('可以告知'), false);
  assert.match(buildTaskCreatedReceipt('', 'queued'), /目标会话《未命名会话》/);
});

// ---------------------------------------------------------------------------
// a: exactly one creation receipt, real Outbox frame, ack removes it
// ---------------------------------------------------------------------------

test('created TaskRecord (running) -> exactly one spoken "任务已创建" receipt: Outbox first, ack removes it, final still exactly once', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('dlg-1'));
  await drain(h.manager);

  // Executor is pending; the only frame so far is the creation receipt.
  assert.equal(h.executor.calls.length, 1);
  const sent = h.connection.sentFor('dlg-1');
  assert.equal(sent.length, 1);
  const receipt = sent[0];
  assert.equal(receipt.kind, 'commentary');
  assert.equal(receipt.status, 'in_progress');
  assert.equal(receipt.content, buildTaskCreatedReceipt('查邮件会话', 'running'));
  assert.match(receipt.content, /目标会话《查邮件会话》/);
  assert.match(receipt.content, /当前状态：运行中/);
  assert.ok(Array.from(receipt.content).length <= APPEND_MAX_CHARS);
  assert.match(receipt.eventId, /^evt_/);

  // Persisted in the Outbox (in_progress commentary bound to the delegation), before sendAppend.
  const pending = h.outbox.all();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].eventId, receipt.eventId);
  assert.equal(pending[0].delegationId, 'dlg-1');
  assert.equal(pending[0].kind, 'commentary');
  assert.equal(pending[0].status, 'in_progress');
  const appendCall = h.outbox.calls.find((c) => c.op === 'append' && c.eventId === receipt.eventId);
  assert.ok(appendCall, 'the receipt is persisted before it is sent');
  assert.deepEqual(h.connection.sent.map((f) => f.eventId), [receipt.eventId]);

  // It is a system receipt, not a progress entry of the task.
  const task = h.tasks.byDelegation('dlg-1');
  assert.equal(task.status, 'running');
  assert.equal(task.progress.length, 0);

  // task-created emitted once with the real initial status.
  assert.equal(h.taskCreated.length, 1);
  assert.equal(h.taskCreated[0].taskId, task.taskId);
  assert.equal(h.taskCreated[0].status, 'running');

  // ack removes the receipt from the Outbox and does not trigger a resend.
  ack(h.connection, receipt.eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
  assert.equal(h.connection.sentFor('dlg-1').length, 1);

  // The final result is still sent exactly once, as a separate completed frame.
  h.executor.calls[0].resolve({ status: 'completed', result: '有三封未读邮件。' });
  await drain(h.manager);
  const finals = completedFinals(h.connection, 'dlg-1');
  assert.equal(finals.length, 1);
  assert.equal(finals[0].content, '有三封未读邮件。');
  assert.equal(receiptFrames(h.connection, 'dlg-1').length, 1);
  h.manager.dispose();
});

test('queued task -> its own "排队中" receipt once; promotion to running does not send a second receipt; each task finalises once', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('dlg-1', '第一件'));
  h.connection.emit('delegation-created', created('dlg-2', '第二件'));
  await drain(h.manager);

  assert.equal(h.executor.calls.length, 1, 'maxConcurrency = 1');
  const first = h.connection.sentFor('dlg-1');
  assert.equal(first.length, 1);
  assert.match(first[0].content, /当前状态：运行中/);
  const second = h.connection.sentFor('dlg-2');
  assert.equal(second.length, 1);
  assert.match(second[0].content, /当前状态：排队中/);
  assert.match(second[0].content, /目标会话《查邮件会话》/);
  assert.equal(receiptFrames(h.connection, 'dlg-2').length, 1);
  assert.deepEqual(h.taskCreated.map((t) => t.status), ['running', 'queued']);
  assert.equal(h.tasks.byDelegation('dlg-2').status, 'queued');

  // First finishes -> second is promoted to running: still exactly one receipt for it.
  ack(h.connection, first[0].eventId);
  h.executor.calls[0].resolve({ status: 'completed', result: '第一件完成' });
  await drain(h.manager);
  assert.equal(h.executor.calls.length, 2);
  assert.equal(h.tasks.byDelegation('dlg-2').status, 'running');
  assert.equal(h.connection.sentFor('dlg-2').length, 1, 'no second receipt when a queued task starts running');
  assert.match(h.connection.sentFor('dlg-2')[0].content, /当前状态：排队中/);
  assert.equal(completedFinals(h.connection, 'dlg-1').length, 1);

  ack(h.connection, second[0].eventId);
  h.executor.calls[1].resolve({ status: 'completed', result: '第二件完成' });
  await drain(h.manager);
  assert.equal(h.connection.sentFor('dlg-2').length, 2, 'receipt + one final');
  assert.equal(completedFinals(h.connection, 'dlg-2').length, 1);
  assert.equal(completedFinals(h.connection, 'dlg-1').length, 1);
  assert.equal(receiptFrames(h.connection, 'dlg-1').length, 1);
  assert.equal(receiptFrames(h.connection, 'dlg-2').length, 1);
  h.manager.dispose();
});

// ---------------------------------------------------------------------------
// a: independent of hold buffer / spoken budget / final
// ---------------------------------------------------------------------------

test('creation receipt is immediate and independent of the spoken hold buffer: held progress is still dropped by final, the receipt is neither replaced nor dropped, final still exactly once', async () => {
  const h = setup({ spokenProgressHoldMs: 60 });
  assert.equal(DEFAULT_MIN_SPOKEN_INTERVAL_MS, 2500);
  h.connection.emit('delegation-created', created('dlg-hold'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  const receipt = h.connection.sentFor('dlg-hold')[0];
  assert.ok(receipt && receipt.status === 'in_progress' && receipt.content.includes('任务已创建'));

  // Spoken agent progress inside the hold window: buffered, NOT sent yet.
  assert.equal(call.reportProgress('正在处理第一步', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sentFor('dlg-hold').length, 1, 'spoken progress is held; only the receipt was sent');

  // Final arrives inside the hold window: the held progress is dropped, the
  // earlier creation receipt stays, and the final is sent exactly once.
  call.resolve({ status: 'completed', result: '最终结果' });
  await drain(h.manager);
  await delay(120); // past the hold window: the dropped progress must never flush later
  await drain(h.manager);
  const sent = h.connection.sentFor('dlg-hold');
  assert.equal(sent.filter((f) => f.content === '正在处理第一步').length, 0, 'held spoken progress is still dropped by the final');
  assert.equal(receiptFrames(h.connection, 'dlg-hold').length, 1, 'the creation receipt is still there');
  assert.equal(completedFinals(h.connection, 'dlg-hold').length, 1, 'the final is spoken once');
  assert.equal(completedFinals(h.connection, 'dlg-hold')[0].content, '最终结果');
  assert.deepEqual(sent.map((f) => f.status), ['in_progress', 'completed']);
  h.manager.dispose();
});

test('creation receipt does not consume the spoken budget and is not replaced by later spoken progress; final stays single', async () => {
  const h = setup({ spokenProgressHoldMs: 60 });
  h.connection.emit('delegation-created', created('dlg-budget'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  // Immediately after the receipt: the agent's first spoken progress must NOT be downgraded to thinking.
  assert.equal(call.reportProgress('正在查收件箱', { spoken: true }), true);
  await drain(h.manager);
  assert.equal(h.connection.sentFor('dlg-budget').length, 1, 'spoken progress still respects the hold window');
  await delay(110); // hold window elapses while the run is active -> flushed as commentary
  await drain(h.manager);
  const afterHold = h.connection.sentFor('dlg-budget');
  assert.equal(afterHold.length, 2);
  assert.equal(afterHold[1].kind, 'commentary', 'not downgraded: the creation receipt did not advance lastSpokenProgressAt');
  assert.equal(afterHold[1].content, '正在查收件箱');
  assert.equal(afterHold[1].status, 'in_progress');
  assert.equal(afterHold[0].content.includes('任务已创建'), true, 'later progress never replaced the receipt');

  call.resolve({ status: 'completed', result: '查完了' });
  await drain(h.manager);
  assert.equal(receiptFrames(h.connection, 'dlg-budget').length, 1);
  assert.equal(completedFinals(h.connection, 'dlg-budget').length, 1);
  h.manager.dispose();
});

test('M2 receipt is facts only and L4 systemReceipt is gone: the sole creation receipt is the independent Outbox frame, spoken before any final even for a fast-finishing task', async () => {
  // L4: ProgressOptions has no systemReceipt escape hatch any more; the only
  // "system receipt" is the task-created Outbox frame.
  const h = setup({ spokenProgressHoldMs: 60 });
  h.connection.emit('delegation-created', created('dlg-fast'));
  await drain(h.manager);
  const call = h.executor.calls[0];
  const sent = h.connection.sentFor('dlg-fast');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, '系统回执：任务已创建。目标会话《查邮件会话》，当前状态：运行中。');
  assert.equal(sent[0].content.includes('现在可以告知用户任务已派出'), false);
  assert.equal(sent[0].kind, 'commentary');
  assert.equal(sent[0].status, 'in_progress');

  // Immediately resolve the task (fast finish): the authoritative receipt is
  // still there (never suppressed), followed by exactly one final.
  call.resolve({ status: 'completed', result: '马上完成' });
  await drain(h.manager);
  await delay(120);
  await drain(h.manager);
  const after = h.connection.sentFor('dlg-fast');
  assert.equal(after.length, 2);
  assert.equal(after[0].eventId, sent[0].eventId);
  assert.equal(after[0].content, sent[0].content);
  assert.equal(completedFinals(h.connection, 'dlg-fast').length, 1);
  assert.equal(completedFinals(h.connection, 'dlg-fast')[0].content, '马上完成');
  // The receipt never consumed the spoken budget: a later agent spoken report
  // inside minSpokenIntervalMs is still commentary (not downgraded).
  const g = setup({ spokenProgressHoldMs: 0 });
  g.connection.emit('delegation-created', created('dlg-sr-budget'));
  await drain(g.manager);
  const call2 = g.executor.calls[0];
  assert.equal(call2.reportProgress('agent 第一句', { spoken: true }), true);
  await drain(g.manager);
  assert.equal(g.connection.sent.find((f) => f.content === 'agent 第一句').kind, 'commentary');
  // The normal budget still applies between agent spoken reports.
  assert.equal(call2.reportProgress('agent 第二句', { spoken: true }), true);
  await drain(g.manager);
  assert.equal(g.connection.sent.find((f) => f.content === 'agent 第二句').kind, 'thinking');
  // L4: the removed `systemReceipt` option has no effect: a report carrying it
  // is plain spoken progress, so inside the budget window it is downgraded to
  // silent thinking like any other spoken report.
  assert.equal(call2.reportProgress('系统回执：已就绪', { spoken: true, systemReceipt: true }), true);
  await drain(g.manager);
  assert.equal(g.connection.sent.find((f) => f.content === '系统回执：已就绪').kind, 'thinking');
  g.manager.dispose();
  h.manager.dispose();
});

// ---------------------------------------------------------------------------
// a: tombstones never speak "任务已创建"
// ---------------------------------------------------------------------------

test('tombstones (no target / queue full / restore failed) never produce a "任务已创建" receipt or task-created event', async () => {
  // no target
  let h = setup({ target: null });
  h.connection.emit('delegation-created', created('dlg-none'));
  await drain(h.manager);
  assert.equal(receiptFrames(h.connection, 'dlg-none').length, 0);
  assert.equal(h.connection.sentFor('dlg-none').length, 1);
  assert.equal(h.connection.sentFor('dlg-none')[0].content, NO_TARGET_MESSAGE);
  assert.equal(h.taskCreated.length, 0);
  h.manager.dispose();

  // queue full
  h = setup({ maxQueue: 0 });
  h.connection.emit('delegation-created', created('dlg-a', 'first'));
  h.connection.emit('delegation-created', created('dlg-b', 'second'));
  await drain(h.manager);
  assert.equal(receiptFrames(h.connection, 'dlg-a').length, 1, 'the really created task still gets its receipt');
  assert.equal(receiptFrames(h.connection, 'dlg-b').length, 0, 'queue-full tombstone gets none');
  const rejected = h.connection.sentFor('dlg-b');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].content, QUEUE_FULL_MESSAGE);
  assert.equal(rejected[0].status, 'failed');
  assert.equal(h.taskCreated.length, 1);
  assert.equal(h.tasks.all().filter((t) => t.tombstone === true).length, 1);
  h.manager.dispose();

  // restore failed: persisted task restore never succeeds -> delegation refused
  class FailingTasks extends FakeTasks {
    async list() {
      throw new Error('disk unreadable');
    }
  }
  h = setup({ tasks: new FailingTasks(), restoreMaxAttempts: 1 });
  h.connection.emit('delegation-created', created('dlg-restore'));
  await drain(h.manager, 10);
  await delay(10);
  await drain(h.manager, 4);
  const restoreSent = h.connection.sentFor('dlg-restore');
  assert.equal(restoreSent.length, 1);
  assert.equal(restoreSent[0].content, RESTORE_FAILED_MESSAGE);
  assert.equal(restoreSent[0].status, 'failed');
  assert.equal(receiptFrames(h.connection, 'dlg-restore').length, 0);
  assert.equal(h.taskCreated.length, 0);
  h.manager.dispose();
});

// ---------------------------------------------------------------------------
// a: Outbox ack / same-session replay / no duplicate on redelivery
// ---------------------------------------------------------------------------

test('receipt Outbox lifecycle: unacked receipt is replayed with the same eventId on same-session reconnect, acked receipt is never replayed, duplicate delegation-created never speaks again, final once', async () => {
  const h = setup();
  h.connection.emit('delegation-created', created('dlg-r'));
  await drain(h.manager);
  const original = h.connection.sentFor('dlg-r')[0];
  assert.equal(original.status, 'in_progress');
  assert.equal(h.connection.sentFor('dlg-r').length, 1);

  // Same-session reconnect before the ack: the receipt is replayed with the SAME eventId (server dedupe/idempotency).
  h.connection.emit('reconnected', { sessionId: 'moss-1', sameSession: true });
  await drain(h.manager);
  const afterReconnect = h.connection.sentFor('dlg-r');
  assert.equal(afterReconnect.length, 2);
  assert.equal(afterReconnect[1].eventId, original.eventId, 'replayed with the original eventId');
  assert.equal(afterReconnect[1].content, original.content);
  assert.equal(receiptFrames(h.connection, 'dlg-r').length, 2, 'both sends are the same one receipt (same eventId)');
  assert.equal(h.outbox.all().filter((f) => f.eventId === original.eventId).length, 1);
  assert.equal(h.outbox.all().find((f) => f.eventId === original.eventId).tries, 2);

  // Ack: the frame leaves the Outbox and is never replayed/sent again.
  ack(h.connection, original.eventId);
  await drain(h.manager);
  assert.equal(h.outbox.all().length, 0);
  h.connection.emit('reconnected', { sessionId: 'moss-1', sameSession: true });
  await drain(h.manager);
  assert.equal(h.connection.sentFor('dlg-r').length, 2, 'an acked receipt is never re-sent');

  // Redelivery of the same delegation-created is ignored: no second receipt, no second task.
  h.connection.emit('delegation-created', created('dlg-r'));
  await drain(h.manager);
  assert.equal(receiptFrames(h.connection, 'dlg-r').length, 2, 'no new receipt frame for the duplicate event');
  assert.equal(h.connection.sentFor('dlg-r').length, 2);
  assert.equal(h.tasks.all().length, 1);
  assert.equal(h.taskCreated.length, 1);

  // Final still exactly once.
  ack(h.connection, h.connection.sentFor('dlg-r')[1]?.eventId ?? 'none');
  h.executor.calls[0].resolve({ status: 'completed', result: '完成' });
  await drain(h.manager);
  assert.equal(completedFinals(h.connection, 'dlg-r').length, 1);
  assert.equal(h.connection.sentFor('dlg-r').filter((f) => String(f.content).includes('任务已创建')).length, 2, 'same eventId replayed, still one logical receipt');
  h.manager.dispose();
});

test('receipt content is scrubbed and clamped to <= 2000 Unicode code points (never leaks the saved secret)', async () => {
  const SECRET = 'SECRET-TOKEN-abc123';
  const longTitle = `季度报告 ${SECRET} ` + '长'.repeat(2500);
  const h = setup({
    target: { sessionId: 'sess-A', title: longTitle },
    scrubText: (text) => String(text).split(SECRET).join('[已脱敏]'),
  });
  h.connection.emit('delegation-created', created('dlg-long'));
  await drain(h.manager);
  const receipt = h.connection.sentFor('dlg-long')[0];
  assert.ok(receipt);
  assert.ok(Array.from(receipt.content).length <= APPEND_MAX_CHARS, `got ${Array.from(receipt.content).length}`);
  assert.equal(Array.from(receipt.content).length, APPEND_MAX_CHARS, 'long title is clamped, not dropped');
  assert.ok(receipt.content.startsWith(TASK_CREATED_RECEIPT_PREFIX));
  assert.ok(receipt.content.includes('[已脱敏]'));
  assert.equal(receipt.content.includes(SECRET), false, 'the saved secret never reaches the spoken receipt');
  assert.equal(h.tasks.byDelegation('dlg-long').targetTitle.includes(SECRET), false);
  // No lone surrogate at the clamp boundary.
  const last = receipt.content.charCodeAt(receipt.content.length - 1);
  assert.equal(last >= 0xd800 && last <= 0xdbff, false, 'no split surrogate pair at the 2000 code point boundary');
  h.manager.dispose();
});

test('very fast synchronous executor settlement: the receipt still reports the real initial status 运行中 (never re-derived after completion), final still once', async () => {
  const executor = createExecutor(() => ({ status: 'completed', result: '秒回结果' }));
  const h = setup({ executor });
  h.connection.emit('delegation-created', created('dlg-fast'));
  await drain(h.manager);
  const sent = h.connection.sentFor('dlg-fast');
  const receipt = sent.find((f) => String(f.content).includes('任务已创建'));
  assert.ok(receipt, 'receipt was sent even though the task settled immediately');
  assert.match(receipt.content, /当前状态：运行中/, 'the label is the initial status captured right after _pump(), not the terminal task.status');
  assert.equal(sent.some((f) => String(f.content).includes('排队中')), false);
  assert.equal(completedFinals(h.connection, 'dlg-fast').length, 1);
  assert.equal(completedFinals(h.connection, 'dlg-fast')[0].content, '秒回结果');
  assert.equal(h.tasks.byDelegation('dlg-fast').status, 'completed');
  assert.equal(h.taskCreated.length, 1);
  assert.equal(h.taskCreated[0].status, 'running');
  h.manager.dispose();
});
