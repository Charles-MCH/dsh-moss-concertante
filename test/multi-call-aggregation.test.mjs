// M1: evidence closure for "does one MOSS response ever carry several
// foreground function calls?".
//
// Current observation (see docs/client-protocol.md): MOSS sends exactly ONE
// function call per response. The connection layer does not rely on that
// observation: function_call_output submissions are aggregated per responseId
// and continued with ONE `response.create {response:{call_ids:[...all...]}}`
// only after every known sibling output was echoed by the server. For the
// single-call case this is the same behaviour as before (one output, one
// continuation), so the aggregation is always on.
//
// Covered here:
//  - connection: same responseId + two calls + response.done -> both outputs
//    are submitted before exactly one response.create carrying both call_ids;
//  - connection: same responseId + two calls WITHOUT response.done -> the
//    join grace coalesces them into one response.create; a single call still
//    continues once;
//  - connection: round waiters are failed closed when the connection closes;
//  - host full chain: real manager + real executor + real MossConnection
//    against the mock MOSS server -> two calls in one response are answered
//    with two function_call_output items and ONE response.create; the
//    multiCallResponses diagnostic counts the response; single-call responses
//    (with and without response.done) still continue exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { startMockMoss } from './helpers/mock-moss-server.mjs';
import { createMockDsh, waitUntil } from './helpers/mock-dsh.mjs';

const { MossConnection } = await import('../src/moss/connection.ts');
const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE } = await import('../src/types.ts');

const API_KEY = 'sk-test-multi-call-key-123456';
const USER = 'user-multi-call';

const FAST_TIMING = {
  heartbeatIntervalMs: 0,
  heartbeatTimeoutMs: 500,
  connectTimeoutMs: 3000,
  attachTimeoutMs: 3000,
  configureTimeoutMs: 3000,
  voiceTimeoutMs: 1500,
  appendAckTimeoutMs: 2000,
  toolOutputTimeoutMs: 2000,
  toolRoundJoinMs: 30,
  toolRoundMaxWaitMs: 2000,
  closeTimeoutMs: 1000,
  initialBackoffMs: 50,
  maxBackoffMs: 200,
  maxRateLimitBackoffMs: 200,
  attachRejectGraceMs: 50,
};

const FAST_EXECUTOR = {
  pickupGraceMs: 15,
  pollIntervalMs: 5,
  catchUpTimeoutMs: 400,
  cancelGraceMs: 100,
  cancelGatePollMs: 5,
  waitTimeoutMs: 500,
};

async function eventually(fn, { timeout = 3000, interval = 10 } = {}) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeout) throw new Error(`timed out after ${timeout}ms`);
    await delay(interval);
  }
}

async function withConnection(fn, mockOptions = {}, connOptions = {}) {
  const mock = await startMockMoss({ port: 0, sessionId: 'sess-multi-0001', ...mockOptions });
  const conn = new MossConnection({
    url: mock.url,
    apiKey: API_KEY,
    userId: USER,
    model: 'moss-live-1.0',
    heartbeatIntervalMs: 0,
    initialBackoffMs: 40,
    maxBackoffMs: 160,
    maxRateLimitBackoffMs: 200,
    attachTimeoutMs: 1500,
    closeTimeoutMs: 2000,
    ...connOptions,
  });
  try {
    await conn.connect();
    await fn({ mock, conn });
  } finally {
    try {
      await conn.dispose();
    } catch {
      /* ignore */
    }
    try {
      await mock.close();
    } catch {
      /* ignore */
    }
  }
}

const argumentsDone = (callId, responseId, outputIndex = 0, name = 'echo', args = '{}') => ({
  call_id: callId,
  name,
  arguments: args,
  output_index: outputIndex,
  response_id: responseId,
  item_id: `item_${callId}`,
});

const responseDone = (responseId, calls) => ({
  status: 'completed',
  response: {
    id: responseId,
    output: calls.map((call, index) => ({
      type: 'function_call',
      name: call.name ?? 'echo',
      call_id: call.callId,
      status: 'completed',
      arguments: call.arguments ?? '{}',
      index,
    })),
  },
});

/* -------------------------------------------------------------------------- */
/* Connection-level aggregation                                               */
/* -------------------------------------------------------------------------- */

