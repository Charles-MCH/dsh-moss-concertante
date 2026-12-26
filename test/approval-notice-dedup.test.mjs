// Approval/question notice dedupe + immediate status refresh tests.
//
// Covers:
//  - B: the interaction bridge owns specific approval/question announcements;
//       the executor's generic waiting_user hint is suppressed only while the
//       bridge can actually announce, and still fires as the fallback.
//  - C: answering the last pending approval flips waiting_user -> running
//       immediately (before the executor's next sessions.wait returns), while
//       a second pending interaction keeps waiting_user and waiting_credential
//       is never overridden.
//  - D: a Timeline receipt shortly after a priority notice stays silent
//       thinking (autoReceiptSpokenGapMs window).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { createMockDsh, delay, waitUntil } from './helpers/mock-dsh.mjs';
import { startMockMoss } from './helpers/mock-moss-server.mjs';

const {
  GlobalVoiceManager,
  AUTO_RECEIPT_SPOKEN_GAP_MS,
  TIMELINE_RECEIPT_DEDUPE_HINT,
} = await import('../src/manager.ts');
const { InteractionBridge } = await import('../src/interaction.ts');
const { JsonStore } = await import('../src/store.ts');
const { taskToView } = await import('../src/sessions/tools.ts');
const { DEFAULT_PROFILE } = await import('../src/types.ts');

const API_KEY = 'sk-test-moss-key-123456';

