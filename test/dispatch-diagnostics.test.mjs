// Dispatch-receipt fix: Host-side diagnostics tests.
//  - foregroundToolCalls: bounded ring with name/time/duration/flags/output LENGTH/submitted
//    (never raw arguments/output text/secrets)
//  - delegationEvents: inbound delegation.created / delegation.cancelled (id/time/target/lengths only)
//  - delegationTasks: recorded from the real `task-created` event of the delegation manager
//  - inboundErrors: scrubbed code + message LENGTH of inbound error frames
//  - all four are reset per call and persisted mid-call into diagnostics/<callId>.json
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createMockDsh, waitUntil } from './helpers/mock-dsh.mjs';

const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE } = await import('../src/types.ts');

const API_KEY = 'sk-test-host-dispatch-SECRET-987654';
const SECRET_ARG = 'SECRET-ARG-TEXT-do-not-store-424242';
const OWNER = { principal: { kind: 'owner' } };

const FAST_EXECUTOR = {
  pickupGraceMs: 15,
  pollIntervalMs: 5,
  catchUpTimeoutMs: 400,
  cancelGraceMs: 100,
  waitTimeoutMs: 500,
};

function createFakeCtx(dsh, logger) {
  const credentials = new Map([['MOSS_LIVE_API_KEY', API_KEY]]);
  const effects = [];
  const ctx = {
    sessionController: dsh.sessions,
    workspaceRegistry: dsh.workspaceRegistry,
    sessionQuery: dsh.titles,
    tools: dsh.tools,
    agents: dsh.agents,
    llm: { listProviders: () => [], listModels: async () => [] },
    agentDefaultModel: { currentSelection: () => undefined },
    credentials: {
      async resolve(ref) { return credentials.has(String(ref)) ? { value: credentials.get(String(ref)), source: 'file' } : undefined; },
      async describe(ref) { return credentials.has(String(ref)) ? { configured: true } : { configured: false }; },
      async set(ref, value) { credentials.set(String(ref), value); },
      async unset(ref) { credentials.delete(String(ref)); },
    },
    connection: { rpc: { handle: () => () => {} } },
    logger,
    on: () => () => {},
    get: () => undefined,
    effect(fn) { const disposer = fn(); effects.push(disposer); return () => {}; },
    fiber: {},
  };
  return { ctx };
}

class FakeConnection extends EventEmitter {
  constructor() {
    super();
    this.state = 'idle';
    this.sessionId = null;
    this.sentAppends = [];
    this.submitted = [];
    this.submitImpl = null;
    this.closeCalls = 0;
  }
  async connect(sessionId) {
    this.sessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'moss-fake-dispatch-1';
    this.state = 'attached';
    return { sessionId: this.sessionId, requested: null, reconnected: false, sameSession: false };
  }
  async configure() { return { ok: true }; }
  async close() {
    this.closeCalls += 1;
    this.state = 'closed';
    return { graceful: true, sessionClosed: true, forced: false };
  }
  async sendAppend(request) { this.sentAppends.push({ ...request }); }
  sendDelegationCancel() { return true; }
  async submitToolResult(callId, output, opts) {
    const outcome = this.submitImpl
      ? await this.submitImpl(callId, output)
      : { ok: true, callId };
    this.submitted.push({ callId, output, outcome, opts });
    return outcome;
  }
  sendAudioFrame() { return true; }
  async verifyVoice() { return { ok: true }; }
  sendPlaybackCompleted() { return true; }
  sendPlaybackRunCompleted() { return true; }
  sendPlaybackStopped() { return true; }
  getDiagnostics() { return { state: this.state }; }
}