test('M1 connection: two function calls of the SAME response (response.done closes the set) -> both function_call_output items are echoed first, then exactly ONE response.create with both call_ids', async () => {
  await withConnection(async ({ mock, conn }) => {
    const responseId = 'run-multi-conn-1';
    const flushed = [];
    conn.on('tool-continuation-flushed', (info) => flushed.push(info));
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_m_a', responseId, 0));
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_m_b', responseId, 1));
    mock.injectFrame('response.done', responseDone(responseId, [
      { callId: 'call_m_a', arguments: '{"text":"a"}' },
      { callId: 'call_m_b', arguments: '{"text":"b"}' },
    ]));

    // Both submissions are in flight at the same time: this is what the Host
    // produces because it no longer awaits a sibling's continuation inside its
    // serialised tool chain.
    const pA = conn.submitToolResult('call_m_a', '{"ok":true,"which":"a"}');
    const pB = conn.submitToolResult('call_m_b', '{"ok":true,"which":"b"}');

    await eventually(() => mock.received('conversation.item.create').length === 2);
    const items = mock.received('conversation.item.create').map((entry) => entry.frame.item);
    assert.deepEqual(items.map((item) => item.type), ['function_call_output', 'function_call_output']);
    assert.deepEqual(items.map((item) => item.call_id).sort(), ['call_m_a', 'call_m_b']);
    assert.equal(items[0].output.includes('"which":"a"') || items[0].output.includes('"which":"b"'), true);

    const [outA, outB] = await Promise.all([pA, pB]);
    assert.deepEqual(outA, { ok: true, callId: 'call_m_a' });
    assert.deepEqual(outB, { ok: true, callId: 'call_m_b' });

    await eventually(() => mock.received('response.create').length === 1);
    await delay(60);
    const creates = mock.received('response.create');
    assert.equal(creates.length, 1, 'ONE aggregated response.create for the whole response');
    assert.deepEqual(creates[0].frame, {
      action: 'response.create',
      response: { call_ids: ['call_m_a', 'call_m_b'] },
    });
    // The single continuation was sent after BOTH function_call_output echoes.
    const echoSeqs = mock
      .sent('conversation.item.created')
      .filter((entry) => entry.frame.data?.item?.type === 'function_call_output')
      .map((entry) => entry.seq);
    assert.equal(echoSeqs.length, 2);
    assert.ok(creates[0].seq > Math.max(...echoSeqs), 'response.create must follow both output echoes');
    // No partial continuation was sent between the two echoes.
    assert.equal(mock.received('response.create').some((entry) => entry.frame.response.call_ids.length === 1), false);
    // The diagnostic event reports the REAL payload of the successful send.
    assert.deepEqual(flushed, [{ callIds: ['call_m_a', 'call_m_b'], callCount: 2 }]);
  });
});

test('M1 connection: WITHOUT response.done two calls of the same responseId are coalesced during the join grace into ONE response.create; a single call still continues exactly once', async () => {
  await withConnection(
    async ({ mock, conn }) => {
      /* ---- single call, no response.done: legacy behaviour, one continuation ---- */
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_solo', 'run-solo-1', 0));
      const solo = await conn.submitToolResult('call_solo', '{"ok":true}');
      assert.deepEqual(solo, { ok: true, callId: 'call_solo' });
      await eventually(() => mock.received('response.create').length === 1);
      assert.deepEqual(mock.received('response.create')[0].frame, {
        action: 'response.create',
        response: { call_ids: ['call_solo'] },
      });

      /* ---- two calls, same responseId, no response.done ---- */
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_n_a', 'run-multi-nodone', 0));
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_n_b', 'run-multi-nodone', 1));
      const pA = conn.submitToolResult('call_n_a', '{"ok":true,"which":"a"}');
      const pB = conn.submitToolResult('call_n_b', '{"ok":true,"which":"b"}');
      const [rA, rB] = await Promise.all([pA, pB]);
      assert.deepEqual(rA, { ok: true, callId: 'call_n_a' });
      assert.deepEqual(rB, { ok: true, callId: 'call_n_b' });
      await eventually(() => mock.received('response.create').length === 2);
      await delay(80);
      const creates = mock.received('response.create');
      assert.equal(creates.length, 2, 'only the single-call continuation + the ONE aggregated continuation');
      assert.deepEqual(creates[1].frame, {
        action: 'response.create',
        response: { call_ids: ['call_n_a', 'call_n_b'] },
      });
      const items = mock.received('conversation.item.create').filter((entry) => entry.frame.item.call_id.startsWith('call_n_'));
      assert.equal(items.length, 2, 'both outputs were submitted before the continuation');

      /* ---- a later call for a reused responseId starts a fresh round ---- */
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_after', 'run-multi-nodone', 0));
      const after = await conn.submitToolResult('call_after', '{"ok":true}');
      assert.deepEqual(after, { ok: true, callId: 'call_after' });
      await eventually(() => mock.received('response.create').length === 3);
      assert.deepEqual(mock.received('response.create')[2].frame, {
        action: 'response.create',
        response: { call_ids: ['call_after'] },
      });
    },
    {},
    { toolRoundJoinMs: 40 },
  );
});

test('M1 connection: a pending aggregated continuation fails closed when the connection closes while waiting for a sibling output', async () => {
  await withConnection(
    async ({ mock, conn }) => {
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_orphan_a', 'run-orphan', 0));
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_orphan_b', 'run-orphan', 1));
      // Only A submits its output; B never does (e.g. dropped call).
      const pA = conn.submitToolResult('call_orphan_a', '{"ok":true}');
      await eventually(() => mock.received('conversation.item.create').length === 1);
      // The continuation is still pending because B's output is missing.
      await delay(80);
      assert.equal(mock.received('response.create').length, 0, 'no partial continuation while a known sibling output is missing');
      await conn.close();
      const outcome = await pA;
      assert.equal(outcome.ok, false);
      assert.equal(outcome.callId, 'call_orphan_a');
      assert.equal(outcome.reason, 'closed');
      assert.equal(mock.received('response.create').length, 0);
    },
    {},
    { toolRoundJoinMs: 20, toolRoundMaxWaitMs: 60_000 },
  );
});

/* -------------------------------------------------------------------------- */
/* Host full chain: real manager + real connection + mock MOSS               */
/* -------------------------------------------------------------------------- */