const FAST_TIMING = {
  heartbeatIntervalMs: 0,
  heartbeatTimeoutMs: 500,
  connectTimeoutMs: 3000,
  attachTimeoutMs: 3000,
  configureTimeoutMs: 3000,
  voiceTimeoutMs: 1500,
  appendAckTimeoutMs: 2000,
  toolOutputTimeoutMs: 2000,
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

function createFakeCtx(dsh) {
  const credentials = new Map(Object.entries({ MOSS_LIVE_API_KEY: API_KEY }));
  const listeners = new Map();
  const effects = [];
  const rpcHandlers = new Map();
  const logs = [];
  const makeLogger = (level) => (...args) => logs.push({ level, args });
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
    logger: { debug: makeLogger('debug'), info: makeLogger('info'), warn: makeLogger('warn'), error: makeLogger('error') },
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
  return {
    ctx,
    credentials,
    listeners,
    effects,
    rpcHandlers,
    logs,
    emit(event, ...args) {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(...args);
    },
  };
}

class FakeMossConn extends EventEmitter {
  constructor() {
    super();
    this.state = 'idle';
    this.sessionId = null;
    this.sent = [];
  }
  async connect(sessionId) {
    this.sessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'moss-fake-1';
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
    this.sent.push({ ...request });
  }
  async sendDelegationCancel() {
    return true;
  }
  async submitToolResult(callId) {
    return { ok: true, callId };
  }
  sendAudioFrame() {
    return true;
  }
  async verifyVoice() {
    return { ok: true };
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
}

function baseOptions(extra = {}) {
  return {
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1', 's2'] }],
    sessions: [
      { sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000 },
      { sessionId: 's2', title: '另一个会话', cwd: 'D:\\work\\alpha', updatedAt: 2000 },
    ],
    allowed: ['s1'],
    ...extra,
  };
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-approval-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Real manager + real delegation/executor + real MossConnection against the mock MOSS server. */
async function withFullChain(run) {
  const mock = await startMockMoss({ port: 0, apiKey: API_KEY });
  await withTempDir(async (dir) => {
    let manager = null;
    try {
      const dsh = createMockDsh(baseOptions());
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
      await run({ manager, mock, dsh, fake, store });
    } finally {
      if (manager) {
        try {
          await manager.dispose();
        } catch {
          /* ignore */
        }
      }
      await mock.close();
    }
  });
}

/** Minimal Cordis-like waterfall host: registers the bridge's two answerer handlers. */
function makeWaterfallHost() {
  const handlers = new Map();
  const ctx = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
  };
  return {
    ctx,
    handlers,
    dispatch(event, request, next) {
      const handler = handlers.get(event)?.[0];
      assert.ok(handler, `no registered handler for ${event}`);
      return handler(request, next);
    },
  };
}

const never = () => new Promise(() => {});

/* -------------------------------------------------------------------------- */
/* B/C host routing through the real wrappedReport + real InteractionBridge   */
/* -------------------------------------------------------------------------- */

test('approval dedup B/C: bridge-specific approval/question notices suppress the generic waiting_user hint only while announceable; fallback fires without call/with scrub failure; status refresh respects second pending and waiting_credential', async () => {
  await withTempDir(async (dir) => {
    const dsh = createMockDsh(baseOptions());
    const fake = createFakeCtx(dsh);
    const store = new JsonStore({ dataDir: dir });
    const manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      connectionFactory: () => new FakeMossConn(),
      logger: fake.ctx.logger,
      createToolRegistry: () => dsh.tools,
    });
    try {
      await manager.ensureReady();
      manager.settings.allowedSessionIds = ['s1'];
      manager.currentTarget = 's1';
      manager.call = { callId: 'call-dedup', startedAt: 1 };
      manager.callState = 'attached';

      // Capture the real runExecutor context (its wrappedReport is the code under test).
      let capturedContext = null;
      let finishRun = null;
      manager.executor.run = (task, context) => {
        capturedContext = context;
        return new Promise((resolve) => {
          finishRun = resolve;
        });
      };
      const calls = [];
      const task = {
        taskId: 'task-dedup',
        delegationId: 'dlg-dedup',
        targetSessionId: 's1',
        targetTitle: '修复登录',
        objective: '审批去重',
        status: 'running',
        createdAt: 1,
        updatedAt: 1,
        progress: [],
      };
      const runPromise = manager.runExecutor(task, {
        signal: new AbortController().signal,
        reportProgress: (text, opts) => {
          calls.push({ text, opts: opts ? { ...opts } : undefined });
          return true;
        },
        onStatus: () => {},
      });
      await waitUntil(() => manager.activeRun !== null && capturedContext !== null);

      const newEntries = [];
      const offNew = manager.onInteractionNew((entry) => newEntries.push(entry));
      const statusCalls = [];
      const originalReportActiveStatus = manager.delegation.reportActiveStatus.bind(manager.delegation);
      manager.delegation.reportActiveStatus = (status, detail) => {
        statusCalls.push([status, detail]);
        return originalReportActiveStatus(status, detail);
      };

      const genericText = '需要你处理（权限审批）：目标会话正在等待你的回答或审批，任务尚未完成。';
      const genericOpts = { spoken: true, priority: true, noticeKind: 'waiting_user' };
      const approvalHandler = fake.listeners.get('approval/request')[0];
      const questionHandler = fake.listeners.get('user-questions/request')[0];
      const never = () => new Promise(() => {});
      try {
        /* ---- active call + first approval: specific notice only ---- */
        const p1 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '执行命令' }, never);
        assert.equal(calls.length, 1, 'bridge announces the concrete approval once');
        const req1 = newEntries.at(-1);
        assert.equal(req1.kind, 'approval');
        assert.deepEqual(calls[0].opts, {
          spoken: true,
          priority: true,
          noticeKind: 'approval',
          noticeKey: `interaction:approval:${req1.requestId}`,
        });
        assert.match(calls[0].text, /需要审批：工具 bash 请求执行（执行命令）/);
        assert.equal(calls[0].text.includes('需要你处理'), false);
        // The generic executor hint is dropped at the Host wrapper while the bridge owns the approval.
        assert.equal(capturedContext.reportProgress(genericText, genericOpts), false, 'generic waiting_user hint must be suppressed while the bridge owns the approval');
        assert.equal(calls.length, 1);

        /* ---- second approval while the first is still pending: its own notice ---- */
        const p2 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'write', reason: '写入文件' }, never);
        assert.equal(calls.length, 2, 'a second approval request gets its own single notice');
        const req2 = newEntries.at(-1);
        assert.equal(calls[1].opts.noticeKey, `interaction:approval:${req2.requestId}`);
        assert.notEqual(calls[1].opts.noticeKey, calls[0].opts.noticeKey);
        assert.match(calls[1].text, /需要审批：工具 write 请求执行（写入文件）/);
        assert.equal(capturedContext.reportProgress(genericText, genericOpts), false);
        assert.equal(calls.length, 2);
        assert.equal(manager.pendingInteractionsForUi().length, 2);

        /* ---- C: first answer with a second pending keeps waiting_user ---- */
        task.status = 'waiting_user';
        statusCalls.length = 0;
        assert.equal(manager.answerInteraction(req1.requestId, { kind: 'approval', outcome: 'allowed-once' }), true);
        assert.equal(statusCalls.length, 0, 'a second pending approval keeps waiting_user (no running refresh)');
        assert.equal(task.status, 'waiting_user');
        assert.equal(manager.bridge.hasPendingForSession('s1'), true);
        await p1;

        /* ---- C: resolving the last approval never overrides waiting_credential ---- */
        task.status = 'waiting_credential';
        statusCalls.length = 0;
        assert.equal(manager.answerInteraction(req2.requestId, { kind: 'approval', outcome: 'allowed-once' }), true);
        assert.equal(statusCalls.length, 0, 'waiting_credential is not overridden by an approval resolution');
        assert.equal(task.status, 'waiting_credential');
        await p2;

        /* ---- C: resolving the last pending approval calls reportActiveStatus(running, interaction-resolved:<id>) ---- */
        const p3 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'read', reason: '读取文件' }, never);
        const req3 = newEntries.at(-1);
        task.status = 'waiting_user';
        statusCalls.length = 0;
        assert.equal(manager.answerInteraction(req3.requestId, { kind: 'approval', outcome: 'allowed-once' }), true);
        assert.deepEqual(statusCalls, [['running', `interaction-resolved:${req3.requestId}`]]);
        await p3;

        /* ---- generic hint becomes the fallback again once no record is pending ---- */
        const beforeFallback = calls.length;
        assert.equal(capturedContext.reportProgress(genericText, genericOpts), true, 'generic waiting_user hint fires when the bridge owns no pending record');
        assert.equal(calls.length, beforeFallback + 1);
        assert.equal(calls.at(-1).opts.noticeKind, 'waiting_user');
        assert.equal(calls.at(-1).opts.noticeKey, undefined);
        assert.ok(calls.at(-1).text.includes('需要你处理（权限审批）'));

        /* ---- question kind: same suppression, specific question speech remains ---- */
        const beforeQuestion = calls.length;
        const qPromise = questionHandler(
          { questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '继续' }, { label: '停止' }] }], agent: { session: { id: 's1' } } },
          never,
        );
        assert.equal(calls.length, beforeQuestion + 1);
        const qEntry = newEntries.at(-1);
        assert.equal(qEntry.kind, 'question');
        assert.equal(calls.at(-1).opts.noticeKind, 'question');
        assert.equal(calls.at(-1).opts.noticeKey, `interaction:question:${qEntry.requestId}`);
        assert.ok(calls.at(-1).text.includes('需要用户回答的问题'));
        assert.equal(capturedContext.reportProgress(genericText, genericOpts), false, 'generic waiting_user hint is suppressed for a bridge-announced question too');
        assert.equal(calls.length, beforeQuestion + 1);
        assert.equal(manager.answerInteraction(qEntry.requestId, { kind: 'question', answers: [{ id: 'q1', selected: ['继续'] }] }), true);
        assert.deepEqual(await qPromise, { answers: [{ id: 'q1', selected: ['继续'] }] });
        assert.equal(capturedContext.reportProgress(genericText, genericOpts), true, 'generic hint returns after the question resolved');

        /* ---- no active call: bridge cannot announce -> generic fallback ---- */
        const beforeNoCall = calls.length;
        const p4 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '等待时挂断' }, never);
        const req4 = newEntries.at(-1);
        assert.equal(calls.length, beforeNoCall + 1);
        assert.equal(calls.at(-1).opts.noticeKey, `interaction:approval:${req4.requestId}`);
        assert.equal(manager.bridge.hasAnnounceablePending('s1'), true);
        manager.call = null;
        manager.callState = 'idle';
        assert.equal(manager.bridge.hasAnnounceablePending('s1'), false, 'no active call -> nothing announceable');
        assert.equal(manager.bridge.hasPendingForSession('s1'), true, 'hasPendingForSession deliberately ignores binding');
        const noCallResult = capturedContext.reportProgress(genericText, genericOpts);
        assert.equal(noCallResult, true, 'generic waiting_user hint is the fallback without an active call');
        assert.equal(calls.length, beforeNoCall + 2);
        assert.equal(calls.at(-1).opts.noticeKind, 'waiting_user');
        // No other session is affected.
        assert.equal(manager.bridge.hasPendingForSession('s2'), false);
        // Reconnect and answer so the pending map is empty before the scrub-failure scenario.
        manager.call = { callId: 'call-dedup-2', startedAt: 2 };
        manager.callState = 'attached';
        assert.equal(manager.answerInteraction(req4.requestId, { kind: 'approval', outcome: 'allowed-once' }), true);
        await p4;
        assert.equal(manager.bridge.hasPendingForSession('s1'), false);

        /* ---- interaction scrub failure: fail-closed bridge + generic fallback ---- */
        task.status = 'running';
        const originalScrubText = manager.bridge.scrubTextFn;
        manager.bridge.scrubTextFn = () => {
          throw new Error('scrub down');
        };
        try {
          const beforeScrubFailure = calls.length;
          const p5 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '脱敏失败' }, never);
          const req5 = newEntries.at(-1);
          assert.equal(calls.length, beforeScrubFailure, 'a scrub-failed request is never announced');
          assert.equal(manager.bridge.hasPendingForSession('s1'), true, 'the request is still pending locally');
          assert.equal(manager.bridge.hasAnnounceablePending('s1'), false, 'scrub-failed record is never announceable');
          const scrubFallback = capturedContext.reportProgress(`${genericText}（scrub）`, genericOpts);
          assert.equal(scrubFallback, true, 'generic waiting_user hint still fires when bridge scrubbing failed');
          assert.equal(calls.length, beforeScrubFailure + 1);
          manager.bridge.scrubTextFn = originalScrubText;
          assert.equal(manager.answerInteraction(req5.requestId, { kind: 'approval', outcome: 'allowed-once' }), true);
          await p5;
        } finally {
          manager.bridge.scrubTextFn = originalScrubText;
        }
      } finally {
        offNew();
      }

      /* ---- unregistered bridge has neither pending records nor announceable notices ---- */
      const unregistered = new InteractionBridge({ hasActiveCall: () => true, isVoiceTarget: () => true });
      try {
        assert.equal(unregistered.registered, false);
        assert.equal(unregistered.hasAnnounceablePending('s1'), false);
        assert.equal(unregistered.hasPendingForSession('s1'), false);
      } finally {
        unregistered.dispose();
      }

      finishRun({ status: 'completed', result: 'done' });
      await runPromise;
      assert.equal(manager.activeRun, null);
    } finally {
      await manager.dispose();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* B/C/D full chain: real manager + real delegation + real executor + mock MOSS */
/* -------------------------------------------------------------------------- */

test('approval dedup full chain: two pending approvals each announce once (concrete hint only, no generic 需要你处理); Timeline receipt after a priority notice stays thinking; last approval flips status to running before the next wait returns and emits task-updated', async () => {
  await withFullChain(async ({ manager, mock, dsh, fake }) => {
    const comments = () => mock.received('session.commentary.append').map((entry) => String(entry.frame.content));
    const thinking = () => mock.received('session.thinking.append').map((entry) => String(entry.frame.content));
    const allAppends = () => [...thinking(), ...comments()];
    const countMatching = (list, re) => list.filter((text) => re.test(text)).length;
    const findTask = (delegationId) => [...manager.delegation.tasksById.values()].find((task) => task.delegationId === delegationId);

    let turnRef = null;
    let scriptError = null;
    dsh.onPrompt(({ sessionId, requestId }) => {
      if (sessionId !== 's1') return;
      try {
        turnRef = dsh.startTurn('s1', { rpcId: requestId });
        dsh.userMessage('s1', { rpcId: requestId });
        const approvalHandler = fake.listeners.get('approval/request')[0];
        // Two approvals requested by the target turn; each next() stays pending
        // and is settled by the phone/PC answer path through the bridge.
        approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '执行命令' }, () => new Promise(() => {}));
        approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'write', reason: '写入文件' }, () => new Promise(() => {}));
        dsh.setPendingInput('s1', ['approval']);
      } catch (error) {
        scriptError = error;
      }
    });

    mock.injectDelegation({
      delegation: { id: 'dlg-approval-full', target: 'client', type: 'delegation' },
      objective: '审批去重全链路',
      purpose: 'task',
    });

    await waitUntil(() => {
      const cs = comments();
      return cs.some((text) => text.includes('需要审批：工具 bash')) && cs.some((text) => text.includes('需要审批：工具 write'));
    }, { timeoutMs: 6000, intervalMs: 10 });
    assert.equal(scriptError, null, scriptError?.stack ?? '');
    await waitUntil(() => findTask('dlg-approval-full')?.status === 'waiting_user', { timeoutMs: 3000, intervalMs: 5 });
    const approvalTask = findTask('dlg-approval-full');
    // Give any (buggy) generic notice a chance to be persisted/sent before asserting absence.
    await delay(30);

    // Each approval request got exactly one specific commentary; the generic
    // executor waiting hint ("需要你处理（权限审批）") was never produced at all.
    assert.equal(countMatching(comments(), /需要审批：工具 bash/), 1);
    assert.equal(countMatching(comments(), /需要审批：工具 write/), 1);
    assert.equal(allAppends().some((text) => text.includes('需要你处理')), false, 'generic waiting_user hint must not reach MOSS while the bridge owns the pending approvals');
    assert.equal(approvalTask.progress.some((entry) => entry.text.includes('需要你处理')), false, 'generic waiting_user hint must not be recorded in task.progress either');

    // A: re-announcing the SAME requestId with different wording is dropped by noticeKey.
    const pendingList = manager.pendingInteractionsForUi();
    assert.equal(pendingList.length, 2);
    const req1 = pendingList.find((entry) => entry.toolName === 'bash').requestId;
    const req2 = pendingList.find((entry) => entry.toolName === 'write').requestId;
    const commentCountBeforeDuplicate = comments().length;
    assert.equal(
      manager.announceApproval({ requestId: req1, sessionId: 's1', toolName: 'bash', reason: '重复调用（文本不同）' }),
      false,
      'the same requestId cannot produce a second priority commentary',
    );
    await delay(30);
    assert.equal(comments().length, commentCountBeforeDuplicate, 'no duplicate commentary frame reached MOSS');

    // D: Timeline receipt right after the priority notice stays silent thinking
    // inside autoReceiptSpokenGapMs (default 8000ms).
    const lastSpoken = manager.delegation.lastSpokenProgressAt(approvalTask.taskId);
    assert.equal(typeof lastSpoken, 'number', 'the priority approval notice advanced lastSpokenProgressAt');
    assert.ok(Date.now() - lastSpoken < AUTO_RECEIPT_SPOKEN_GAP_MS, 'still inside the 8s auto-receipt window');
    const receiptText = '[Timeline] 审批等待期间的任务回执';
    assert.equal(manager.reportTimelineProgress(receiptText), true);
    await waitUntil(() => thinking().some((text) => text.includes(receiptText)), { timeoutMs: 2000, intervalMs: 10 });
    assert.equal(comments().some((text) => text.includes(receiptText)), false, 'a Timeline receipt inside the window after a priority notice never upgrades to commentary');
    const receiptAppend = mock.received('session.thinking.append').find((entry) => String(entry.frame.content).includes(receiptText));
    assert.ok(receiptAppend, 'the receipt was appended as silent thinking');
    assert.ok(String(receiptAppend.frame.content).endsWith(TIMELINE_RECEIPT_DEDUPE_HINT));

    // C: answer path with two pending approvals, then the last one.
    const emittedStatuses = [];
    manager.delegation.on('task-updated', (updated) => {
      if (updated.taskId === approvalTask.taskId) emittedStatuses.push(updated.status);
    });
    emittedStatuses.length = 0;
    assert.equal(manager.answerInteraction(req1, { kind: 'approval', outcome: 'allowed-once' }), true);
    assert.equal(approvalTask.status, 'waiting_user', 'one remaining pending approval keeps waiting_user');
    assert.equal(emittedStatuses.includes('running'), false, 'no running task-updated while a second approval is pending');
    assert.equal(manager.bridge.hasPendingForSession('s1'), true);
    // The executor has not observed the resolution yet: the target still
    // reports the pending approval input and the next wait has not cleared it.
    assert.deepEqual(dsh.record('s1').pendingInput, ['approval']);

    emittedStatuses.length = 0;
    assert.equal(manager.answerInteraction(req2, { kind: 'approval', outcome: 'allowed-once' }), true);
    // Synchronous checks: before any further sessions.wait can return.
    assert.equal(approvalTask.status, 'running', 'the last approval flips waiting_user -> running immediately');
    assert.ok(emittedStatuses.includes('running'), 'task-updated(running) is emitted immediately');
    assert.equal(taskToView(approvalTask).status, 'running', 'concertante_voice_tasks view already reports running');
    assert.equal(manager.bridge.hasPendingForSession('s1'), false);
    assert.deepEqual(dsh.record('s1').pendingInput, ['approval'], 'status changed before the target session state / next wait changed');

    // Finish the target turn: the executor still converges to completed.
    dsh.setPendingInput('s1', []);
    dsh.emit('s1', 'approval/decided', { id: 'approval-1', outcome: 'allowed-once' });
    dsh.assistantMessage('s1', { turn: turnRef, text: '两个审批已通过，任务完成。' });
    dsh.endTurn('s1', { turn: turnRef });
    await waitUntil(() => approvalTask.status === 'completed', { timeoutMs: 4000, intervalMs: 10 });
    assert.equal(approvalTask.result, '两个审批已通过，任务完成。');
    assert.equal(allAppends().some((text) => text.includes('需要你处理')), false, 'no generic waiting hint appears at any point of the approval flow');
  });
});

