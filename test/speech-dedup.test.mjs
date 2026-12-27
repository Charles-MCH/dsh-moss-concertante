// Speech dedupe: per-task task-lifetime exact-content dedupe for eligible append
// frames. Entries stay valid for the whole task lifecycle; a 24 h safety TTL
// only reclaims entries for long-inactive tasks, and the cap is LRU-evicted.
// Approval notices are NEVER deduped/folded (every request gets its full notice).
// Unbound frames (no non-empty string delegationId) never participate.
//
// Real GlobalVoiceManager + real delegation manager + real Outbox with a fake
// MOSS connection and a controllable TaskExecutor stub. No dist/ build needed.
//
//   node --test --test-concurrency=4 test/speech-dedup.test.mjs
//
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createMockDsh, waitUntil } from './helpers/mock-dsh.mjs';

const managerModule = await import('../src/manager.ts');
const {
  GlobalVoiceManager,
  APPEND_CONTENT_DEDUPE_TTL_MS,
  APPEND_CONTENT_DEDUPE_MAX_ENTRIES,
  setSpeechDedupEnabled,
} = managerModule;
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE } = await import('../src/types.ts');

const API_KEY = 'sk-test-moss-speech-dedupe-123456';

const FAST_EXECUTOR = {
  pickupGraceMs: 15,
  pollIntervalMs: 5,
  catchUpTimeoutMs: 400,
  cancelGraceMs: 100,
  cancelGatePollMs: 5,
  waitTimeoutMs: 500,
};

function createFakeCtx(dsh) {
  const credentials = new Map(Object.entries({ MOSS_LIVE_API_KEY: API_KEY }));
  const listeners = new Map();
  const rpcHandlers = new Map();
  const logs = [];
  const makeLogger = (level) => (...args) => logs.push({ level, args });
  const ctx = {
    sessionController: dsh.sessions,
    workspaceRegistry: dsh.workspaceRegistry,
    sessionQuery: dsh.titles,
    tools: dsh.tools,
    agents: dsh.agents,
    llm: { listProviders: () => [], listModels: async () => [] },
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
          return () => rpcHandlers.delete(channel);
        },
      },
    },
    logger: {
      debug: makeLogger('debug'),
      info: makeLogger('info'),
      warn: makeLogger('warn'),
      error: makeLogger('error'),
    },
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
      const disposer = fn();
      return () => {
        try {
          disposer?.();
        } catch {
          /* ignore */
        }
      };
    },
    fiber: { entry: undefined },
  };
  return {
    ctx,
    credentials,
    listeners,
    rpcHandlers,
    logs,
    emit(event, ...args) {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(...args);
    },
  };
}

class FakeConnection extends EventEmitter {
  constructor() {
    super();
    this.state = 'idle';
    this.sessionId = null;
    this.appends = [];
    this.commentary = [];
  }
  async connect(sessionId) {
    this.sessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'moss-fake-dedupe-1';
    this.state = 'attached';
    return { sessionId: this.sessionId, requested: sessionId ?? null, reconnected: false, sameSession: null };
  }
  async configure() {
    return { ok: true };
  }
  async close() {
    this.state = 'closed';
    return { graceful: true, sessionClosed: true, forced: false };
  }
  async sendAppend(request) {
    this.appends.push({ ...request });
  }
  sendStandaloneCommentary(text) {
    this.commentary.push(text);
    return true;
  }
  sendDelegationCancel() {
    return true;
  }
  async submitToolResult(callId, output) {
    return { ok: true, callId };
  }
  sendPlaybackCompleted() {
    return true;
  }
  sendPlaybackRunCompleted() {
    return true;
  }
  sendPlaybackStopped() {
    return true;
  }
  sendAudioFrame() {
    return true;
  }
  async verifyVoice() {
    return { ok: true };
  }
}

async function withManager(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-speech-dedupe-'));
  const dsh = createMockDsh({
    allowed: ['s1'],
    snapshots: { s1: '测试会话' },
    sessions: [{ sessionId: 's1', title: '测试会话', cwd: 'D:\\work\\pacing', updatedAt: 1000 }],
    workspaces: [{ id: 'ws-pacing', path: 'D:\\work\\pacing', title: 'Pacing', sessionIds: ['s1'] }],
  });
  const fake = createFakeCtx(dsh);
  const store = new JsonStore({ dataDir: dir });
  const connections = [];
  // Controllable clock so the 24 h safety TTL can be crossed deterministically.
  const clock = {
    now: Date.now(),
    advance(ms) {
      this.now += ms;
    },
  };
  const manager = new GlobalVoiceManager({
    ctx: fake.ctx,
    store,
    connectionFactory: () => {
      const connection = new FakeConnection();
      connections.push(connection);
      return connection;
    },
    mossUrl: 'ws://fake.invalid/realtime',
    logger: fake.ctx.logger,
    now: () => clock.now,
    createToolRegistry: () => dsh.tools,
    executorOptions: FAST_EXECUTOR,
    playbackCompletedGraceMs: 60_000,
    disposeDrainMs: 800,
    spokenProgressHoldMs: 0,
  });
  try {
    await manager.ensureReady();
    await manager.updateSettings({
      allowedSessionIds: ['s1'],
      profile: { ...DEFAULT_PROFILE, wakePolicy: 'none', greetingEnabled: false },
      timelineReceipts: false,
    });
    await manager.startCall();
    await manager.setCurrentTarget('s1');
    const conn = connections[0];
    assert.ok(conn, 'the manager created a connection for the call');
    return await run({ manager, dsh, store, conn, connections, fake, dir, clock });
  } finally {
    try {
      await manager.stopCall();
    } catch {
      /* ignore */
    }
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
    await rm(dir, { recursive: true, force: true });
  }
}