function createFakeCtx(dsh) {
  const credentials = new Map(Object.entries({ MOSS_LIVE_API_KEY: API_KEY }));
  const listeners = new Map();
  const effects = [];
  const rpcHandlers = new Map();
  const makeLogger = () => () => {};
  const ctx = {
    sessionController: dsh.sessions,
    workspaceRegistry: dsh.workspaceRegistry,
    sessionQuery: dsh.titles,
    tools: dsh.tools,
    agents: dsh.agents,
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      stream: () => {
        throw new Error('llm not configured in this test');
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock-local', model: 'mock-1' }) },
    credentials: {
      async resolve(ref) {
        const value = credentials.get(String(ref));
        return value === undefined ? undefined : { value, source: 'file' };
      },
      async set(ref, value) {
        credentials.set(String(ref), value);
      },
      async unset(ref) {
        credentials.delete(String(ref));
      },
      async describe(ref) {
        return credentials.has(String(ref))
          ? { configured: true, source: 'file', writable: true, masked: '••••' }
          : { configured: false, writable: true };
      },
    },
    connection: {
      rpc: {
        handle(channel, handler) {
          rpcHandlers.set(channel, handler);
          return () => {
            rpcHandlers.delete(channel);
          };
        },
      },
    },
    logger: { debug: makeLogger(), info: makeLogger(), warn: makeLogger(), error: makeLogger() },
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return () => {
        const current = listeners.get(event);
        if (!current) return;
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get() {
      return undefined;
    },
    effect(fn) {
      effects.push(fn());
      return () => {};
    },
    fiber: { entry: undefined },
  };
  return { ctx, listeners };
}

test('M1 full chain: two foreground calls in ONE response are both executed and answered with two function_call_output items BEFORE a single response.create carrying both call_ids; multiCallResponses counts the response; single-call responses still continue once', async () => {
  const mock = await startMockMoss({ port: 0, apiKey: API_KEY });
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-multi-call-'));
  let manager = null;
  try {
    const dsh = createMockDsh({
      workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
      sessions: [{ sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
      allowed: ['s1'],
    });
    const fake = createFakeCtx(dsh);
    const store = new JsonStore({ dataDir: dir });
    manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      mossUrl: mock.url,
      mossModel: 'moss-live-1.0',
      mossTiming: FAST_TIMING,
      createToolRegistry: () => dsh.tools,
      executorOptions: FAST_EXECUTOR,
    });
    await manager.ensureReady();
    await manager.updateSettings({
      allowedSessionIds: ['s1'],
      profile: { ...DEFAULT_PROFILE, wakePolicy: 'none' },
    });
    const started = await manager.startCall({});
    assert.equal(started.state, 'attached');
    await waitUntil(() => mock.received('session.update').length >= 1, { timeoutMs: 2000 });
    await manager.setCurrentTarget('s1');

    const itemCreates = () => mock.received('conversation.item.create');
    const responseCreates = () => mock.received('response.create');

    /* ---- two calls in the SAME response ---- */
    const responseId = 'run-multi-e2e';
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_e2e_a', responseId, 0, 'concertante_voice_tasks', '{}'));
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_e2e_b', responseId, 1, 'concertante_voice_tasks', '{}'));
    mock.injectFrame('response.done', responseDone(responseId, [
      { callId: 'call_e2e_a', name: 'concertante_voice_tasks' },
      { callId: 'call_e2e_b', name: 'concertante_voice_tasks' },
    ]));

    await waitUntil(
      () => {
        const ids = itemCreates().map((entry) => entry.frame.item?.call_id);
        return ids.includes('call_e2e_a') && ids.includes('call_e2e_b');
      },
      { timeoutMs: 4000, intervalMs: 5, label: 'both function_call_output items submitted' },
    );
    await waitUntil(
      () => responseCreates().some((entry) => entry.frame.response?.call_ids?.includes('call_e2e_a')),
      { timeoutMs: 4000, intervalMs: 5, label: 'aggregated continuation sent' },
    );
    await delay(120); // give any (buggy) partial/split continuation a chance to show up

    const multiCreate = responseCreates().filter((entry) => entry.frame.response?.call_ids?.some((id) => id.startsWith('call_e2e_')));
    assert.equal(multiCreate.length, 1, 'exactly ONE response.create for the multi-call response');
    assert.deepEqual(multiCreate[0].frame, {
      action: 'response.create',
      response: { call_ids: ['call_e2e_a', 'call_e2e_b'] },
    });
    const outputs = itemCreates().filter((entry) => entry.frame.item?.call_id.startsWith('call_e2e_'));
    assert.equal(outputs.length, 2, 'both function_call_output items were submitted');
    assert.deepEqual(outputs.map((entry) => entry.frame.item.call_id).sort(), ['call_e2e_a', 'call_e2e_b']);
    for (const entry of outputs) {
      assert.equal(entry.frame.item.type, 'function_call_output');
      assert.ok(entry.seq < multiCreate[0].seq, `${entry.frame.item.call_id} output must precede the single response.create`);
    }

    // Diagnostics: multiCallResponses counts the response, both tool calls are
    // recorded with the same opaque responseId, and no output text leaks.
    await waitUntil(async () => {
      const state = await manager.getState();
      const calls = state.diagnostics.moss.foregroundToolCalls;
      return calls.length >= 2 && calls.every((entry) => entry.submitted === true);
    }, { timeoutMs: 4000, intervalMs: 10, label: 'foreground tool diagnostics settled' });
    const state = await manager.getState();
    const moss = state.diagnostics.moss;
    assert.equal(moss.multiCallResponses, 1, 'one response with >= 2 calls was observed and counted');
    assert.equal(moss.foregroundToolCalls.length, 2);
    assert.deepEqual(moss.foregroundToolCalls.map((entry) => entry.callId).sort(), ['call_e2e_a', 'call_e2e_b']);
    for (const entry of moss.foregroundToolCalls) {
      assert.equal(entry.name, 'concertante_voice_tasks');
      assert.equal(entry.responseId, responseId);
      assert.equal(entry.ok, true);
      assert.equal(entry.submitted, true);
      assert.equal(entry.argsValid, true);
      assert.equal(entry.outputChars > 0, true);
      assert.equal('output' in entry, false);
      assert.equal('arguments' in entry, false);
    }
    assert.equal(JSON.stringify(moss).includes('本地任务表为空'), false, 'tool output text never appears in diagnostics');

    /* ---- single call WITH response.done: one output, one continuation ---- */
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_single_done', 'run-single-done', 0, 'concertante_voice_tasks', '{}'));
    mock.injectFrame('response.done', responseDone('run-single-done', [{ callId: 'call_single_done', name: 'concertante_voice_tasks' }]));
    await waitUntil(
      () => responseCreates().some((entry) => entry.frame.response?.call_ids?.includes('call_single_done')),
      { timeoutMs: 4000, intervalMs: 5, label: 'single-call (response.done) continuation' },
    );
    const singleDone = responseCreates().filter((entry) => entry.frame.response?.call_ids?.some((id) => id.startsWith('call_single_done')));
    assert.equal(singleDone.length, 1);
    assert.deepEqual(singleDone[0].frame, { action: 'response.create', response: { call_ids: ['call_single_done'] } });
    assert.equal(itemCreates().filter((entry) => entry.frame.item?.call_id === 'call_single_done').length, 1);

    /* ---- single call WITHOUT response.done: join grace then one continuation ---- */
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_single_nodone', 'run-single-nodone', 0, 'concertante_voice_tasks', '{}'));
    await waitUntil(
      () => responseCreates().some((entry) => entry.frame.response?.call_ids?.includes('call_single_nodone')),
      { timeoutMs: 4000, intervalMs: 5, label: 'single-call (no response.done) continuation' },
    );
    await delay(80);
    const singleNoDone = responseCreates().filter((entry) => entry.frame.response?.call_ids?.some((id) => id.startsWith('call_single_nodone')));
    assert.equal(singleNoDone.length, 1, 'a single call still continues exactly once');
    assert.deepEqual(singleNoDone[0].frame, { action: 'response.create', response: { call_ids: ['call_single_nodone'] } });

    /* ---- MOSS reuses one run/response id across continuation turns ---- */
    // Observed in call b0671278: two calls ~4 s apart, each its own tool
    // round, shared one responseId. Same responseId must NOT count as
    // multi-call; only calls aggregated into ONE round do.
    const reusedRun = 'run-reused-across-turns';
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_reuse_t1', reusedRun, 0, 'concertante_voice_tasks', '{}'));
    mock.injectFrame('response.done', responseDone(reusedRun, [{ callId: 'call_reuse_t1', name: 'concertante_voice_tasks' }]));
    await waitUntil(
      () => responseCreates().some((entry) => entry.frame.response?.call_ids?.includes('call_reuse_t1')),
      { timeoutMs: 4000, intervalMs: 5, label: 'turn-1 single-call continuation' },
    );
    // The continuation starts a NEW model response with the SAME run id.
    mock.injectFrame('response.created', { kind: 'speech', run_id: reusedRun, turn_id: 'reuse-turn-1' });
    await delay(20);
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_reuse_t2', reusedRun, 0, 'concertante_voice_tasks', '{}'));
    mock.injectFrame('response.done', responseDone(reusedRun, [{ callId: 'call_reuse_t2', name: 'concertante_voice_tasks' }]));
    await waitUntil(
      () => responseCreates().some((entry) => entry.frame.response?.call_ids?.includes('call_reuse_t2')),
      { timeoutMs: 4000, intervalMs: 5, label: 'turn-2 single-call continuation' },
    );
    mock.injectFrame('response.created', { kind: 'speech', run_id: reusedRun, turn_id: 'reuse-turn-2' });
    await delay(30);
    const reusedCreates = responseCreates().filter((entry) => entry.frame.response?.call_ids?.some((id) => id.startsWith('call_reuse_')));
    assert.equal(reusedCreates.length, 2, 'each single-call turn continues exactly once');
    assert.deepEqual(
      reusedCreates.map((entry) => entry.frame.response.call_ids),
      [['call_reuse_t1'], ['call_reuse_t2']],
      'calls of different continuation turns are never merged into one response.create',
    );
    let reuseState = await manager.getState();
    assert.equal(reuseState.diagnostics.moss.multiCallResponses, 1, 'sequential single-call turns sharing one run id are NOT multi-call');

    // A later turn of the SAME run id that really carries two calls is still
    // counted once (the response.created boundary starts a fresh round).
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_reuse_t3a', reusedRun, 0, 'concertante_voice_tasks', '{}'));
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_reuse_t3b', reusedRun, 1, 'concertante_voice_tasks', '{}'));
    mock.injectFrame('response.done', responseDone(reusedRun, [
      { callId: 'call_reuse_t3a', name: 'concertante_voice_tasks' },
      { callId: 'call_reuse_t3b', name: 'concertante_voice_tasks' },
    ]));
    await waitUntil(
      () => responseCreates().some((entry) => entry.frame.response?.call_ids?.includes('call_reuse_t3a')),
      { timeoutMs: 4000, intervalMs: 5, label: 'turn-3 aggregated continuation' },
    );
    await waitUntil(async () => (await manager.getState()).diagnostics.moss.multiCallResponses === 2, { timeoutMs: 4000, intervalMs: 10, label: 'turn-3 counted as multi-call' });
    const reusedTurn3 = responseCreates().filter((entry) => entry.frame.response?.call_ids?.some((id) => id.startsWith('call_reuse_t3')));
    assert.equal(reusedTurn3.length, 1);
    assert.deepEqual(reusedTurn3[0].frame.response.call_ids, ['call_reuse_t3a', 'call_reuse_t3b']);

    const stateAfter = await manager.getState();
    assert.equal(stateAfter.diagnostics.moss.multiCallResponses, 2, 'only the two rounds that really aggregated >=2 calls were counted (single-call turns, even with a reused run id, were not)');
  } finally {
    if (manager) {
      try {
        await manager.dispose();
      } catch {
        /* ignore */
      }
    }
    try {
      await mock.close();
    } catch {
      /* ignore */
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('M1 full chain: max-wait partial flush [A] followed by the late sibling output echo of B keeps multiCallResponses at 0 (no response.create ever carried B)', async () => {
  const mock = await startMockMoss({ port: 0, apiKey: API_KEY });
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-partial-flush-count-'));
  let manager = null;
  // B's tool execution is held inside dsh_sessions' title lookup, so its
  // function_call_output cannot be submitted until after the max-wait flush.
  let blockTitles = false;
  let titleLookups = 0;
  let bEntered = false;
  let releaseB = () => {};
  const bGate = new Promise((resolve) => {
    releaseB = resolve;
  });
  try {
    const dsh = createMockDsh({
      workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
      // titleProjection:false forces dsh_sessions to resolve titles through
      // sessionQuery snapshots — the controllable async step used to hold B.
      sessions: [{ sessionId: 's1', title: '修复登录', titleProjection: false, cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
      snapshots: { s1: '修复登录' },
      readTitles: async (ids, { snapshots }) => {
        if (blockTitles) {
          titleLookups += 1;
          if (titleLookups === 2) {
            bEntered = true;
            await bGate;
          }
        }
        return ids.map((sessionId) => ({
          sessionId,
          status: 'fulfilled',
          value: { title: { title: snapshots[sessionId] ?? '修复登录' } },
        }));
      },
      allowed: ['s1'],
    });
    const fake = createFakeCtx(dsh);
    const store = new JsonStore({ dataDir: dir });
    manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      mossUrl: mock.url,
      mossModel: 'moss-live-1.0',
      // Long enough that A's echo is ready well before max-wait, while B is
      // deterministically still blocked (the test holds B, not a sleep race).
      mossTiming: { ...FAST_TIMING, toolRoundJoinMs: 20, toolRoundMaxWaitMs: 250 },
      createToolRegistry: () => dsh.tools,
      executorOptions: FAST_EXECUTOR,
    });
    await manager.ensureReady();
    await manager.updateSettings({
      allowedSessionIds: ['s1'],
      profile: { ...DEFAULT_PROFILE, wakePolicy: 'none' },
    });
    const started = await manager.startCall({});
    assert.equal(started.state, 'attached');
    await waitUntil(() => mock.received('session.update').length >= 1, { timeoutMs: 2000 });
    await manager.setCurrentTarget('s1');

    const responseCreates = () => mock.received('response.create');
    const itemCreates = () => mock.received('conversation.item.create');
    const responseId = 'run-partial-flush-e2e';
    blockTitles = true;
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_pf_a', responseId, 0, 'concertante_voice_sessions', '{}'));
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_pf_b', responseId, 1, 'concertante_voice_sessions', '{}'));
    mock.injectFrame('response.done', responseDone(responseId, [
      { callId: 'call_pf_a', name: 'concertante_voice_sessions' },
      { callId: 'call_pf_b', name: 'concertante_voice_sessions' },
    ]));
    await waitUntil(() => bEntered, { timeoutMs: 4000, intervalMs: 5, label: 'slow sibling B started its tool execution' });

    // max-wait fires while B is blocked: the ready subset [A] is flushed.
    await waitUntil(
      () => responseCreates().some((entry) => (entry.frame.response?.call_ids ?? []).includes('call_pf_a')),
      { timeoutMs: 4000, intervalMs: 5, label: 'max-wait partial flush [A]' },
    );
    const createsBefore = responseCreates().filter((entry) => (entry.frame.response?.call_ids ?? []).some((id) => id.startsWith('call_pf_')));
    assert.equal(createsBefore.length, 1);
    assert.deepEqual(createsBefore[0].frame, { action: 'response.create', response: { call_ids: ['call_pf_a'] } });
    assert.equal(itemCreates().filter((entry) => entry.frame.item?.call_id === 'call_pf_b').length, 0, 'B has not submitted its output yet');
    assert.equal((await manager.getState()).diagnostics.moss.multiCallResponses, 0, 'the partial [A] continuation is not multi-call');

    // Now let B finish: its function_call_output is sent and echoed, but the
    // connection must not send a second response.create for this response.
    releaseB();
    await waitUntil(
      () => itemCreates().some((entry) => entry.frame.item?.call_id === 'call_pf_b'),
      { timeoutMs: 4000, intervalMs: 5, label: 'late sibling function_call_output submitted' },
    );
    await waitUntil(async () => {
      const calls = (await manager.getState()).diagnostics.moss.foregroundToolCalls;
      return calls.length === 2 && calls.every((entry) => entry.submitted === true);
    }, { timeoutMs: 4000, intervalMs: 10, label: 'both foreground tool submissions settled' });
    await delay(120); // give any (buggy) extra continuation / echo-based count time to show up

    const echoedB = mock.sent('conversation.item.created').filter(
      (entry) => entry.frame.data?.item?.type === 'function_call_output' && entry.frame.data.item.call_id === 'call_pf_b',
    );
    assert.equal(echoedB.length, 1, 'the late sibling output was really echoed after the partial flush');
    const createsAfter = responseCreates().filter((entry) => (entry.frame.response?.call_ids ?? []).some((id) => id.startsWith('call_pf_')));
    assert.equal(createsAfter.length, 1, 'late sibling must not produce a second response.create');
    assert.deepEqual(createsAfter[0].frame, { action: 'response.create', response: { call_ids: ['call_pf_a'] } });
    const stateAfter = await manager.getState();
    assert.equal(
      stateAfter.diagnostics.moss.multiCallResponses,
      0,
      'only [A] ever went out in a response.create; the later B echo is not an aggregated continuation',
    );
  } finally {
    releaseB();
    if (manager) {
      try {
        await manager.dispose();
      } catch {
        /* ignore */
      }
    }
    try {
      await mock.close();
    } catch {
      /* ignore */
    }
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* Low-severity edge cases found in review                                    */
/* -------------------------------------------------------------------------- */

test('M1 connection: a sibling registered during the join grace re-arms the bounded max-wait, so a ready waiter still continues when that sibling never submits', async () => {
  await withConnection(
    async ({ mock, conn }) => {
      const responseId = 'run-join-grace-maxwait';
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_j_a', responseId, 0));
      const pA = conn.submitToolResult('call_j_a', '{"ok":true,"which":"a"}');
      await eventually(() => mock.sent('conversation.item.created').filter((entry) => entry.frame.data?.item?.type === 'function_call_output').length === 1);
      await delay(10); // still inside the 40ms join grace
      // B becomes known while A is ready and the join timer is armed; B never
      // submits its output. Before the fix the join timer was only cleared and
      // max-wait was never armed -> A's waiter hung until disconnect/eviction.
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_j_b', responseId, 1));
      const outcome = await Promise.race([pA, delay(1500).then(() => ({ ok: 'hung' }))]);
      assert.deepEqual(outcome, { ok: true, callId: 'call_j_a' }, 'ready waiter must continue after max-wait instead of hanging');
      await eventually(() => mock.received('response.create').some((entry) => (entry.frame.response?.call_ids ?? []).includes('call_j_a')));
      const creates = mock.received('response.create').filter((entry) => (entry.frame.response?.call_ids ?? []).includes('call_j_a'));
      assert.equal(creates.length, 1);
      assert.deepEqual(creates[0].frame, { action: 'response.create', response: { call_ids: ['call_j_a'] } });
    },
    {},
    { toolRoundJoinMs: 40, toolRoundMaxWaitMs: 150 },
  );
});

test('M1 connection: after a max-wait partial flush the late sibling output is still sent as function_call_output but never triggers a second response.create', async () => {
  await withConnection(
    async ({ mock, conn }) => {
      const responseId = 'run-partial-late';
      const flushed = [];
      conn.on('tool-continuation-flushed', (info) => flushed.push(info));
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_p_a', responseId, 0));
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_p_b', responseId, 1));
      const first = await conn.submitToolResult('call_p_a', '{"ok":true,"which":"a"}');
      assert.deepEqual(first, { ok: true, callId: 'call_p_a' });
      await eventually(() => mock.received('response.create').some((entry) => (entry.frame.response?.call_ids ?? []).includes('call_p_a')));
      const createsBefore = mock.received('response.create').filter((entry) => (entry.frame.response?.call_ids ?? []).some((id) => id.startsWith('call_p_')));
      assert.equal(createsBefore.length, 1, 'partial flush continued only the ready subset');
      assert.deepEqual(createsBefore[0].frame, { action: 'response.create', response: { call_ids: ['call_p_a'] } });
      assert.equal(mock.received('conversation.item.create').filter((entry) => entry.frame.item?.call_id === 'call_p_b').length, 0);

      const late = await conn.submitToolResult('call_p_b', '{"ok":true,"which":"b"}');
      assert.equal(late.ok, true, 'the late sibling output is accepted');
      assert.equal(late.callId, 'call_p_b');
      await eventually(() => mock.received('conversation.item.create').some((entry) => entry.frame.item?.call_id === 'call_p_b'));
      await delay(100);
      const createsAfter = mock.received('response.create').filter((entry) => (entry.frame.response?.call_ids ?? []).some((id) => id.startsWith('call_p_')));
      assert.equal(createsAfter.length, 1, 'late sibling must not produce a second response.create for the same response');
      assert.deepEqual(createsAfter[0].frame, { action: 'response.create', response: { call_ids: ['call_p_a'] } });
      const lateItem = mock.received('conversation.item.create').find((entry) => entry.frame.item?.call_id === 'call_p_b');
      assert.equal(lateItem.frame.item.type, 'function_call_output');
      assert.equal(lateItem.frame.item.output, '{"ok":true,"which":"b"}');
      // Only the real partial flush is reported; the late echo emits no event.
      assert.deepEqual(flushed, [{ callIds: ['call_p_a'], callCount: 1 }]);
    },
    {},
    { toolRoundJoinMs: 30, toolRoundMaxWaitMs: 100 },
  );
});

test('M1 connection: round eviction prefers idle rounds and cleans their callId mappings, so a live round with a waiter is not failed as disconnected', async () => {
  await withConnection(
    async ({ mock, conn }) => {
      const liveResponse = 'run-evict-live';
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_evict_live', liveResponse, 0));
      const pLive = conn.submitToolResult('call_evict_live', '{"ok":true}');
      await eventually(() => mock.sent('conversation.item.created').filter((entry) => entry.frame.data?.item?.type === 'function_call_output').length === 1);
      // 127 idle rounds: known calls without an output submission, ready set
      // empty, no waiters. Together with the live round the map is at its cap.
      for (let i = 0; i < 127; i += 1) {
        mock.injectFrame('response.function_call_arguments.done', argumentsDone(`call_idle_${i}`, `run-evict-idle-${i}`, 0));
      }
      await eventually(() => conn.toolResponseRounds.size >= 128);
      // One more round triggers eviction. The live round is the OLDEST entry,
      // but idle rounds exist and must be evicted first.
      mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_idle_extra', 'run-evict-idle-extra', 0));
      await eventually(() => conn.toolResponseRounds.has('run-evict-idle-extra'));
      assert.equal(conn.toolResponseRounds.has(liveResponse), true, 'live round was not evicted while idle rounds existed');
      assert.equal(conn.toolResponseRounds.has('run-evict-idle-0'), false, 'oldest idle round was evicted instead');
      assert.equal(conn.toolCallResponseIds.has('call_idle_0'), false, 'evicted round callId mapping cleaned up');
      assert.equal(conn.toolCallResponseIds.has('call_evict_live'), true, 'live round mapping kept');
      assert.ok(conn.toolResponseRounds.size <= 128, 'round map stays bounded');

      // The live waiter still continues when response.done arrives.
      mock.injectFrame('response.done', responseDone(liveResponse, [{ callId: 'call_evict_live' }]));
      const outcome = await Promise.race([pLive, delay(1500).then(() => ({ ok: 'hung' }))]);
      assert.deepEqual(outcome, { ok: true, callId: 'call_evict_live' });
    },
    {},
    { toolRoundJoinMs: 5000, toolRoundMaxWaitMs: 60_000 },
  );
});

async function withBareHostManager(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-multi-host-'));
  let manager = null;
  try {
    const dsh = createMockDsh({
      workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
      sessions: [{ sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
      allowed: ['s1'],
    });
    const fake = createFakeCtx(dsh);
    const store = new JsonStore({ dataDir: dir });
    manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      mossUrl: 'ws://127.0.0.1:1/v1/realtime',
      createToolRegistry: () => dsh.tools,
    });
    await manager.ensureReady();
    await manager.updateSettings({ allowedSessionIds: ['s1'] });
    await run({ manager, dsh, store });
  } finally {
    if (manager) {
      try {
        await manager.dispose();
      } catch {
        /* ignore */
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test('M1 host: one sibling submission failure does not release the shared run while another call is in flight; only the last settlement (with no continued sibling) releases the deferred terminal', async () => {
  await withBareHostManager(async ({ manager }) => {
    /* ---- A fails while B is still awaiting its echo/continuation ---- */
    let resolveB = null;
    const conn = {
      async submitToolResult(callId) {
        if (callId === 'call_fail_a') return { ok: false, callId, reason: 'timeout' };
        if (callId === 'call_fail_b') return new Promise((resolve) => { resolveB = resolve; });
        return { ok: true, callId };
      },
    };
    const runId = 'run-host-multi-fail';
    manager.onFunctionCall(conn, { callId: 'call_fail_a', name: 'concertante_voice_tasks', arguments: '{}', responseId: runId });
    manager.onFunctionCall(conn, { callId: 'call_fail_b', name: 'concertante_voice_tasks', arguments: '{}', responseId: runId });
    manager.handleRunTerminal(runId, 'ended');
    assert.equal(manager.toolPendingRuns.has(runId), true);
    assert.equal(manager.deferredRunEnds.has(runId), true, 'terminal deferred for the tool round');
    await waitUntil(() => typeof resolveB === 'function', { timeoutMs: 3000, intervalMs: 5 });
    await delay(30);
    // A settled failed; B is still in flight.
    assert.equal(manager.pendingToolCalls.has('call_fail_a'), false);
    assert.equal(manager.pendingToolCalls.has('call_fail_b'), true);
    assert.equal(manager.toolPendingRuns.has(runId), true, 'A failure must not release the shared run while sibling B is in flight');
    assert.equal(manager.deferredRunEnds.has(runId), true, 'the deferred terminal is still held for the continuation');
    resolveB({ ok: true, callId: 'call_fail_b' });
    await waitUntil(() => manager.pendingToolCalls.size === 0, { timeoutMs: 2000, intervalMs: 5 });
    await delay(20);
    assert.equal(manager.toolPendingRuns.has(runId), true, 'a continued sibling keeps the pending run until its audio/timeout');
    assert.equal(manager.deferredRunEnds.has(runId), true);

    /* ---- every sibling fails: the LAST failure releases immediately ---- */
    let resolveD = null;
    const conn2 = {
      async submitToolResult(callId) {
        if (callId === 'call_all_fail_c') return { ok: false, callId, reason: 'closed' };
        if (callId === 'call_all_fail_d') return new Promise((resolve) => { resolveD = resolve; });
        return { ok: true, callId };
      },
    };
    const runId2 = 'run-host-all-fail';
    manager.onFunctionCall(conn2, { callId: 'call_all_fail_c', name: 'concertante_voice_tasks', arguments: '{}', responseId: runId2 });
    manager.onFunctionCall(conn2, { callId: 'call_all_fail_d', name: 'concertante_voice_tasks', arguments: '{}', responseId: runId2 });
    manager.handleRunTerminal(runId2, 'ended');
    await waitUntil(() => typeof resolveD === 'function', { timeoutMs: 3000, intervalMs: 5 });
    await delay(20);
    assert.equal(manager.toolPendingRuns.has(runId2), true, 'first failure still waits for the last sibling');
    assert.equal(manager.deferredRunEnds.has(runId2), true);
    resolveD({ ok: false, callId: 'call_all_fail_d', reason: 'closed' });
    await waitUntil(() => !manager.toolPendingRuns.has(runId2), { timeoutMs: 2000, intervalMs: 5 });
    assert.equal(manager.deferredRunEnds.has(runId2), false, 'the last failed settlement releases the deferred terminal');
  });
});

test('M1 full chain: two concertante_voice_pending_receipts calls in ONE response do not deliver the same pending receipt batch twice (host-side in-flight reservation)', async () => {
  const mock = await startMockMoss({ port: 0, apiKey: API_KEY });
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-multi-receipts-'));
  let manager = null;
  try {
    const dsh = createMockDsh({
      workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
      sessions: [{ sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
      allowed: ['s1'],
    });
    const fake = createFakeCtx(dsh);
    const store = new JsonStore({ dataDir: dir });
    await store.upsert({ taskId: 'vt-rcpt', delegationId: 'dlg-rcpt', targetSessionId: 's1', targetTitle: '回执会话', objective: '旧任务', status: 'completed', createdAt: 1, updatedAt: 2, progress: [], result: '旧结果' });
    await store.upsertSummary({ delegationId: 'dlg-rcpt', taskId: 'vt-rcpt', targetTitle: '回执会话', status: 'completed', result: '旧结果', summary: '旧回执摘要-RECEIPT-XYZ', createdAt: 1 });
    manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      mossUrl: mock.url,
      mossModel: 'moss-live-1.0',
      mossTiming: FAST_TIMING,
      createToolRegistry: () => dsh.tools,
      executorOptions: FAST_EXECUTOR,
    });
    await manager.ensureReady();
    await manager.updateSettings({ allowedSessionIds: ['s1'], profile: { ...DEFAULT_PROFILE, wakePolicy: 'none' } });
    const started = await manager.startCall({});
    assert.equal(started.state, 'attached');
    await waitUntil(() => mock.received('session.update').length >= 1, { timeoutMs: 2000 });
    await manager.setCurrentTarget('s1');

    const responseId = 'run-multi-receipts';
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_rcpt_a', responseId, 0, 'concertante_voice_pending_receipts', '{}'));
    mock.injectFrame('response.function_call_arguments.done', argumentsDone('call_rcpt_b', responseId, 1, 'concertante_voice_pending_receipts', '{}'));
    mock.injectFrame('response.done', responseDone(responseId, [
      { callId: 'call_rcpt_a', name: 'concertante_voice_pending_receipts' },
      { callId: 'call_rcpt_b', name: 'concertante_voice_pending_receipts' },
    ]));
    await waitUntil(() => {
      const ids = mock.received('conversation.item.create').map((entry) => entry.frame.item?.call_id);
      return ids.includes('call_rcpt_a') && ids.includes('call_rcpt_b');
    }, { timeoutMs: 4000, intervalMs: 5, label: 'both receipt outputs submitted' });
    await waitUntil(
      () => mock.received('response.create').some((entry) => (entry.frame.response?.call_ids ?? []).includes('call_rcpt_a')),
      { timeoutMs: 4000, intervalMs: 5, label: 'aggregated continuation' },
    );
    await waitUntil(async () => (await store.getSummary('dlg-rcpt')).deliveredAt !== undefined, { timeoutMs: 3000, intervalMs: 10 });
    await delay(60);

    const outputs = mock.received('conversation.item.create').filter((entry) => entry.frame.item?.call_id === 'call_rcpt_a' || entry.frame.item?.call_id === 'call_rcpt_b');
    assert.equal(outputs.length, 2, 'both calls submitted one function_call_output each');
    const withReceipt = outputs.filter((entry) => String(entry.frame.item.output).includes('旧回执摘要-RECEIPT-XYZ'));
    assert.equal(withReceipt.length, 1, 'the pending receipt is delivered by exactly ONE sibling call');
    const other = outputs.find((entry) => entry !== withReceipt[0]);
    assert.ok(other, 'second sibling output exists');
    assert.equal(String(other.frame.item.output).includes('旧回执摘要-RECEIPT-XYZ'), false, 'the sibling call must not repeat the same receipt batch');
    const create = mock.received('response.create').find((entry) => (entry.frame.response?.call_ids ?? []).includes('call_rcpt_a'));
    assert.deepEqual(create.frame, { action: 'response.create', response: { call_ids: ['call_rcpt_a', 'call_rcpt_b'] } });
  } finally {
    if (manager) {
      try {
        await manager.dispose();
      } catch {
        /* ignore */
      }
    }
    try {
      await mock.close();
    } catch {
      /* ignore */
    }
    await rm(dir, { recursive: true, force: true });
  }
});