test('approval dedup full chain question: bridge question announcement suppresses the generic waiting_user hint (no 需要你处理), re-announcement of the same requestId is dropped, answer completes the task', async () => {
  await withFullChain(async ({ manager, mock, dsh, fake }) => {
    const comments = () => mock.received('session.commentary.append').map((entry) => String(entry.frame.content));
    const allAppends = () => [...mock.received('session.thinking.append'), ...mock.received('session.commentary.append')].map((entry) => String(entry.frame.content));
    const findTask = (delegationId) => [...manager.delegation.tasksById.values()].find((task) => task.delegationId === delegationId);

    let turnRef = null;
    let questionPromise = null;
    let scriptError = null;
    dsh.onPrompt(({ sessionId, requestId }) => {
      if (sessionId !== 's1') return;
      try {
        turnRef = dsh.startTurn('s1', { rpcId: requestId });
        dsh.userMessage('s1', { rpcId: requestId });
        const questionHandler = fake.listeners.get('user-questions/request')[0];
        questionPromise = questionHandler(
          { questions: [{ id: 'q1', question: '继续部署吗？', options: [{ label: '继续' }, { label: '停止' }] }], agent: { session: { id: 's1' } } },
          () => new Promise(() => {}),
        );
        dsh.setPendingInput('s1', ['question']);
      } catch (error) {
        scriptError = error;
      }
    });

    mock.injectDelegation({
      delegation: { id: 'dlg-question-full', target: 'client', type: 'delegation' },
      objective: '提问去重全链路',
      purpose: 'task',
    });

    await waitUntil(() => comments().some((text) => text.includes('需要用户回答的问题')), { timeoutMs: 6000, intervalMs: 10 });
    assert.equal(scriptError, null, scriptError?.stack ?? '');
    await waitUntil(() => findTask('dlg-question-full')?.status === 'waiting_user', { timeoutMs: 3000, intervalMs: 5 });
    const questionTask = findTask('dlg-question-full');
    await delay(30);

    assert.equal(comments().filter((text) => text.includes('需要用户回答的问题')).length, 1);
    assert.ok(comments().some((text) => text.includes('继续部署吗？')));
    assert.equal(allAppends().some((text) => text.includes('需要你处理')), false, 'generic waiting_user hint (提问回答) must not reach MOSS');
    assert.equal(questionTask.progress.some((entry) => entry.text.includes('需要你处理')), false, 'generic waiting_user hint must not be recorded in task.progress');

    const entry = manager.pendingInteractionsForUi().find((item) => item.kind === 'question');
    assert.ok(entry);
    const commentCountBeforeDuplicate = comments().length;
    assert.equal(
      manager.announceQuestion({ requestId: entry.requestId, sessionId: 's1', questions: [{ id: 'q1', question: '同一请求的不同文案？' }] }),
      false,
      'the same question requestId cannot produce a second priority commentary',
    );
    await delay(30);
    assert.equal(comments().length, commentCountBeforeDuplicate, 'no duplicate question commentary frame reached MOSS');

    assert.equal(manager.answerInteraction(entry.requestId, { kind: 'question', answers: [{ id: 'q1', selected: ['继续'] }] }), true);
    assert.deepEqual(await questionPromise, { answers: [{ id: 'q1', selected: ['继续'] }] });
    dsh.setPendingInput('s1', []);
    dsh.toolResult('s1', { turn: turnRef });
    dsh.assistantMessage('s1', { turn: turnRef, text: '提问已回答，任务完成。' });
    dsh.endTurn('s1', { turn: turnRef });
    await waitUntil(() => questionTask.status === 'completed', { timeoutMs: 4000, intervalMs: 10 });
    assert.equal(questionTask.result, '提问已回答，任务完成。');
    assert.equal(allAppends().some((text) => text.includes('需要你处理')), false);
  });
});