function makeDsh() {
  return createMockDsh({
    allowed: ['s1'],
    snapshots: { s1: '邮件会话' },
    sessions: [{ sessionId: 's1', title: '邮件会话', cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
  });
}

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

async function withManager(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-dispatch-diag-'));
  const dsh = makeDsh();
  const store = new JsonStore({ dataDir: dir });
  const conn = new FakeConnection();
  let clock = 1_000_000;
  const manager = new GlobalVoiceManager({
    ctx: createFakeCtx(dsh, quietLogger).ctx,
    store,
    connectionFactory: () => conn,
    mossUrl: 'ws://fake.invalid/realtime',
    logger: quietLogger,
    now: () => { clock += 3; return clock; },
    createToolRegistry: () => dsh.tools,
    executorOptions: FAST_EXECUTOR,
    playbackCompletedGraceMs: 60_000,
    disposeDrainMs: 800,
  });
  try {
    await manager.ensureReady();
    await manager.updateSettings({
      allowedSessionIds: ['s1'],
      profile: { ...DEFAULT_PROFILE, wakePolicy: 'none' },
      timelineReceipts: false,
    });
    await manager.startCall();
    await manager.setCurrentTarget('s1');
    await fn({ manager, dsh, store, conn, dir });
  } finally {
    try { await manager.stopCall(); } catch { /* ignore */ }
    try { await manager.dispose(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  }
}

const mossDiag = (state) => state.diagnostics.moss;

test('foregroundToolCalls: records name/time/duration/flags/output length/submitted per call, never raw args/output/secrets; bounded ring of 64', async () => {
  await withManager(async ({ manager, store, conn }) => {
    const snap = manager.getCallSnapshot();
    const callId = snap.callId;
    const emitCall = (id, name, args, responseId) => conn.emit('function-call', { callId: id, name, arguments: args, ...(responseId ? { responseId } : {}) });
    const waitSubmitted = (n) => waitUntil(() => conn.submitted.length >= n, { timeoutMs: 5000, intervalMs: 5 });

    // 1) dsh_tasks on an empty task table (valid args; tool ran; output submitted).
    emitCall('call_tasks_1', 'concertante_voice_tasks', '{}', 'run-tool-1');
    await waitSubmitted(1);
    let state = await manager.getState();
    let calls = mossDiag(state).foregroundToolCalls;
    assert.equal(calls.length, 1);
    let entry = calls[0];
    assert.equal(entry.name, 'concertante_voice_tasks');
    assert.equal(entry.callId, 'call_tasks_1');
    assert.equal(entry.responseId, 'run-tool-1');
    assert.equal(typeof entry.at, 'number');
    assert.ok(entry.durationMs >= 0);
    assert.equal(entry.found, true);
    assert.equal(entry.argsValid, true);
    assert.equal(entry.ok, true);
    assert.equal(entry.submitted, true);
    assert.equal(entry.errorCode, undefined);
    const out1 = conn.submitted[0].output;
    assert.equal(entry.outputChars, Array.from(out1).length);
    assert.ok(entry.outputChars > 0);
    // Never stores raw tool arguments or the output text.
    assert.equal('arguments' in entry, false);
    assert.equal('output' in entry, false);
    assert.equal('args' in entry, false);
    const moss1 = JSON.stringify(mossDiag(state));
    assert.equal(moss1.includes(out1), false, 'tool output text must not appear in diagnostics');
    assert.equal(moss1.includes('本地任务表为空'), false, 'tool output text must not appear in diagnostics');

    // 2) dsh_session_select with a secret-bearing sessionId: returned in output text, never in diagnostics.
    emitCall('call_select_1', 'concertante_voice_session_select', JSON.stringify({ sessionId: `sess-${SECRET_ARG}` }));
    await waitSubmitted(2);
    state = await manager.getState();
    calls = mossDiag(state).foregroundToolCalls;
    entry = calls[1];
    assert.equal(entry.name, 'concertante_voice_session_select');
    assert.equal(entry.callId, 'call_select_1');
    assert.equal(entry.found, true);
    assert.equal(entry.argsValid, true);
    assert.equal(entry.ok, true);
    assert.equal(entry.submitted, true);
    assert.equal(entry.outputChars, Array.from(conn.submitted[1].output).length);
    assert.ok(conn.submitted[1].output.includes('无法选择会话'));
    assert.equal(JSON.stringify(mossDiag(state)).includes(SECRET_ARG), false, 'argument text must never appear in diagnostics');
    assert.equal(JSON.stringify(mossDiag(state)).includes('无法选择会话'), false, 'tool output text must not appear in diagnostics');
    assert.equal(JSON.stringify(mossDiag(state)).includes(API_KEY), false);

    // 3) invalid JSON arguments -> argsValid false, ok false, errorCode invalid-arguments, output still submitted.
    emitCall('call_bad_args', 'concertante_voice_tasks', '{not-json');
    await waitSubmitted(3);
    state = await manager.getState();
    entry = mossDiag(state).foregroundToolCalls[2];
    assert.equal(entry.name, 'concertante_voice_tasks');
    assert.equal(entry.argsValid, false);
    assert.equal(entry.ok, false);
    assert.equal(entry.errorCode, 'invalid-arguments');
    assert.equal(entry.submitted, true);
    assert.equal(entry.outputChars, Array.from('参数错误：工具参数不是合法的 JSON。').length);
    assert.equal(JSON.stringify(mossDiag(state)).includes('参数错误'), false);

    // 4) unknown tool -> found false, errorCode unknown-tool, still answered.
    emitCall('call_unknown', 'send_email', JSON.stringify({ to: SECRET_ARG }));
    await waitSubmitted(4);
    state = await manager.getState();
    entry = mossDiag(state).foregroundToolCalls[3];
    assert.equal(entry.found, false);
    assert.equal(entry.name, 'send_email');
    assert.equal(entry.ok, false);
    assert.equal(entry.errorCode, 'unknown-tool');
    assert.equal(entry.submitted, true);
    assert.ok(entry.outputChars > 0);
    assert.equal(JSON.stringify(mossDiag(state)).includes(SECRET_ARG), false);
    assert.equal(JSON.stringify(mossDiag(state)).includes('未知工具'), false);

    // 5) submit failure -> submitted false + errorCode with the failure reason.
    conn.submitImpl = async (id) => ({ ok: false, callId: id, reason: 'not-connected' });
    emitCall('call_submit_fail', 'concertante_voice_tasks', '{}');
    await waitSubmitted(5);
    conn.submitImpl = null;
    state = await manager.getState();
    entry = mossDiag(state).foregroundToolCalls[4];
    assert.equal(entry.name, 'concertante_voice_tasks');
    assert.equal(entry.ok, true, 'the tool itself ran');
    assert.equal(entry.submitted, false);
    assert.equal(entry.errorCode, 'submit-not-connected');
    assert.ok(entry.outputChars > 0);

    // Mid-call persistence: the diagnostics file already carries the new segment while the call is still active.
    await waitUntil(async () => {
      const diag = await store.readCallDiagnostics(callId);
      return diag && Array.isArray(diag.host?.moss?.foregroundToolCalls) && diag.host.moss.foregroundToolCalls.length >= 5;
    }, { timeoutMs: 5000, intervalMs: 25, label: 'mid-call diagnostics persisted' });
    const persistedMid = await store.readCallDiagnostics(callId);
    assert.equal(persistedMid.host.moss.foregroundToolCalls[4].errorCode, 'submit-not-connected');
    assert.equal(JSON.stringify(persistedMid).includes(SECRET_ARG), false, 'persisted diagnostics never contain argument text');
    assert.equal(JSON.stringify(persistedMid).includes(API_KEY), false, 'persisted diagnostics never contain the API key');
    assert.equal(JSON.stringify(persistedMid).includes('本地任务表为空'), false, 'persisted diagnostics never contain tool output text');

    // 6) bounded ring: 70 more calls -> the ring keeps only the newest 64.
    const base = conn.submitted.length;
    for (let i = 0; i < 70; i += 1) emitCall(`call_ring_${i}`, 'concertante_voice_tasks', '{}');
    await waitUntil(() => conn.submitted.length >= base + 70, { timeoutMs: 15000, intervalMs: 10 });
    state = await manager.getState();
    calls = mossDiag(state).foregroundToolCalls;
    assert.equal(calls.length, 64, 'bounded ring of 64');
    assert.equal(calls[0].callId, 'call_ring_6', 'oldest entries are evicted first');
    assert.equal(calls[63].callId, 'call_ring_69');
    assert.equal(calls.every((c) => c.name === 'concertante_voice_tasks' && c.submitted === true), true);
    await delay(60);
  });
});

test('delegation evidence: delegationEvents (created/cancelled ids/time/target/objective length), inboundErrors (scrubbed code/length), real task-created -> delegationTasks + one "任务已创建" receipt, all reset per call', async () => {
  await withManager(async ({ manager, dsh, store, conn }) => {
    const emit = (action, data) => conn.emit('frame', { action, data, raw: { action, data } });
    const callId = manager.getCallSnapshot().callId;

    // --- inbound session.delegation.created (diagnostic only: no delegation manager event yet)
    const OBJECTIVE = `查邮件并转述 ${SECRET_ARG}`;
    const createdData = {
      delegation: { id: 'dlg-evt-1', target: 'client', type: 'delegation' },
      objective: OBJECTIVE,
      purpose: 'task',
      owner_turn_id: 'turn-42',
      event_id: 'evt-dlg-1',
    };
    emit('session.delegation.created', createdData);
    let state = await manager.getState();
    let events = mossDiag(state).delegationEvents;
    assert.equal(events.length, 1);
    assert.equal(events[0].action, 'session.delegation.created');
    assert.equal(events[0].delegationId, 'dlg-evt-1');
    assert.equal(events[0].target, 'client');
    assert.equal(events[0].ownerTurnId, 'turn-42');
    assert.equal(events[0].objectiveChars, Array.from(OBJECTIVE).length);
    assert.equal(events[0].purpose, 'task');
    assert.equal(events[0].sessionId, conn.sessionId);
    assert.equal(typeof events[0].at, 'number');
    assert.equal(JSON.stringify(mossDiag(state)).includes(SECRET_ARG), false, 'objective text is never stored');
    assert.equal(JSON.stringify(mossDiag(state)).includes('查邮件并转述'), false, 'objective text is never stored');
    assert.equal(mossDiag(state).framesByAction['session.delegation.created'], 1);

    // --- inbound session.delegation.cancelled
    emit('session.delegation.cancelled', { delegation_id: 'dlg-evt-1', reason: 'cancelled_by_user' });
    state = await manager.getState();
    events = mossDiag(state).delegationEvents;
    assert.equal(events.length, 2);
    assert.equal(events[1].action, 'session.delegation.cancelled');
    assert.equal(events[1].delegationId, 'dlg-evt-1');
    assert.equal(events[1].objectiveChars, 0);
    assert.equal(typeof events[1].at, 'number');
    assert.equal('target' in events[1], true, 'target is always present in the event shape');

    // --- inbound error frame: scrubbed code + message LENGTH only (31df66e2 blind spot)
    const ERROR_MESSAGE = `invalid request containing ${API_KEY} and ${SECRET_ARG}`;
    emit('error', { error: { code: 'invalid_public_request', message: ERROR_MESSAGE } });
    state = await manager.getState();
    let errors = mossDiag(state).inboundErrors;
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'invalid_public_request');
    assert.equal(errors[0].messageChars, Array.from(ERROR_MESSAGE).length);
    assert.equal(typeof errors[0].at, 'number');
    assert.equal(mossDiag(state).framesByAction['error'], 1);
    const mossAfterError = JSON.stringify(mossDiag(state));
    assert.equal(mossAfterError.includes('invalid request containing'), false, 'error message text is never stored');
    assert.equal(mossAfterError.includes(API_KEY), false);
    assert.equal(mossAfterError.includes(SECRET_ARG), false);

    // --- append-rejection error frame with client_event_id: the opaque id is kept, text is not.
    emit('error', { error: { code: 'content_too_long', message: 'too long', client_event_id: 'evt_append_77' } });
    state = await manager.getState();
    errors = mossDiag(state).inboundErrors;
    assert.equal(errors.length, 2);
    assert.equal(errors[1].code, 'content_too_long');
    assert.equal(errors[1].clientEventId, 'evt_append_77');
    assert.equal(errors[1].messageChars, Array.from('too long').length);

    // --- real delegation flow through the delegation manager: task-created -> delegationTasks
    dsh.onPrompt(({ sessionId, requestId }) => {
      if (sessionId !== 's1') return;
      const turn = dsh.startTurn('s1', { rpcId: requestId, text: '查邮件' });
      dsh.userMessage('s1', { rpcId: requestId, text: '查邮件' });
      dsh.assistantMessage('s1', { turn, text: '有三封未读邮件。' });
      dsh.endTurn('s1', { turn });
    });
    const dlgPayload = {
      delegation: { id: 'dlg-real-1', target: 'client', type: 'delegation' },
      delegationId: 'dlg-real-1',
      delegation_id: 'dlg-real-1',
      objective: '查邮件',
      purpose: 'task',
      owner_turn_id: 'turn-7',
      event_id: 'evt-real-1',
      sessionId: conn.sessionId,
    };
    emit('session.delegation.created', dlgPayload);
    conn.emit('delegation-created', dlgPayload);
    await waitUntil(async () => mossDiag(await manager.getState()).delegationTasks.length >= 1, { timeoutMs: 5000, intervalMs: 10, label: 'delegationTasks recorded' });
    state = await manager.getState();
    const tasks = mossDiag(state).delegationTasks;
    assert.equal(tasks.length, 1);
    assert.match(tasks[0].taskId, /^vt-/);
    assert.equal(tasks[0].delegationId, 'dlg-real-1');
    assert.equal(tasks[0].targetSessionId, 's1');
    assert.equal(tasks[0].targetTitleChars, Array.from('邮件会话').length, 'title is recorded as a length only');
    assert.equal(tasks[0].status, 'running');
    assert.equal(typeof tasks[0].at, 'number');
    assert.equal(JSON.stringify(mossDiag(state)).includes('邮件会话'), false, 'target title text is never stored');
    assert.equal('targetTitle' in tasks[0], false);
    assert.equal(mossDiag(state).delegationEvents.length, 3, 'the real created frame is recorded too');
    assert.equal(mossDiag(state).delegationEvents[2].delegationId, 'dlg-real-1');
    assert.equal(mossDiag(state).delegationEvents[2].ownerTurnId, 'turn-7');
    assert.equal(mossDiag(state).delegationEvents[2].objectiveChars, Array.from('查邮件').length);

    // The real TaskRecord creation produced exactly one spoken system receipt through the Outbox,
    // and the completed task still sends exactly one final commentary.
    await waitUntil(() => conn.sentAppends.some((f) => f.delegationId === 'dlg-real-1' && f.status === 'completed'), { timeoutMs: 5000, intervalMs: 10, label: 'final appendix' });
    const appends = conn.sentAppends.filter((f) => f.delegationId === 'dlg-real-1');
    const receipts = appends.filter((f) => f.status === 'in_progress');
    const finals = appends.filter((f) => f.status === 'completed' || f.status === 'failed');
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].kind, 'commentary');
    assert.match(receipts[0].content, /任务已创建/);
    assert.match(receipts[0].content, /目标会话《邮件会话》/);
    assert.match(receipts[0].content, /当前状态：运行中/);
    assert.equal(finals.length, 1);
    assert.equal(finals[0].content, '有三封未读邮件。');
    assert.ok(appends.indexOf(receipts[0]) < appends.indexOf(finals[0]));

    // --- persistence while the call is still active (delegation segment included)
    await waitUntil(async () => {
      const diag = await store.readCallDiagnostics(callId);
      return diag && Array.isArray(diag.host?.moss?.delegationEvents) && diag.host.moss.delegationEvents.length >= 3
        && Array.isArray(diag.host?.moss?.inboundErrors) && diag.host.moss.inboundErrors.length === 2
        && Array.isArray(diag.host?.moss?.delegationTasks) && diag.host.moss.delegationTasks.length === 1;
    }, { timeoutMs: 5000, intervalMs: 25, label: 'delegation diagnostics persisted mid-call' });
    const persisted = await store.readCallDiagnostics(callId);
    assert.equal(JSON.stringify(persisted).includes(SECRET_ARG), false);
    assert.equal(JSON.stringify(persisted).includes(API_KEY), false);
    assert.equal(JSON.stringify(persisted).includes('查邮件并转述'), false);
    assert.equal(JSON.stringify(persisted).includes('invalid request containing'), false);

    // --- bounded rings: delegationEvents 64, inboundErrors 32
    for (let i = 0; i < 70; i += 1) emit('session.delegation.created', { delegation_id: `dlg-ring-${i}` });
    for (let i = 0; i < 40; i += 1) emit('error', { error: { code: 'rate_limited', message: 'x' } });
    state = await manager.getState();
    const ringEvents = mossDiag(state).delegationEvents;
    assert.equal(ringEvents.length, 64);
    assert.equal(ringEvents[ringEvents.length - 1].delegationId, 'dlg-ring-69');
    const ringErrors = mossDiag(state).inboundErrors;
    assert.equal(ringErrors.length, 32);
    assert.equal(ringErrors[31].code, 'rate_limited');

    // --- per-call reset: a new call generation starts with empty rings.
    assert.equal((await manager.stopCall()).stopped, true);
    const next = await manager.startCall();
    assert.ok(next.callId && next.callId !== callId);
    state = await manager.getState();
    const fresh = mossDiag(state);
    assert.deepEqual(fresh.foregroundToolCalls, []);
    assert.deepEqual(fresh.delegationEvents, []);
    assert.deepEqual(fresh.delegationTasks, []);
    assert.deepEqual(fresh.inboundErrors, []);
    assert.deepEqual(fresh.framesByAction, {});
    // The previous call's persisted diagnostics still exist on disk.
    const oldDiag = await store.readCallDiagnostics(callId);
    assert.ok(oldDiag);
    assert.equal(oldDiag.host.moss.delegationEvents.length, 64);
    await delay(30);
  });
});
