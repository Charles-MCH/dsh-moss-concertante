// Steer-retraction regression tests (fix-steer-leak).
//
// A `dsh_task_update` supplement is delivered via `agent.steer()` into DSH's
// `next-step` inbox. If the task is cancelled or ends before the next step
// boundary claims it, the message sits in the inbox:
//   - `sessionController.cancel()` keeps the inbox (`keepInbox:true`);
//   - DSH's preStep claims the whole next-step batch ahead of a next-turn item;
//   - at turn end, `inbox.hasPending` auto-continues a fresh (ghost) turn.
// The executor must retract the message by id via
// `updateQueue({action:{kind:'remove'}})` at four points: cancellation
// (before and after `cancel()`), any run end, and before the next task's
// prompt. User-queued/steered messages are never touched.
//
// Everything is imported from `../src` (the repo's dist/ is stale and is not
// rebuilt by this task). Only the shared mock DSH is used for the target side.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDsh, delay, waitUntil } from './helpers/mock-dsh.mjs';

const execMod = await import('../src/executor/task-executor.ts');
const { TaskExecutor, VOICE_UPDATE_PREFIX } = execMod;

const STALE_UNCERTAINTY =
  '会话里残留一条属于已结束/已取消任务的补充说明，未能移除；为避免串台未启动本次任务，请稍后重试。';

function makeOptions(s1Extra = {}, extra = {}) {
  return {
    allowed: ['s1', 's2'],
    sessions: [
      { sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000, ...s1Extra },
      { sessionId: 's2', title: '另一个会话', cwd: 'D:\\work\\alpha', updatedAt: 2000 },
    ],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1', 's2'] }],
    ...extra,
  };
}

function makeExec(dsh, extra = {}) {
  let seq = 0;
  return new TaskExecutor({
    ...dsh.executorDeps(),
    randomUUID: () => `66666666-7777-4888-8999-${String(++seq).padStart(12, '0')}`,
    pickupGraceMs: 15,
    pollIntervalMs: 5,
    catchUpTimeoutMs: 300,
    cancelGraceMs: 200,
    waitTimeoutMs: 200,
    ...extra,
  });
}

/** A `queue-item-not-found` shaped error (what real DSH throws for a claimed item). */
function queueItemNotFound() {
  const error = new Error('queued item is no longer pending');
  error.code = 'session/queue-item-not-found';
  return error;
}

/** DSH-side cancel convergence: the controller cancel ends the turn asynchronously. */
function endTurnOnCancel(dsh, turn) {
  dsh.onCancel(({ sessionId, dsh: harness }) => {
    harness.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
  });
}

/** Start a task whose prompt opens an own running turn (claimed, wait armed). */
async function startOpenTurn(s1Extra = {}, makeExecutor = (dsh) => makeExec(dsh)) {
  const dsh = createMockDsh(makeOptions(s1Extra));
  const executor = makeExecutor(dsh);
  const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '修复登录超时' });
  const rec = dsh.runRecorder();
  const state = { requestId: undefined, turn: undefined, prompts: 0 };
  dsh.onPrompt(({ sessionId, requestId }) => {
    state.prompts += 1;
    state.requestId = requestId;
    state.turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId, text: '修复登录超时' });
  });
  const promise = executor.run(task, rec.options);
  await waitUntil(() => state.requestId !== undefined && dsh.calls.wait.length >= 1, { timeoutMs: 1000, intervalMs: 2 });
  return { dsh, executor, task, rec, promise, state };
}

/* -------------------------------------------------------------------------- */
/* ① steer → cancel before the next step → retracted; next task clean          */
/* -------------------------------------------------------------------------- */