/* -------------------------------------------------------------------------- */
/* L2: announced flag — a pending record is announceable only if its own      */
/* concrete notice was really accepted by the voice path                     */
/* -------------------------------------------------------------------------- */

test('L2 interaction bridge: a pending approval is announceable only after announceApproval returned true; missing callback / false / undefined / throw / rejection keep announced=false while the request stays pending for the UI', async () => {
  const cases = [
    { name: 'missing announceApproval', opts: {}, announcedCalls: 0 },
    { name: 'announceApproval returns false', opts: { announceApproval: () => false }, announcedCalls: 1 },
    { name: 'announceApproval returns undefined', opts: { announceApproval: () => undefined }, announcedCalls: 1 },
    { name: 'announceApproval throws', opts: { announceApproval: () => { throw new Error('boom'); } }, announcedCalls: 1 },
    { name: 'announceApproval rejects', opts: { announceApproval: () => Promise.reject(new Error('nope')) }, announcedCalls: 1 },
  ];
  for (const c of cases) {
    const host = makeWaterfallHost();
    let announceCalls = 0;
    const announceApproval = c.opts.announceApproval
      ? (...args) => { announceCalls += 1; return c.opts.announceApproval(...args); }
      : undefined;
    const bridge = new InteractionBridge({
      ctx: host.ctx,
      hasActiveCall: () => true,
      isVoiceTarget: () => true,
      ...(announceApproval ? { announceApproval } : {}),
    });
    try {
      const pending = host.dispatch(
        'approval/request',
        { agent: { session: { id: 's1' } }, toolName: 'bash', reason: '同文审批' },
        never,
      );
      await delay(5);
      assert.equal(announceCalls, c.announcedCalls, c.name);
      assert.equal(bridge.hasPendingForSession('s1'), true, `${c.name}: the request is still pending (PC/phone card exists)`);
      assert.equal(bridge.pendingForUi().length, 1, `${c.name}: UI still lists the pending approval`);
      assert.equal(bridge.hasAnnounceablePending('s1'), false, `${c.name}: the generic waiting_user hint must stay as fallback`);
      const requestId = bridge.pendingForUi()[0].requestId;
      assert.equal(bridge.answer(requestId, { outcome: 'allowed-once' }).accepted, true);
      assert.equal(await pending, 'allowed-once');
    } finally {
      bridge.dispose();
    }
  }

  // Positive control: announceApproval returns true -> the record is announceable immediately.
  const host = makeWaterfallHost();
  const bridge = new InteractionBridge({
    ctx: host.ctx,
    hasActiveCall: () => true,
    isVoiceTarget: () => true,
    announceApproval: () => true,
  });
  try {
    const pending = host.dispatch(
      'approval/request',
      { agent: { session: { id: 's1' } }, toolName: 'bash', reason: '已播报' },
      never,
    );
    assert.equal(bridge.hasAnnounceablePending('s1'), true, 'accepted concrete notice -> announceable (synchronously)');
    assert.equal(bridge.hasPendingForSession('s1'), true);
    const requestId = bridge.pendingForUi()[0].requestId;
    assert.equal(bridge.answer(requestId, { outcome: 'allowed-once' }).accepted, true);
    await pending;
    assert.equal(bridge.hasAnnounceablePending('s1'), false, 'resolved request is no longer announceable');
    assert.equal(bridge.hasPendingForSession('s1'), false);
  } finally {
    bridge.dispose();
  }
});

