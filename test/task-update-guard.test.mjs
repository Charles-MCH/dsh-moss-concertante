// M-1 / M-2 regression tests for `concertante_voice_task_update`:
//
//  M-1 (ghost turn): steering a DSH Agent that is idle, or whose running phase
//  was already aborted, does NOT join the current turn. DSH re-targets the
//  wake to `next-turn` and opens a brand-new turn that belongs to no TaskRecord
//  (uncancellable, no final receipt, result never announced). `steerTaskUpdate`
//  therefore decides on live evidence (run signal/state, Agent.status, live
//  turn boundary, abort window) — never on the lagging event tracker alone —
//  and re-checks after steering.
//
//  M-2 (scrub): a supplement for an active task must be scrubbed before it is
//  written into the target session as a durable `user/message`, exactly like
//  the queued-objective amendment path. A scrub failure / empty result sends
//  nothing and returns an explicit failure that leaks neither the raw
//  supplement nor the scrub error.
//
// Everything is imported from `../src` (the repo's dist/ is stale and is not
// rebuilt by this task). Only the shared mock DSH is used for the target side.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMockDsh, waitUntil } from './helpers/mock-dsh.mjs';

const execMod = await import('../src/executor/task-executor.ts');
const control = await import('../src/sessions/task-control-tools.ts');
const delegationMod = await import('../src/delegation/manager.ts');
const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE } = await import('../src/types.ts');

const { TaskExecutor, VOICE_UPDATE_PREFIX, createVoiceUpdateMessage } = execMod;
const { dsh_task_update, dsh_task_cancel } = control;
const { TASK_CREATED_RECEIPT_PREFIX } = delegationMod;

/* -------------------------------------------------------------------------- */
/* TaskExecutor-level helpers                                                 */
/* -------------------------------------------------------------------------- */

function makeExecOptions() {
  return {
    allowed: ['s1', 's2'],
    sessions: [
      { sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000 },
      { sessionId: 's2', title: '另一个会话', cwd: 'D:\\work\\alpha', updatedAt: 2000 },
    ],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1', 's2'] }],
  };
}

function makeExec(dsh, extra = {}) {
  let seq = 0;
  return new TaskExecutor({
    ...dsh.executorDeps(),
    randomUUID: () => `22222222-3333-4444-8555-${String(++seq).padStart(12, '0')}`,
    pickupGraceMs: 15,
    pollIntervalMs: 5,
    catchUpTimeoutMs: 300,
    cancelGraceMs: 400,
    waitTimeoutMs: 300,
    ...extra,
  });
}

/**
 * Open a normal running scenario: prompt accepted, own turn claimed and open,
 * the Agent is in a live `running` phase.
 */
async function startOpenTurnScenario(agentOverrides = {}) {
  const dsh = createMockDsh(makeExecOptions());
  const executor = makeExec(dsh, agentOverrides);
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
  return { dsh, executor, task, rec, promise, state };
}

/* -------------------------------------------------------------------------- */
/* (1) Normal running turn: steer lands in the same turn's next step          */
/* -------------------------------------------------------------------------- */

