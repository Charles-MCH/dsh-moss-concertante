// End-to-end regression for the soft attribution downgrade:
// real TaskExecutor + real DelegationStateManager + mock DSH turn events.
// A normally completed turn that only saw foreign input is delivered as
// `attributionWarning + final result` in the final commentary/outbox frame;
// task.result stays raw, the warning is persisted/queryable, and foreign turns
// that did not complete normally with final text stay hard ambiguous.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMockDsh, waitUntil } from './helpers/mock-dsh.mjs';

const { TaskExecutor } = await import('../src/executor/task-executor.ts');
const { RESULT_ATTRIBUTION_WARNING } = await import('../src/executor/turn-tracker.ts');
const { DelegationStateManager } = await import('../src/delegation/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { buildTaskTemplateLine, buildSummaryInputRecord } = await import('../src/summarizer.ts');
const { dsh_tasks } = await import('../src/sessions/tools.ts');

const WARNING = RESULT_ATTRIBUTION_WARNING;
const FINAL_TEXT = '这是包含归属提示的最终答复正文。';

function createChainHarness() {
  const dsh = createMockDsh({
    allowed: ['s1'],
    sessions: [{ sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
  });
  const frames = new Map();
  const taskMap = new Map();
  const sent = [];
  const handlers = new Map();
  const outbox = {
    async append(frame) {
      frames.set(frame.id, { ...frame });
    },
    async ackByEventId(eventId) {
      for (const [id, frame] of [...frames]) if (frame.eventId === eventId) frames.delete(id);
    },
    async pendingAll() {
      return [...frames.values()].map((frame) => ({ ...frame }));
    },
    async pendingForDelegation(delegationId) {
      return [...frames.values()].filter((frame) => frame.delegationId === delegationId).map((frame) => ({ ...frame }));
    },
    async removeFrame(id) {
      return frames.delete(id);
    },
  };
  const tasks = {
    async upsert(task) {
      taskMap.set(task.taskId, structuredClone(task));
    },
    async get(taskId) {
      return taskMap.has(taskId) ? structuredClone(taskMap.get(taskId)) : undefined;
    },
    async list() {
      return [...taskMap.values()].map((task) => structuredClone(task));
    },
  };
  const connection = {
    async sendAppend(request) {
      sent.push({ ...request });
    },
    async sendDelegationCancel() {
      return true;
    },
    on(event, handler) {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
    },
    off(event, handler) {
      const set = handlers.get(event);
      if (set) set.delete(handler);
    },
    emit(event, payload) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload);
    },
  };
  const executor = new TaskExecutor({
    ...dsh.executorDeps(),
    randomUUID: () => '11111111-2222-4333-8444-555555555555',
    pickupGraceMs: 15,
    pollIntervalMs: 5,
    catchUpTimeoutMs: 400,
    cancelGraceMs: 100,
    waitTimeoutMs: 500,
  });
  const manager = new DelegationStateManager({
    outbox,
    tasks,
    connection,
    executor,
    currentTargetProvider: () => ({ sessionId: 's1', title: '修复登录' }),
    allowedSessionIds: ['s1'],
    spokenProgressHoldMs: 0,
    // Legacy frame-count assertions: the "任务已创建" receipt is covered in
    // test/dispatch-receipt.test.mjs.
    taskCreatedReceipt: false,
  });
  return { dsh, frames, taskMap, sent, outbox, tasks, connection, executor, manager };
}

function finalFrameFor(sent, delegationId) {
  return sent.find(
    (frame) => frame.delegationId === delegationId && frame.kind === 'commentary' && (frame.status === 'completed' || frame.status === 'failed'),
  );
}

test('E2E soft downgrade: completed foreign relay turn delivers warning + original final text to the final commentary and outbox; task/concertante_voice_tasks/store keep raw result + warning', async () => {
  const h = createChainHarness();
  try {
    h.dsh.onPrompt(({ sessionId, requestId }) => {
      const turn = h.dsh.startTurn(sessionId, { rpcId: requestId });
      h.dsh.userMessage(sessionId, { rpcId: requestId, text: 'prompt' });
      h.dsh.userMessage(sessionId, { source: { kind: 'time-context' }, text: '当前时间' });
      h.dsh.userMessage(sessionId, { source: { kind: 'runtime-context', form: 'snapshot' }, text: '环境上下文' });
      h.dsh.assistantMessage(sessionId, {
        turn,
        step: 1,
        content: [
          { type: 'text', text: '中间叙述：先调用工具' },
          { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' },
        ],
      });
      h.dsh.toolResult(sessionId, { turn, step: 1, callId: 'call-1', text: '工具结果' });
      // A foreign relay lands inside the task's own turn.
      h.dsh.userMessage(sessionId, { source: { kind: 'agent-message', form: 'relay' }, text: '其他代理的转述正文不应外泄' });
      h.dsh.assistantMessage(sessionId, { turn, step: 2, content: [{ type: 'text', text: FINAL_TEXT }] });
      h.dsh.endTurn(sessionId, { turn, kind: 'completed' });
    });
    h.connection.emit('delegation-created', { delegationId: 'dlg-real-warned', objective: '检查构建状态' });
    await waitUntil(() => finalFrameFor(h.sent, 'dlg-real-warned') !== undefined, { timeoutMs: 5000, intervalMs: 10 });
    const finalFrame = finalFrameFor(h.sent, 'dlg-real-warned');
    const expectedContent = `${WARNING}\n\n${FINAL_TEXT}`;
    assert.equal(finalFrame.kind, 'commentary');
    assert.equal(finalFrame.status, 'completed');
    assert.equal(finalFrame.content, expectedContent, 'final commentary must carry warning + original result');
    assert.equal(finalFrame.content.startsWith(WARNING), true, 'warning precedes result');
    assert.equal(finalFrame.content.includes(FINAL_TEXT), true, 'original result is not lost');
    assert.equal(finalFrame.content.includes('中间叙述'), false);
    assert.equal(finalFrame.content.includes('其他代理的转述正文'), false);

    const taskRecord = [...h.taskMap.values()].find((task) => task.delegationId === 'dlg-real-warned');
    assert.ok(taskRecord, 'task record persisted');
    assert.equal(taskRecord.status, 'completed');
    assert.equal(taskRecord.result, FINAL_TEXT, 'task.result stays the raw final text');
    assert.equal(taskRecord.uncertainty, undefined);
    assert.equal(taskRecord.attributionWarning, WARNING);
    assert.deepEqual(taskRecord.attributionSources, ['agent-message']);
    assert.equal(taskRecord.result.includes(WARNING), false);

    const pendingFrames = await h.outbox.pendingForDelegation('dlg-real-warned');
    assert.equal(pendingFrames.length, 1, 'final frame is persisted in the outbox');
    assert.equal(pendingFrames[0].content, expectedContent, 'outbox final content carries warning + result');
    assert.equal(pendingFrames[0].status, 'completed');

    // dsh_tasks exposes the raw result and the warning/diagnostics.
    const view = JSON.parse(await dsh_tasks.execute({ taskId: taskRecord.taskId }, { settings: h.dsh.settings, tasks: h.tasks })).task;
    assert.equal(view.status, 'completed');
    assert.equal(view.result, FINAL_TEXT);
    assert.equal(view.uncertainty, undefined);
    assert.equal(view.attributionWarning, WARNING);
    assert.deepEqual(view.attributionSources, ['agent-message']);

    // Summary fallback and model input keep the warning and the result.
    const template = buildTaskTemplateLine(taskRecord);
    assert.ok(template.includes(WARNING), template);
    assert.ok(template.includes(FINAL_TEXT), template);
    assert.ok(template.indexOf(WARNING) < template.indexOf(FINAL_TEXT), 'template warning precedes the result');
    const inputRecord = buildSummaryInputRecord(taskRecord);
    assert.equal(inputRecord.attributionWarning, WARNING);
    assert.equal(inputRecord.result, FINAL_TEXT);

    // Real JSON store persistence roundtrip does not drop the new fields.
    const dir = await mkdtemp(path.join(tmpdir(), 'moss-attribution-'));
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.upsert(taskRecord);
      const reloaded = await new JsonStore({ dataDir: dir }).get(taskRecord.taskId);
      assert.equal(reloaded.status, 'completed');
      assert.equal(reloaded.result, FINAL_TEXT);
      assert.equal(reloaded.attributionWarning, WARNING);
      assert.deepEqual(reloaded.attributionSources, ['agent-message']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } finally {
    h.manager.dispose();
    await h.manager.drain(1000);
  }
});

test('E2E hard negative: foreign relay turn aborted or without final text stays ambiguous, delivers no result and carries no soft warning', async () => {
  for (const variant of ['aborted', 'no-final-text']) {
    const h = createChainHarness();
    const delegationId = `dlg-real-${variant}`;
    try {
      h.dsh.onPrompt(({ sessionId, requestId }) => {
        const turn = h.dsh.startTurn(sessionId, { rpcId: requestId });
        h.dsh.userMessage(sessionId, { rpcId: requestId, text: 'prompt' });
        h.dsh.assistantMessage(sessionId, {
          turn,
          step: 1,
          content: [
            { type: 'text', text: '中间叙述：先调用工具' },
            { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' },
          ],
        });
        h.dsh.toolResult(sessionId, { turn, step: 1, callId: 'call-1', text: '工具结果' });
        h.dsh.userMessage(sessionId, { source: { kind: 'agent-message', form: 'relay' }, text: '其他代理的转述正文' });
        if (variant === 'aborted') {
          h.dsh.assistantMessage(sessionId, { turn, step: 2, text: '中止前已输出的内容' });
          h.dsh.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
        } else {
          h.dsh.endTurn(sessionId, { turn, kind: 'completed' });
        }
      });
      h.connection.emit('delegation-created', { delegationId, objective: '检查构建状态' });
      await waitUntil(() => finalFrameFor(h.sent, delegationId) !== undefined, { timeoutMs: 5000, intervalMs: 10 });
      const finalFrame = finalFrameFor(h.sent, delegationId);
      assert.equal(finalFrame.status, 'failed', variant);
      assert.match(finalFrame.content, /非本任务的输入/, variant);
      assert.match(finalFrame.content, /agent-message/, variant);
      assert.equal(finalFrame.content.includes(FINAL_TEXT), false, variant);
      assert.equal(finalFrame.content.includes('中止前已输出的内容'), false, variant);
      assert.equal(finalFrame.content.includes('中间叙述'), false, variant);
      assert.equal(finalFrame.content.includes('可能包含归属不确定的文本'), false, `${variant}: no soft warning on hard ambiguity`);

      const taskRecord = [...h.taskMap.values()].find((task) => task.delegationId === delegationId);
      assert.equal(taskRecord.status, 'ambiguous', variant);
      assert.equal(taskRecord.result, undefined, variant);
      assert.equal(taskRecord.uncertainty.includes('非本任务的输入'), true, variant);
      assert.equal('attributionWarning' in taskRecord, false, variant);
      assert.equal('attributionSources' in taskRecord, false, variant);
    } finally {
      h.manager.dispose();
      await h.manager.drain(1000);
    }
  }
});

test('E2E cancel + foreign + completed: MOSS cancellation after cancel() was called never softens to completed/warning and delivers no result', async () => {
  const h = createChainHarness();
  const delegationId = 'dlg-real-cancel-foreign';
  try {
    h.dsh.onPrompt(({ sessionId, requestId }) => {
      const turn = h.dsh.startTurn(sessionId, { rpcId: requestId });
      h.dsh.userMessage(sessionId, { rpcId: requestId, text: 'prompt' });
      h.dsh.assistantMessage(sessionId, { turn, text: '处理中，这是中间进展' });
      // The turn stays open until sessions.cancel() is called by the executor.
    });
    h.dsh.onCancel(({ sessionId, record, dsh: harness }) => {
      const turn = record.openTurn;
      // After cancel() was accepted: a foreign relay lands and the turn ends
      // 'completed' with a complete final reply.
      harness.userMessage(sessionId, { source: { kind: 'agent-message', form: 'relay' }, text: '其他代理的转述正文' });
      harness.assistantMessage(sessionId, { turn, text: FINAL_TEXT });
      harness.endTurn(sessionId, { turn, kind: 'completed' });
    });
    h.connection.emit('delegation-created', { delegationId, objective: '检查构建状态' });
    // Wait until our turn is claimed and the executor is waiting, so the
    // cancellation arrives through the real finishCancellation() path.
    await waitUntil(() => h.dsh.agentEmitLog.length === 1 && h.dsh.calls.wait.length >= 1, { timeoutMs: 4000, intervalMs: 5 });
    h.connection.emit('delegation-cancelled', { delegation_id: delegationId, reason: 'cancelled_by_user' });
    await waitUntil(() => finalFrameFor(h.sent, delegationId) !== undefined, { timeoutMs: 5000, intervalMs: 10 });
    assert.equal(h.dsh.calls.cancel.length, 1, 'cancel() was really called and accepted');
    const finalFrame = finalFrameFor(h.sent, delegationId);
    assert.equal(finalFrame.kind, 'commentary');
    assert.equal(finalFrame.status, 'failed', 'cancelled foreign turn must never deliver a completed frame');
    assert.match(finalFrame.content, /非本任务的输入/);
    assert.match(finalFrame.content, /agent-message/);
    assert.equal(finalFrame.content.includes(WARNING), false, 'no soft warning on the cancellation path');
    assert.equal(finalFrame.content.includes('可能包含归属不确定的文本'), false);
    assert.equal(finalFrame.content.includes(FINAL_TEXT), false, 'final text must not be delivered after cancellation');
    assert.equal(finalFrame.content.includes('中间进展'), false);
    assert.equal(finalFrame.content.includes('其他代理的转述正文'), false);

    const taskRecord = [...h.taskMap.values()].find((task) => task.delegationId === delegationId);
    assert.ok(taskRecord);
    assert.equal(taskRecord.status, 'ambiguous');
    assert.equal(taskRecord.result, undefined);
    assert.equal('attributionWarning' in taskRecord, false);
    assert.equal('attributionSources' in taskRecord, false);
    assert.match(taskRecord.uncertainty, /非本任务的输入/);
  } finally {
    h.manager.dispose();
    await h.manager.drain(1000);
  }
});
