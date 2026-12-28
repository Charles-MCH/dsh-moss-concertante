// B1 regression: real DelegationStateManager preVoiceFilter (off / on / shadow)
// wired to the real TaskExecutor's concertante_backend_report_progress tool.
// Asserts the backend tool receives accepted:true in every mode: mode off keeps
// the synchronous boolean path; on/shadow return a Promise that the executor
// awaits before judging. Fake model/ports only; no network, no build/dist.
//
//   node --test --test-concurrency=4 test/prevoice-executor.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDsh, waitUntil } from './helpers/mock-dsh.mjs';

const { TaskExecutor, VOICE_PROGRESS_TOOL_NAME } = await import('../src/executor/task-executor.ts');
const { DelegationStateManager } = await import('../src/delegation/manager.ts');
const { createPreVoiceFilter } = await import('../src/moss/prevoice.ts');

class FakeOutbox {
  constructor() {
    this.frames = new Map();
  }
  async append(frame) {
    this.frames.set(frame.id, { ...frame });
    return { ...frame };
  }
  async ackByEventId(eventId) {
    for (const [id, frame] of [...this.frames]) {
      if (frame.eventId === eventId) this.frames.delete(id);
    }
  }
  async pendingAll() {
    return [...this.frames.values()].map((frame) => ({ ...frame }));
  }
  async pendingForDelegation(delegationId) {
    return [...this.frames.values()].filter((frame) => frame.delegationId === delegationId).map((frame) => ({ ...frame }));
  }
  async removeFrame(id) {
    return this.frames.delete(id);
  }
  all() {
    return [...this.frames.values()].map((frame) => ({ ...frame }));
  }
}

class FakeTasks {
  constructor() {
    this.map = new Map();
  }
  async upsert(task) {
    this.map.set(task.taskId, structuredClone(task));
    return structuredClone(task);
  }
  async get(taskId) {
    const found = this.map.get(taskId);
    return found ? structuredClone(found) : undefined;
  }
  async list() {
    return [...this.map.values()].map((task) => structuredClone(task));
  }
  all() {
    return [...this.map.values()].map((task) => structuredClone(task));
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
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runMode(mode) {
  const dsh = createMockDsh({
    allowed: ['s1'],
    sessions: [{ sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
  });
  const agent = dsh.agent('s1');
  const toolResults = [];
  dsh.onPrompt(async ({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    toolResults.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '已定位到登录超时的原因。' }));
    toolResults.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '正在运行测试。' }));
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '全部完成' });
    dsh.endTurn(sessionId, { turn });
  });
  const taskExecutor = new TaskExecutor({
    ...dsh.executorDeps(),
    randomUUID: () => '11111111-2222-4333-8444-555555555555',
    pickupGraceMs: 15,
    pollIntervalMs: 5,
    catchUpTimeoutMs: 300,
    cancelGraceMs: 80,
  });

  const filter = createPreVoiceFilter({
    getMode: () => mode,
    getReviewModel: () => undefined,
    getRecentSpoken: () => [],
    now: () => Date.now(),
  });
  assert.equal(filter.enabled(), mode !== 'off');

  const outbox = new FakeOutbox();
  const tasks = new FakeTasks();
  const connection = new FakeConnection();
  const observed = [];
  const wrappedExecutor = {
    run(task, context) {
      return taskExecutor.run(task, {
        ...context,
        reportProgress(text, options) {
          const result = context.reportProgress(text, options);
          observed.push({
            text,
            thenable:
              result !== null
              && (typeof result === 'object' || typeof result === 'function')
              && typeof result.then === 'function',
            type: typeof result,
          });
          return result;
        },
      });
    },
  };
  const manager = new DelegationStateManager({
    outbox,
    tasks,
    connection,
    executor: wrappedExecutor,
    currentTargetProvider: () => ({ sessionId: 's1', title: '修复登录' }),
    preVoiceFilter: filter,
    taskCreatedReceipt: false,
    spokenProgressHoldMs: 0,
    minSpokenIntervalMs: 0,
    now: () => Date.now(),
  });
  const delegationId = `dlg-exec-${mode}`;
  connection.emit('delegation-created', { delegationId, objective: '修复登录超时' });
  try {
    await waitUntil(() => {
      const task = tasks.all().find((entry) => entry.delegationId === delegationId);
      return task !== undefined && (task.status === 'completed' || task.status === 'failed');
    }, { timeoutMs: 4000, intervalMs: 5 });
    await manager.flush();
    await waitUntil(
      () => outbox.all().some((frame) => frame.delegationId === delegationId && frame.status === 'completed'),
      { timeoutMs: 2000, intervalMs: 5 },
    );
    return { toolResults, observed, outbox };
  } finally {
    manager.dispose();
    await sleep(0);
  }
}

test('B1: real manager filter + real TaskExecutor progress tool reports accepted:true in off (sync) and on/shadow (awaited Promise)', async () => {
  for (const mode of ['off', 'on', 'shadow']) {
    const h = await runMode(mode);
    assert.equal(h.toolResults.length, 2, `${mode}: both tool calls ran`);
    for (const result of h.toolResults) {
      assert.equal(result.ok, true, `${mode}: tool call itself succeeds`);
      assert.deepEqual(result.value, { accepted: true }, `${mode}: backend tool reports accepted:true`);
    }
    assert.equal(h.observed.length, 2, `${mode}: two progress reports reached the delegation layer`);
    for (const entry of h.observed) {
      assert.equal(entry.thenable, mode !== 'off', `${mode}: ${entry.thenable ? 'Promise' : 'sync boolean'} path`);
    }
    const contents = h.outbox.all().map((frame) => frame.content);
    for (const expected of ['已定位到登录超时的原因。', '正在运行测试。']) {
      assert.ok(contents.some((text) => text.includes(expected)), `${mode}: progress frame persisted/sent (${expected})`);
    }
  }
});