function finals(conn) {
  return conn.appends.filter(
    (frame) => frame.kind === 'commentary' && (frame.status === 'completed' || frame.status === 'failed'),
  );
}

function delegationCreated(conn, id) {
  const data = {
    event_id: `evt_${id}`,
    delegation: { id, target: 'client', type: 'delegation' },
    purpose: 'task',
    objective: 'mock objective',
    offset_ms: 100,
    owner_turn_id: '1',
  };
  // The real MossConnection emits both: the raw 'frame' (manager diagnostics /
  // watchdog hook) and the translated 'delegation-created' (delegation layer).
  conn.emit('frame', { action: 'session.delegation.created', data });
  conn.emit('delegation-created', data);
}

/* -------------------------------------------------------------------------- */
/* Constants / kill switch                                                    */
/* -------------------------------------------------------------------------- */

test('speech dedupe: content dedupe uses a 24h safety TTL, a 4096-entry LRU cap and no approval-merge exports remain', () => {
  assert.equal(APPEND_CONTENT_DEDUPE_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(APPEND_CONTENT_DEDUPE_MAX_ENTRIES, 4096);
  assert.equal(
    managerModule.APPEND_CONTENT_DEDUPE_WINDOW_MS,
    undefined,
    'the old 60s window constant is gone',
  );
  assert.equal(managerModule.SPEECH_DEDUP_ENABLED, true);
  const mergeExports = Object.keys(managerModule).filter((name) => name.startsWith('APPROVAL_'));
  assert.deepEqual(mergeExports, [], 'no approval merge hint/window exports remain');
});

/* -------------------------------------------------------------------------- */
/* (b) per-task append content dedupe                                         */
/* -------------------------------------------------------------------------- */

test('speech dedupe: duplicate progress for the SAME delegationId within the task lifetime is suppressed (normalized text: trim + collapse whitespace), counted, debug-logged, resolving immediately; different text and other delegationIds pass', async () => {
  await withManager(async ({ manager, conn, fake }) => {
    const base = {
      kind: 'commentary',
      delegationId: 'dlg-progress-A',
      eventId: 'evt_progress_1',
      content: '进度：正在处理  第一阶段',
      status: 'in_progress',
    };
    await manager.hub.sendAppend(base);
    assert.equal(conn.appends.filter((frame) => frame.eventId === 'evt_progress_1').length, 1);

    // Same text after normalization (leading/trailing whitespace + collapsed inner whitespace).
    const duplicate = { ...base, eventId: 'evt_progress_2', content: '  进度：正在处理 第一阶段  ' };
    const outcome = await Promise.race([
      manager.hub.sendAppend(duplicate).then(() => 'resolved'),
      delay(300).then(() => 'timeout'),
    ]);
    assert.equal(outcome, 'resolved', 'a suppressed frame resolves immediately (never blocks the delegation chain)');
    assert.equal(
      conn.appends.some((frame) => frame.eventId === 'evt_progress_2'),
      false,
      'the duplicate progress frame is not sent',
    );
    const dropLog = fake.logs.find(
      (entry) => entry.level === 'debug' && String(entry.args[0]).includes('speech dedupe suppressed a duplicate append'),
    );
    assert.ok(dropLog, 'the duplicate suppression is debug-logged');
    assert.equal(dropLog.args[1]?.droppedDuplicateAppends, 1, 'the suppression is counted');

    // Different text is not a duplicate and passes straight through (the chain is not stuck).
    await manager.hub.sendAppend({ ...base, eventId: 'evt_progress_3', content: '进度：正在处理 第二阶段' });
    assert.equal(conn.appends.filter((frame) => frame.eventId === 'evt_progress_3').length, 1);

    // Same text on a DIFFERENT delegationId is never a duplicate.
    await manager.hub.sendAppend({ ...base, delegationId: 'dlg-progress-B', eventId: 'evt_progress_4' });
    assert.equal(
      conn.appends.filter((frame) => frame.content === '进度：正在处理  第一阶段').length,
      2,
      'identical text on two tasks is delivered once per task',
    );
  });
});

test('speech dedupe: same delegationId + same text stays suppressed for the task lifetime and is sent again only after the 24h safety TTL; other delegationIds keep their own copy', async () => {
  await withManager(async ({ manager, conn, clock }) => {
    const content = '进度：窗口测试';
    const frame = {
      kind: 'commentary',
      delegationId: 'dlg-window',
      eventId: 'evt_window_1',
      content,
      status: 'in_progress',
    };
    const sentBy = (delegationId) =>
      conn.appends.filter((entry) => entry.delegationId === delegationId && entry.content === content).length;
    await manager.hub.sendAppend(frame);
    await manager.hub.sendAppend({ ...frame, eventId: 'evt_window_2' });
    assert.equal(sentBy('dlg-window'), 1, 'duplicate within the task lifetime is suppressed');

    // Ten minutes later the task is still alive: the same text is still a duplicate.
    clock.advance(10 * 60_000);
    await manager.hub.sendAppend({ ...frame, eventId: 'evt_window_3' });
    assert.equal(sentBy('dlg-window'), 1, 'ten minutes later the same text is still suppressed within the task lifetime');

    // Another task saying the same thing still gets its own copy (dedupe is per delegationId).
    await manager.hub.sendAppend({ ...frame, delegationId: 'dlg-window-other', eventId: 'evt_window_4' });
    assert.equal(sentBy('dlg-window-other'), 1, 'identical text on another task is delivered independently');
    assert.equal(sentBy('dlg-window'), 1, 'another task does not affect this task dedupe entry');

    // A duplicate hit refreshes the task activity, so a still-active task is not
    // expired by the 24h safety TTL measured from its first send.
    clock.advance(20 * 60 * 60 * 1000); // 20 h after the last hit
    await manager.hub.sendAppend({ ...frame, eventId: 'evt_window_5' });
    assert.equal(sentBy('dlg-window'), 1, 'a hit within the TTL refreshes task activity');
    clock.advance(10 * 60 * 60 * 1000); // 30 h after the first send, 10 h after the last hit
    await manager.hub.sendAppend({ ...frame, eventId: 'evt_window_6' });
    assert.equal(
      sentBy('dlg-window'),
      1,
      'an active task stays deduped past 24h from its first send (TTL is inactivity-based)',
    );

    // Past the 24h safety TTL without activity the stale entry is reclaimed and the text is sent again.
    clock.advance(25 * 60 * 60 * 1000);
    await manager.hub.sendAppend({ ...frame, eventId: 'evt_window_7' });
    assert.equal(
      sentBy('dlg-window'),
      2,
      'after the 24h safety TTL the same text for the same task is sent again',
    );
  });
});

test('speech dedupe: beyond 4096 entries the least-recently-used key is evicted (a hit refreshes recency) and its text is sent again', async () => {
  await withManager(async ({ manager, conn }) => {
    const contentFor = (index) => `LRU 内容 ${index}`;
    const sentCount = (index) => conn.appends.filter((entry) => entry.content === contentFor(index)).length;
    const send = (index, eventId) =>
      manager.hub.sendAppend({
        kind: 'commentary',
        delegationId: 'dlg-lru',
        eventId,
        content: contentFor(index),
        status: 'in_progress',
      });

    for (let index = 0; index < APPEND_CONTENT_DEDUPE_MAX_ENTRIES; index += 1) {
      await send(index, `evt_lru_${index}`);
      assert.equal(sentCount(index), 1, `entry ${index} is sent`);
    }
    assert.equal(APPEND_CONTENT_DEDUPE_MAX_ENTRIES, 4096);

    // Re-sending entry 0 is suppressed and refreshes it to most-recently-used.
    await send(0, 'evt_lru_hit_0');
    assert.equal(sentCount(0), 1, 'the hit on entry 0 is suppressed');

    // Inserting entry 4096 exceeds the cap and evicts entry 1 (now the LRU entry).
    await send(APPEND_CONTENT_DEDUPE_MAX_ENTRIES, 'evt_lru_new');
    assert.equal(sentCount(APPEND_CONTENT_DEDUPE_MAX_ENTRIES), 1, 'the new entry is sent');

    // Entry 0 was refreshed by its hit, so it is still retained and suppressed.
    await send(0, 'evt_lru_resend_0');
    assert.equal(sentCount(0), 1, 'the refreshed entry 0 is still suppressed');
    // Entry 2 is not the LRU and is still retained.
    await send(2, 'evt_lru_resend_2');
    assert.equal(sentCount(2), 1, 'other retained entries are still suppressed');

    // Entry 1 was evicted: the same text is sent again.
    await send(1, 'evt_lru_resend_1');
    assert.equal(sentCount(1), 2, 'the evicted LRU entry is sent again');
    // And its re-insertion is now deduped again.
    await send(1, 'evt_lru_resend_1_again');
    assert.equal(sentCount(1), 2, 'the re-inserted entry is suppressed again');
  });
});

test('speech dedupe: a failed send rolls its dedupe mark back so the same text can be sent again', async () => {
  await withManager(async ({ manager, conn, clock }) => {
    const content = '进度：失败回滚';
    const frame = {
      kind: 'commentary',
      delegationId: 'dlg-fail',
      eventId: 'evt_fail_1',
      content,
      status: 'in_progress',
    };
    const originalSendAppend = conn.sendAppend.bind(conn);

    // Asynchronous transport rejection.
    conn.sendAppend = async (request) => {
      if (request.eventId === 'evt_fail_1') throw new Error('transport refused');
      return originalSendAppend(request);
    };
    await assert.rejects(manager.hub.sendAppend(frame), /transport refused/);
    await delay(0);
    assert.equal(
      conn.appends.filter((entry) => entry.content === content).length,
      0,
      'the failed frame is not recorded as sent',
    );
    clock.advance(1000);
    await manager.hub.sendAppend({ ...frame, eventId: 'evt_fail_2' });
    assert.equal(
      conn.appends.filter((entry) => entry.content === content).length,
      1,
      'after the failure the same text is sent again',
    );
    await manager.hub.sendAppend({ ...frame, eventId: 'evt_fail_3' });
    assert.equal(
      conn.appends.filter((entry) => entry.content === content).length,
      1,
      'after the successful retry the same text is deduped again',
    );

    // Synchronous transport throw also rolls the mark back.
    conn.sendAppend = () => {
      throw new Error('sync refusal');
    };
    const syncFrame = { ...frame, eventId: 'evt_sync_fail_1', content: '进度：同步失败回滚' };
    assert.throws(() => manager.hub.sendAppend(syncFrame), /sync refusal/);
    conn.sendAppend = originalSendAppend;
    await manager.hub.sendAppend({ ...syncFrame, eventId: 'evt_sync_fail_2' });
    assert.equal(
      conn.appends.filter((entry) => entry.content === syncFrame.content).length,
      1,
      'a synchronous throw also rolls the dedupe mark back',
    );
  });
});

test('speech dedupe: a replay of the SAME eventId (Outbox retry / reconnect resend) is sent again even when its content is deduped; a suppressed eventId stays suppressed; a new eventId with the same text is still suppressed', async () => {
  await withManager(async ({ manager, conn, fake }) => {
    const frame = {
      kind: 'commentary',
      delegationId: 'dlg-retry',
      eventId: 'evt_retry_same_1',
      content: '进度：断线重连后重发',
      status: 'in_progress',
    };
    const sent = () => conn.appends.filter((entry) => entry.eventId === frame.eventId).length;
    await manager.hub.sendAppend(frame);
    assert.equal(sent(), 1, 'first delivery reaches the transport');

    // Same eventId + same content (append-rejected retry / _resendPending):
    // a legitimate Outbox retry must be handed to the transport again.
    await manager.hub.sendAppend({ ...frame });
    assert.equal(sent(), 2, 'the same eventId retry reaches the transport again');
    await manager.hub.sendAppend({ ...frame });
    assert.equal(sent(), 3, 'every retry of the same eventId goes out until acked');

    // A DIFFERENT eventId with the same content is a new frame -> suppressed.
    await manager.hub.sendAppend({ ...frame, eventId: 'evt_retry_new_2' });
    assert.equal(
      conn.appends.some((entry) => entry.eventId === 'evt_retry_new_2'),
      false,
      'a new eventId with duplicate content is suppressed',
    );
    const dropsAfterFirstSuppression = fake.logs.filter(
      (entry) => entry.level === 'debug' && String(entry.args[0]).includes('speech dedupe suppressed a duplicate append'),
    );
    assert.equal(dropsAfterFirstSuppression.length, 1);
    assert.equal(dropsAfterFirstSuppression[0].args[1]?.droppedDuplicateAppends, 1);

    // Replaying the suppressed eventId stays suppressed and is NOT counted again.
    await manager.hub.sendAppend({ ...frame, eventId: 'evt_retry_new_2' });
    assert.equal(conn.appends.some((entry) => entry.eventId === 'evt_retry_new_2'), false);
    const dropsAfterReplay = fake.logs.filter(
      (entry) => entry.level === 'debug' && String(entry.args[0]).includes('speech dedupe suppressed a duplicate append'),
    );
    assert.equal(dropsAfterReplay.length, 1, 'a suppressed-eventId replay is not logged/counted again');
    assert.equal(dropsAfterReplay[0].args[1]?.droppedDuplicateAppends, 1);
  });
});

test('speech dedupe: a failed send rolls back BOTH the content mark and the sent-eventId mark (the same eventId retry is delivered)', async () => {
  await withManager(async ({ manager, conn }) => {
    const originalSendAppend = conn.sendAppend.bind(conn);
    const frame = {
      kind: 'commentary',
      delegationId: 'dlg-rollback-2',
      eventId: 'evt_rollback_1',
      content: '进度：失败后同 eventId 重试',
      status: 'in_progress',
    };
    let attempts = 0;
    conn.sendAppend = async (request) => {
      attempts += 1;
      if (attempts === 1) throw new Error('transport refused');
      return originalSendAppend(request);
    };
    await assert.rejects(manager.hub.sendAppend(frame), /transport refused/);
    await delay(0);
    assert.equal(conn.appends.filter((entry) => entry.content === frame.content).length, 0);
    // Same eventId after the rolled-back failure: it was never really sent,
    // so it is treated as a new frame and delivered.
    await manager.hub.sendAppend(frame);
    assert.equal(conn.appends.filter((entry) => entry.eventId === frame.eventId).length, 1);
    // Its marks are recorded now: an immediate replay is a retry (sent again).
    await manager.hub.sendAppend(frame);
    assert.equal(conn.appends.filter((entry) => entry.eventId === frame.eventId).length, 2);
    // And a different eventId with the same content is suppressed.
    await manager.hub.sendAppend({ ...frame, eventId: 'evt_rollback_2' });
    assert.equal(conn.appends.filter((entry) => entry.content === frame.content).length, 2);
  });
});

test('speech dedupe: frames bound to a task but lacking a non-empty string eventId bypass dedupe entirely', async () => {
  await withManager(async ({ manager, conn }) => {
    const base = {
      kind: 'commentary',
      delegationId: 'dlg-no-event',
      content: '进度：缺少 eventId 不参与去重',
      status: 'in_progress',
    };
    const sent = () => conn.appends.filter((entry) => entry.content === base.content).length;
    await manager.hub.sendAppend(base);
    await manager.hub.sendAppend({ ...base, eventId: '' });
    await manager.hub.sendAppend({ ...base, eventId: 42 });
    assert.equal(sent(), 3, 'missing / empty / non-string eventId frames are sent without recording anything');
    // The first frame WITH a non-empty eventId is a new frame (nothing was
    // recorded before) and then records the content + eventId marks.
    await manager.hub.sendAppend({ ...base, eventId: 'evt_after_missing' });
    assert.equal(sent(), 4);
    await manager.hub.sendAppend({ ...base, eventId: 'evt_after_missing_2' });
    assert.equal(sent(), 4, 'once recorded, a new eventId with the same content is suppressed');
  });
});

test('speech dedupe: a repeated waiting_user hint is suppressed within its task; frames without a non-empty string delegationId are NEVER deduped', async () => {
  await withManager(async ({ manager, conn }) => {
    const waitingHint = {
      kind: 'commentary',
      delegationId: 'dlg-wait',
      eventId: 'evt_wait_1',
      content:
        '[会话:测试会话·s1 · 任务:abcd1234] 需要你处理（权限审批）：目标会话正在等待你的回答或审批，任务尚未完成。请先在界面处理，完成后任务会自动继续。',
      status: 'in_progress',
    };
    await manager.hub.sendAppend(waitingHint);
    await manager.hub.sendAppend({
      ...waitingHint,
      eventId: 'evt_wait_2',
      content: `  ${waitingHint.content}  `,
    });
    assert.equal(
      conn.appends.filter((frame) => String(frame.content).includes('需要你处理（权限审批）')).length,
      1,
      'the repeated waiting hint is suppressed within the same delegationId',
    );

    // Unbound frames (watchdog reminders / connect greetings): no delegationId,
    // empty delegationId, or non-string delegationId -> never deduped.
    const unbound = { kind: 'commentary', eventId: 'evt_u_1', content: '看门狗提醒：无绑定播报', status: 'in_progress' };
    await manager.hub.sendAppend(unbound);
    await manager.hub.sendAppend({ ...unbound, eventId: 'evt_u_2' });
    assert.equal(
      conn.appends.filter((frame) => frame.content === '看门狗提醒：无绑定播报').length,
      2,
      'frames with no delegationId are never deduped',
    );

    const emptyId = { ...unbound, delegationId: '', eventId: 'evt_e_1', content: '空 delegationId 播报' };
    await manager.hub.sendAppend(emptyId);
    await manager.hub.sendAppend({ ...emptyId, eventId: 'evt_e_2' });
    assert.equal(
      conn.appends.filter((frame) => frame.content === '空 delegationId 播报').length,
      2,
      'frames with an empty delegationId are never deduped',
    );

    const nonStringId = { ...unbound, delegationId: 42, eventId: 'evt_n_1', content: '非字符串 delegationId 播报' };
    await manager.hub.sendAppend(nonStringId);
    await manager.hub.sendAppend({ ...nonStringId, eventId: 'evt_n_2' });
    assert.equal(
      conn.appends.filter((frame) => frame.content === '非字符串 delegationId 播报').length,
      2,
      'frames with a non-string delegationId are never deduped',
    );
  });
});

test('speech dedupe: identical final receipts for the SAME delegationId within the task lifetime are suppressed (counted, debug-logged, resolving immediately); different text and other delegationIds pass', async () => {
  await withManager(async ({ manager, conn, fake, clock }) => {
    const finalBase = {
      kind: 'commentary',
      delegationId: 'dlg-final',
      eventId: 'evt_final_1',
      content: '任务完成：相同的结果文本',
      status: 'completed',
    };
    await manager.hub.sendAppend(finalBase);
    assert.equal(
      finals(conn).filter((frame) => frame.content === '任务完成：相同的结果文本').length,
      1,
    );

    // Same delegationId + identical normalized final text within the task lifetime: suppressed.
    const outcome = await Promise.race([
      manager.hub.sendAppend({ ...finalBase, eventId: 'evt_final_2', content: '  任务完成：相同的结果文本  ' }).then(() => 'resolved'),
      delay(300).then(() => 'timeout'),
    ]);
    assert.equal(outcome, 'resolved', 'a suppressed final receipt resolves immediately (never blocks the delegation chain)');
    assert.equal(
      finals(conn).filter((frame) => frame.content === '任务完成：相同的结果文本').length,
      1,
      'the duplicate final receipt is not sent',
    );
    const dropLogs = fake.logs.filter(
      (entry) => entry.level === 'debug' && String(entry.args[0]).includes('speech dedupe suppressed'),
    );
    assert.equal(dropLogs.length, 1, 'the duplicate final suppression is debug-logged');
    assert.equal(dropLogs[0].args[1]?.droppedDuplicateAppends, 1, 'the suppression is counted');
    assert.equal(dropLogs[0].args[1]?.status, 'completed');

    // Different final text for the same task is not a duplicate.
    await manager.hub.sendAppend({ ...finalBase, eventId: 'evt_final_3', content: '任务完成：另一个结果' });
    assert.equal(finals(conn).filter((frame) => frame.content === '任务完成：另一个结果').length, 1);

    // Same final text on a DIFFERENT delegationId is never a duplicate.
    await manager.hub.sendAppend({ ...finalBase, delegationId: 'dlg-final-other', eventId: 'evt_final_4' });
    assert.equal(
      finals(conn).filter((frame) => frame.content === '任务完成：相同的结果文本').length,
      2,
      'identical final receipts on two tasks are delivered once per task',
    );

    // Ten minutes later the same final text for the same task is still suppressed.
    clock.advance(10 * 60_000);
    await manager.hub.sendAppend({ ...finalBase, eventId: 'evt_final_5' });
    assert.equal(
      finals(conn).filter((frame) => frame.content === '任务完成：相同的结果文本').length,
      2,
      'ten minutes later the same final text for the same task is still suppressed',
    );

    // After the 24h safety TTL elapses the same final text for the same task is sent again.
    clock.advance(25 * 60 * 60 * 1000);
    await manager.hub.sendAppend({ ...finalBase, eventId: 'evt_final_6' });
    assert.equal(
      finals(conn).filter((frame) => frame.content === '任务完成：相同的结果文本').length,
      3,
      'after the 24h safety TTL the same final text for the same task is sent again',
    );
  });
});

test('speech dedupe: a final receipt and a progress frame with identical text on the same delegationId use distinct keys and never suppress each other', async () => {
  await withManager(async ({ manager, conn }) => {
    const content = '同一段文本：既用于进度也用于最终回执';
    // Progress first, then final with the same text.
    await manager.hub.sendAppend({
      kind: 'commentary',
      delegationId: 'dlg-mixed-A',
      eventId: 'evt_mixed_a_progress',
      content,
      status: 'in_progress',
    });
    await manager.hub.sendAppend({
      kind: 'commentary',
      delegationId: 'dlg-mixed-A',
      eventId: 'evt_mixed_a_final',
      content,
      status: 'completed',
    });
    assert.equal(
      conn.appends.filter((frame) => frame.content === content && frame.delegationId === 'dlg-mixed-A').length,
      2,
      'progress then final with the same text are both delivered',
    );

    // Final first, then progress with the same text (fresh delegation).
    await manager.hub.sendAppend({
      kind: 'commentary',
      delegationId: 'dlg-mixed-B',
      eventId: 'evt_mixed_b_final',
      content,
      status: 'completed',
    });
    await manager.hub.sendAppend({
      kind: 'commentary',
      delegationId: 'dlg-mixed-B',
      eventId: 'evt_mixed_b_progress',
      content,
      status: 'in_progress',
    });
    assert.equal(
      conn.appends.filter((frame) => frame.content === content && frame.delegationId === 'dlg-mixed-B').length,
      2,
      'final then progress with the same text are both delivered',
    );

    // Sanity: a repeated final within the same namespace is still suppressed.
    await manager.hub.sendAppend({
      kind: 'commentary',
      delegationId: 'dlg-mixed-B',
      eventId: 'evt_mixed_b_final_dup',
      content,
      status: 'completed',
    });
    assert.equal(
      conn.appends.filter((frame) => frame.content === content && frame.delegationId === 'dlg-mixed-B').length,
      2,
      'a repeated final receipt is still suppressed',
    );
  });
});

test('speech dedupe: question notices, approval notices and the 任务已创建 receipt are NEVER deduped by content (even within one delegationId)', async () => {
  await withManager(async ({ manager, conn }) => {
    // Two question notices with identical text in the same delegation: both sent.
    const questionNotice = {
      kind: 'commentary',
      delegationId: 'dlg-q',
      eventId: 'evt_q_1',
      content: '需要用户回答的问题（requestId: q_1）。\n1. 继续部署吗？',
      status: 'in_progress',
    };
    await manager.hub.sendAppend(questionNotice);
    await manager.hub.sendAppend({ ...questionNotice, eventId: 'evt_q_2' });
    assert.equal(
      conn.appends.filter((frame) => String(frame.content).startsWith('需要用户回答的问题（requestId:')).length,
      2,
      'identical question notices are both delivered',
    );

    // The 任务已创建 receipt is unaffected by content dedupe.
    const taskCreated = {
      kind: 'commentary',
      delegationId: 'dlg-c',
      eventId: 'evt_c_1',
      content: '系统回执：任务已创建。目标会话《测试会话》，当前状态：运行中。',
      status: 'in_progress',
    };
    await manager.hub.sendAppend(taskCreated);
    await manager.hub.sendAppend({ ...taskCreated, eventId: 'evt_c_2' });
    assert.equal(
      conn.appends.filter((frame) => String(frame.content).startsWith('系统回执：任务已创建。')).length,
      2,
      'identical 任务已创建 receipts are not deduped',
    );

    // Approval notices (both prefixes) are never deduped by content.
    const approval = {
      kind: 'commentary',
      delegationId: 'dlg-a',
      eventId: 'evt_a_1',
      content: '需要审批：工具 read，原因：读取文件',
      status: 'in_progress',
    };
    await manager.hub.sendAppend(approval);
    await manager.hub.sendAppend({ ...approval, eventId: 'evt_a_2' });
    assert.equal(
      conn.appends.filter((frame) => String(frame.content).startsWith('需要审批：')).length,
      2,
      'identical approval notices are both delivered',
    );
    const review = {
      ...approval,
      eventId: 'evt_r_1',
      content: '需要用户审阅：同一份内容',
    };
    await manager.hub.sendAppend(review);
    await manager.hub.sendAppend({ ...review, eventId: 'evt_r_2' });
    assert.equal(
      conn.appends.filter((frame) => String(frame.content).startsWith('需要用户审阅')).length,
      2,
      'identical review notices are both delivered',
    );

    // Final receipts carrying an exempt notice prefix are still exempt.
    const finalCreated = { ...taskCreated, eventId: 'evt_c_final_1', status: 'completed' };
    await manager.hub.sendAppend(finalCreated);
    await manager.hub.sendAppend({ ...finalCreated, eventId: 'evt_c_final_2' });
    assert.equal(
      conn.appends.filter((frame) => String(frame.content).startsWith('系统回执：任务已创建。')).length,
      4,
      'exempt notice prefixes stay exempt even when the frame is final',
    );
  });
});

test('speech dedupe end-to-end (real delegation/Outbox): two tasks finishing with the same result text both deliver their final receipt', async () => {
  await withManager(async ({ manager, conn }) => {
    manager.executor.run = async () => ({ status: 'completed', result: '相同结果' });
    delegationCreated(conn, 'dlg-same-result-1');
    delegationCreated(conn, 'dlg-same-result-2');
    await waitUntil(
      () => [...manager.delegation.tasksById.values()].filter((task) => task.status === 'completed').length === 2,
      { timeoutMs: 3000, intervalMs: 5 },
    );
    await manager.delegation.flush();
    assert.equal(finals(conn).length, 2, 'both final receipts are delivered even with identical result text');
    assert.notEqual(finals(conn)[0].eventId, finals(conn)[1].eventId);
    assert.equal(finals(conn)[0].content, finals(conn)[1].content);
  });
});

/* -------------------------------------------------------------------------- */
/* Approval notices are never deduped/folded                                  */
/* -------------------------------------------------------------------------- */

test('speech dedupe: two consecutive approval notices both broadcast their full text (no folding, no short hint), even with identical rendered text', async () => {
  await withManager(async ({ manager, conn, fake }) => {
    let releaseRun;
    const runGate = new Promise((resolve) => {
      releaseRun = resolve;
    });
    manager.executor.run = () => runGate.then(() => ({ status: 'completed', result: 'done' }));
    delegationCreated(conn, 'dlg-approval');
    await waitUntil(() => manager.activeRun !== null, { timeoutMs: 3000, intervalMs: 5 });

    const approvalHandler = fake.listeners.get('approval/request')[0];
    assert.equal(typeof approvalHandler, 'function');
    const never = () => new Promise(() => {});

    const p1 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '执行命令' }, never);
    const p2 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'write', reason: '写入文件' }, never);
    await waitUntil(
      () => conn.appends.some((frame) => String(frame.content).includes('需要审批：工具 bash'))
        && conn.appends.some((frame) => String(frame.content).includes('需要审批：工具 write')),
      { timeoutMs: 2000, intervalMs: 5 },
    );

    // Same rendered text on two different requestIds: both keep their full notice.
    const p3 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'read', reason: '读取文件' }, never);
    const p4 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'read', reason: '读取文件' }, never);
    await waitUntil(
      () => conn.appends.filter((frame) => String(frame.content).includes('需要审批：工具 read')).length === 2,
      { timeoutMs: 2000, intervalMs: 5 },
    );

    const approvalFrames = conn.appends.filter((frame) => String(frame.content).startsWith('需要审批：'));
    assert.equal(approvalFrames.length, 4, 'all four approval requests broadcast full notices');
    assert.equal(
      conn.appends.some((frame) => String(frame.content).includes('后端又请求了一次审批')),
      false,
      'no short repeat approval hint is ever produced',
    );
    await waitUntil(() => manager.pendingInteractionsForUi().length === 4, { timeoutMs: 2000, intervalMs: 5 });

    for (const entry of [...manager.pendingInteractionsForUi()]) {
      assert.equal(manager.answerInteraction(entry.requestId, { kind: 'approval', outcome: 'allowed-once' }), true);
    }
    releaseRun();
    await Promise.allSettled([p1, p2, p3, p4]);
  });
});