test('L2 waiting_user fallback (real Host wrapper + real bridge): bridge has a pending approval whose concrete notice was NOT accepted because activeRun is empty -> hasAnnounceablePending is false and the generic waiting_user hint is emitted; with an active run the notice is accepted and suppresses the generic hint', async () => {
  await withTempDir(async (dir) => {
    const dsh = createMockDsh(baseOptions());
    const fake = createFakeCtx(dsh);
    const store = new JsonStore({ dataDir: dir });
    const manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      connectionFactory: () => new FakeMossConn(),
      logger: fake.ctx.logger,
      createToolRegistry: () => dsh.tools,
    });
    try {
      await manager.ensureReady();
      manager.settings.allowedSessionIds = ['s1'];
      manager.currentTarget = 's1';
      manager.call = { callId: 'call-l2', startedAt: 1 };
      manager.callState = 'attached';

      let capturedContext = null;
      let finishRun = null;
      manager.executor.run = (task, context) => {
        capturedContext = context;
        return new Promise((resolve) => {
          finishRun = resolve;
        });
      };
      const calls = [];
      const task = {
        taskId: 'task-l2',
        delegationId: 'dlg-l2',
        targetSessionId: 's1',
        targetTitle: '修复登录',
        objective: '等待审批兜底',
        status: 'running',
        createdAt: 1,
        updatedAt: 1,
        progress: [],
      };
      const runPromise = manager.runExecutor(task, {
        signal: new AbortController().signal,
        reportProgress: (text, opts) => {
          calls.push({ text, opts: opts ? { ...opts } : undefined });
          return true;
        },
        onStatus: () => {},
      });
      await waitUntil(() => manager.activeRun !== null && capturedContext !== null);

      const newEntries = [];
      const offNew = manager.onInteractionNew((entry) => newEntries.push(entry));
      const approvalHandler = fake.listeners.get('approval/request')[0];
      const genericText = '需要你处理（权限审批）：目标会话正在等待你的回答或审批，任务尚未完成。';
      const genericOpts = { spoken: true, priority: true, noticeKind: 'waiting_user' };
      try {
        /* ---- pending approval, announce NOT accepted (no active run) ---- */
        const savedRun = manager.activeRun;
        manager.activeRun = null;
        try {
          const p = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '同文审批' }, never);
          const req = newEntries.at(-1);
          assert.equal(req.kind, 'approval');
          assert.equal(calls.length, 0, 'no concrete commentary was emitted while no run is active');
          assert.equal(manager.bridge.hasPendingForSession('s1'), true, 'the approval record is still pending (card exists on PC/phone)');
          assert.equal(manager.pendingInteractionsForUi().length, 1);
          assert.equal(manager.bridge.hasAnnounceablePending('s1'), false, 'pending but not announced -> NOT announceable');
          // The executor's generic waiting_user hint must go through as fallback.
          assert.equal(capturedContext.reportProgress(genericText, genericOpts), true, 'generic waiting_user hint fires when the concrete notice was not accepted');
          assert.equal(calls.length, 1);
          assert.equal(calls[0].text, genericText);
          assert.equal(calls[0].opts.noticeKind, 'waiting_user');
          assert.equal(manager.answerInteraction(req.requestId, { kind: 'approval', outcome: 'allowed-once' }), true);
          await p;
        } finally {
          manager.activeRun = savedRun;
        }
        assert.equal(manager.bridge.hasPendingForSession('s1'), false);

        /* ---- same text again, now with an active run: accepted -> suppresses generic ---- */
        const p2 = approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '同文审批' }, never);
        const req2 = newEntries.at(-1);
        assert.equal(calls.length, 2, 'the concrete approval notice is emitted once');
        assert.equal(calls[1].opts.noticeKind, 'approval');
        assert.equal(calls[1].opts.noticeKey, `interaction:approval:${req2.requestId}`);
        assert.equal(manager.bridge.hasAnnounceablePending('s1'), true, 'accepted concrete notice -> announceable');
        assert.equal(capturedContext.reportProgress(genericText, genericOpts), false, 'generic hint is suppressed only now');
        assert.equal(calls.length, 2);
        assert.equal(manager.answerInteraction(req2.requestId, { kind: 'approval', outcome: 'allowed-once' }), true);
        await p2;
      } finally {
        offNew();
      }
      finishRun({ status: 'completed', result: 'done' });
      await runPromise;
      assert.equal(manager.activeRun, null);
    } finally {
      await manager.dispose();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* L3: resolving the last pending QUESTION also refreshes the task status     */
/* -------------------------------------------------------------------------- */

test('L3 status refresh (question): resolving the last pending question flips waiting_user -> running immediately; a second pending question keeps waiting_user; waiting_credential is never overridden', async () => {
  await withTempDir(async (dir) => {
    const dsh = createMockDsh(baseOptions());
    const fake = createFakeCtx(dsh);
    const store = new JsonStore({ dataDir: dir });
    const manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      connectionFactory: () => new FakeMossConn(),
      logger: fake.ctx.logger,
      createToolRegistry: () => dsh.tools,
    });
    try {
      await manager.ensureReady();
      manager.settings.allowedSessionIds = ['s1'];
      manager.currentTarget = 's1';
      manager.call = { callId: 'call-l3', startedAt: 1 };
      manager.callState = 'attached';

      let capturedContext = null;
      let finishRun = null;
      manager.executor.run = (task, context) => {
        capturedContext = context;
        return new Promise((resolve) => {
          finishRun = resolve;
        });
      };
      const task = {
        taskId: 'task-l3',
        delegationId: 'dlg-l3',
        targetSessionId: 's1',
        targetTitle: '修复登录',
        objective: '问题解决后刷新状态',
        status: 'running',
        createdAt: 1,
        updatedAt: 1,
        progress: [],
      };
      const runPromise = manager.runExecutor(task, {
        signal: new AbortController().signal,
        reportProgress: () => true,
        onStatus: () => {},
      });
      await waitUntil(() => manager.activeRun !== null && capturedContext !== null);

      const newEntries = [];
      const offNew = manager.onInteractionNew((entry) => newEntries.push(entry));
      const statusCalls = [];
      const originalReportActiveStatus = manager.delegation.reportActiveStatus.bind(manager.delegation);
      manager.delegation.reportActiveStatus = (status, detail) => {
        statusCalls.push([status, detail]);
        return originalReportActiveStatus(status, detail);
      };
      const questionHandler = fake.listeners.get('user-questions/request')[0];
      const ask = (id, text) => questionHandler(
        { questions: [{ id, question: text, options: [{ label: '继续' }, { label: '停止' }] }], agent: { session: { id: 's1' } } },
        never,
      );
      try {
        const q1 = ask('q1', '继续部署吗？');
        const e1 = newEntries.at(-1);
        const q2 = ask('q2', '再确认一次吗？');
        const e2 = newEntries.at(-1);
        assert.equal(e1.kind, 'question');
        assert.equal(e2.kind, 'question');
        assert.notEqual(e1.requestId, e2.requestId);

        /* ---- first of two pending questions: still waiting_user ---- */
        task.status = 'waiting_user';
        statusCalls.length = 0;
        assert.equal(manager.answerInteraction(e1.requestId, { kind: 'question', answers: [{ id: 'q1', selected: ['继续'] }] }), true);
        assert.equal(statusCalls.length, 0, 'a second pending question keeps waiting_user');
        assert.equal(task.status, 'waiting_user');
        assert.equal(manager.bridge.hasPendingForSession('s1'), true);
        await q1;

        /* ---- last pending question resolves: immediate running refresh ---- */
        task.status = 'waiting_user';
        statusCalls.length = 0;
        assert.equal(manager.answerInteraction(e2.requestId, { kind: 'question', answers: [{ id: 'q2', selected: ['继续'] }] }), true);
        assert.deepEqual(statusCalls, [['running', `interaction-resolved:${e2.requestId}`]], 'question resolution refreshes the active task status');
        assert.equal(manager.bridge.hasPendingForSession('s1'), false);
        await q2;

        /* ---- waiting_credential is never overridden ---- */
        const q3 = ask('q3', '凭据保存后还继续吗？');
        const e3 = newEntries.at(-1);
        task.status = 'waiting_credential';
        statusCalls.length = 0;
        assert.equal(manager.answerInteraction(e3.requestId, { kind: 'question', answers: [{ id: 'q3', selected: ['继续'] }] }), true);
        assert.equal(statusCalls.length, 0, 'waiting_credential stays untouched by a question resolution');
        assert.equal(task.status, 'waiting_credential');
        await q3;
      } finally {
        offNew();
      }
      finishRun({ status: 'completed', result: 'done' });
      await runPromise;
      assert.equal(manager.activeRun, null);
    } finally {
      await manager.dispose();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* L2 full chain: a concrete notice whose Outbox append FAILS is not announced */
/* and the generic waiting_user hint still reaches the user exactly once       */
/* -------------------------------------------------------------------------- */

test('L2 full chain: an approval commentary whose outbox.append fails must not leave the wait silent — the generic waiting_user hint is spoken (exactly once) and the request stays pending', async () => {
  await withFullChain(async ({ manager, mock, dsh, fake, store }) => {
    const comments = () => mock.received('session.commentary.append').map((entry) => String(entry.frame.content));
    const findTask = (delegationId) => [...manager.delegation.tasksById.values()].find((task) => task.delegationId === delegationId);

    const originalAppend = store.append.bind(store);
    let failedBash = false;
    store.append = async (frame) => {
      if (
        frame
        && frame.kind === 'commentary'
        && typeof frame.content === 'string'
        && frame.content.includes('bash')
        && !failedBash
      ) {
        failedBash = true;
        throw new Error('simulated outbox append failure');
      }
      return originalAppend(frame);
    };

    let turnRef = null;
    let scriptError = null;
    dsh.onPrompt(({ sessionId, requestId }) => {
      if (sessionId !== 's1') return;
      try {
        turnRef = dsh.startTurn('s1', { rpcId: requestId });
        dsh.userMessage('s1', { rpcId: requestId });
        const approvalHandler = fake.listeners.get('approval/request')[0];
        approvalHandler({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '执行命令' }, () => new Promise(() => {}));
        dsh.setPendingInput('s1', ['approval']);
      } catch (error) {
        scriptError = error;
      }
    });

    mock.injectDelegation({
      delegation: { id: 'dlg-l2-append-fail', target: 'client', type: 'delegation' },
      objective: '审批通知持久化失败兜底',
      purpose: 'task',
    });

    // Old buggy behaviour: announceApproval returned true synchronously, the
    // record stayed announced=true after the append failed, the generic hint
    // was suppressed forever -> nothing was ever spoken for this approval.
    await waitUntil(() => comments().some((text) => text.includes('需要你处理')), { timeoutMs: 6000, intervalMs: 10 });
    assert.equal(scriptError, null, scriptError?.stack ?? '');
    assert.equal(failedBash, true, 'the concrete bash approval commentary was attempted and its append failed');
    await waitUntil(() => findTask('dlg-l2-append-fail')?.status === 'waiting_user', { timeoutMs: 3000, intervalMs: 5 });
    await delay(40);

    assert.equal(comments().some((text) => text.includes('需要审批：工具 bash')), false, 'the concrete notice never reached MOSS (append failed)');
    assert.equal(
      comments().filter((text) => text.includes('需要你处理')).length,
      1,
      'the generic waiting_user fallback is spoken exactly once',
    );
    const pending = manager.pendingInteractionsForUi();
    assert.equal(pending.length, 1, 'the approval stays pending for the PC/phone UI');
    assert.equal(manager.bridge.hasAnnounceablePending('s1'), false, 'a notice whose append failed is NOT announceable');
    assert.equal(manager.bridge.hasPendingForSession('s1'), true);
    assert.equal(findTask('dlg-l2-append-fail').progress.some((entry) => entry.text.includes('需要你处理')), true, 'the fallback was recorded in task.progress');

    // Resolve the approval: the task completes and the fallback is not re-spoken.
    assert.equal(manager.answerInteraction(pending[0].requestId, { kind: 'approval', outcome: 'allowed-once' }), true);
    dsh.setPendingInput('s1', []);
    dsh.emit('s1', 'approval/decided', { id: 'approval-1', outcome: 'allowed-once' });
    dsh.assistantMessage('s1', { turn: turnRef, text: '审批已通过，任务完成。' });
    dsh.endTurn('s1', { turn: turnRef });
    await waitUntil(() => findTask('dlg-l2-append-fail')?.status === 'completed', { timeoutMs: 4000, intervalMs: 10 });
    await delay(40);
    assert.equal(comments().filter((text) => text.includes('需要你处理')).length, 1, 'no duplicate fallback after the approval resolved');
    assert.equal(comments().filter((text) => text.includes('需要审批：工具 bash')).length, 0);
  });
});