test('① steer then cancel before the next step: supplement is retracted and the next task prompt is the first user message', async () => {
  const { dsh, executor, rec, promise, state } = await startOpenTurn();
  try {
    assert.equal(executor.steerTaskUpdate(state.requestId, '把结论改成表格'), 'steered');
    const voiceId = dsh.steerCalls[0].message.id;
    assert.equal(dsh.steerInbox('s1').length, 1, 'the supplement sits in the next-step inbox');
    const queuedState = await dsh.sessions.state({ sessionId: 's1' });
    const queued = queuedState.queue.find((item) => item.id === voiceId);
    assert.ok(queued, 'state().queue lists the pending next-step item');
    assert.equal(queued.placement, 'context', 'non-user next-step items are context placement');
    assert.deepEqual(queued.content, [{ type: 'text', text: `${VOICE_UPDATE_PREFIX}把结论改成表格` }]);

    // Cancellation happens before the next step boundary. The mock mirrors
    // real DSH: sessionController.cancel() keeps the inbox (keepInbox:true).
    endTurnOnCancel(dsh, state.turn);
    rec.controller.abort(new Error('user cancelled'));
    const res = await promise;
    assert.equal(res.status, 'cancelled');
    assert.equal(dsh.steerInbox('s1').length, 0, 'the pending supplement was retracted on cancellation');
    assert.equal(dsh.record('s1').nextTurnInbox.length, 0);
    const afterState = await dsh.sessions.state({ sessionId: 's1' });
    assert.equal(afterState.queue.some((item) => item.id === voiceId), false);
    const removeCalls = dsh.calls.updateQueue.filter((call) => call.itemId === voiceId);
    assert.ok(removeCalls.length >= 1, 'the supplement was removed by its message id');
    assert.equal(removeCalls.every((call) => call.sessionId === 's1' && call.action.kind === 'remove'), true);
    assert.equal(
      dsh.record('s1').events.some((event) => event.data?.source?.kind === 'concertante-voice-update'),
      false,
      'the supplement was cancelled before it could be claimed into durable history',
    );

    // A follow-up task on the same session: its prompt is the FIRST user message
    // of the new turn (no stale supplement ahead of it).
    const beforeEvents = dsh.record('s1').events.length;
    const task2 = dsh.newTask({
      taskId: 'task-after-cancel',
      targetSessionId: 's1',
      targetTitle: '修复登录',
      objective: '第二个任务',
    });
    const rec2 = dsh.runRecorder();
    const promise2 = executor.run(task2, rec2.options);
    await waitUntil(() => state.prompts === 2 && dsh.calls.wait.length >= 2, { timeoutMs: 1000, intervalMs: 2 });
    const newEvents = dsh.record('s1').events.slice(beforeEvents);
    assert.ok(newEvents.some((event) => event.type === 'turn/start'));
    const firstUserMessage = newEvents.find((event) => event.type === 'user/message');
    assert.ok(firstUserMessage, 'the new turn has a user message');
    assert.equal(firstUserMessage.data.source?.rpcId, state.requestId, 'the prompt is the first user message');
    assert.equal(newEvents.some((event) => event.data?.source?.kind === 'concertante-voice-update'), false);
    dsh.assistantMessage('s1', { turn: state.turn, text: '第二个任务完成' });
    dsh.endTurn('s1', { turn: state.turn, kind: 'completed' });
    const res2 = await promise2;
    assert.deepEqual(res2, { status: 'completed', result: '第二个任务完成' });
  } finally {
    executor.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* ② already claimed (queue-item-not-found) is "gone", not an error            */
/* -------------------------------------------------------------------------- */

test('② already claimed (queue-item-not-found) is treated as removed: cancellation and pre-submit sweep do not error', async () => {
  // (a) the cancellation sweep races with a claim: updateQueue throws not-found.
  {
    const claimed = new Set();
    const { dsh, executor, rec, promise, state } = await startOpenTurn({}, (dsh) =>
      makeExec(dsh, {
        sessions: {
          ...dsh.sessions,
          async updateQueue(request) {
            if (claimed.has(request.itemId)) {
              // Emulate DSH claiming the message into the open turn concurrently.
              const record = dsh.record('s1');
              const index = record.nextStepInbox.findIndex((message) => message.id === request.itemId);
              if (index >= 0) {
                const [message] = record.nextStepInbox.splice(index, 1);
                dsh.emit('s1', 'user/message', message);
              }
              throw queueItemNotFound();
            }
            return dsh.sessions.updateQueue(request);
          },
        },
      }),
    );
    try {
      assert.equal(executor.steerTaskUpdate(state.requestId, '已被认领的补充'), 'steered');
      const voiceId = dsh.steerCalls[0].message.id;
      claimed.add(voiceId);
      endTurnOnCancel(dsh, state.turn);
      rec.controller.abort(new Error('user cancelled'));
      const res = await promise;
      assert.equal(res.status, 'cancelled', 'queue-item-not-found is not an error');
      assert.equal(executor.isTargetCancelling('s1'), false, 'no gate armed');
      const afterState = await dsh.sessions.state({ sessionId: 's1' });
      assert.equal(afterState.queue.some((item) => item.id === voiceId), false);
      assert.ok(
        dsh.record('s1').events.some((event) => event.type === 'user/message' && event.data?.id === voiceId),
        'the claimed message stays in append-only history (nothing left to retract)',
      );
      assert.equal(claimed.size, 1);
    } finally {
      executor.dispose();
    }
  }

  // (b) not-found during the pre-submit sweep must not block the new task.
  {
    const dsh = createMockDsh(
      makeOptions({
        queue: [
          {
            id: 'stale-claimed',
            placement: 'context',
            content: [{ type: 'text', text: `${VOICE_UPDATE_PREFIX}旧的补充` }],
          },
        ],
      }),
    );
    const executor = makeExec(dsh, {
      sessions: {
        ...dsh.sessions,
        async updateQueue(request) {
          if (request.itemId === 'stale-claimed') {
            // Concurrency: it was claimed between the state read and the remove.
            const record = dsh.record('s1');
            const index = record.queue.findIndex((item) => item.id === 'stale-claimed');
            if (index >= 0) record.queue.splice(index, 1);
            throw queueItemNotFound();
          }
          return dsh.sessions.updateQueue(request);
        },
      },
    });
    try {
      dsh.onPrompt(({ sessionId, requestId }) => {
        dsh.completeTurn(sessionId, { rpcId: requestId, text: '新任务完成' });
      });
      const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '新任务' });
      const rec = dsh.runRecorder();
      const res = await executor.run(task, rec.options);
      assert.deepEqual(res, { status: 'completed', result: '新任务完成' });
      assert.equal(dsh.calls.prompt.length, 1, 'not-found counts as gone; the task is submitted');
      assert.equal(executor.isTargetCancelling('s1'), false);
    } finally {
      executor.dispose();
    }
  }
});

/* -------------------------------------------------------------------------- */
/* ③ steer too late + normal completion → run-end sweep (no ghost turn)        */
/* -------------------------------------------------------------------------- */

test('③ supplement steered after the last step on a normally completed run: run-end sweep retracts it and opens no ghost turn', async () => {
  const { dsh, executor, promise, state } = await startOpenTurn();
  try {
    assert.equal(executor.steerTaskUpdate(state.requestId, '迟到的补充'), 'steered');
    const voiceId = dsh.steerCalls[0].message.id;
    assert.equal(dsh.steerInbox('s1').length, 1, 'never claimed: the turn has no further step');

    dsh.assistantMessage('s1', { turn: state.turn, text: '任务完成' });
    dsh.endTurn('s1', { turn: state.turn, kind: 'completed' });
    const res = await promise;
    assert.deepEqual(res, { status: 'completed', result: '任务完成' });

    assert.equal(dsh.steerInbox('s1').length, 0, 'run-end sweep retracted the pending supplement');
    assert.equal(dsh.record('s1').nextTurnInbox.length, 0);
    const afterState = await dsh.sessions.state({ sessionId: 's1' });
    assert.equal(afterState.queue.some((item) => item.id === voiceId), false);
    const record = dsh.record('s1');
    assert.equal(record.turnCounter, state.turn, 'no ghost turn was opened');
    assert.equal(record.events.filter((event) => event.type === 'turn/start').length, 1);
    assert.equal(record.events.some((event) => event.data?.source?.kind === 'concertante-voice-update'), false);
    assert.deepEqual(
      dsh.calls.updateQueue.filter((call) => call.itemId === voiceId),
      [{ sessionId: 's1', itemId: voiceId, action: { kind: 'remove' } }],
    );
  } finally {
    executor.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* ④ cancellation removal failure + still queued → ambiguous + gate            */
/* -------------------------------------------------------------------------- */

test('④ cancellation retraction failure with the item still queued: ambiguous + cancel gate retained', async () => {
  const broken = new Set();
  const brokenCalls = [];
  const { dsh, executor, rec, promise, state } = await startOpenTurn({}, (dsh) =>
    makeExec(dsh, {
      sessions: {
        ...dsh.sessions,
        async updateQueue(request) {
          if (broken.has(request.itemId)) {
            brokenCalls.push(request);
            throw new Error('queue backend broken');
          }
          return dsh.sessions.updateQueue(request);
        },
      },
    }),
  );
  try {
    assert.equal(executor.steerTaskUpdate(state.requestId, '删不掉的补充'), 'steered');
    const voiceId = dsh.steerCalls[0].message.id;
    broken.add(voiceId);
    endTurnOnCancel(dsh, state.turn);
    rec.controller.abort(new Error('user cancelled'));
    const res = await promise;
    assert.equal(res.status, 'ambiguous');
    assert.match(res.uncertainty, /补充说明/);
    assert.match(res.uncertainty, /保留取消门禁/);
    assert.equal('result' in res, false);
    assert.equal(executor.isTargetCancelling('s1'), true, 'the same-target cancel gate stays armed');
    assert.equal(dsh.calls.cancel.length, 1, 'cancel() is still issued after the pre-cancel sweep fails');
    assert.equal(dsh.steerInbox('s1').length, 1, 'the unremovable supplement is still in the inbox');
    const afterState = await dsh.sessions.state({ sessionId: 's1' });
    assert.equal(afterState.queue.some((item) => item.id === voiceId), true);
    assert.ok(brokenCalls.length >= 3, 'bounded retries were attempted');
    assert.equal(brokenCalls.every((call) => call.sessionId === 's1' && call.action.kind === 'remove'), true);
  } finally {
    executor.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* ⑤ stale unremovable supplement before submit → not submitted, ambiguous     */
/* -------------------------------------------------------------------------- */

test('⑤ stale plugin supplement that cannot be removed before submit: task is NOT submitted, ambiguous with the fixed text', async () => {
  const dsh = createMockDsh(
    makeOptions({
      queue: [
        {
          id: 'stale-voice',
          placement: 'context',
          content: [{ type: 'text', text: `${VOICE_UPDATE_PREFIX}旧任务的补充` }],
        },
      ],
    }),
  );
  const staleCalls = [];
  const executor = makeExec(dsh, {
    sessions: {
      ...dsh.sessions,
      async updateQueue(request) {
        if (request.itemId === 'stale-voice') {
          staleCalls.push(request);
          throw new Error('queue backend broken');
        }
        return dsh.sessions.updateQueue(request);
      },
    },
  });
  try {
    dsh.onPrompt(() => {});
    const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '新任务' });
    const rec = dsh.runRecorder();
    const res = await executor.run(task, rec.options);
    assert.equal(res.status, 'ambiguous');
    assert.equal(res.uncertainty, STALE_UNCERTAINTY);
    assert.equal('result' in res, false);
    assert.equal(dsh.calls.prompt.length, 0, 'the new task was NOT submitted');
    assert.equal(dsh.calls.observeEvent.length, 0, 'no subscription for a task that is not submitted');
    assert.equal(dsh.calls.cancel.length, 0, 'no cancel() is issued for a task that never started');
    assert.equal(dsh.record('s1').queue.some((item) => item.id === 'stale-voice'), true);
    assert.equal(staleCalls.length, 3, 'bounded retries (attempt 1 + 2 retries) before failing closed');
    assert.equal(executor.isTargetCancelling('s1'), false);
  } finally {
    executor.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* ⑥ user queued/steering (and foreign context) are never touched             */
/* -------------------------------------------------------------------------- */

test('⑥ user queued/steering and foreign context messages are untouched by every sweep', async () => {
  const userQueue = [
    { id: 'user-queued', rpcId: 'user-rpc', placement: 'queued', content: [{ type: 'text', text: '用户自己排队的消息' }] },
    { id: 'user-steer', placement: 'steering', content: [{ type: 'text', text: '用户自己插话' }] },
    { id: 'foreign-context', placement: 'context', content: [{ type: 'text', text: '其他插件的上下文' }] },
  ];
  const { dsh, executor, rec, promise, state } = await startOpenTurn({ queue: userQueue });
  try {
    assert.equal(executor.steerTaskUpdate(state.requestId, '属于任务的补充'), 'steered');
    const voiceId = dsh.steerCalls[0].message.id;
    endTurnOnCancel(dsh, state.turn);
    rec.controller.abort(new Error('user cancelled'));
    const res = await promise;
    assert.equal(res.status, 'cancelled');
    assert.equal(dsh.steerInbox('s1').length, 0, 'only the plugin supplement was removed');
    assert.deepEqual(
      dsh.record('s1').queue.map((item) => item.id),
      ['user-queued', 'user-steer', 'foreign-context'],
      'cancellation sweeps left every user/foreign item in place',
    );
    assert.deepEqual(
      (await dsh.sessions.state({ sessionId: 's1' })).queue.map((item) => item.id),
      ['user-queued', 'user-steer', 'foreign-context'],
    );

    // A second, normally completed task runs the pre-submit and run-end sweeps.
    const task2 = dsh.newTask({
      taskId: 'task-user-queue-2',
      targetSessionId: 's1',
      targetTitle: '修复登录',
      objective: '第二个任务',
    });
    const rec2 = dsh.runRecorder();
    const promise2 = executor.run(task2, rec2.options);
    await waitUntil(() => state.prompts === 2 && dsh.calls.wait.length >= 2, { timeoutMs: 1000, intervalMs: 2 });
    dsh.assistantMessage('s1', { turn: state.turn, text: '完成' });
    dsh.endTurn('s1', { turn: state.turn, kind: 'completed' });
    const res2 = await promise2;
    assert.deepEqual(res2, { status: 'completed', result: '完成' });
    assert.deepEqual(
      dsh.record('s1').queue.map((item) => item.id),
      ['user-queued', 'user-steer', 'foreign-context'],
      'pre-submit and run-end sweeps left every user/foreign item in place',
    );
    assert.deepEqual(
      (await dsh.sessions.state({ sessionId: 's1' })).queue.map((item) => item.id),
      ['user-queued', 'user-steer', 'foreign-context'],
    );
    assert.ok(dsh.calls.updateQueue.length >= 1);
    assert.equal(
      dsh.calls.updateQueue.every((call) => call.itemId === voiceId),
      true,
      'no sweep ever targeted a user or foreign queue item',
    );
  } finally {
    executor.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* ⑦ ownership recording rules                                                 */
/* -------------------------------------------------------------------------- */

test('⑦ steer() throwing records nothing; a failed post-check records the id and retracts immediately, retrying at run end', async () => {
  // (a) steer throws: no id recorded, no removal attempted (even at run end).
  {
    const { dsh, executor, promise, state } = await startOpenTurn();
    try {
      const agent = dsh.agent('s1');
      agent.steer = () => {
        throw new Error('steer rejected');
      };
      assert.equal(executor.steerTaskUpdate(state.requestId, '抛错的补充'), 'no-open-turn');
      assert.equal(dsh.steerCalls.length, 0);
      assert.equal(dsh.calls.updateQueue.length, 0);
      assert.equal(dsh.steerInbox('s1').length, 0);
      dsh.assistantMessage('s1', { turn: state.turn, text: '完成' });
      dsh.endTurn('s1', { turn: state.turn, kind: 'completed' });
      const res = await promise;
      assert.deepEqual(res, { status: 'completed', result: '完成' });
      assert.equal(dsh.calls.updateQueue.length, 0, 'nothing was recorded for the failed steer');
    } finally {
      executor.dispose();
    }
  }

  // (b) steer succeeds but the post-check fails (turn closes in the same tick):
  //     the id is recorded and removal is attempted immediately. The first
  //     attempt fails transiently; the run-end sweep retries and removes it.
  {
    const attempts = [];
    const dsh = createMockDsh(makeOptions());
    let firstFailure = true;
    const executor = makeExec(dsh, {
      sessions: {
        ...dsh.sessions,
        async updateQueue(request) {
          attempts.push(request);
          if (firstFailure) {
            firstFailure = false;
            throw new Error('transient queue failure');
          }
          return dsh.sessions.updateQueue(request);
        },
      },
    });
    try {
      const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '修复登录超时' });
      const rec = dsh.runRecorder();
      const state = { requestId: undefined, turn: undefined };
      dsh.onPrompt(({ sessionId, requestId }) => {
        state.requestId = requestId;
        state.turn = dsh.startTurn(sessionId, { rpcId: requestId });
        dsh.userMessage(sessionId, { rpcId: requestId, text: '修复登录超时' });
      });
      const promise = executor.run(task, rec.options);
      await waitUntil(() => state.requestId !== undefined && dsh.calls.wait.length >= 1, { timeoutMs: 1000, intervalMs: 2 });
      const agent = dsh.agent('s1');
      const realSteer = agent.steer;
      agent.steer = (message) => {
        realSteer.call(agent, message);
        // The own turn closes in the same tick, before the post-check runs.
        dsh.assistantMessage('s1', { turn: state.turn, text: '完成' });
        dsh.endTurn('s1', { turn: state.turn, kind: 'completed' });
      };
      assert.equal(executor.steerTaskUpdate(state.requestId, '后置检查失败的补充'), 'no-open-turn');
      const voiceId = dsh.steerCalls[0].message.id;
      assert.equal(dsh.steerInbox('s1').length, 1, 'the immediate removal attempt failed (transient)');
      assert.equal(attempts.filter((call) => call.itemId === voiceId).length, 1, 'immediate retraction was attempted');
      const res = await promise;
      assert.deepEqual(res, { status: 'completed', result: '完成' });
      assert.equal(dsh.steerInbox('s1').length, 0, 'the run-end sweep retried and removed the recorded id');
      assert.equal(attempts.filter((call) => call.itemId === voiceId).length, 2);
    } finally {
      executor.dispose();
    }
  }
});

/* -------------------------------------------------------------------------- */
/* ⑧ bounded retries                                                           */
/* -------------------------------------------------------------------------- */

test('⑧ updateQueue failures are retried a bounded number of times', async () => {
  // (a) transient failures: succeeds on the last allowed attempt (3rd) -> cancelled.
  {
    const attempts = [];
    const seen = { voiceId: undefined };
    const { dsh, executor, rec, promise, state } = await startOpenTurn({}, (dsh) =>
      makeExec(dsh, {
        sessions: {
          ...dsh.sessions,
          async updateQueue(request) {
            if (request.itemId === seen.voiceId) {
              attempts.push(request);
              if (attempts.length <= 2) throw new Error(`transient failure ${attempts.length}`);
            }
            return dsh.sessions.updateQueue(request);
          },
        },
      }),
    );
    try {
      assert.equal(executor.steerTaskUpdate(state.requestId, '重试后成功的补充'), 'steered');
      seen.voiceId = dsh.steerCalls[0].message.id;
      endTurnOnCancel(dsh, state.turn);
      rec.controller.abort(new Error('user cancelled'));
      const res = await promise;
      assert.equal(res.status, 'cancelled');
      assert.equal(attempts.length, 3, 'attempt 1 + 2 retries, then success');
      assert.equal(dsh.steerInbox('s1').length, 0);
      assert.equal(executor.isTargetCancelling('s1'), false);
    } finally {
      executor.dispose();
    }
  }

  // (b) persistent failure: 3 bounded attempts per sweep, in 3 sweeps
  //     (pre-cancel, post-cancel, run-end), then ambiguous + gate.
  {
    const failures = [];
    const seen = { voiceId: undefined };
    const { dsh, executor, rec, promise, state } = await startOpenTurn({}, (dsh) =>
      makeExec(dsh, {
        sessions: {
          ...dsh.sessions,
          async updateQueue(request) {
            if (request.itemId === seen.voiceId) {
              failures.push(request);
              throw new Error('queue backend broken');
            }
            return dsh.sessions.updateQueue(request);
          },
        },
      }),
    );
    try {
      assert.equal(executor.steerTaskUpdate(state.requestId, '一直删不掉的补充'), 'steered');
      seen.voiceId = dsh.steerCalls[0].message.id;
      endTurnOnCancel(dsh, state.turn);
      rec.controller.abort(new Error('user cancelled'));
      const res = await promise;
      assert.equal(res.status, 'ambiguous');
      assert.equal(failures.length, 9, '3 bounded attempts × (pre-cancel + post-cancel + run-end sweeps)');
      assert.equal(executor.isTargetCancelling('s1'), true);
      await delay(5);
      assert.equal(failures.length, 9, 'no unbounded retries after the run settled');
    } finally {
      executor.dispose();
    }
  }
});
