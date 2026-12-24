// Fix "desktop subtitle order scrambled across calls":
//  - RPC ControlPlane ring clears on call boundaries + callId change (revision 0 safe)
//  - turn keys are unique across calls (instance-monotonic transcript generation)
//  - assistant caption `at` is its finalization time (arrival order == display clock)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createMockDsh } from './helpers/mock-dsh.mjs';

const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { ControlPlane } = await import('../src/rpc.ts');

const API_KEY = 'sk-test-subtitle-crosscall-123456';
const OWNER = { principal: { kind: 'owner' } };

/* -------------------------------------------------------------------------- */
/* ControlPlane ring buffer with a lightweight fake manager                    */
/* -------------------------------------------------------------------------- */

function createFakeManager() {
  const transcriptListeners = new Set();
  const stateListeners = new Set();
  const manager = {
    transcriptListeners,
    stateListeners,
    async ensureReady() {},
    async getState() { return { state: 'idle', version: '0.0.1' }; },
    async listTokens() { return { tokens: [] }; },
    async createToken(label) { return { token: 't', record: { label } }; },
    onTranscript(cb) {
      transcriptListeners.add(cb);
      return () => transcriptListeners.delete(cb);
    },
    onStateChange(cb) {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    emitTranscript(line) {
      for (const listener of [...transcriptListeners]) listener(line);
    },
    emitState(state) {
      for (const listener of [...stateListeners]) listener(state);
    },
  };
  return manager;
}

test('RPC recentTranscript clears on connecting/idle/offline/error before the first new caption; call2 turn 1:6 never rewrites call1; revision 0 draft is not swallowed', async () => {
  const manager = createFakeManager();
  const control = new ControlPlane(manager);
  assert.equal(manager.transcriptListeners.size, 1, 'ControlPlane subscribes to manager.onTranscript');
  assert.equal(manager.stateListeners.size, 1, 'ControlPlane subscribes to manager.onStateChange');
  const snapshot = async () => {
    const result = await control.handle('state', {}, undefined, OWNER);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.value.recentTranscript;
  };

  // call 1: draft (revision 0) → confirmed done (revision 1) → assistant reply.
  manager.emitTranscript({ role: 'user', text: '第一通草稿', at: 100, callId: 'call-1', turn: '1:6', revision: 0, final: false });
  manager.emitTranscript({ role: 'user', text: '第一通定稿。', at: 100, callId: 'call-1', turn: '1:6', revision: 1, final: true });
  manager.emitTranscript({ role: 'assistant', text: '第一通回复', at: 200, callId: 'call-1', runId: 'run-shared', final: true });
  assert.deepEqual(await snapshot(), [
    { role: 'user', text: '第一通定稿。', at: 100, turn: '1:6', revision: 1 },
    { role: 'assistant', text: '第一通回复', at: 200 },
  ]);
  assert.equal(Object.hasOwn((await snapshot())[0], 'callId'), false, 'internal callId never reaches the snapshot');

  // Hanging up clears the ring immediately (no need to wait for the next caption).
  manager.emitState('idle');
  assert.deepEqual(await snapshot(), [], 'idle clears the ring right away');

  // Every call-boundary state clears the ring, even before the first new caption.
  for (const state of ['connecting', 'idle', 'offline', 'error']) {
    manager.emitTranscript({ role: 'user', text: `before-${state}`, at: 300, callId: 'call-x', turn: '1:7', revision: 1 });
    assert.equal((await snapshot()).length, 1, `precondition: one caption before ${state}`);
    manager.emitState(state);
    assert.deepEqual(await snapshot(), [], `${state} clears recentTranscript immediately`);
  }

  // New call starts connecting while the old call's assistant row still sits in memory.
  manager.emitTranscript({ role: 'assistant', text: '第一通残留回复', at: 250, callId: 'call-1', runId: 'run-shared', final: true });
  manager.emitState('connecting');
  assert.deepEqual(await snapshot(), [], 'connecting (new call) clears before any new transcript');

  // call 2 reuses the same raw turn string "1:6" and starts with a draft (revision 0).
  manager.emitTranscript({ role: 'user', text: '第二通草稿', at: 100, callId: 'call-2', turn: '1:6', revision: 0, final: false });
  assert.deepEqual(await snapshot(), [
    { role: 'user', text: '第二通草稿', at: 100, turn: '1:6', revision: 0 },
  ], 'new call draft revision 0 is accepted and call1 rows are gone');
  manager.emitTranscript({ role: 'user', text: '第二通定稿。', at: 100, callId: 'call-2', turn: '1:6', revision: 1, final: true });
  manager.emitTranscript({ role: 'assistant', text: '第二通回复', at: 400, callId: 'call-2', runId: 'run-shared', final: true });
  assert.deepEqual(await snapshot(), [
    { role: 'user', text: '第二通定稿。', at: 100, turn: '1:6', revision: 1 },
    { role: 'assistant', text: '第二通回复', at: 400 },
  ]);
  // Same-call done → revised still folds in place and keeps the row position.
  manager.emitTranscript({ role: 'user', text: '第二通修订。', at: 150, callId: 'call-2', turn: '1:6', revision: 2, final: true });
  assert.deepEqual(await snapshot(), [
    { role: 'user', text: '第二通修订。', at: 150, turn: '1:6', revision: 2 },
    { role: 'assistant', text: '第二通回复', at: 400 },
  ], 'same-call revision replaces in place (before the assistant row)');

  // Missed state notification: a line with a different internal callId clears
  // the whole ring first; its revision-0 draft is not blocked by call2's rev2.
  manager.emitTranscript({ role: 'user', text: '第三通草稿', at: 100, callId: 'call-3', turn: '1:6', revision: 0, final: false });
  assert.deepEqual(await snapshot(), [
    { role: 'user', text: '第三通草稿', at: 100, turn: '1:6', revision: 0 },
  ], 'callId change clears the old call and accepts the new call revision 0');
  manager.emitTranscript({ role: 'assistant', text: '第三通回复', at: 500, callId: 'call-3', runId: 'run-shared', final: true });
  const third = await snapshot();
  assert.deepEqual(third, [
    { role: 'user', text: '第三通草稿', at: 100, turn: '1:6', revision: 0 },
    { role: 'assistant', text: '第三通回复', at: 500 },
  ]);
  assert.equal(Object.hasOwn(third[0], 'callId'), false);
  assert.equal(Object.hasOwn(third[1], 'callId'), false);

  // dispose releases BOTH subscriptions.
  control.dispose();
  assert.equal(manager.transcriptListeners.size, 0);
  assert.equal(manager.stateListeners.size, 0);
});

/* -------------------------------------------------------------------------- */
/* Real manager + fake MOSS connection                                        */
/* -------------------------------------------------------------------------- */

function createFakeCtx(logger) {
  const credentials = new Map([['MOSS_LIVE_API_KEY', API_KEY]]);
  const ctx = {
    sessionController: {},
    workspaceRegistry: {},
    sessionQuery: {},
    tools: {},
    agents: {},
    llm: { listProviders: () => [], listModels: async () => [] },
    agentDefaultModel: { currentSelection: () => undefined },
    credentials: {
      async resolve(ref) {
        return credentials.has(String(ref)) ? { value: credentials.get(String(ref)), source: 'file' } : undefined;
      },
      async describe(ref) {
        return credentials.has(String(ref)) ? { configured: true } : { configured: false };
      },
      async set(ref, value) { credentials.set(String(ref), value); },
      async unset(ref) { credentials.delete(String(ref)); },
    },
    connection: { rpc: { handle: () => () => {} } },
    logger,
    on: () => () => {},
    get: () => undefined,
    effect(fn) { fn(); return () => {}; },
    fiber: {},
  };
  return { ctx, credentials };
}

class FakeConnection extends EventEmitter {
  constructor() {
    super();
    this.state = 'idle';
    this.sessionId = null;
    this.requestedSessions = [];
    this.audioCalls = 0;
    this.closeCalls = 0;
  }
  async connect(sessionId) {
    this.requestedSessions.push(sessionId);
    this.sessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'moss-fake-subtitle-1';
    this.state = 'attached';
    return { sessionId: this.sessionId, requested: null, reconnected: false, sameSession: false };
  }
  async configure() { return { ok: true }; }
  async close() {
    this.closeCalls += 1;
    this.state = 'closed';
    return { graceful: true, sessionClosed: true, forced: false };
  }
  async sendAppend() {}
  sendDelegationCancel() { return true; }
  async submitToolResult(callId, output) { return { ok: true, callId, output }; }
  sendAudioFrame() { this.audioCalls += 1; return true; }
  async verifyVoice() { return { ok: true }; }
  sendPlaybackCompleted() { return true; }
  sendPlaybackRunCompleted() { return true; }
  sendPlaybackStopped() { return true; }
  getDiagnostics() { return { attempted: this.audioCalls, sentOk: this.audioCalls, state: this.state }; }
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-subtitle-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const fake = createFakeCtx(logger);
  const store = new JsonStore({ dataDir: dir });
  const conn = new FakeConnection();
  let clock = options.clock ?? 1000;
  const manager = new GlobalVoiceManager({
    ctx: fake.ctx,
    store,
    connectionFactory: () => conn,
    mossUrl: 'ws://fake.invalid/realtime',
    logger,
    now: () => clock,
    createToolRegistry: () => dsh.tools,
    playbackCompletedGraceMs: 60_000,
  });
  t.after(async () => { try { await manager.dispose(); } catch { /* ignore */ } });
  const events = [];
  const off = manager.onTranscript((line) => events.push(line));
  t.after(() => off());
  const emit = (action, data) => conn.emit('frame', { action, data, raw: { action, data } });
  await manager.ensureReady();
  const snap = await manager.startCall();
  const rpc = (endpoint, payload) => manager.handleRpc(endpoint, payload, new AbortController().signal, OWNER);
  const recentTranscript = async () => {
    const res = await rpc('state', {});
    assert.equal(res.ok, true, JSON.stringify(res));
    return res.value.recentTranscript;
  };
  return { dir, store, conn, manager, emit, events, snap, setClock: (v) => { clock = v; }, rpc, recentTranscript };
}

async function waitUntil(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`waitUntil timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('two calls reusing lastMossSessionId get different turn keys (1:6 vs 2:6); per-call RPC/JSONL never mix; same-call revision still folds', async (t) => {
  const { store, conn, manager, emit, events, snap, setClock, recentTranscript } = await setup(t);
  const lastEvent = () => events[events.length - 1];

  // call 1: turn 6 draft → done, plus an assistant reply under runId "run-shared".
  setClock(1000);
  emit('input.transcript.updated', { turn: '6', text: '第一通第六句' });
  assert.equal(lastEvent().turn, '1:6');
  assert.equal(lastEvent().callId, snap.callId, 'internal TranscriptEvent carries the callId');
  emit('input.transcript.done', { turn: '6', text: '第一通第六句。' });
  assert.equal(lastEvent().turn, '1:6');
  assert.equal(lastEvent().revision, 1);
  emit('output.transcript.updated', { run_id: 'run-shared', text: '第一通回复' });
  setClock(1100);
  emit('output.transcript.done', { run_id: 'run-shared', text: '第一通回复' });
  assert.equal(lastEvent().role, 'assistant');
  assert.equal(lastEvent().text, '第一通回复');
  const state1 = await manager.getState();
  assert.deepEqual(
    state1.diagnostics.moss.userTranscripts.map((entry) => [entry.turnKey, entry.sessionGen, entry.rawTurn]),
    [['1:6', 1, '6']],
  );
  assert.deepEqual((await recentTranscript()).map((entry) => [entry.role, entry.text, entry.turn ?? null, entry.revision ?? null]), [
    ['user', '第一通第六句。', '1:6', 1],
    ['assistant', '第一通回复', null, null],
  ]);

  // Hang up: the RPC ring is cleared immediately.
  const stopped = await manager.stopCall();
  assert.equal(stopped.stopped, true);
  assert.deepEqual(await recentTranscript(), [], 'hang-up clears recentTranscript before the next call');

  // call 2: manager reuses lastMossSessionId (same MOSS session id), same raw turn "6".
  const snap2 = await manager.startCall();
  assert.notEqual(snap2.callId, snap.callId);
  assert.equal(snap2.sessionId, snap.sessionId, 'precondition: the MOSS session id is reused across calls');
  assert.equal(conn.requestedSessions.at(-1), snap.sessionId, 'precondition: connect() asked for the reused session id');
  assert.deepEqual(await recentTranscript(), [], 'new call starts with an empty recentTranscript (connecting cleared it)');

  setClock(2000);
  emit('input.transcript.updated', { turn: '6', text: '第二通第六句' });
  assert.equal(lastEvent().turn, '2:6', 'second call turn key uses the next instance-level generation');
  assert.equal(lastEvent().callId, snap2.callId);
  assert.equal(lastEvent().callId === snap.callId, false);
  assert.equal(lastEvent().revision, 0, 'new call draft revision 0 is not swallowed by the old call');
  emit('input.transcript.done', { turn: '6', text: '第二通第六句。' });
  assert.equal(lastEvent().turn, '2:6');
  assert.equal(lastEvent().revision, 1);
  // Same raw runId as call 1 ("run-shared"): the cleared ring must still append it as a new row.
  emit('output.transcript.updated', { run_id: 'run-shared', text: '第二通回复' });
  setClock(2100);
  emit('output.transcript.done', { run_id: 'run-shared', text: '第二通回复' });
  assert.equal(lastEvent().role, 'assistant');
  assert.deepEqual((await recentTranscript()).map((entry) => [entry.role, entry.text, entry.turn ?? null, entry.revision ?? null]), [
    ['user', '第二通第六句。', '2:6', 1],
    ['assistant', '第二通回复', null, null],
  ], 'recentTranscript holds only call 2; the assistant row did not merge into call 1');

  // Same-call done → revised: same turn key "2:6", folded in place, revision 2 wins.
  setClock(2200);
  emit('input.transcript.revised', { turn: '6', text: '第二通第六句（修订）。', previous: '第二通第六句。' });
  assert.equal(lastEvent().turn, '2:6');
  assert.equal(lastEvent().revision, 2);
  const state2 = await manager.getState();
  assert.deepEqual(
    state2.diagnostics.moss.userTranscripts.map((entry) => [entry.turnKey, entry.sessionGen, entry.rawTurn]),
    [['2:6', 2, '6']],
  );
  assert.deepEqual((await recentTranscript()).map((entry) => [entry.role, entry.text, entry.turn ?? null, entry.revision ?? null]), [
    ['user', '第二通第六句（修订）。', '2:6', 2],
    ['assistant', '第二通回复', null, null],
  ], 'revised stays in its original row position before the assistant reply and old call rows are gone');

  // Per-call JSONL files stay isolated and still fold by turn key.
  await waitUntil(async () => (await store.readTranscript(snap2.callId)).length === 2, 2000, 'call2 transcript persistence');
  const first = await store.readTranscript(snap.callId);
  assert.deepEqual(first.map((line) => [line.role, line.text, line.turn ?? null, line.revision ?? null]), [
    ['user', '第一通第六句。', '1:6', 1],
    ['assistant', '第一通回复', null, null],
  ]);
  const second = await store.readTranscript(snap2.callId);
  assert.deepEqual(second.map((line) => [line.role, line.text, line.turn ?? null, line.revision ?? null]), [
    ['user', '第二通第六句（修订）。', '2:6', 2],
    ['assistant', '第二通回复', null, null],
  ]);
});

test('L2: a raw MOSS turn longer than 56 chars still yields a <=64-char fold key that folds draft/done/revised in RPC, JSONL and diagnostics', async (t) => {
  const { store, manager, emit, events, snap, setClock, recentTranscript } = await setup(t);
  const longRaw = `turn-${'x'.repeat(80)}`;
  const expectedRaw = longRaw.slice(0, 56);
  setClock(1000);
  emit('input.transcript.updated', { turn: longRaw, text: '长 turn 草稿' });
  const draft = events.at(-1);
  assert.equal(draft.role, 'user');
  assert.ok(draft.turn.length <= 64, `turn key must fit the downstream 64-char limit (got ${draft.turn.length})`);
  assert.equal(draft.turn, `1:${expectedRaw}`, 'raw turn is deterministically truncated to 56 chars inside the generation prefix');

  emit('input.transcript.done', { turn: longRaw, text: '长 turn 定稿。' });
  emit('input.transcript.revised', { turn: longRaw, text: '长 turn 修订。', previous: '长 turn 定稿。' });
  const last = events.at(-1);
  assert.equal(last.turn, draft.turn, 'draft/done/revised share the same bounded fold key');
  assert.equal(last.revision, 2);

  // RPC ring: would stack three "no turn" rows if the key had been dropped for
  // being >64 chars; must instead be ONE folded row.
  assert.deepEqual((await recentTranscript()).map((entry) => [entry.role, entry.text, entry.turn ?? null, entry.revision ?? null]), [
    ['user', '长 turn 修订。', draft.turn, 2],
  ]);

  // JSONL audit trail keeps done + revised lines but readTranscript folds them by turn.
  await waitUntil(async () => (await store.readTranscript(snap.callId)).length === 1, 2000, 'long-turn transcript persistence');
  const persisted = await store.readTranscript(snap.callId);
  assert.equal(persisted.length, 1, 'done + revised persisted as one folded row');
  assert.deepEqual([persisted[0].role, persisted[0].text, persisted[0].turn, persisted[0].revision], ['user', '长 turn 修订。', draft.turn, 2]);

  // Diagnostics bound rawTurn too, and report the same key.
  const entries = (await manager.getState()).diagnostics.moss.userTranscripts;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].turnKey, draft.turn);
  assert.equal(entries[0].rawTurn, expectedRaw);
  assert.equal(entries[0].rawTurn.length, 56);
});

test('L2: even a pathologically large session generation keeps the fold key <=64 chars via the fixed-width hash fallback', async (t) => {
  const { manager, emit, events, setClock, recentTranscript } = await setup(t);
  await manager.stopCall();
  // Next startCall increments the instance-level generation to 10,000,000
  // (8 digits): "10000000:" + a 56-char raw turn would be 65 chars.
  manager.transcriptSessionGen = 9_999_999;
  await manager.startCall();
  const raw = 'y'.repeat(56);
  setClock(3000);
  emit('input.transcript.updated', { turn: raw, text: '超大代数草稿' });
  const draft = events.at(-1);
  assert.equal(draft.turn.length <= 64, true, `fallback key fits the limit (got ${draft.turn.length})`);
  assert.match(draft.turn, /^g[0-9a-f]{40}$/, 'overflowing direct key falls back to a fixed-width hash');
  emit('input.transcript.done', { turn: raw, text: '超大代数定稿。' });
  emit('input.transcript.revised', { turn: raw, text: '超大代数修订。', previous: '超大代数定稿。' });
  assert.equal(events.at(-1).turn, draft.turn, 'same raw turn maps to the same fallback key');
  assert.equal(events.at(-1).revision, 2);
  assert.deepEqual((await recentTranscript()).map((entry) => [entry.role, entry.text, entry.turn ?? null, entry.revision ?? null]), [
    ['user', '超大代数修订。', draft.turn, 2],
  ], 'fallback key still folds draft/done/revised into one RPC row');
});

test('L3: a startCall that fails in store.startCall after tearing down the previous call notifies idle before the wrapper error state', async (t) => {
  const { store, manager, emit, recentTranscript } = await setup(t);
  // Call 1 has a confirmed user caption sitting in the RPC ring.
  emit('input.transcript.done', { turn: '1', text: '第一通定稿。' });
  assert.equal((await recentTranscript()).length, 1, 'precondition: old caption in the ring');

  const states = [];
  const off = manager.onStateChange((state) => states.push(state));
  t.after(() => off());
  // Make the existing call non-live (as after the transport reported offline)
  // so startCall proceeds to doStartCall, tears the old call down and reaches
  // store.startCall. Do not notify here: the ring/call still exist.
  manager.callState = 'offline';
  const originalStartCall = store.startCall.bind(store);
  store.startCall = async () => { throw new Error('disk full'); };
  try {
    await assert.rejects(() => manager.startCall(), /创建通话记录失败/);
  } finally {
    store.startCall = originalStartCall;
  }
  const idleAt = states.indexOf('idle');
  assert.ok(idleAt >= 0, `failed start notifies idle after the previous call was torn down (states=${JSON.stringify(states)})`);
  assert.ok(states.indexOf('error') > idleAt, 'the startCall wrapper then surfaces the error state');
  assert.deepEqual(await recentTranscript(), [], 'idle notification clears the RPC ring immediately; no old-call captions linger');
  const snap = await manager.getState();
  assert.equal(snap.state, 'error');
});

test('L4: manager.dispose() explicitly releases the control plane through ControlPlane.dispose()', async (t) => {
  const { manager, emit, recentTranscript } = await setup(t);
  emit('input.transcript.done', { turn: '1', text: '卸载前字幕。' });
  assert.equal((await recentTranscript()).length, 1);
  const plane = manager.controlPlane;
  let disposeCalls = 0;
  const originalDispose = plane.dispose.bind(plane);
  plane.dispose = () => {
    disposeCalls += 1;
    originalDispose();
  };
  await manager.dispose();
  assert.equal(disposeCalls, 1, 'manager.dispose() calls controlPlane.dispose() exactly once');
});

test('assistant caption `at` is the finalization time (draft T1, next user line T2, done T3 → at T3) and the display clock never goes backwards', async (t) => {
  const { store, manager, emit, events, snap, setClock, recentTranscript } = await setup(t);
  const lastEvent = () => events[events.length - 1];

  // T1: assistant draft starts (not emitted, not persisted).
  setClock(1000);
  emit('output.transcript.updated', { run_id: 'run-at', text: '助手回复草稿' });
  assert.equal(events.length, 0, 'assistant drafts stay internal');
  // T2: the user says the next sentence while the reply is still being finalized.
  setClock(2000);
  emit('input.transcript.done', { turn: '1', text: '用户下一句。' });
  assert.equal(lastEvent().role, 'user');
  assert.equal(lastEvent().at, 2000);
  // T3: the assistant reply is finalized.
  setClock(3000);
  emit('output.transcript.done', { run_id: 'run-at', text: '助手最终回复。' });
  const assistant = lastEvent();
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.text, '助手最终回复。');
  assert.equal(assistant.runId, 'run-at');
  assert.equal(assistant.at, 3000, 'final assistant caption uses the completion time, not the first draft time');
  assert.notEqual(assistant.at, 1000);

  const recent = await recentTranscript();
  assert.deepEqual(recent.map((entry) => [entry.role, entry.text, entry.at]), [
    ['user', '用户下一句。', 2000],
    ['assistant', '助手最终回复。', 3000],
  ], 'ring order matches arrival order and at is monotonic');
  assert.deepEqual(recent.map((entry) => entry.at), [...recent.map((entry) => entry.at)].sort((a, b) => a - b));
  await waitUntil(async () => (await store.readTranscript(snap.callId)).length === 2, 2000, 'assistant caption persistence');
  const persisted = await store.readTranscript(snap.callId);
  assert.equal(persisted[0].at, 2000);
  assert.equal(persisted[1].role, 'assistant');
  assert.equal(persisted[1].at, 3000, 'persisted assistant line carries the same finalization time as the emitted caption');

  // Fallback path (interrupted without output.transcript.done) uses its own finalization time too.
  setClock(4000);
  emit('output.transcript.updated', { run_id: 'run-interrupted', text: '被打断的草稿' });
  setClock(4500);
  emit('response.interrupted', { run_id: 'run-interrupted', text: '被打断的最终回复。', reason: 'user_interrupted' });
  const interrupted = lastEvent();
  assert.equal(interrupted.role, 'assistant');
  assert.equal(interrupted.runId, 'run-interrupted');
  assert.equal(interrupted.at, 4500, 'interrupted fallback caption uses finalization time');

  // Teardown fallback for a still-open draft also uses its own finalization time.
  setClock(5000);
  emit('output.transcript.updated', { run_id: 'run-teardown', text: '挂断前的草稿' });
  setClock(6000);
  await manager.stopCall();
  const teardown = events.at(-1);
  assert.equal(teardown.role, 'assistant');
  assert.equal(teardown.text, '挂断前的草稿');
  assert.equal(teardown.runId, 'run-teardown');
  assert.equal(teardown.at, 6000, 'teardown fallback caption uses finalization time');
  // Emitted captions are monotonic in time (drafts are never emitted).
  const emitted = events.map((line) => line.at);
  assert.deepEqual(emitted, [...emitted].sort((a, b) => a - b), 'emitted caption clock is non-decreasing');
  assert.deepEqual(await recentTranscript(), [], 'hang-up clears all captions including the teardown fallback');
});