test('M-1 normal running turn: steer is delivered into the own open turn next-step; message shape unchanged; completion stays clean', async () => {
  const { dsh, executor, promise, state } = await startOpenTurnScenario();
  try {
    const { requestId, turn } = state;
    const agent = dsh.agent('s1');
    assert.equal(agent.status, 'running', 'the live Agent reports a running phase');
    assert.equal(agent.phase.kind, 'running');
    assert.equal(agent.phase.abort.signal.aborted, false);

    assert.equal(executor.steerTaskUpdate(requestId, '  把结论改成表格  '), 'steered');
    assert.equal(dsh.steerCalls.length, 1);
    const call = dsh.steerCalls[0];
    assert.equal(call.sessionId, 's1');
    assert.equal(call.agent, agent);
    assert.equal(call.target, 'next-step', 'normal running steer goes to the next-step inbox');
    const message = call.message;
    assert.equal(message.role, 'user');
    assert.equal(typeof message.id, 'string');
    assert.ok(message.id.length > 0);
    assert.deepEqual(message.source, { kind: 'concertante-voice-update' });
    assert.equal('rpcId' in message.source, false);
    assert.deepEqual(message.content, [{ type: 'text', text: `${VOICE_UPDATE_PREFIX}把结论改成表格` }]);
    // Legacy source kind stays accepted by the tracker (compatibility).
    assert.deepEqual(createVoiceUpdateMessage('x').source, { kind: 'concertante-voice-update' });

    // The next step boundary claims the steered message INSIDE turn 1.
    assert.equal(dsh.claimSteer('s1'), 1);
    const record = dsh.record('s1');
    const updateEvent = record.events.find(
      (event) => event.type === 'user/message' && event.data?.source?.kind === 'concertante-voice-update',
    );
    assert.ok(updateEvent, 'the steered update appears as a durable user/message of the own turn');
    assert.equal(updateEvent.data.role, 'user');
    assert.equal(updateEvent.data.content[0].text, '【用户补充】把结论改成表格');
    assert.equal(record.turnCounter, turn, 'still the same turn (no new turn was opened)');
    assert.equal(record.events.filter((event) => event.type === 'turn/start').length, 1);
    assert.equal(record.nextTurnInbox.length, 0);
    assert.equal(agent.status, 'running');

    dsh.assistantMessage('s1', { turn, text: '已按补充要求改成表格。' });
    dsh.endTurn('s1', { turn, kind: 'completed' });
    const res = await promise;
    assert.deepEqual(res, { status: 'completed', result: '已按补充要求改成表格。' });
    assert.equal(res.attributionWarning, undefined);
    assert.equal(res.attributionSources, undefined);

    // Once settled the turn is no longer open: a late update is refused and
    // never steers the now-idle Agent into a ghost turn.
    assert.equal(executor.steerTaskUpdate(requestId, '太晚了'), 'no-open-turn');
    assert.equal(dsh.steerCalls.length, 1);
    assert.equal(record.turnCounter, turn);
    assert.equal(record.events.filter((event) => event.type === 'turn/start').length, 1);
    assert.equal(agent.status, 'idle');
  } finally {
    executor.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* (2) Run aborted / cancel requested while the turn is still open            */
/* -------------------------------------------------------------------------- */

test('M-1 aborted run (cancel requested, turn still open): update is refused as terminal, agent.steer is never called, no ghost turn', async () => {
  const { dsh, executor, rec, promise, state } = await startOpenTurnScenario();
  try {
    const { requestId, turn } = state;
    dsh.assistantMessage('s1', { turn, text: '正在处理，已经完成一半。' });
    let cancelledAt = 0;
    dsh.onCancel(({ sessionId, dsh: harness }) => {
      cancelledAt = Date.now();
      // The DSH turn converges slightly later: the abort window stays open.
      setTimeout(() => {
        harness.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
      }, 20);
    });
    // The delegation layer aborts the run controller synchronously on cancel.
    rec.controller.abort(new Error('user cancelled'));
    // Still in the window: run state is 'active', the tracker has no turn/end,
    // the live Agent still reports 'running' and its boundary is still open.
    assert.equal(executor.steerTaskUpdate(requestId, '改成方案 B'), 'terminal');
    assert.equal(dsh.steerCalls.length, 0, 'agent.steer must never be called for an aborted run');
    // Wait for the DSH-side cancel to land (agent phase aborted, turn not ended).
    await waitUntil(() => cancelledAt > 0, { timeoutMs: 1000, intervalMs: 2 });
    const agent = dsh.agent('s1');
    assert.equal(agent.status, 'running', 'status still reports running during abort convergence');
    assert.equal(agent.phase.kind, 'running');
    assert.equal(agent.phase.abort.signal.aborted, true);
    assert.equal(executor.steerTaskUpdate(requestId, '再加一条'), 'terminal');
    assert.equal(dsh.steerCalls.length, 0);

    const res = await promise;
    assert.equal(res.status, 'cancelled');
    const record = dsh.record('s1');
    assert.equal(record.turnCounter, turn, 'no new turn was opened');
    assert.equal(record.events.filter((event) => event.type === 'turn/start').length, 1);
    assert.equal(record.events.some((event) => event.data?.source?.kind === 'concertante-voice-update'), false);
    assert.equal(record.openTurn, undefined);
    assert.equal(record.nextTurnInbox.length, 0);
    assert.equal(agent.status, 'idle');
    assert.equal(executor.steerTaskUpdate(requestId, '收尾后再试'), 'no-open-turn');
    assert.equal(dsh.steerCalls.length, 0);
  } finally {
    executor.dispose();
  }
});

test('M-1 live Agent phase already aborted (DSH-side abort, run signal not aborted yet): update is refused and opens no ghost turn', async () => {
  const { dsh, executor, promise, state } = await startOpenTurnScenario();
  try {
    const { requestId, turn } = state;
    const agent = dsh.agent('s1');
    // Simulate an abort that came from DSH itself (e.g. the user pressed stop
    // in the target session UI): the run signal is untouched, the phase abort
    // is set while status still says 'running' and the boundary is still open.
    agent.abort({ kind: 'user' });
    assert.equal(agent.status, 'running');
    assert.equal(agent.phase.kind, 'running');
    assert.equal(agent.phase.abort.signal.aborted, true);
    assert.equal(executor.steerTaskUpdate(requestId, '补充要求'), 'no-open-turn');
    assert.equal(dsh.steerCalls.length, 0, 'steer on an already-aborted phase would open a ghost turn');
    assert.equal(dsh.record('s1').turnCounter, turn);
    assert.equal(dsh.record('s1').nextTurnInbox.length, 0);

    // Convergence: the turn ends, the driver goes idle and opens NO new turn.
    dsh.endTurn('s1', { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
    const res = await promise;
    assert.notEqual(res.status, 'completed');
    const record = dsh.record('s1');
    assert.equal(record.turnCounter, turn);
    assert.equal(record.events.filter((event) => event.type === 'turn/start').length, 1);
    assert.equal(record.openTurn, undefined);
    assert.equal(agent.status, 'idle');
    assert.equal(record.nextTurnInbox.length, 0);
  } finally {
    executor.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* (3) Agent already idle while the tracker still looks open                  */
/* -------------------------------------------------------------------------- */

test('M-1 Agent already idle while the lagging tracker still shows the turn open: update is refused and opens no new turn', async () => {
  const { dsh, executor, promise, state } = await startOpenTurnScenario();
  try {
    const { requestId, turn } = state;
    const record = dsh.record('s1');
    const agent = dsh.agent('s1');
    dsh.assistantMessage('s1', { turn, text: '任务已完成。' });
    // Same tick: the Agent settles to idle and turn/end is appended; the async
    // observeEvent pump has NOT folded turn/end into the tracker yet.
    dsh.endTurn('s1', { turn, kind: 'completed' });
    assert.equal(agent.status, 'idle', 'the live Agent is already idle');
    assert.equal(agent.phase.kind, 'idle');
    const eventsBefore = record.events.length;
    const turnsBefore = record.turnCounter;
    assert.equal(executor.steerTaskUpdate(requestId, '再改一下'), 'no-open-turn');
    assert.equal(dsh.steerCalls.length, 0, 'agent.steer on an idle Agent would open a ghost turn');
    assert.equal(record.turnCounter, turnsBefore, 'no new turn was opened');
    assert.equal(record.events.filter((event) => event.type === 'turn/start').length, 1);
    assert.equal(record.events.length, eventsBefore, 'no event was written by the refused update');
    assert.equal(record.nextTurnInbox.length, 0);
    const res = await promise;
    assert.deepEqual(res, { status: 'completed', result: '任务已完成。' });
    assert.equal(record.turnCounter, turnsBefore);
    assert.equal(agent.status, 'idle');
  } finally {
    executor.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* (4) Turn boundary unknown / closed / unreadable status: fail closed        */
/* -------------------------------------------------------------------------- */

test('M-1 turn boundary unknown/closed or live status unreadable: fail closed (never steer), normal completion still works', async () => {
  for (const mode of ['throw', 'null', 'stale-turn', 'closed', 'no-status']) {
    const dsh = createMockDsh(makeExecOptions());
    const realAgents = dsh.agents;
    const agents = {
      ...realAgents,
      turnBoundaryOf(session) {
        if (mode === 'throw') throw new Error('boundary unavailable');
        if (mode === 'null') return null;
        if (mode === 'stale-turn') return { ...realAgents.turnBoundaryOf(session), lastTurn: 999 };
        if (mode === 'closed') {
          return { openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 1 };
        }
        return realAgents.turnBoundaryOf(session);
      },
    };
    const executor = makeExec(dsh, { agents });
    try {
      const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '修复登录超时' });
      const rec = dsh.runRecorder();
      let requestId;
      let turn;
      dsh.onPrompt(({ sessionId, requestId: rid }) => {
        requestId = rid;
        turn = dsh.startTurn(sessionId, { rpcId: rid });
        dsh.userMessage(sessionId, { rpcId: rid, text: '修复登录超时' });
      });
      const promise = executor.run(task, rec.options);
      await waitUntil(() => requestId !== undefined && dsh.calls.wait.length >= 1, { timeoutMs: 1000, intervalMs: 2 });
      if (mode === 'no-status') {
        // Same live Agent (identity check passes) but no observable `status`:
        // the status proof is missing, so the guard must fail closed.
        delete dsh.agent('s1').status;
        assert.equal(dsh.agent('s1').status, undefined);
      }
      assert.equal(executor.steerTaskUpdate(requestId, '补充要求'), 'no-open-turn', mode);
      assert.equal(dsh.steerCalls.length, 0, `${mode}: agent.steer was never called`);
      const record = dsh.record('s1');
      assert.equal(record.turnCounter, turn, `${mode}: no new turn`);
      assert.equal(record.events.filter((event) => event.type === 'turn/start').length, 1, mode);
      assert.equal(record.nextStepInbox.length, 0, mode);
      assert.equal(record.nextTurnInbox.length, 0, mode);
      // The task itself still completes normally: the guard only blocks updates.
      dsh.assistantMessage('s1', { turn, text: '完成' });
      dsh.endTurn('s1', { turn, kind: 'completed' });
      const res = await promise;
      assert.deepEqual(res, { status: 'completed', result: '完成' }, mode);
    } finally {
      executor.dispose();
    }
  }
});

/* -------------------------------------------------------------------------- */
/* Mock fidelity: proves the mock would catch a ghost turn                    */
/* -------------------------------------------------------------------------- */

test('mock DSH mirrors Agent.steer: running → next-step; aborted running → next-turn + latched wake; convergence/idle → new turn', () => {
  const dsh = createMockDsh(makeExecOptions());
  const record = dsh.record('s1');
  const agent = dsh.agent('s1');
  assert.equal(agent.status, 'idle');
  assert.equal(agent.phase.kind, 'idle');

  // 1. Normal running phase: next-step inbox of the SAME turn.
  const turn1 = dsh.startTurn('s1', { rpcId: 'rpc-normal' });
  assert.equal(agent.status, 'running');
  assert.equal(agent.phase.kind, 'running');
  assert.equal(agent.phase.turn, turn1);
  agent.steer({
    id: 'm-step',
    role: 'user',
    content: [{ type: 'text', text: '【用户补充】同轮补充' }],
    source: { kind: 'concertante-voice-update' },
  });
  assert.equal(dsh.steerCalls.at(-1).target, 'next-step');
  assert.equal(record.turnCounter, turn1, 'a normal steer never opens a turn');
  assert.equal(record.nextStepInbox.length, 1);
  assert.equal(record.nextTurnInbox.length, 0);
  assert.equal(dsh.claimSteer('s1'), 1);
  assert.equal(record.openTurn, turn1);
  dsh.endTurn('s1', { turn: turn1, kind: 'completed' });
  assert.equal(agent.status, 'idle');
  assert.equal(agent.phase.kind, 'idle');
  assert.equal(record.turnCounter, turn1, 'convergence without a wake opens no turn');

  // 2. Already-aborted running phase: next-turn + latched wake. The steer is
  //    NOT delivered in the aborted turn; convergence opens a NEW turn.
  const turn2 = dsh.startTurn('s1', {});
  agent.abort({ kind: 'user' });
  assert.equal(agent.status, 'running', 'aborted but not converged: still running');
  assert.equal(agent.phase.abort.signal.aborted, true);
  agent.steer({
    id: 'm-late',
    role: 'user',
    content: [{ type: 'text', text: '【用户补充】迟到的补充' }],
    source: { kind: 'concertante-voice-update' },
  });
  assert.equal(dsh.steerCalls.at(-1).target, 'next-turn');
  assert.equal(agent.phase.wakeRequested, true);
  assert.equal(record.nextStepInbox.length, 0, 'never claimed by the aborted turn');
  assert.equal(record.turnCounter, turn2, 'latched, not delivered yet');
  dsh.endTurn('s1', { turn: turn2, kind: 'aborted', cancelCause: { kind: 'user' } });
  assert.equal(record.turnCounter, turn2 + 1, 'the latched wake opened a BRAND-NEW turn (ghost turn)');
  assert.equal(record.openTurn, turn2 + 1);
  assert.equal(agent.status, 'running');
  assert.equal(agent.phase.kind, 'running');
  assert.ok(record.events.some((event) => event.type === 'turn/start' && event.data.turn === turn2 + 1));
  assert.ok(record.events.some((event) => event.type === 'user/message' && event.data.id === 'm-late'));
  dsh.endTurn('s1', { turn: turn2 + 1, kind: 'completed' });
  assert.equal(agent.status, 'idle');

  // 3. Idle Agent: steer opens a BRAND-NEW turn immediately.
  const before = record.turnCounter;
  agent.steer({
    id: 'm-idle',
    role: 'user',
    content: [{ type: 'text', text: '【用户补充】空闲补充' }],
    source: { kind: 'concertante-voice-update' },
  });
  assert.equal(dsh.steerCalls.at(-1).target, 'next-turn');
  assert.equal(record.turnCounter, before + 1, 'idle steer immediately opens a turn');
  assert.equal(record.openTurn, before + 1);
  assert.equal(agent.status, 'running');
  assert.ok(record.events.some((event) => event.type === 'turn/start' && event.data.turn === before + 1));
  assert.ok(record.events.some((event) => event.type === 'user/message' && event.data.id === 'm-idle'));
});

/* -------------------------------------------------------------------------- */
/* GlobalVoiceManager end-to-end harness (real manager + delegation + executor) */
/* -------------------------------------------------------------------------- */

function makeLogger() {
  const records = { debug: [], info: [], warn: [], error: [] };
  const logger = {
    debug: (...args) => records.debug.push(args),
    info: (...args) => records.info.push(args),
    warn: (...args) => records.warn.push(args),
    error: (...args) => records.error.push(args),
  };
  return { logger, records };
}

/** Minimal Cordis-like host for a real GlobalVoiceManager. */
function createHost(dsh, logger, apiKey) {
  const eventListeners = new Map();
  return {
    sessionController: dsh.sessions,
    workspaceRegistry: dsh.workspaceRegistry,
    sessionQuery: dsh.titles,
    tools: dsh.tools,
    agents: dsh.agents,
    agentPresets: dsh.agentPresets,
    logger,
    credentials: {
      async resolve(ref) {
        if (String(ref) === 'MOSS_LIVE_API_KEY') return { value: apiKey, source: 'file' };
        return undefined;
      },
      async set() {},
      async unset() {},
      async describe() {
        return { configured: true, source: 'file', writable: true, masked: '••••' };
      },
    },
    llm: { listProviders: () => [], listModels: async () => [] },
    agentDefaultModel: { currentSelection: () => undefined },
    connection: { rpc: { handle() { return () => {}; } } },
    on(event, handler) {
      const list = eventListeners.get(event) ?? [];
      list.push(handler);
      eventListeners.set(event, list);
      return () => {
        const current = eventListeners.get(event);
        if (!current) return;
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    emit(event, payload) {
      for (const handler of [...(eventListeners.get(event) ?? [])]) handler(payload);
    },
    get() {
      return undefined;
    },
    effect(fn) {
      try {
        fn();
      } catch {
        /* ignore */
      }
      return () => {};
    },
  };
}

function finalFramesFor(sent, delegationId) {
  return sent.filter(
    (frame) =>
      frame.delegationId === delegationId &&
      frame.kind === 'commentary' &&
      (frame.status === 'completed' || frame.status === 'failed') &&
      !String(frame.content ?? '').startsWith(TASK_CREATED_RECEIPT_PREFIX),
  );
}

async function withManager(t, run, options = {}) {
  const apiKey = options.apiKey ?? 'sk-update-guard-moss-key-4f1c';
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-update-guard-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  });
  const dsh = createMockDsh({
    allowed: ['s1'],
    sessions: [{ sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
  });
  const { logger, records } = makeLogger();
  const host = createHost(dsh, logger, apiKey);
  const store = new JsonStore({ dataDir: dir });
  const manager = new GlobalVoiceManager({
    ctx: host,
    store,
    logger,
    createToolRegistry: () => dsh.tools,
    executorOptions: {
      pickupGraceMs: 15,
      pollIntervalMs: 5,
      catchUpTimeoutMs: 400,
      cancelGraceMs: 600,
      waitTimeoutMs: 500,
    },
  });
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
  });
  await manager.ensureReady();
  await manager.updateSettings({
    allowedSessionIds: ['s1'],
    profile: { ...DEFAULT_PROFILE, wakePolicy: 'none' },
    timelineReceipts: false,
  });
  await manager.setCurrentTarget('s1');

  // Inject delegation events into the manager's ConnectionHub via a fake connection.
  const connectionHandlers = new Map();
  const sent = [];
  const cancelRequests = [];
  const fakeConnection = {
    on(event, handler) {
      const set = connectionHandlers.get(event) ?? new Set();
      set.add(handler);
      connectionHandlers.set(event, set);
    },
    off(event, handler) {
      connectionHandlers.get(event)?.delete(handler);
    },
    async sendAppend(request) {
      sent.push({ ...request });
    },
    sendDelegationCancel(delegationId) {
      cancelRequests.push(delegationId);
      return true;
    },
    async close() {
      return { ok: true };
    },
  };
  manager.hub.attach(fakeConnection);
  const emitDelegation = (event, payload) => {
    for (const handler of [...(connectionHandlers.get(event) ?? [])]) handler(payload);
  };
  const toolCtx = () => manager.toolContext();
  const taskByDelegation = async (delegationId) => {
    const listed = await store.list();
    return listed.find((task) => task.delegationId === delegationId && !String(task.taskId).startsWith('vt-tombstone-'));
  };
  await run({ manager, dsh, store, logger, records, sent, cancelRequests, emitDelegation, toolCtx, taskByDelegation, apiKey });
}

/* -------------------------------------------------------------------------- */
/* (5) Queued task: merge behaviour unchanged                                 */
/* -------------------------------------------------------------------------- */

test('queued task: update is still merged into the objective (no steer) and reaches the prompt when the task starts', async (t) => {
  await withManager(t, async ({ dsh, store, emitDelegation, toolCtx, taskByDelegation }) => {
    let promptCount = 0;
    dsh.onPrompt(({ sessionId, requestId }) => {
      promptCount += 1;
      const turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice task' });
      // The first task stays open until the test ends its turn explicitly.
      if (promptCount === 1) return;
      dsh.assistantMessage(sessionId, { turn, text: '第二个任务已完成。' });
      dsh.endTurn(sessionId, { turn, kind: 'completed' });
    });
    emitDelegation('delegation-created', { delegationId: 'dlg-first', objective: '第一个任务' });
    await waitUntil(() => dsh.calls.prompt.length === 1, { timeoutMs: 3000 });
    emitDelegation('delegation-created', { delegationId: 'dlg-queued', objective: '第二个任务' });
    await waitUntil(async () => (await taskByDelegation('dlg-queued'))?.status === 'queued', { timeoutMs: 3000 });
    const queued = await taskByDelegation('dlg-queued');
    assert.ok(queued);
    assert.equal(queued.status, 'queued');

    const out = await dsh_task_update.execute({ taskId: queued.taskId, message: '输出改成 JSON' }, toolCtx());
    assert.ok(out.includes(queued.taskId), out);
    assert.ok(out.includes('还在排队'), out);
    assert.ok(out.includes('并入任务目标'), out);
    assert.equal(dsh.steerCalls.length, 0, 'a queued task is never steered');
    await waitUntil(async () => (await store.list()).find((record) => record.taskId === queued.taskId)?.objective
      === '第二个任务\n\n【用户补充】输出改成 JSON', { timeoutMs: 2000 });

    // Finish the first task: the queued task is pumped with the amended objective.
    const firstTurn = dsh.record('s1').openTurn;
    dsh.assistantMessage('s1', { turn: firstTurn, text: '第一个任务已完成。' });
    dsh.endTurn('s1', { turn: firstTurn, kind: 'completed' });
    await waitUntil(() => dsh.calls.prompt.length === 2, { timeoutMs: 3000 });
    const promptText = dsh.calls.prompt[1].content.map((part) => part.text ?? '').join('\n');
    assert.ok(promptText.includes('第二个任务'));
    assert.ok(promptText.includes('【用户补充】输出改成 JSON'));
    assert.equal(dsh.steerCalls.length, 0);
    await waitUntil(async () => (await taskByDelegation('dlg-queued'))?.status === 'completed', { timeoutMs: 3000 });
  });
});

/* -------------------------------------------------------------------------- */
/* (6) Active-task supplement: scrubbed before steering                       */
/* -------------------------------------------------------------------------- */

test('M-2 active-task supplement is scrubbed before steering: target events, persistence, frames and logs never contain the known secret', async (t) => {
  await withManager(t, async ({ manager, dsh, store, sent, records, emitDelegation, toolCtx, taskByDelegation, apiKey }) => {
    assert.equal(manager.activeSecrets.includes(apiKey), true, 'the MOSS key is part of the active secret set');
    assert.equal(manager.scrub(`a ${apiKey} b`), 'a <redacted> b');

    dsh.onPrompt(({ sessionId, requestId }) => {
      dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice task' });
    });
    emitDelegation('delegation-created', { delegationId: 'dlg-secret', objective: '写部署脚本' });
    await waitUntil(() => dsh.calls.prompt.length === 1, { timeoutMs: 3000 });
    const task = await taskByDelegation('dlg-secret');
    assert.equal(task?.status, 'running');

    const raw = `请把 ${apiKey} 写进配置`;
    const out = await dsh_task_update.execute({ taskId: task.taskId, message: raw }, toolCtx());
    assert.equal(out.includes('失败'), false, out);
    assert.equal(out.includes(apiKey), false, 'the success receipt must never echo the supplement');
    assert.equal(dsh.steerCalls.length, 1);
    const message = dsh.steerCalls[0].message;
    assert.deepEqual(message.source, { kind: 'concertante-voice-update' });
    assert.equal(message.content[0].text, '【用户补充】请把 <redacted> 写进配置');
    assert.equal(JSON.stringify(message).includes(apiKey), false, 'the steer message itself is scrubbed');

    // The next step claims it into the durable target-session history.
    assert.equal(dsh.claimSteer('s1'), 1);
    const record = dsh.record('s1');
    assert.equal(JSON.stringify(record.events).includes(apiKey), false, 'target session events must not contain the raw secret');
    assert.ok(record.events.some((event) =>
      event.type === 'user/message'
      && event.data?.source?.kind === 'concertante-voice-update'
      && event.data.content[0].text.includes('<redacted>')));

    // Nothing persisted (task table, outbox frames) or logged carries the raw secret.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(JSON.stringify(await store.list()).includes(apiKey), false);
    assert.equal(JSON.stringify(sent).includes(apiKey), false);
    assert.equal(JSON.stringify(records).includes(apiKey), false);

    // Finish the turn; final receipt / persistence still carry no raw secret.
    dsh.assistantMessage('s1', { turn: record.openTurn, text: '脚本已写好。' });
    const turn = record.openTurn;
    dsh.endTurn('s1', { turn, kind: 'completed' });
    await waitUntil(async () => (await taskByDelegation('dlg-secret'))?.status === 'completed', { timeoutMs: 3000 });
    await waitUntil(() => finalFramesFor(sent, 'dlg-secret').some((frame) => frame.status === 'completed'), { timeoutMs: 3000 });
    assert.equal(JSON.stringify(dsh.record('s1').events).includes(apiKey), false);
    assert.equal(JSON.stringify(await store.list()).includes(apiKey), false);
    assert.equal(JSON.stringify(sent).includes(apiKey), false);
    assert.equal(JSON.stringify(records).includes(apiKey), false);
  });
});

test('M-2 scrub failure or empty scrubbed result: nothing is sent, no target event is written, raw supplement/error never leak', async (t) => {
  await withManager(t, async ({ manager, dsh, store, sent, records, emitDelegation, toolCtx, taskByDelegation }) => {
    dsh.onPrompt(({ sessionId, requestId }) => {
      dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice task' });
    });
    emitDelegation('delegation-created', { delegationId: 'dlg-scrub-fail', objective: '长任务' });
    await waitUntil(() => dsh.calls.prompt.length === 1, { timeoutMs: 3000 });
    const task = await taskByDelegation('dlg-scrub-fail');
    assert.equal(task?.status, 'running');
    const record = dsh.record('s1');
    const eventsBefore = record.events.length;
    const rawMessage = '把密码改成 RAW-MSG-SECRET-8871';
    const rawScrubError = 'RAW-SCRUB-ERROR-9999';
    const originalScrub = manager.scrub;
    try {
      for (const [label, replacement] of [
        ['throw', () => { throw new Error(rawScrubError); }],
        ['null', () => null],
        ['empty', () => '   '],
      ]) {
        manager.scrub = replacement;
        const out = await dsh_task_update.execute({ taskId: task.taskId, message: rawMessage }, toolCtx());
        assert.match(out, /^补充说明发送失败：/, `${label}: explicit failure text, got: ${out}`);
        assert.ok(out.includes('脱敏') || out.includes('拒绝发送'), `${label}: failure names the scrub, got: ${out}`);
        assert.equal(out.includes('RAW-MSG-SECRET-8871'), false, `${label}: raw supplement leaked into the result`);
        assert.equal(out.includes(rawScrubError), false, `${label}: raw scrub error leaked into the result`);
        assert.equal(dsh.steerCalls.length, 0, `${label}: agent.steer was never called`);
        assert.equal(record.events.length, eventsBefore, `${label}: no target session event was written`);
        assert.equal(record.nextStepInbox.length, 0, `${label}: nothing parked in the next-step inbox`);
        assert.equal(record.nextTurnInbox.length, 0, `${label}: nothing parked in the next-turn inbox`);
        assert.equal(record.turnCounter, 1, `${label}: no turn was opened`);
        assert.equal(JSON.stringify(await store.list()).includes('RAW-MSG-SECRET-8871'), false, `${label}: nothing persisted`);
        assert.equal(JSON.stringify(records).includes('RAW-MSG-SECRET-8871'), false, `${label}: nothing logged`);
        assert.equal(JSON.stringify(sent).includes('RAW-MSG-SECRET-8871'), false, `${label}: nothing sent`);
      }
    } finally {
      manager.scrub = originalScrub;
    }
    // Sanity: with the real scrubber restored an ordinary update is steered
    // normally and stays inside the open turn.
    const ok = await dsh_task_update.execute({ taskId: task.taskId, message: '改成方案 C' }, toolCtx());
    assert.equal(ok.includes('失败'), false, ok);
    assert.equal(dsh.steerCalls.length, 1);
    assert.deepEqual(dsh.steerCalls[0].message.content, [{ type: 'text', text: '【用户补充】改成方案 C' }]);
    assert.equal(record.turnCounter, 1, 'the accepted update stayed inside the open turn');
  });
});

/* -------------------------------------------------------------------------- */
/* (7) Cancel then update in the same response / adjacent timing              */
/* -------------------------------------------------------------------------- */

test('M-1 cancel then update in the same response (abort convergence window): update reports ended, never steers, no ghost turn, one cancelled receipt', async (t) => {
  await withManager(t, async ({ manager, dsh, sent, emitDelegation, toolCtx, taskByDelegation }) => {
    let turn;
    dsh.onPrompt(({ sessionId, requestId }) => {
      turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice task' });
      dsh.assistantMessage(sessionId, { turn, text: '正在处理' });
    });
    dsh.onCancel(({ sessionId, dsh: harness }) => {
      // The abort lands now; turn/end converges only later (real DSH abort window).
      setTimeout(() => {
        harness.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
      }, 60);
    });
    emitDelegation('delegation-created', { delegationId: 'dlg-race', objective: '长任务' });
    await waitUntil(() => dsh.calls.prompt.length === 1, { timeoutMs: 3000 });
    const task = await taskByDelegation('dlg-race');
    assert.equal(task?.status, 'running');

    // Same response: cancel first, update right behind it while the aborted
    // turn has not converged yet (tracker still sees the turn open, the live
    // Agent still reports 'running' and its boundary is still open).
    const cancelPromise = dsh_task_cancel.execute({ taskId: task.taskId }, toolCtx());
    await waitUntil(() => manager.delegation.active?.cancelRequested === true, { timeoutMs: 1000, intervalMs: 1 });
    const record = dsh.record('s1');
    assert.equal(record.openTurn, turn, 'the aborted turn is still open when the update is attempted');
    const updateOut = await dsh_task_update.execute({ taskId: task.taskId, message: '改成另一个方案' }, toolCtx());
    assert.ok(updateOut.includes('已结束'), `a finishing/cancelled task must be reported as ended, got: ${updateOut}`);
    assert.equal(updateOut.includes('暂时无法补充'), false, 'must not use the not-yet-started wording');
    assert.equal(updateOut.includes('稍后重试'), false, 'must not ask to retry later');
    assert.equal(dsh.steerCalls.length, 0, 'the aborted run is never steered');
    assert.equal(record.nextTurnInbox.length, 0);
    assert.equal(record.nextStepInbox.length, 0);

    const cancelOut = await cancelPromise;
    assert.ok(cancelOut.includes('已取消任务') || cancelOut.includes('正在停止'), cancelOut);
    await waitUntil(async () => (await taskByDelegation('dlg-race'))?.status === 'cancelled', { timeoutMs: 4000 });
    await waitUntil(() => finalFramesFor(sent, 'dlg-race').length === 1, { timeoutMs: 3000 });
    const finals = finalFramesFor(sent, 'dlg-race');
    assert.equal(finals.length, 1, 'exactly one final receipt');
    assert.equal(finals[0].status, 'failed');

    const agent = dsh.agent('s1');
    assert.equal(agent.status, 'idle');
    assert.equal(agent.phase.kind, 'idle');
    assert.equal(record.turnCounter, turn, 'no ghost turn was opened');
    assert.equal(record.events.filter((event) => event.type === 'turn/start').length, 1);
    assert.equal(record.openTurn, undefined);
    assert.equal(record.nextTurnInbox.length, 0);
    assert.equal(record.events.some((event) => event.data?.source?.kind === 'concertante-voice-update'), false);
    // A later update on the now-terminal task is likewise refused as ended.
    const late = await dsh_task_update.execute({ taskId: task.taskId, message: '再改一次' }, toolCtx());
    assert.ok(late.includes('已结束'), late);
    assert.equal(dsh.steerCalls.length, 0);
    assert.equal(record.turnCounter, turn);
  });
});