/* -------------------------------------------------------------------------- */
/* Kill switch                                                                */
/* -------------------------------------------------------------------------- */

test('speech dedupe kill switch: with SPEECH_DEDUP_ENABLED off behaviour is unchanged (duplicate progress passes, approvals still full)', async () => {
  setSpeechDedupEnabled(false);
  assert.equal(managerModule.SPEECH_DEDUP_ENABLED, false);
  try {
    await withManager(async ({ manager, conn, fake }) => {
      const frame = {
        kind: 'commentary',
        delegationId: 'dlg-off',
        eventId: 'evt_off_1',
        content: '进度：重复文本',
        status: 'in_progress',
      };
      await manager.hub.sendAppend(frame);
      await manager.hub.sendAppend({ ...frame, eventId: 'evt_off_2' });
      assert.equal(
        conn.appends.filter((entry) => String(entry.content) === '进度：重复文本').length,
        2,
        'duplicate append frames both pass when the switch is off',
      );

      // With the switch off, identical final receipts also both pass (pre-dedupe behaviour).
      const finalOff = {
        kind: 'commentary',
        delegationId: 'dlg-off-final',
        eventId: 'evt_off_final_1',
        content: '任务完成：关闭开关时的最终回执',
        status: 'completed',
      };
      await manager.hub.sendAppend(finalOff);
      await manager.hub.sendAppend({ ...finalOff, eventId: 'evt_off_final_2' });
      assert.equal(
        conn.appends.filter((entry) => String(entry.content) === '任务完成：关闭开关时的最终回执').length,
        2,
        'duplicate final receipts both pass when the switch is off',
      );

      let releaseRun;
      const runGate = new Promise((resolve) => {
        releaseRun = resolve;
      });
      manager.executor.run = () => runGate.then(() => ({ status: 'completed', result: 'done' }));
      delegationCreated(conn, 'dlg-off-approval');
      await waitUntil(() => manager.activeRun !== null, { timeoutMs: 3000, intervalMs: 5 });
      const approvalHandler = fake.listeners.get('approval/request')[0];
      const never = () => new Promise(() => {});
      const p1 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '执行命令' }, never);
      const p2 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'write', reason: '写入文件' }, never);
      await waitUntil(
        () => conn.appends.some((entry) => String(entry.content).includes('需要审批：工具 bash'))
          && conn.appends.some((entry) => String(entry.content).includes('需要审批：工具 write')),
        { timeoutMs: 2000, intervalMs: 5 },
      );
      assert.equal(
        conn.appends.filter((entry) => String(entry.content).startsWith('需要审批：')).length,
        2,
        'both approval notices are emitted when the switch is off',
      );
      for (const entry of [...manager.pendingInteractionsForUi()]) {
        assert.equal(manager.answerInteraction(entry.requestId, { kind: 'approval', outcome: 'allowed-once' }), true);
      }
      releaseRun();
      await Promise.allSettled([p1, p2]);
    });
  } finally {
    setSpeechDedupEnabled(true);
  }
  assert.equal(managerModule.SPEECH_DEDUP_ENABLED, true);
});

test('speech dedupe kill switch: with SPEECH_DEDUP_ENABLED off a same-eventId resend and duplicate text both pass unchanged', async () => {
  setSpeechDedupEnabled(false);
  assert.equal(managerModule.SPEECH_DEDUP_ENABLED, false);
  try {
    await withManager(async ({ manager, conn }) => {
      const frame = {
        kind: 'commentary',
        delegationId: 'dlg-off-same-event',
        eventId: 'evt_off_same_1',
        content: '进度：关闭开关时的同一 eventId',
        status: 'in_progress',
      };
      await manager.hub.sendAppend(frame);
      await manager.hub.sendAppend(frame);
      assert.equal(
        conn.appends.filter((entry) => entry.eventId === frame.eventId).length,
        2,
        'the same eventId is delivered every time when the switch is off',
      );
      await manager.hub.sendAppend({ ...frame, eventId: 'evt_off_same_2' });
      assert.equal(
        conn.appends.filter((entry) => entry.content === frame.content).length,
        3,
        'duplicate content with a new eventId also passes when the switch is off',
      );
    });
  } finally {
    setSpeechDedupEnabled(true);
  }
  assert.equal(managerModule.SPEECH_DEDUP_ENABLED, true);
});
