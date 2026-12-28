import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDsh, delay, waitUntil } from './helpers/mock-dsh.mjs';

const execMod = await import('../src/executor/task-executor.ts');
const trackerMod = await import('../src/executor/turn-tracker.ts');
const toolsMod = await import('../src/sessions/tools.ts');
const {
  TaskExecutor,
  progressSourcePrefix,
  buildTaskPrompt,
  clampProgressBody,
  buildWaitingUserNotice,
  shortRef,
  VOICE_PROGRESS_TOOL_NAME,
  VOICE_PROGRESS_DESCRIPTION,
} = execMod;
const {
  TurnTracker,
  classifyTurn,
  isForeignUserSource,
  isOwnUserSource,
  extractTextFromContent,
  extractAssistantContent,
  contentHasToolCall,
  clampCodePoints,
  boundOutcome,
  MAX_RESULT_CHARS,
  MAX_UNCERTAINTY_CHARS,
  INTERNAL_CONTEXT_SOURCE_KINDS,
  RESULT_ATTRIBUTION_WARNING,
} = trackerMod;
const { dsh_session_create, dsh_session_select } = toolsMod;

const UUID1 = '11111111-2222-4333-8444-555555555555';
const UUID2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function basicOptions(extra = {}) {
  return {
    allowed: ['s1', 's2'],
    sessions: [
      { sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000 },
      { sessionId: 's2', title: '另一个会话', cwd: 'D:\\work\\alpha', updatedAt: 2000 },
    ],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1', 's2'] }],
    ...extra,
  };
}

function makeExecutor(dsh, extra = {}) {
  return new TaskExecutor({
    ...dsh.executorDeps(),
    randomUUID: () => UUID1,
    pickupGraceMs: 15,
    pollIntervalMs: 5,
    catchUpTimeoutMs: 300,
    cancelGraceMs: 80,
    ...extra,
  });
}

function startTask(dsh, executor, overrides = {}) {
  const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '修复登录超时', ...overrides });
  const rec = dsh.runRecorder();
  const promise = executor.run(task, rec.options);
  return { task, rec, promise };
}

/** Drive a standard single-turn scenario: startTurn → own user/message → script → endTurn. */
async function runScript(script, config = {}) {
  const dsh = createMockDsh(basicOptions(config.mock));
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId, ...(config.startTurn ?? {}) });
    if (config.ownMessage !== false) dsh.userMessage(sessionId, { rpcId: requestId, text: 'prompt' });
    script({ dsh, sessionId, turn, requestId });
  });
  const executor = makeExecutor(dsh, config.executor);
  const taskOverrides = { targetSessionId: config.targetSessionId ?? 's1', ...(config.task ?? {}) };
  const { task, rec, promise } = startTask(dsh, executor, taskOverrides);
  const res = await promise;
  return { dsh, executor, task, rec, res };
}

/* -------------------------------------------------------------------------- */
/* target validation                                                          */
/* -------------------------------------------------------------------------- */

test('executor re-validates the target: resolveAgent errors, whitelist, archived, origin and blank', async () => {
  // resolveAgent returns {error}
  {
    const dsh = createMockDsh(basicOptions({ resolveAgent: () => ({ error: { code: 'agent/offline', message: 'Agent 当前离线' } }) }));
    const executor = makeExecutor(dsh);
    const { task, rec, promise } = startTask(dsh, executor);
    const res = await promise;
    assert.equal(res.status, 'failed');
    assert.match(res.uncertainty, /无法在目标会话执行/);
    assert.match(res.uncertainty, /Agent 当前离线/);
    assert.match(res.uncertainty, /agent\/offline/);
    assert.equal(dsh.calls.prompt.length, 0);
    assert.equal(dsh.calls.observeEvent.length, 0);
    assert.equal(task.rpcId, undefined);
    assert.equal(task.status, 'queued');
    assert.deepEqual(rec.statuses, []);
  }
  // resolveAgent throws
  {
    const dsh = createMockDsh(basicOptions({ resolveAgent: () => { throw new Error('registry down'); } }));
    const executor = makeExecutor(dsh);
    const { rec, promise } = startTask(dsh, executor);
    const res = await promise;
    assert.equal(res.status, 'failed');
    assert.match(res.uncertainty, /无法解析目标会话的 Agent/);
    assert.match(res.uncertainty, /registry down/);
    assert.equal(dsh.calls.prompt.length, 0);
    void rec;
  }
  // not whitelisted → failed before any subscription/prompt
  {
    const dsh = createMockDsh(basicOptions({ allowed: ['s2'] }));
    const executor = makeExecutor(dsh);
    const { rec, promise } = startTask(dsh, executor);
    const res = await promise;
    assert.equal(res.status, 'failed');
    assert.match(res.uncertainty, /不在可用白名单中/);
    assert.equal(res.uncertainty.includes('修复登录'), false);
    assert.equal(dsh.calls.prompt.length, 0);
    assert.equal(dsh.calls.observeEvent.length, 0);
    void rec;
  }
  // archived → failed
  {
    const dsh = createMockDsh(basicOptions({ archivedSessionIds: ['s1'] }));
    const executor = makeExecutor(dsh);
    const { promise } = startTask(dsh, executor);
    const res = await promise;
    assert.equal(res.status, 'failed');
    assert.match(res.uncertainty, /已归档/);
    assert.equal(dsh.calls.prompt.length, 0);
  }
  // subagent/side origin → failed
  for (const origin of ['subagent', 'side']) {
    const dsh = createMockDsh(basicOptions({
      sessions: [
        { sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000, origin },
        { sessionId: 's2', title: '另一个会话', cwd: 'D:\\work\\alpha', updatedAt: 2000 },
      ],
    }));
    const executor = makeExecutor(dsh);
    const { promise } = startTask(dsh, executor);
    const res = await promise;
    assert.equal(res.status, 'failed');
    assert.match(res.uncertainty, /子代理或侧会话/);
    assert.equal(dsh.calls.prompt.length, 0);
  }
  // blank whitelisted target: allowed by default (fresh dsh_session_create must execute its first turn)
  {
    const dsh = createMockDsh(basicOptions({
      sessions: [
        { sessionId: 's1', title: '空白新会话', cwd: 'D:\\work\\alpha', updatedAt: 1000, blank: true },
        { sessionId: 's2', title: '另一个会话', cwd: 'D:\\work\\alpha', updatedAt: 2000 },
      ],
    }));
    dsh.onPrompt(({ sessionId, requestId }) => dsh.completeTurn(sessionId, { rpcId: requestId, text: '首轮答复' }));
    const executor = makeExecutor(dsh);
    const { task, rec, promise } = startTask(dsh, executor, { targetTitle: '空白新会话' });
    const res = await promise;
    assert.equal(res.status, 'completed');
    assert.equal(res.result, '首轮答复');
    assert.equal(task.turn, 1);
    assert.equal(rec.statuses.length, 0);
  }
  // allowBlankTargets:false → explicit blank rejection
  {
    const dsh = createMockDsh(basicOptions({
      sessions: [
        { sessionId: 's1', title: '空白新会话', cwd: 'D:\\work\\alpha', updatedAt: 1000, blank: true },
        { sessionId: 's2', title: '另一个会话', cwd: 'D:\\work\\alpha', updatedAt: 2000 },
      ],
    }));
    const executor = makeExecutor(dsh, { allowBlankTargets: false });
    const { promise } = startTask(dsh, executor);
    const res = await promise;
    assert.equal(res.status, 'failed');
    assert.match(res.uncertainty, /空白会话/);
    assert.equal(dsh.calls.prompt.length, 0);
  }
  // empty objective never reaches DSH
  {
    const dsh = createMockDsh(basicOptions());
    const executor = makeExecutor(dsh);
    const { promise } = startTask(dsh, executor, { objective: '   ' });
    const res = await promise;
    assert.equal(res.status, 'failed');
    assert.match(res.uncertainty, /任务目标为空/);
    assert.equal(dsh.calls.resolveAgent.length, 0);
    assert.equal(dsh.calls.prompt.length, 0);
  }
});

/* -------------------------------------------------------------------------- */
/* normal attribution                                                         */
/* -------------------------------------------------------------------------- */

test('normal run: observe to ready → baseline → queue prompt → only the final complete text of turn T', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId, text: 'prompt' });
    // harness-injected runtime context inside our turn is not foreign input
    dsh.userMessage(sessionId, { source: { kind: 'runtime-context', form: 'snapshot' }, text: 'file changed: x.ts' });
    dsh.emit(sessionId, 'step/start', { turn, step: 2 });
    dsh.assistantMessage(sessionId, {
      turn,
      step: 1,
      content: [{ type: 'reasoning', text: '内心推理，不应泄露' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }, { type: 'text', text: '我先检查一下日志。' }],
    });
    dsh.toolResult(sessionId, { turn });
    dsh.assistantMessage(sessionId, { turn, step: 2, text: '  最终答复：已修复登录超时。  ' });
    dsh.endTurn(sessionId, { turn });
  });
  const executor = makeExecutor(dsh, { clientTimeZone: 'Asia/Shanghai' });
  const { task, rec, promise } = startTask(dsh, executor);
  const original = { status: task.status, updatedAt: task.updatedAt, progress: task.progress };
  const res = await promise;

  // result is the last complete, non-interrupted text; reasoning blocks never leak
  assert.deepEqual(res, { status: 'completed', result: '最终答复：已修复登录超时。' });
  assert.equal('内心推理' in res, false);
  assert.equal(JSON.stringify(res).includes('内心推理'), false);
  assert.equal(JSON.stringify(res).includes('我先检查一下日志'), false);

  // prompt contract
  assert.equal(dsh.calls.observeEvent.length, 1);
  assert.deepEqual(dsh.calls.observeEvent[0].address, { kind: 'session', sessionId: 's1' });
  assert.equal(dsh.calls.prompt.length, 1);
  const promptReq = dsh.calls.prompt[0];
  assert.equal(promptReq.sessionId, 's1');
  assert.equal(promptReq.mode, 'queue');
  assert.equal(promptReq.requestId, task.rpcId);
  assert.match(promptReq.requestId, /^voice-[0-9a-f-]{36}$/);
  assert.equal(promptReq.requestId, `voice-${UUID1}`);
  assert.equal(promptReq.clientTimeZone, 'Asia/Shanghai');
  assert.deepEqual(promptReq.content, [{ type: 'text', text: buildTaskPrompt({ objective: '修复登录超时' }) }]);
  assert.match(promptReq.content[0].text, /修复登录超时/);
  assert.match(promptReq.content[0].text, /concertante_backend_report_progress/);
  assert.equal(dsh.calls.wait[0].afterSeq, -1); // baseline cursor read before prompt (empty session)
  assert.equal(dsh.calls.wait[0].timeoutMs, 30000);
  assert.equal(dsh.calls.wait[0].maxMessages, 50);

  // task fields: only rpcId/turn are written; status/result/uncertainty/updatedAt/progress belong to the delegation layer
  assert.equal(task.rpcId, promptReq.requestId);
  assert.equal(task.turn, 1);
  assert.equal(task.status, original.status);
  assert.equal(task.status, 'queued');
  assert.equal(task.updatedAt, original.updatedAt);
  assert.equal(task.progress, original.progress);
  assert.deepEqual(task.progress, []);
  assert.equal(task.result, undefined);
  assert.equal(task.uncertainty, undefined);
  // no waiting/progress side effects on a clean completion
  assert.deepEqual(rec.statuses, []);
  assert.deepEqual(rec.progress, []);
});

test('attribution uses only turn T: a completed foreign turn with other text is never borrowed', async () => {
  // Script: a human turn (turn 5) finishes first with foreign text, then our voice turn (turn 6) answers.
  const dsh2 = createMockDsh(basicOptions());
  dsh2.onPrompt(({ sessionId, requestId }) => {
    const human = dsh2.startTurn(sessionId, { turn: 5 });
    dsh2.userMessage(sessionId, { source: { kind: 'user', rpcId: 'human-rpc-1' }, text: '人工消息' });
    dsh2.assistantMessage(sessionId, { turn: human, text: '这是别人的回复，绝不能当成本任务结果' });
    dsh2.endTurn(sessionId, { turn: human });

    const ours = dsh2.startTurn(sessionId, { turn: 6, rpcId: requestId });
    dsh2.userMessage(sessionId, { rpcId: requestId, text: 'prompt' });
    dsh2.assistantMessage(sessionId, { turn: ours, text: '本任务的答案' });
    dsh2.endTurn(sessionId, { turn: ours });
  });
  const executor = makeExecutor(dsh2);
  const { task: task2, promise } = startTask(dsh2, executor);
  const res2 = await promise;
  assert.deepEqual(res2, { status: 'completed', result: '本任务的答案' });
  assert.equal(JSON.stringify(res2).includes('别人的回复'), false);
  assert.equal(task2.turn, 6);
});

test('attribution works via user/message rpcId alone when no claim signal is present', async () => {
  const { res, task } = await runScript(({ dsh, sessionId, turn, requestId }) => {
    dsh.assistantMessage(sessionId, { turn, text: '仅凭事件归属的回复' });
    dsh.endTurn(sessionId, { turn });
  }, { startTurn: { claim: false } });
  assert.deepEqual(res, { status: 'completed', result: '仅凭事件归属的回复' });
  assert.equal(task.turn, undefined); // no claim was emitted, so the executor did not learn a claimed turn number
  assert.equal(task.rpcId, `voice-${UUID1}`);
});

test('duplicate durable user/message delivery for the same rpcId stays attributable (idempotent)', async () => {
  const { res, dsh } = await runScript(({ dsh, sessionId, turn, requestId }) => {
    dsh.userMessage(sessionId, { rpcId: requestId, text: 'prompt' });
    dsh.userMessage(sessionId, { rpcId: requestId, text: 'prompt' }); // idempotent replay
    dsh.assistantMessage(sessionId, { turn, text: '幂等回复' });
    dsh.endTurn(sessionId, { turn });
  }, { ownMessage: true });
  assert.deepEqual(res, { status: 'completed', result: '幂等回复' });
  // prompt itself is only submitted once per run
  assert.equal(dsh.calls.prompt.length, 1);
});

/* -------------------------------------------------------------------------- */
/* foreign input / contamination                                              */
/* -------------------------------------------------------------------------- */

test('foreign input inside turn T is downgraded: completed final text + attributionWarning (never blocked, never exposes foreign bodies)', async () => {
  const cases = [
    { name: 'another rpcId steer', source: { kind: 'user', rpcId: 'voice-foreign-777' }, label: 'voice-foreign-777' },
    { name: 'human without rpcId', source: { kind: 'user' }, label: 'user' },
    { name: 'agent relay without rpcId', source: { kind: 'agent-message', senderSessionId: 's2' }, label: 'agent-message' },
    { name: 'agent relay form carrying our rpcId', source: (requestId) => ({ kind: 'agent-message', form: 'relay', rpcId: requestId }), label: 'agent-message' },
    { name: 'team message without rpcId', source: { kind: 'team-message' }, label: 'team-message' },
    { name: 'unknown future kind without rpcId', source: { kind: 'some-future-kind' }, label: 'some-future-kind' },
    { name: 'mobile-narration plugin feed', source: { kind: 'mobile-narration' }, label: 'mobile-narration' },
    { name: 'relay form', source: { kind: 'some-future-kind', form: 'relay' }, label: 'some-future-kind' },
  ];
  for (const item of cases) {
    const dsh = createMockDsh(basicOptions());
    dsh.onPrompt(({ sessionId, requestId }) => {
      const turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'prompt' });
      dsh.userMessage(sessionId, {
        source: typeof item.source === 'function' ? item.source(requestId) : item.source,
        text: '外来输入的正文不应进入结果',
      });
      dsh.assistantMessage(sessionId, { turn, text: '本任务的最终答复正文' });
      dsh.endTurn(sessionId, { turn });
    });
    const executor = makeExecutor(dsh);
    const { task, promise } = startTask(dsh, executor);
    const res = await promise;
    assert.equal(res.status, 'completed', `${item.name}: ${JSON.stringify(res)}`);
    assert.equal(res.result, '本任务的最终答复正文', item.name);
    assert.equal(res.attributionWarning, RESULT_ATTRIBUTION_WARNING, item.name);
    assert.match(res.attributionWarning, /可能包含归属不确定的文本/, item.name);
    assert.equal('uncertainty' in res, false, `${item.name} must stay a normal completion`);
    assert.ok(
      Array.isArray(res.attributionSources) && res.attributionSources.some((label) => String(label).includes(item.label)),
      `${item.name} should keep the foreign source as diagnostics (${JSON.stringify(res.attributionSources)})`,
    );
    assert.equal(JSON.stringify(res).includes('外来输入的正文'), false, `${item.name} leaked foreign input text`);
    assert.equal(task.rpcId, `voice-${UUID1}`);
  }
});

test('regression: real-shape turn with own voice rpc + context + mid-turn agent relay downgrades to completed + warning + original final text', async () => {
  const { res, task } = await runScript(({ dsh, sessionId, turn, requestId }) => {
    // turn/start(claim) → own user/message were emitted by runScript before this script.
    dsh.userMessage(sessionId, { source: { kind: 'time-context' }, text: '当前时间上下文' });
    dsh.userMessage(sessionId, { source: { kind: 'runtime-context', form: 'snapshot' }, text: '环境上下文' });
    dsh.assistantMessage(sessionId, {
      turn,
      step: 1,
      content: [
        { type: 'text', text: '我先调用工具查一下，这只是中间叙述。' },
        { type: 'tool-call', id: 'call-relay-1', name: 'read', arguments: '{"path":"x"}' },
      ],
    });
    dsh.toolResult(sessionId, { turn, step: 1, callId: 'call-relay-1', text: '工具结果' });
    // Other agent's relay lands inside OUR turn.
    dsh.userMessage(sessionId, { source: { kind: 'agent-message', form: 'relay' }, text: '另一个代理转述的正文不应外泄' });
    dsh.assistantMessage(sessionId, { turn, step: 2, content: [{ type: 'text', text: '这是本任务的最终答复正文。' }] });
    dsh.endTurn(sessionId, { turn, kind: 'completed' });
  });
  assert.equal(res.status, 'completed');
  assert.equal(res.result, '这是本任务的最终答复正文。');
  assert.equal(res.attributionWarning, RESULT_ATTRIBUTION_WARNING);
  assert.match(res.attributionWarning, /可能包含归属不确定的文本/);
  assert.deepEqual(res.attributionSources, ['agent-message']);
  assert.equal('uncertainty' in res, false);
  assert.equal('partial' in res, false);
  assert.equal(JSON.stringify(res).includes('中间叙述'), false);
  assert.equal(JSON.stringify(res).includes('另一个代理转述的正文'), false);
  assert.equal(JSON.stringify(res).includes('当前时间上下文'), false);
});

test('regression: foreign relay turn that ends aborted/interrupted or has no final text stays hard ambiguous', async () => {
  const variants = [
    { name: 'aborted after partial text', script: ({ dsh, sessionId, turn }) => {
      dsh.userMessage(sessionId, { source: { kind: 'agent-message', form: 'relay' }, text: '外部转述' });
      dsh.assistantMessage(sessionId, { turn, text: '中止前已输出的部分文本' });
      dsh.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
    } },
    { name: 'completed but only tool-call narration (no final text)', script: ({ dsh, sessionId, turn }) => {
      dsh.userMessage(sessionId, { source: { kind: 'agent-message', form: 'relay' }, text: '外部转述' });
      dsh.assistantMessage(sessionId, { turn, step: 1, content: [{ type: 'text', text: '只有中间叙述' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] });
      dsh.endTurn(sessionId, { turn, kind: 'completed' });
    } },
    { name: 'interrupted final text', script: ({ dsh, sessionId, turn }) => {
      dsh.userMessage(sessionId, { source: { kind: 'agent-message', form: 'relay' }, text: '外部转述' });
      dsh.assistantMessage(sessionId, { turn, text: '中断前的片段', interrupted: true });
      dsh.endTurn(sessionId, { turn, kind: 'interrupted' });
    } },
  ];
  for (const variant of variants) {
    const { res } = await runScript(variant.script);
    assert.equal(res.status, 'ambiguous', `${variant.name}: ${JSON.stringify(res)}`);
    assert.equal('result' in res, false, `${variant.name} must not expose partial/foreign text`);
    assert.equal('attributionWarning' in res, false, `${variant.name} must not become a soft warning`);
    assert.match(res.uncertainty, /非本任务的输入/, variant.name);
    assert.ok(res.uncertainty.includes('agent-message'), variant.name);
    assert.equal(JSON.stringify(res).includes('只有中间叙述'), false, variant.name);
  }
});

test('other turns interrupted/aborted do not hand their text to our task', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    // foreign turn starts, gets interrupted with text, and ends
    const foreign = dsh.startTurn(sessionId, { turn: 1 });
    dsh.userMessage(sessionId, { source: { kind: 'user', rpcId: 'human-1' }, text: '他人输入' });
    dsh.assistantMessage(sessionId, { turn: foreign, text: '他人的中断前缀', interrupted: true });
    dsh.endTurn(sessionId, { turn: foreign, kind: 'interrupted' });
    // our turn is interrupted too, with its own prefix only
    const ours = dsh.startTurn(sessionId, { turn: 2, rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn: ours, text: '我们自己的前缀', interrupted: true });
    dsh.endTurn(sessionId, { turn: ours, kind: 'interrupted' });
  });
  const executor = makeExecutor(dsh);
  const { promise } = startTask(dsh, executor);
  const res = await promise;
  assert.equal(res.status, 'ambiguous');
  assert.equal(res.result, '我们自己的前缀');
  assert.equal(JSON.stringify(res).includes('他人的中断前缀'), false);
  assert.match(res.uncertainty, /部分内容/);
});

/* -------------------------------------------------------------------------- */
/* interrupted / aborted / failed outcome mapping                             */
/* -------------------------------------------------------------------------- */

test('interrupted assistant output is only a partial result, never "completed"', async () => {
  // turn/end interrupted
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.assistantMessage(sessionId, { turn, text: '中断前的前半段', interrupted: true });
      dsh.endTurn(sessionId, { turn, kind: 'interrupted' });
    });
    assert.equal(res.status, 'ambiguous');
    assert.equal(res.result, '中断前的前半段');
    assert.match(res.uncertainty, /中断/);
    assert.match(res.uncertainty, /部分内容/);
    assert.match(res.uncertainty, /可能不完整/);
  }
  // turn/end says completed but the last assistant message is marked interrupted
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.assistantMessage(sessionId, { turn, text: '只有前缀', interrupted: true });
      dsh.endTurn(sessionId, { turn, kind: 'completed' });
    });
    assert.equal(res.status, 'ambiguous');
    assert.equal(res.result, '只有前缀');
    assert.match(res.uncertainty, /中断/);
    assert.match(res.uncertainty, /部分内容/);
  }
  // interrupted without any text block → no result at all
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.assistantMessage(sessionId, { turn, content: [{ type: 'reasoning', text: '只有隐藏推理' }], interrupted: true });
      dsh.endTurn(sessionId, { turn, kind: 'interrupted' });
    });
    assert.equal(res.status, 'ambiguous');
    assert.equal('result' in res, false);
    assert.equal(JSON.stringify(res).includes('只有隐藏推理'), false);
    assert.match(res.uncertainty, /未取得任何内容/);
  }
  // completed turn with no final text at all
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.endTurn(sessionId, { turn, kind: 'completed' });
    });
    assert.equal(res.status, 'ambiguous');
    assert.match(res.uncertainty, /没有可归属的完整文本回复/);
  }
  // max-tokens: partial text is exposed only as ambiguous/incomplete
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.assistantMessage(sessionId, { turn, text: '被长度上限截断的回答' });
      dsh.endTurn(sessionId, { turn, kind: 'max-tokens' });
    });
    assert.equal(res.status, 'ambiguous');
    assert.equal(res.result, '被长度上限截断的回答');
    assert.match(res.uncertainty, /长度上限/);
    assert.match(res.uncertainty, /可能不完整/);
  }
});

test('turn/end mapping: aborted(user) → cancelled; error/blocked → failed; parent/forked/unknown → ambiguous', async () => {
  // external user abort with an interrupted prefix
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.assistantMessage(sessionId, { turn, text: '已输出的部分', interrupted: true });
      dsh.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
    });
    assert.equal(res.status, 'cancelled');
    assert.equal(res.result, '已输出的部分');
    assert.match(res.uncertainty, /用户中止/);
    assert.match(res.uncertainty, /部分内容/);
  }
  // external user abort with no output
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
    });
    assert.equal(res.status, 'cancelled');
    assert.equal('result' in res, false);
    assert.match(res.uncertainty, /用户中止/);
  }
  // aborted by a non-user cause
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.assistantMessage(sessionId, { turn, text: '部分文本' });
      dsh.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'parent' } });
    });
    assert.equal(res.status, 'ambiguous');
    assert.equal(res.result, '部分文本');
    assert.match(res.uncertainty, /被中止/);
    assert.match(res.uncertainty, /parent/);
  }
  // error with structured failure
  {
    const { res, dsh } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.endTurn(sessionId, { turn, kind: 'error', errorCode: 'E_RATE_LIMIT', errorMessage: 'rate limited by provider' });
    });
    assert.equal(res.status, 'failed');
    assert.equal('result' in res, false);
    assert.match(res.uncertainty, /执行失败/);
    assert.match(res.uncertainty, /\[E_RATE_LIMIT\] rate limited by provider/);
    assert.equal(dsh.record('s1').running, false);
  }
  // blocked
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.endTurn(sessionId, { turn, kind: 'blocked' });
    });
    assert.equal(res.status, 'failed');
    assert.match(res.uncertainty, /阻塞（blocked）/);
  }
  // forked
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.endTurn(sessionId, { turn, kind: 'forked' });
    });
    assert.equal(res.status, 'ambiguous');
    assert.match(res.uncertainty, /fork 边界/);
  }
  // unknown reason kind
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.endTurn(sessionId, { turn, reason: { kind: 'something-new' } });
    });
    assert.equal(res.status, 'ambiguous');
    assert.match(res.uncertainty, /未知原因/);
    assert.match(res.uncertainty, /something-new/);
  }
});

/* -------------------------------------------------------------------------- */
/* idempotency / requestId                                                    */
/* -------------------------------------------------------------------------- */

test('the same requestId is idempotent at the controller and each run mints a distinct voice-UUID', async () => {
  const dsh = createMockDsh(basicOptions());
  let promptHandled = 0;
  let autoComplete = false;
  dsh.onPrompt(({ sessionId, requestId }) => {
    promptHandled += 1;
    if (autoComplete) dsh.completeTurn(sessionId, { rpcId: requestId, text: '唯一一次执行' });
  });
  const request = {
    requestId: 'voice-same-request',
    sessionId: 's1',
    mode: 'queue',
    content: [{ type: 'text', text: 'hello' }],
  };
  assert.deepEqual(await dsh.sessions.prompt(request, undefined), { accepted: true });
  assert.deepEqual(await dsh.sessions.prompt(request, undefined), { accepted: true });
  assert.equal(promptHandled, 1); // second delivery did not trigger the Agent again
  assert.equal(dsh.record('s1').queue.filter((item) => item.rpcId === request.requestId).length, 1);
  assert.equal(dsh.record('s1').promptSeen.size, 1);
  // the single inbox item is claimed and executed exactly once
  assert.equal(dsh.completeTurn('s1', { rpcId: request.requestId, text: '唯一一次执行' }), 1);
  assert.equal(dsh.record('s1').queue.length, 0);
  dsh.setQueue('s1', []);
  autoComplete = true;

  // two executor runs get distinct requestIds and distinct attributed turns
  let n = 0;
  const ids = [UUID1, UUID2];
  const executor = makeExecutor(dsh, { randomUUID: () => ids[n++] });
  const taskA = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '第一个任务' });
  const taskB = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '第二个任务' });
  const recA = dsh.runRecorder();
  const recB = dsh.runRecorder();
  const resA = await executor.run(taskA, recA.options);
  const resB = await executor.run(taskB, recB.options);
  assert.equal(resA.result, '唯一一次执行');
  assert.equal(resB.result, '唯一一次执行');
  assert.equal(taskA.rpcId, `voice-${UUID1}`);
  assert.equal(taskB.rpcId, `voice-${UUID2}`);
  assert.notEqual(taskA.rpcId, taskB.rpcId);
  assert.equal(taskA.turn, 2);
  assert.equal(taskB.turn, 3);
  assert.equal(dsh.calls.prompt.length, 4); // 2 direct + 2 executor runs, each once
  assert.equal(dsh.calls.prompt[2].mode, 'queue');
  assert.equal(dsh.calls.prompt[3].mode, 'queue');
});

/* -------------------------------------------------------------------------- */
/* cancellation                                                               */
/* -------------------------------------------------------------------------- */

test('cancel before submission and while resolveAgent is pending returns cancelled without writing to any session', async () => {
  {
    // Truly pre-aborted signal: not even resolveAgent is called.
    const dsh = createMockDsh(basicOptions());
    const executor = makeExecutor(dsh);
    const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '任务' });
    const rec = dsh.runRecorder();
    rec.controller.abort();
    const res = await executor.run(task, rec.options);
    assert.equal(res.status, 'cancelled');
    assert.match(res.uncertainty, /提交前已取消/);
    assert.equal(dsh.calls.resolveAgent.length, 0);
    assert.equal(dsh.calls.prompt.length, 0);
    assert.equal(dsh.calls.observeEvent.length, 0);
    assert.equal(task.rpcId, undefined);
    // M12: real rc.4 resolveAgent(sessionId) has NO signal parameter and cannot
    // be aborted. Aborting while it is pending must still prevent any
    // subscription/prompt once it resolves (the executor re-checks its signal
    // right after the await).
    let metaSeen;
    let releaseResolve;
    const dshRace = createMockDsh(basicOptions({
      resolveAgent: (sessionId, meta) => {
        metaSeen = meta;
        return new Promise((resolve) => {
          releaseResolve = () => resolve({ agent: dshRace.agent(sessionId) });
        });
      },
    }));
    const executorRace = makeExecutor(dshRace);
    const { rec: recRace, task: taskRace, promise } = startTask(dshRace, executorRace);
    await waitUntil(() => typeof releaseResolve === 'function');
    assert.equal('signal' in metaSeen, false, 'mock resolveAgent passes no signal (real rc.4 signature)');
    recRace.controller.abort();
    await delay(5);
    // Still pending inside resolveAgent: nothing was subscribed or submitted.
    assert.equal(dshRace.calls.observeEvent.length, 0);
    assert.equal(dshRace.calls.prompt.length, 0);
    releaseResolve();
    const raceRes = await promise;
    assert.equal(raceRes.status, 'cancelled');
    assert.match(raceRes.uncertainty, /提交前已取消/);
    assert.equal(dshRace.calls.prompt.length, 0);
    assert.equal(dshRace.calls.observeEvent.length, 0);
    assert.equal(taskRace.rpcId, undefined);
  }
  {
    // The mock itself accepts an extra aborted signal arg on the four rc.4
    // methods that take none, and never throws because of it.
    const dsh = createMockDsh(basicOptions({ createdSessionId: 'sess-mock-signature' }));
    for (const name of ['create', 'resolveAgent', 'updateQueue', 'cancel']) {
      assert.equal(dsh.sessions[name].length, 1, `mock ${name} declares exactly one parameter like rc.4`);
    }
    const aborted = new AbortController();
    aborted.abort(new Error('must be ignored — rc.4 takes no signal here'));
    const created = await dsh.sessions.create({ workspaceId: 'ws-a' }, aborted.signal);
    assert.equal(created.sessionId, 'sess-mock-signature');
    const resolved = await dsh.sessions.resolveAgent('s1', aborted.signal);
    assert.ok(resolved.agent);
    const cancelled = await dsh.sessions.cancel({ sessionId: 's1' }, aborted.signal);
    assert.deepEqual(cancelled, { accepted: true });
  }
});

test('cancel with a pending queued prompt removes only our item by rpcId → itemId; no cancel() call', async () => {
  const dsh = createMockDsh(basicOptions());
  const executor = makeExecutor(dsh, { pickupGraceMs: 5000 });
  const { task, rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.calls.prompt.length === 1 && dsh.calls.wait.length >= 1);
  const record = dsh.record('s1');
  const ownItem = record.queue.find((item) => item.rpcId === task.rpcId);
  assert.ok(ownItem, 'own prompt should still be queued');
  rec.controller.abort();
  const res = await promise;
  assert.equal(res.status, 'cancelled');
  assert.match(res.uncertainty, /已移除本任务尚未开始的排队输入/);
  assert.match(res.uncertainty, /未打断会话中其他来源的 turn/);
  assert.deepEqual(dsh.calls.updateQueue, [{ sessionId: 's1', itemId: ownItem.id, action: { kind: 'remove' } }]);
  assert.equal(dsh.calls.cancel.length, 0);
  assert.equal(record.queue.some((item) => item.rpcId === task.rpcId), false);
  assert.equal(record.running, false);
  // delegation-layer owned fields untouched
  assert.equal(task.status, 'queued');
  assert.equal(task.result, undefined);
  assert.deepEqual(task.progress, []);
});

test('cancel pending removal failure is unconfirmed: ambiguous + gate retained + bounded retries, never escalates to cancel()', async () => {
  const dsh = createMockDsh(basicOptions());
  const updateQueueCalls = [];
  let uuidSeq = 0;
  let promptCount = 0;
  dsh.onPrompt(({ sessionId, requestId }) => {
    promptCount += 1;
    // The first prompt stays queued (its removal always fails); the task that
    // runs after the gate clears completes normally.
    if (promptCount > 1) dsh.completeTurn(sessionId, { rpcId: requestId, text: '移除失败门禁解除后的任务完成' });
  });
  const executor = makeExecutor(dsh, {
    pickupGraceMs: 5000,
    cancelGatePollMs: 5,
    randomUUID: () => `remove-fail-uuid-${++uuidSeq}`,
    sessions: {
      ...dsh.sessions,
      async updateQueue(req) {
        updateQueueCalls.push(req);
        throw new Error('queue backend broken');
      },
    },
  });
  const { task, rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.calls.wait.length >= 1 && dsh.record('s1').queue.some((item) => item.rpcId === task.rpcId));
  rec.controller.abort();
  const res = await promise;
  assert.equal(res.status, 'ambiguous');
  assert.equal('result' in res, false);
  assert.match(res.uncertainty, /取消未被确认/);
  assert.match(res.uncertainty, /移除本任务尚未开始的排队输入失败/);
  assert.match(res.uncertainty, /queue backend broken/);
  assert.match(res.uncertainty, /保留取消门禁/);
  assert.equal(updateQueueCalls.length, 3); // bounded retries: first attempt + 2 retries
  assert.equal(updateQueueCalls.every((call) => call.sessionId === 's1' && call.action.kind === 'remove'), true);
  assert.equal(dsh.calls.cancel.length, 0);
  assert.equal(executor.isTargetCancelling('s1'), true);
  // H6: the same-target serial queue is not released while our input may still run.
  const promptsAfterFirst = dsh.calls.prompt.length;
  const second = startTask(dsh, executor, { taskId: 'task-after-remove-fail', objective: '第二个任务' });
  await delay(30);
  assert.equal(dsh.calls.prompt.length, promptsAfterFirst, 'gated: no prompt while our queued item may still exist');
  assert.equal(executor.isTargetCancelling('s1'), true);
  // Once our item is really gone and the session stays idle, the gate clears.
  dsh.setQueue('s1', []);
  const secondRes = await second.promise;
  assert.equal(dsh.calls.prompt.length, promptsAfterFirst + 1);
  assert.deepEqual(secondRes, { status: 'completed', result: '移除失败门禁解除后的任务完成' });
  assert.equal(executor.isTargetCancelling('s1'), false);
});

test('cancel while our turn is active: removes nothing queued, calls cancel, waits for turn/end and keeps the partial prefix', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId, text: 'prompt' });
    dsh.assistantMessage(sessionId, { turn, text: '正在处理，已经完成一半。' });
    // no endTurn yet: the turn stays active
  });
  dsh.onCancel(({ sessionId, record, dsh: harness }) => {
    // accepted is synchronous; turn/end arrives asynchronously
    setTimeout(() => {
      const turn = record.openTurn ?? harness.record(sessionId).openTurn;
      harness.assistantMessage(sessionId, { turn, text: '被取消前最后输出的半句', interrupted: true });
      harness.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
    }, 12);
  });
  const executor = makeExecutor(dsh, { cancelGraceMs: 400 });
  const { task, rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  const record = dsh.record('s1');
  assert.equal(record.running, true);
  assert.equal(record.openTurn, 1);
  assert.equal(record.queue.some((item) => item.rpcId === task.rpcId), false); // claimed, so nothing pending
  rec.controller.abort();
  const res = await promise;
  assert.equal(res.status, 'cancelled');
  assert.equal(res.result, '被取消前最后输出的半句');
  assert.match(res.uncertainty, /任务已取消/);
  assert.match(res.uncertainty, /部分内容/);
  assert.deepEqual(dsh.calls.cancel, [{ sessionId: 's1' }]);
  assert.equal(dsh.calls.updateQueue.length, 0);
  assert.equal(record.running, false);
  assert.equal(record.openTurn, undefined);
  assert.equal(task.status, 'queued');
  // no late progress/guard leaks: the dynamic tool is revoked after the run
  assert.deepEqual(dsh.tools.visibleNames(dsh.agent('s1')), []);
});

test('active turn completing before cancel takes effect settles as completed with the full result', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '中间进展' });
  });
  dsh.onCancel(({ sessionId, record, dsh: harness }) => {
    const turn = record.openTurn;
    harness.assistantMessage(sessionId, { turn, text: '其实在取消前已经完整完成' });
    harness.endTurn(sessionId, { turn, kind: 'completed' });
  });
  const executor = makeExecutor(dsh, { cancelGraceMs: 200 });
  const { rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  rec.controller.abort();
  const res = await promise;
  assert.deepEqual(res, { status: 'completed', result: '其实在取消前已经完整完成' });
  assert.deepEqual(dsh.calls.cancel, [{ sessionId: 's1' }]);
});

test('cancel + foreign + completed: cancellation disables the foreign soft downgrade — ambiguous, no result, no warning, nothing delivered', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '中间进展' });
    // turn stays open until sessions.cancel() is called
  });
  dsh.onCancel(({ sessionId, record, dsh: harness }) => {
    const turn = record.openTurn;
    // After cancel() was accepted, a foreign agent relay and a complete plain
    // final reply land as the turn ends with reason 'completed'.
    harness.userMessage(sessionId, { source: { kind: 'agent-message', form: 'relay' }, text: '外部代理的转述正文' });
    harness.assistantMessage(sessionId, { turn, text: '取消已发出后才完成的最终文本，不能交付' });
    harness.endTurn(sessionId, { turn, kind: 'completed' });
  });
  const executor = makeExecutor(dsh, { cancelGraceMs: 200 });
  const { rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  rec.controller.abort();
  const res = await promise;
  assert.deepEqual(dsh.calls.cancel, [{ sessionId: 's1' }], 'cancel() was really called and accepted');
  assert.equal(res.status, 'ambiguous', `cancellation must not soften to completed: ${JSON.stringify(res)}`);
  assert.equal('result' in res, false, 'no result may be delivered on the cancellation path');
  assert.equal('attributionWarning' in res, false, 'no soft warning may be delivered on the cancellation path');
  assert.equal('attributionSources' in res, false);
  assert.match(res.uncertainty, /非本任务的输入/);
  assert.ok(res.uncertainty.includes('agent-message'));
  assert.equal(JSON.stringify(res).includes('取消已发出后才完成的最终文本'), false, 'final text leaked');
  assert.equal(JSON.stringify(res).includes('外部代理的转述正文'), false, 'foreign body leaked');
  assert.equal(executor.isTargetCancelling('s1'), false);
  assert.deepEqual(dsh.tools.visibleNames(dsh.agent('s1')), []);
});

test('cancel accepted but no turn/end within grace: still running → ambiguous cancelling state, explicit uncertainty, partial prefix, same-target gate armed', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '已输出的中间文本' });
  });
  const executor = makeExecutor(dsh, { cancelGraceMs: 25 });
  const { rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  rec.controller.abort();
  const res = await promise;
  // M3: "accepted" is NOT completion. The turn is still running after the grace
  // period, so the task must stay explicitly in the cancelling state (ambiguous).
  assert.equal(res.status, 'ambiguous');
  assert.equal(res.result, '已输出的中间文本');
  assert.match(res.uncertainty, /仍在运行（cancelling）/);
  assert.match(res.uncertainty, /取消请求被接受不等于任务已终止/);
  assert.match(res.uncertainty, /已暂缓发往该会话的下一任务/);
  assert.match(res.uncertainty, /仅保留已输出的部分内容/);
  assert.equal(dsh.calls.cancel.length, 1);
  assert.equal(dsh.record('s1').running, true); // mock never ended the turn; the executor does not pretend it did
  assert.equal(executor.isTargetCancelling('s1'), true);
  assert.deepEqual(executor.pendingCancelGates(), ['s1']);
});

test('cancellation gate: the next task for the same target is deferred until state/turnBoundary show the cancelled turn ended', async () => {
  const dsh = createMockDsh(basicOptions());
  let promptCount = 0;
  dsh.onPrompt(({ sessionId, requestId }) => {
    promptCount += 1;
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    if (promptCount === 1) {
      // First task hangs in a running turn even after cancel() was accepted.
      dsh.assistantMessage(sessionId, { turn, text: '第一段部分输出' });
    } else {
      dsh.assistantMessage(sessionId, { turn, text: '第二个任务完成了' });
      dsh.endTurn(sessionId, { turn, kind: 'completed', stopRunning: true });
    }
  });
  let uuidSeq = 0;
  const executor = makeExecutor(dsh, {
    cancelGraceMs: 20,
    cancelGatePollMs: 5,
    pollIntervalMs: 5,
    pickupGraceMs: 15,
    catchUpTimeoutMs: 100,
    randomUUID: () => `gate-uuid-${++uuidSeq}`,
  });
  // Task 1: cancelled, accepted, but the turn never ends within grace.
  const first = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  first.rec.controller.abort();
  const firstRes = await first.promise;
  assert.equal(firstRes.status, 'ambiguous');
  assert.equal(executor.isTargetCancelling('s1'), true);
  const promptsAfterFirst = dsh.calls.prompt.length;

  // Task 2 (same target) is launched by the caller while the gate is armed.
  const second = startTask(dsh, executor, { taskId: 'task-gate-2', objective: '第二个任务' });
  // Give the gate several poll cycles: no prompt may be written to the target yet.
  await delay(60);
  assert.equal(dsh.calls.prompt.length, promptsAfterFirst, 'the gated task must not prompt the target session');
  assert.equal(executor.isTargetCancelling('s1'), true);
  assert.equal(second.rec.progress.length, 0);

  // Now the cancelled turn really ends (turn/end + running=false).
  dsh.endTurn('s1', { turn: 1, kind: 'aborted', cancelCause: 'user', stopRunning: true });
  const secondRes = await second.promise;
  assert.equal(dsh.calls.prompt.length, promptsAfterFirst + 1, 'the gated task runs after the target became quiescent');
  assert.equal(secondRes.status, 'completed');
  assert.equal(secondRes.result, '第二个任务完成了');
  assert.equal(executor.isTargetCancelling('s1'), false);
  assert.equal(executor.activeRuns, 0);
});

test('cancel rejection (session/not-found, agent-busy or any error) is unconfirmed: ambiguous + gate retained + bounded retries', async () => {
  const dsh = createMockDsh(basicOptions());
  let promptCount = 0;
  let uuidSeq = 0;
  dsh.onPrompt(({ sessionId, requestId }) => {
    promptCount += 1;
    if (promptCount > 1) {
      dsh.completeTurn(sessionId, { rpcId: requestId, text: '取消门禁解除后的第二个任务完成' });
      return;
    }
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '部分输出' });
  });
  const executor = makeExecutor(dsh, {
    cancelGraceMs: 50,
    cancelGatePollMs: 5,
    randomUUID: () => `cancel-reject-uuid-${++uuidSeq}`,
  });
  const { rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  const error = new Error('session agent is busy with a subagent turn');
  error.code = 'session/agent-busy';
  dsh.record('s1').cancelError = error;
  rec.controller.abort();
  const res = await promise;
  assert.equal(res.status, 'ambiguous');
  assert.equal(res.result, '部分输出');
  assert.match(res.uncertainty, /取消请求未被接受/);
  assert.match(res.uncertainty, /session agent is busy with a subagent turn/);
  assert.match(res.uncertainty, /session\/agent-busy/);
  assert.match(res.uncertainty, /取消未被确认/);
  assert.match(res.uncertainty, /保留取消门禁/);
  assert.equal(dsh.calls.cancel.length, 3); // bounded retries
  assert.equal(executor.isTargetCancelling('s1'), true);
  // The next task for the same session is held behind the retained gate.
  const promptsBefore = dsh.calls.prompt.length;
  const next = startTask(dsh, executor, { taskId: 'task-after-cancel-reject', objective: '下一个任务' });
  await delay(40);
  assert.equal(dsh.calls.prompt.length, promptsBefore);
  assert.equal(executor.isTargetCancelling('s1'), true);
  // The cancelled turn really ends → state/turnBoundary prove quiescence → gate clears.
  dsh.endTurn('s1', { turn: 1, kind: 'aborted', cancelCause: { kind: 'user' } });
  const nextRes = await next.promise;
  assert.equal(dsh.calls.prompt.length, promptsBefore + 1);
  assert.deepEqual(nextRes, { status: 'completed', result: '取消门禁解除后的第二个任务完成' });
  assert.equal(executor.isTargetCancelling('s1'), false);
});

test('foreign active turn: only our pending item is removed, cancel() is never called and the foreign turn keeps running', async () => {
  // Case A: our prompt is still queued behind a pre-existing human turn.
  {
    const dsh = createMockDsh(basicOptions());
    dsh.onPrompt(({ sessionId }) => {
      const human = dsh.startTurn(sessionId, { turn: 1, rpcId: 'human-rpc' });
      dsh.userMessage(sessionId, { source: { kind: 'user', rpcId: 'human-rpc' }, text: '人工输入' });
      dsh.assistantMessage(sessionId, { turn: human, text: '人工 turn 的中途文本' });
    });
    const executor = makeExecutor(dsh, { pickupGraceMs: 5000 });
    const { task, rec, promise } = startTask(dsh, executor);
    await waitUntil(() => dsh.calls.prompt.length === 1 && dsh.calls.wait.length >= 1 && dsh.record('s1').running === true);
    const record = dsh.record('s1');
    const ownItem = record.queue.find((item) => item.rpcId === task.rpcId);
    assert.ok(ownItem);
    rec.controller.abort();
    const res = await promise;
    assert.equal(res.status, 'cancelled');
    assert.match(res.uncertainty, /已移除本任务尚未开始的排队输入/);
    assert.match(res.uncertainty, /未打断会话中其他来源的 turn/);
    assert.equal('result' in res, false);
    assert.equal(JSON.stringify(res).includes('人工 turn 的中途文本'), false);
    assert.equal(dsh.calls.updateQueue.length, 1);
    assert.deepEqual(dsh.calls.cancel, []); // never kill the foreign turn
    assert.equal(record.running, true);
    assert.equal(record.openTurn, 1);
    assert.equal(record.queue.some((item) => item.rpcId === task.rpcId), false);
  }
  // Case B: no pending item of ours is visible and the active turn cannot be attributed to us.
  {
    const dsh = createMockDsh(basicOptions());
    const executor = makeExecutor(dsh, { pickupGraceMs: 20 });
    const { rec, promise } = startTask(dsh, executor);
    await waitUntil(() => dsh.calls.prompt.length === 1 && dsh.calls.wait.length >= 1);
    // Our queued item vanishes without a claim (e.g. cleared by another actor); a foreign turn is active.
    dsh.setQueue('s1', []);
    const human = dsh.startTurn('s1', { turn: 1, rpcId: 'human-rpc' });
    dsh.userMessage('s1', { source: { kind: 'user', rpcId: 'human-rpc' }, text: '人工输入' });
    dsh.assistantMessage('s1', { turn: human, text: '人工 turn 的中途文本' });
    await delay(5);
    rec.controller.abort();
    const res = await promise;
    assert.equal(res.status, 'cancelled');
    assert.match(res.uncertainty, /当前活跃 turn 不属于本任务，未打断它/);
    assert.equal('result' in res, false);
    assert.equal(dsh.calls.updateQueue.length, 0);
    assert.deepEqual(dsh.calls.cancel, []);
    assert.equal(dsh.record('s1').running, true);
    assert.equal(dsh.record('s1').openTurn, 1);
  }
});

/* -------------------------------------------------------------------------- */
/* waiting_user                                                               */
/* -------------------------------------------------------------------------- */

test('input-required → waiting_user notice (not completion), deduped across re-arms, then running → completed', async () => {
  const dsh = createMockDsh(basicOptions());
  let turnRef;
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.setPendingInput(sessionId, ['approval']);
    turnRef = turn;
  });
  // M11-style determinism: a long poll interval means the event wait only wakes
  // on durable events (never on a guessed timer); the test drives each wake.
  const executor = makeExecutor(dsh, { pollIntervalMs: 5000, waitTimeoutMs: 500 });
  const { task, rec, promise } = startTask(dsh, executor);
  // 1) first wait returns input-required → waiting_user + the single notice
  await waitUntil(() => dsh.calls.wait.length === 1 && rec.statuses.length === 1);
  assert.deepEqual(rec.statuses, [{ status: 'waiting_user', detail: 'approval' }]);
  assert.equal(rec.progress.length, 1);
  await delay(10); // let the loop arm tracker.waitForEvent before emitting the waking event
  // 2) An unrelated tool/result resolves the event wait but leaves the approval
  //    pending → the loop re-arms wait and gets input-required again (still no
  //    duplicate status/notice).
  dsh.toolResult('s1', { turn: turnRef });
  await waitUntil(() => dsh.calls.wait.length === 2);
  assert.deepEqual(rec.statuses, [{ status: 'waiting_user', detail: 'approval' }]);
  assert.equal(rec.progress.length, 1);
  await delay(10);
  // 3) a second unrelated event wakes the wait again → third wait, still waiting
  dsh.toolResult('s1', { turn: turnRef });
  await waitUntil(() => dsh.calls.wait.length === 3);
  assert.deepEqual(rec.statuses, [{ status: 'waiting_user', detail: 'approval' }]);
  assert.equal(rec.progress.length, 1);
  await delay(10);
  // 4) the approval really resolves: wake the event wait with approval/decided,
  //    clear the pending input and complete the turn.
  dsh.setPendingInput('s1', []);
  dsh.emit('s1', 'approval/decided', { id: 'approval-1', outcome: 'allowed-once' });
  dsh.assistantMessage('s1', { turn: turnRef, text: '审批已通过，这是最终答复。' });
  dsh.endTurn('s1', { turn: turnRef });
  const res = await promise;
  assert.deepEqual(res, { status: 'completed', result: '审批已通过，这是最终答复。' });
  // status sink: waiting_user exactly once, then running; never a terminal status from the executor
  assert.deepEqual(rec.statuses, [
    { status: 'waiting_user', detail: 'approval' },
    { status: 'running' },
  ]);
  // one waiting notice, marked spoken/commentary, not a completion
  assert.equal(rec.progress.length, 1);
  assert.equal(rec.progress[0].spoken, true);
  assert.match(rec.progress[0].text, /^\[会话:修复登录·s1 · 任务:task-000\]/);
  assert.match(rec.progress[0].text, /需要你处理（权限审批）/);
  assert.match(rec.progress[0].text, /任务尚未完成/);
  // at least: initial wait + two re-arms after unrelated events (no guessed exact count)
  assert.equal(dsh.calls.wait.length >= 3, true);
  assert.equal(dsh.calls.prompt.length, 1);
  // the waiting state never mutated delegation-owned task fields
  assert.equal(task.status, 'queued');
  assert.equal(task.result, undefined);
  assert.equal(task.uncertainty, undefined);
  assert.deepEqual(task.progress, []);
});

test('executor waiting_user notice carries noticeKind waiting_user (approval and question kinds), still spoken+priority and deduped across re-arms', async () => {
  for (const kind of ['approval', 'question']) {
    const dsh = createMockDsh(basicOptions());
    let turnRef;
    dsh.onPrompt(({ sessionId, requestId }) => {
      const turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId });
      dsh.setPendingInput(sessionId, [kind]);
      turnRef = turn;
    });
    const executor = makeExecutor(dsh, { pollIntervalMs: 5000, waitTimeoutMs: 500 });
    const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '修复登录超时' });
    const progress = [];
    const statuses = [];
    const promise = executor.run(task, {
      signal: new AbortController().signal,
      reportProgress(text, options) {
        progress.push({ text, options: options ? { ...options } : undefined });
        return true;
      },
      onStatus(status, detail) {
        statuses.push(detail === undefined ? { status } : { status, detail });
      },
    });
    await waitUntil(() => progress.length === 1 && statuses.length === 1);
    assert.deepEqual(statuses, [{ status: 'waiting_user', detail: kind }]);
    assert.equal(progress.length, 1);
    assert.equal(progress[0].options.spoken, true);
    assert.equal(progress[0].options.priority, true);
    assert.equal(progress[0].options.noticeKind, 'waiting_user', 'the Host uses noticeKind to suppress the generic hint while the interaction bridge speaks');
    assert.equal(progress[0].options.noticeKey, undefined, 'generic executor hint stays keyless; structured keys belong to the bridge announcements');
    assert.match(progress[0].text, kind === 'approval' ? /权限审批/ : /提问回答/);
    assert.match(progress[0].text, /任务尚未完成/);
    // Re-arming on the same kind must not emit a second notice or status.
    await delay(10);
    dsh.toolResult('s1', { turn: turnRef });
    await waitUntil(() => dsh.calls.wait.length === 2);
    assert.equal(progress.length, 1);
    assert.deepEqual(statuses, [{ status: 'waiting_user', detail: kind }]);
    // Resolve the pending input and finish the turn.
    dsh.setPendingInput('s1', []);
    if (kind === 'approval') dsh.emit('s1', 'approval/decided', { id: 'approval-1', outcome: 'allowed-once' });
    dsh.toolResult('s1', { turn: turnRef });
    dsh.assistantMessage('s1', { turn: turnRef, text: '等待解除后的最终答复。' });
    dsh.endTurn('s1', { turn: turnRef });
    const res = await promise;
    assert.equal(res.status, 'completed');
    assert.deepEqual(statuses, [
      { status: 'waiting_user', detail: kind },
      { status: 'running' },
    ]);
  }
});

test('waiting_user converges on approval/decided without waiting for the poll interval', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.setPendingInput(sessionId, ['approval']);
    setTimeout(() => {
      dsh.emit(sessionId, 'approval/decided', { id: 'approval-1', outcome: 'allowed-once' });
      dsh.setPendingInput(sessionId, []);
      dsh.assistantMessage(sessionId, { turn, text: '审批通过后的完整回复' });
      dsh.endTurn(sessionId, { turn });
    }, 10);
  });
  // pollIntervalMs is much longer than the resolving event delay: convergence must be event-driven.
  const executor = makeExecutor(dsh, { pollIntervalMs: 2000, waitTimeoutMs: 500 });
  const { rec, promise } = startTask(dsh, executor);
  const started = Date.now();
  const res = await promise;
  assert.deepEqual(res, { status: 'completed', result: '审批通过后的完整回复' });
  assert.equal(Date.now() - started < 1000, true);
  assert.deepEqual(rec.statuses, [
    { status: 'waiting_user', detail: 'approval' },
    { status: 'running' },
  ]);
  assert.equal(rec.progress.length, 1);
  assert.match(rec.progress[0].text, /权限审批/);
  assert.equal(dsh.calls.wait.length, 2);
});

test('a wait timeout while the approval/question is still pending keeps waiting_user without flapping status or notice', async () => {
  const dsh = createMockDsh(basicOptions({
    sessions: [
      { sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000, waitOverrides: ['input-required', 'timeout'] },
      { sessionId: 's2', title: '另一个会话', cwd: 'D:\\work\\alpha', updatedAt: 2000 },
    ],
  }));
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.setPendingInput(sessionId, ['approval']);
    setTimeout(() => {
      dsh.setPendingInput(sessionId, []);
      dsh.assistantMessage(sessionId, { turn, text: '等待期间超时重查后完成' });
      dsh.endTurn(sessionId, { turn });
    }, 45);
  });
  const executor = makeExecutor(dsh, { pollIntervalMs: 8, waitTimeoutMs: 500 });
  const { rec, promise } = startTask(dsh, executor);
  const res = await promise;
  assert.deepEqual(res, { status: 'completed', result: '等待期间超时重查后完成' });
  assert.deepEqual(rec.statuses, [
    { status: 'waiting_user', detail: 'approval' },
    { status: 'running' },
  ]);
  assert.equal(rec.progress.length, 1);
  assert.match(rec.progress[0].text, /任务尚未完成/);
  assert.equal(dsh.calls.wait.length >= 3, true);
});

test('waiting_user on a question uses the question label and the tool/result resolving event', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.setPendingInput(sessionId, ['question']);
    setTimeout(() => {
      dsh.toolResult(sessionId, { turn });
      dsh.setPendingInput(sessionId, []);
      dsh.assistantMessage(sessionId, { turn, text: '用户回答后的最终结果' });
      dsh.endTurn(sessionId, { turn });
    }, 8);
  });
  const executor = makeExecutor(dsh, { pollIntervalMs: 100 });
  const { rec, promise } = startTask(dsh, executor);
  const res = await promise;
  assert.deepEqual(res, { status: 'completed', result: '用户回答后的最终结果' });
  assert.deepEqual(rec.statuses, [{ status: 'waiting_user', detail: 'question' }, { status: 'running' }]);
  assert.match(rec.progress[0].text, /提问回答/);
});

/* -------------------------------------------------------------------------- */
/* wait timeouts and transient wait errors                                    */
/* -------------------------------------------------------------------------- */

test('wait timeout (return value), wait-timeout and observation-ended throws only end the wait; the task continues', async () => {
  // M11: deterministic — the mock's scripted wait outcomes are consumed first,
  // then the next wait stays pending until the test explicitly completes the
  // turn. No real-time sleeps and no guessed wait counts: assert the final
  // state, exactly one prompt, and that wait() was re-armed at least once.

  // returned timeout then completion
  {
    const dsh = createMockDsh(basicOptions({
      sessions: [
        { sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000, waitOverrides: ['timeout'] },
        { sessionId: 's2', title: '另一个会话', cwd: 'D:\\work\\alpha', updatedAt: 2000 },
      ],
    }));
    let turnRef;
    dsh.onPrompt(({ sessionId, requestId }) => {
      const turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId });
      turnRef = turn;
    });
    const executor = makeExecutor(dsh);
    const { promise } = startTask(dsh, executor);
    // First wait consumed the scripted 'timeout'; the loop re-armed wait().
    await waitUntil(() => dsh.calls.wait.length >= 2 && dsh.calls.prompt.length === 1);
    assert.equal(dsh.calls.prompt.length, 1);
    dsh.assistantMessage('s1', { turn: turnRef, text: '超时之后完成的答复' });
    dsh.endTurn('s1', { turn: turnRef });
    const res = await promise;
    assert.deepEqual(res, { status: 'completed', result: '超时之后完成的答复' });
    assert.equal(dsh.calls.wait.length >= 2, true);
    assert.equal(dsh.calls.prompt.length, 1); // never resubmitted
  }
  // thrown session/wait-timeout and session/observation-ended are transient
  {
    const dsh = createMockDsh(basicOptions({
      sessions: [
        { sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000, waitOverrides: ['throw-timeout', 'throw-observation-ended'] },
        { sessionId: 's2', title: '另一个会话', cwd: 'D:\\work\\alpha', updatedAt: 2000 },
      ],
    }));
    let turnRef;
    dsh.onPrompt(({ sessionId, requestId }) => {
      const turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId });
      turnRef = turn;
    });
    const executor = makeExecutor(dsh);
    const { promise } = startTask(dsh, executor);
    // Two scripted throws consumed; the loop re-armed wait() a third time and
    // is now blocked on the turn.
    await waitUntil(() => dsh.calls.wait.length >= 3 && dsh.calls.prompt.length === 1);
    assert.equal(dsh.calls.prompt.length, 1);
    dsh.assistantMessage('s1', { turn: turnRef, text: '经历等待异常后仍然完成' });
    dsh.endTurn('s1', { turn: turnRef });
    const res = await promise;
    assert.deepEqual(res, { status: 'completed', result: '经历等待异常后仍然完成' });
    assert.equal(dsh.calls.wait.length >= 3, true);
    assert.equal(dsh.calls.prompt.length, 1);
  }
  // natural short timeouts while the Agent is still running
  {
    const dsh = createMockDsh(basicOptions());
    let turnRef;
    dsh.onPrompt(({ sessionId, requestId }) => {
      const turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId });
      turnRef = turn;
    });
    const executor = makeExecutor(dsh, { waitTimeoutMs: 5, pollIntervalMs: 1 });
    const { promise } = startTask(dsh, executor);
    await waitUntil(() => dsh.calls.wait.length >= 2 && dsh.calls.prompt.length === 1);
    assert.equal(dsh.calls.prompt.length, 1);
    dsh.assistantMessage('s1', { turn: turnRef, text: '自然超时后完成' });
    dsh.endTurn('s1', { turn: turnRef });
    const res = await promise;
    assert.deepEqual(res, { status: 'completed', result: '自然超时后完成' });
    assert.equal(dsh.calls.wait.length >= 2, true);
    assert.equal(dsh.calls.prompt.length, 1);
  }
});

test('an idle-but-unlocated prompt waits for the pickup grace, then reports failure if the input was discarded', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId }) => {
    // The input vanished without producing any claim, user/message or turn.
    dsh.setQueue(sessionId, []);
  });
  const executor = makeExecutor(dsh, { pickupGraceMs: 20, pollIntervalMs: 3 });
  const { task, promise } = startTask(dsh, executor);
  const started = Date.now();
  const res = await promise;
  assert.equal(Date.now() - started >= 15, true);
  assert.equal(res.status, 'failed');
  assert.match(res.uncertainty, /未被目标会话接收或已被丢弃/);
  assert.equal(res.status !== 'completed', true);
  assert.equal(dsh.calls.cancel.length, 0);
  assert.equal(dsh.calls.prompt.length, 1);
  assert.equal(task.result, undefined);
});

test('an idle session with a pre-existing running foreign turn resumes waiting instead of concluding', async () => {
  const dsh = createMockDsh(basicOptions());
  let ours;
  dsh.onPrompt(({ sessionId, requestId }) => {
    // Foreign human turn already running when our prompt arrives; it finishes first.
    const human = dsh.startTurn(sessionId, { turn: 1, rpcId: 'human-rpc' });
    dsh.userMessage(sessionId, { source: { kind: 'user', rpcId: 'human-rpc' }, text: '人工输入' });
    dsh.assistantMessage(sessionId, { turn: human, text: '人工回复' });
    dsh.endTurn(sessionId, { turn: human });
    ours = dsh.startTurn(sessionId, { turn: 2, rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn: ours, text: '轮到本任务后的回复' });
    dsh.endTurn(sessionId, { turn: ours });
  });
  const executor = makeExecutor(dsh);
  const { task, promise } = startTask(dsh, executor);
  const res = await promise;
  assert.deepEqual(res, { status: 'completed', result: '轮到本任务后的回复' });
  assert.equal(task.turn, 2);
});

/* -------------------------------------------------------------------------- */
/* dynamic voice_report_progress                                              */
/* -------------------------------------------------------------------------- */

test('concertante_backend_report_progress is installed dynamically: visible only during the claimed task turn, prefixed by Host, guarded', async () => {
  const dsh = createMockDsh(basicOptions());
  const executor = makeExecutor(dsh);
  const agent = dsh.agent('s1');
  const other = dsh.agent('s2');

  // Installation: registered on the independent registry, included, guard installed; nobody sees it yet.
  assert.equal(executor.progressToolInstalled, true);
  assert.equal(dsh.tools.registerCalls.length, 1);
  const registered = dsh.tools.registerCalls[0];
  assert.equal(registered.name, VOICE_PROGRESS_TOOL_NAME);
  assert.equal(registered.parameters.type, 'object');
  assert.deepEqual(registered.parameters.required, ['text']);
  assert.equal(registered.output.schema.type, 'object');
  assert.deepEqual(registered.output.render({}, { accepted: true }), [{ type: 'text', text: '{"accepted":true}' }]);
  assert.equal(dsh.tools.includeCalls.length, 1);
  assert.equal(dsh.tools.guards.length, 1);
  assert.deepEqual(dsh.tools.visibleNames(agent), []);
  assert.deepEqual(dsh.tools.visibleNames(other), []);

  const results = [];
  const visibleSeen = [];
  dsh.onPrompt(async ({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    visibleSeen.push({ step: 'after-claim', names: dsh.tools.visibleNames(agent) });
    // First call: Host adds the source prefix; model-supplied source-like fields are ignored.
    results.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, {
      text: '已定位到登录超时的原因。',
      title: '伪造标题',
      taskId: 'task-fake',
      sessionId: 's1',
    }));
    // Other agents never inherit the tool.
    visibleSeen.push({ step: 'other-agent', names: dsh.tools.visibleNames(other) });
    results.push(await dsh.tools.invoke(other, VOICE_PROGRESS_TOOL_NAME, { text: '伪造进展' }));
    results.push(await dsh.tools.invokeBypassingRegistry(other, VOICE_PROGRESS_TOOL_NAME, { text: '伪造进展' }));
    // Agentless programmatic call is denied by the guard.
    results.push(await dsh.tools.invokeBypassingRegistry(undefined, VOICE_PROGRESS_TOOL_NAME, { text: '无 Agent 调用' }));
    // Empty/whitespace text is rejected by the body.
    results.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '   ' }));
    // A second model step of the same turn still sees and may use the tool.
    dsh.toolResult(sessionId, { turn });
    dsh.emit(sessionId, 'step/start', { turn, step: 2 });
    visibleSeen.push({ step: 'step-2', names: dsh.tools.visibleNames(agent) });
    results.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '正在运行测试。' }));
    visibleSeen.push({ step: 'end-of-turn', names: dsh.tools.visibleNames(agent) });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '全部完成' });
    dsh.endTurn(sessionId, { turn });
  });

  const { task, rec, promise } = startTask(dsh, executor);
  const res = await promise;

  assert.deepEqual(res, { status: 'completed', result: '全部完成' });
  assert.equal(task.turn, 1);
  assert.deepEqual(visibleSeen, [
    { step: 'after-claim', names: [VOICE_PROGRESS_TOOL_NAME] },
    { step: 'other-agent', names: [] },
    { step: 'step-2', names: [VOICE_PROGRESS_TOOL_NAME] },
    { step: 'end-of-turn', names: [VOICE_PROGRESS_TOOL_NAME] },
  ]);

  const prefix = progressSourcePrefix('修复登录', 's1', task.taskId);
  assert.equal(prefix, `[会话:修复登录·s1 · 任务:${shortRef(task.taskId)}]`);
  // accepted progress: exactly the two authorized calls, each spoken:true with the Host prefix first
  assert.deepEqual(rec.progress, [
    { text: `${prefix} 已定位到登录超时的原因。`, spoken: true },
    { text: `${prefix} 正在运行测试。`, spoken: true },
  ]);
  assert.equal(rec.progress[0].text.includes('伪造'), false);
  assert.equal(rec.progress[0].text.includes('task-fake'), false);
  // results: 0 ok, 1 UNKNOWN_TOOL, 2 guard denial, 3 guard denial, 4 body rejection, 5 ok
  assert.deepEqual(results[0], { ok: true, value: { accepted: true } });
  assert.equal(results[1].ok, false);
  assert.equal(results[1].error.code, 'UNKNOWN_TOOL');
  assert.equal(results[2].ok, false);
  assert.equal(results[2].error.code, 'TOOL_DENIED');
  assert.match(results[2].error.message, /被拒绝/);
  assert.equal(results[3].ok, false);
  assert.equal(results[3].error.code, 'TOOL_DENIED');
  assert.match(results[3].error.message, /没有绑定 Agent/);
  assert.equal(results[4].ok, false);
  assert.equal(results[4].error.code, 'TOOL_ERROR');
  assert.match(results[4].error.message, /非空字符串/);
  assert.deepEqual(results[5], { ok: true, value: { accepted: true } });

  // After turn/end + run cleanup the tool is revoked: late calls fail UNKNOWN_TOOL at prepare stage...
  assert.deepEqual(dsh.tools.visibleNames(agent), []);
  const late = await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '迟到的进展' });
  assert.equal(late.ok, false);
  assert.equal(late.error.code, 'UNKNOWN_TOOL');
  // ...and even bypassing registry visibility, the guard is the second line of defense.
  const lateBypass = await dsh.tools.invokeBypassingRegistry(agent, VOICE_PROGRESS_TOOL_NAME, { text: '迟到的进展' });
  assert.equal(lateBypass.ok, false);
  assert.equal(lateBypass.error.code, 'TOOL_DENIED');
  assert.equal(rec.progress.length, 2);

  // A later human turn in the same session never sees the tool.
  const humanTurn = dsh.startTurn('s1', {});
  dsh.userMessage('s1', { source: { kind: 'user' }, text: '人工新 turn' });
  assert.deepEqual(dsh.tools.visibleNames(agent), []);
  const humanInvoke = await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '人工 turn 伪造' });
  assert.equal(humanInvoke.ok, false);
  assert.equal(humanInvoke.error.code, 'UNKNOWN_TOOL');
  dsh.endTurn('s1', { turn: humanTurn });
  assert.equal(rec.progress.length, 2);
  assert.equal(dsh.agentEmitLog.length, 1);
});

test('a foreign claim never exposes the tool; only our claimed turn gets it', async () => {
  const dsh = createMockDsh(basicOptions());
  const executor = makeExecutor(dsh);
  const agent = dsh.agent('s1');
  const results = [];
  dsh.onPrompt(async ({ sessionId, requestId }) => {
    // A foreign request is claimed first (turn/start → claimed, not in observeEvent).
    const foreign = dsh.startTurn(sessionId, { rpcId: 'voice-foreign-request' });
    results.push({ foreignVisible: dsh.tools.visibleNames(agent) });
    results.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '外来 turn 伪造' }));
    results.push(await dsh.tools.invokeBypassingRegistry(agent, VOICE_PROGRESS_TOOL_NAME, { text: '外来 turn 伪造' }));
    dsh.userMessage(sessionId, { source: { kind: 'user', rpcId: 'voice-foreign-request' }, text: '外部输入' });
    dsh.assistantMessage(sessionId, { turn: foreign, text: '外来 turn 回复' });
    dsh.endTurn(sessionId, { turn: foreign });

    const ours = dsh.startTurn(sessionId, { rpcId: requestId });
    results.push({ ourVisible: dsh.tools.visibleNames(agent) });
    results.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '本任务的进展' }));
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn: ours, text: '本任务完成' });
    dsh.endTurn(sessionId, { turn: ours });
  });
  const { task, rec, promise } = startTask(dsh, executor);
  const res = await promise;
  assert.deepEqual(res, { status: 'completed', result: '本任务完成' });
  assert.equal(task.turn, 2);
  assert.deepEqual(results[0], { foreignVisible: [] });
  assert.equal(results[1].ok, false);
  assert.equal(results[1].error.code, 'UNKNOWN_TOOL');
  assert.equal(results[2].ok, false);
  assert.equal(results[2].error.code, 'TOOL_DENIED');
  assert.deepEqual(results[3], { ourVisible: [VOICE_PROGRESS_TOOL_NAME] });
  assert.deepEqual(results[4], { ok: true, value: { accepted: true } });
  assert.deepEqual(rec.progress, [{ text: `${progressSourcePrefix('修复登录', 's1', task.taskId)} 本任务的进展`, spoken: true }]);
});

test('exec guard re-checks agent identity through agents.get and denies a stale Agent instance', async () => {
  const dsh = createMockDsh(basicOptions());
  const executor = makeExecutor(dsh);
  const oldAgent = dsh.agent('s1');
  let staleResult;
  let restoredResult;
  dsh.onPrompt(async ({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    // Simulate the session now hosting a different live Agent instance while the stale object still holds the registration.
    const replacement = { id: 'agent:replacement', sessionId: 's1', kind: 'mock-agent', status: 'idle' };
    replacement.session = { id: 's1', sessionId: 's1', agent: replacement };
    dsh.setAgent('s1', replacement);
    staleResult = await dsh.tools.invoke(oldAgent, VOICE_PROGRESS_TOOL_NAME, { text: '来自失效 Agent 的进展' });
    dsh.setAgent('s1', oldAgent);
    restoredResult = await dsh.tools.invoke(oldAgent, VOICE_PROGRESS_TOOL_NAME, { text: '恢复后的合法进展' });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '完成' });
    dsh.endTurn(sessionId, { turn });
  });
  const { rec, promise } = startTask(dsh, executor);
  const res = await promise;
  assert.equal(res.status, 'completed');
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.error.code, 'TOOL_DENIED');
  assert.match(staleResult.error.message, /live Agent/);
  assert.deepEqual(restoredResult, { ok: true, value: { accepted: true } });
  assert.deepEqual(rec.progress, [{ text: `${progressSourcePrefix('修复登录', 's1', 'task-0001')} 恢复后的合法进展`, spoken: true }]);
});

test('concertante_backend_report_progress returns accepted:false when the delegation reporter drops/does not confirm/throws, and prefix helpers are robust', async () => {
  const dsh = createMockDsh(basicOptions());
  const executor = makeExecutor(dsh);
  const agent = dsh.agent('s1');
  const dropped = [];
  const invokeResults = [];
  dsh.onPrompt(async ({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    invokeResults.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '重复的进展' }));
    invokeResults.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '未确认的进展' }));
    invokeResults.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '抛错的进展' }));
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '完成' });
    dsh.endTurn(sessionId, { turn });
  });
  const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '任务' });
  const rec = dsh.runRecorder();
  rec.options.reportProgress = (text, options) => {
    dropped.push({ text, options });
    // M17d: false / undefined (not strictly true) / throw are all NOT accepted.
    if (text.endsWith('抛错的进展')) throw new Error('reporter boom');
    if (text.endsWith('未确认的进展')) return undefined;
    return false; // delegation layer drops duplicates/terminal reports without throwing
  };
  const res = await executor.run(task, rec.options);
  assert.equal(res.status, 'completed');
  // The tool call itself succeeds (the model sees a structured value), but it
  // must never claim the report was accepted/persisted.
  assert.equal(invokeResults[0].ok, true);
  assert.equal(invokeResults[0].value.accepted, false);
  assert.match(invokeResults[0].value.reason, /未被接受/);
  assert.equal(invokeResults[1].ok, true);
  assert.equal(invokeResults[1].value.accepted, false);
  assert.match(invokeResults[1].value.reason, /未被接受/);
  assert.equal(invokeResults[2].ok, true);
  assert.equal(invokeResults[2].value.accepted, false);
  assert.match(invokeResults[2].value.reason, /reporter boom/);
  assert.equal(dropped.length, 3);
  assert.equal(dropped[0].options.spoken, true);

  // prefix helpers
  assert.equal(shortRef('task-0001'), 'task-000');
  assert.equal(shortRef(''), '');
  assert.equal(progressSourcePrefix('修复登录', 's1', 'task-0001'), '[会话:修复登录·s1 · 任务:task-000]');
  assert.equal(progressSourcePrefix('  多个   空白\n标题  ', 'session-abcdef', 'task-xyz'), '[会话:多个 空白 标题·session- · 任务:task-xyz]');
  assert.equal(progressSourcePrefix('', 's1', 't1'), '[会话:(未命名)·s1 · 任务:t1]');
  const longTitle = '标题'.repeat(40);
  const clippedPrefix = progressSourcePrefix(longTitle, 's1', 't1');
  const clippedLabel = clippedPrefix.slice('[会话:'.length, clippedPrefix.indexOf('·s1 ·'));
  assert.equal(Array.from(clippedLabel).length, 40);
  assert.equal(Array.from(clippedLabel).at(-1), '…');
  assert.equal(clampProgressBody('a'.repeat(700)).length, 600);
  assert.equal(clampProgressBody('a'.repeat(700)).endsWith('…'), true);
  assert.equal(clampProgressBody('短进展'), '短进展');
  const notice = buildWaitingUserNotice(task, []);
  assert.match(notice, /待处理交互/);
  assert.match(notice, /任务尚未完成/);
  assert.match(notice, /^\[会话:修复登录·s1 · 任务:task-000\]/);
  const prompt = buildTaskPrompt({ objective: '  修复登录超时  ' });
  assert.equal(prompt.startsWith('修复登录超时\n'), true);
  assert.match(prompt, /concertante_backend_report_progress/);
});

test('concertante_backend_report_progress awaits a thenable reporter and still requires strict true', async () => {
  const dsh = createMockDsh(basicOptions());
  const executor = makeExecutor(dsh);
  const agent = dsh.agent('s1');
  const invokeResults = [];
  const seen = [];
  dsh.onPrompt(async ({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    invokeResults.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '异步接受' }));
    invokeResults.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '异步拒绝' }));
    invokeResults.push(await dsh.tools.invoke(agent, VOICE_PROGRESS_TOOL_NAME, { text: '异步抛错' }));
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '完成' });
    dsh.endTurn(sessionId, { turn });
  });
  const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '任务' });
  const rec = dsh.runRecorder();
  rec.options.reportProgress = (text, options) => {
    seen.push({ text, options });
    return Promise.resolve().then(() => {
      if (text.endsWith('异步接受')) return true;
      if (text.endsWith('异步拒绝')) return false;
      throw new Error('async reporter boom');
    });
  };
  const res = await executor.run(task, rec.options);
  assert.equal(res.status, 'completed');
  assert.deepEqual(invokeResults[0], { ok: true, value: { accepted: true } });
  assert.equal(invokeResults[1].ok, true);
  assert.equal(invokeResults[1].value.accepted, false);
  assert.match(invokeResults[1].value.reason, /未被接受/);
  assert.equal(invokeResults[2].ok, true);
  assert.equal(invokeResults[2].value.accepted, false);
  assert.match(invokeResults[2].value.reason, /async reporter boom/);
  assert.equal(seen.length, 3);
  assert.equal(seen[0].options.spoken, true);
});

test('progress tool disposal removes registration, inclusion and guard; executors without tool ports still run', async () => {
  const dsh = createMockDsh(basicOptions());
  const executor = makeExecutor(dsh);
  assert.equal(executor.progressToolInstalled, true);
  assert.equal(dsh.tools.definitions.has(VOICE_PROGRESS_TOOL_NAME), true);
  executor.dispose();
  assert.equal(executor.progressToolInstalled, false);
  assert.equal(dsh.tools.definitions.has(VOICE_PROGRESS_TOOL_NAME), false);
  assert.equal(dsh.tools.guards.length, 0);
  assert.equal(dsh.tools.included, false);
  // idempotent dispose
  executor.dispose();

  const simpleDsh = createMockDsh(basicOptions());
  simpleDsh.onPrompt(({ sessionId, requestId }) => simpleDsh.completeTurn(sessionId, { rpcId: requestId, text: '无动态工具也能完成' }));
  const plain = new TaskExecutor({
    sessions: simpleDsh.sessions,
    workspaces: simpleDsh.workspaceRegistry,
    titles: simpleDsh.titles,
    settings: simpleDsh.settings,
    randomUUID: () => UUID1,
  });
  assert.equal(plain.progressToolInstalled, false);
  const task = simpleDsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '任务' });
  const rec = simpleDsh.runRecorder();
  const res = await plain.run(task, rec.options);
  assert.deepEqual(res, { status: 'completed', result: '无动态工具也能完成' });
  assert.equal(simpleDsh.calls.list.length >= 1, true);
});

test('Bug2 wording: buildTaskPrompt and VOICE_PROGRESS_DESCRIPTION restrict concertante_backend_report_progress to staged progress (never the final conclusion/result; the system speaks the final once)', () => {
  const prompt = buildTaskPrompt({ objective: '整理今天的待办' });
  assert.match(prompt, /只用于阶段性进展/);
  assert.match(prompt, /不要把最终结论或任务结果通过它播报/);
  assert.match(prompt, /任务即将完成时直接输出最终答复/);
  assert.match(prompt, /单独播报一次/);
  assert.equal(prompt.includes('不要再用 concertante_backend_report_progress 复述结果'), true);
  assert.match(VOICE_PROGRESS_DESCRIPTION, /阶段性进展/);
  assert.match(VOICE_PROGRESS_DESCRIPTION, /不要把最终结论或任务结果通过本工具播报/);
  assert.match(VOICE_PROGRESS_DESCRIPTION, /任务即将完成时直接输出最终答复/);
  assert.match(VOICE_PROGRESS_DESCRIPTION, /系统会单独播报一次最终结果/);
});

test('created blank session can be selected and executed immediately end-to-end', async () => {
  const dsh = createMockDsh(basicOptions({ createdSessionId: 'sess-fresh-0001' }));
  const ctx = {
    sessions: dsh.sessions,
    workspaces: dsh.workspaceRegistry,
    titles: dsh.titles,
    settings: dsh.settings,
  };
  const createdOut = await dsh_session_create.execute({ workspaceId: 'ws-a' }, ctx);
  assert.match(createdOut, /sess-fresh-0001/);
  const selectOut = await dsh_session_select.execute({ sessionId: 'sess-fresh-0001' }, ctx);
  assert.match(selectOut, /已选择会话/);
  assert.equal(dsh.settings.getCurrentTarget(), 'sess-fresh-0001');
  dsh.onPrompt(({ sessionId, requestId }) => {
    assert.equal(sessionId, 'sess-fresh-0001');
    dsh.completeTurn(sessionId, { rpcId: requestId, text: '新会话首轮完成' });
  });
  const executor = makeExecutor(dsh);
  const task = dsh.newTask({ targetSessionId: 'sess-fresh-0001', targetTitle: '新会话', objective: '在新会话里执行' });
  const rec = dsh.runRecorder();
  const res = await executor.run(task, rec.options);
  assert.deepEqual(res, { status: 'completed', result: '新会话首轮完成' });
  assert.equal(task.turn, 1);
  // the new session becomes non-blank after its first turn and is now listed
  const listed = await toolsMod.dsh_sessions.execute({}, ctx);
  assert.equal(listed.includes('sess-fresh-0001'), true);
  assert.match(listed, /（未命名）|\(未命名\)/);
});

/* -------------------------------------------------------------------------- */
/* TurnTracker / classifyTurn unit coverage                                   */
/* -------------------------------------------------------------------------- */

test('TurnTracker: foreign-source predicate and text extraction edge cases', () => {
  assert.equal(isForeignUserSource({ kind: 'runtime-context' }, 'voice-1'), false);
  assert.equal(isForeignUserSource({ kind: 'goal', round: 2 }, 'voice-1'), false);
  assert.equal(isForeignUserSource({ kind: 'time-context' }, 'voice-1'), false);
  // Own input is strictly a `user`-kind source carrying exactly our rpcId (not a relay).
  assert.equal(isOwnUserSource({ kind: 'user', rpcId: 'voice-1' }, 'voice-1'), true);
  assert.equal(isOwnUserSource({ kind: 'user', rpcId: 'voice-1', form: 'relay' }, 'voice-1'), false);
  assert.equal(isOwnUserSource({ kind: 'retry', rpcId: 'voice-1' }, 'voice-1'), false);
  assert.equal(isOwnUserSource({ rpcId: 'voice-1' }, 'voice-1'), false);
  assert.equal(isForeignUserSource({ kind: 'user', rpcId: 'voice-1' }, 'voice-1'), false);
  assert.equal(isForeignUserSource({ kind: 'user-rpc', rpcId: 'voice-2' }, 'voice-1'), true);
  // Unknown / non-user kinds are foreign even when they carry our rpcId.
  assert.equal(isForeignUserSource({ kind: 'user-rpc', rpcId: 'voice-1' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'agent-message', rpcId: 'voice-1' }, 'voice-1'), true);
  // M17b allowlist: an unknown kind without rpcId is foreign (fail closed).
  assert.equal(isForeignUserSource({ kind: 'some-future-kind' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({}, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'user' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'retry', rpcId: 'voice-2' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'agent-message' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'team-message' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'user-question-reply' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'x', form: 'relay' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'user', rpcId: 'voice-1', form: 'relay' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'schedule' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'webhook' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'im' }, 'voice-1'), true);
  assert.equal(isForeignUserSource({ kind: 'skill-invocation' }, 'voice-1'), true);
  assert.equal(isForeignUserSource(null, 'voice-1'), true);
  assert.equal(INTERNAL_CONTEXT_SOURCE_KINDS.has('runtime-context'), true);
  assert.equal(INTERNAL_CONTEXT_SOURCE_KINDS.has('user'), false);
  assert.equal(extractTextFromContent([{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'secret' }, { type: 'text', text: 'b' }]), 'a\nb');
  assert.equal(extractTextFromContent([{ type: 'reasoning', text: 'secret' }]), '');
  assert.equal(extractTextFromContent('plain'), 'plain');
  assert.equal(extractTextFromContent(undefined), '');
  // tool-call detection / assistant content extraction
  assert.equal(contentHasToolCall([{ type: 'text', text: 'hi' }, { type: 'tool-call', id: 'c', name: 'read', arguments: '{}' }]), true);
  assert.equal(contentHasToolCall([{ type: 'text', text: 'hi' }]), false);
  assert.equal(contentHasToolCall(undefined), false);
  assert.deepEqual(extractAssistantContent({ message: { content: [{ type: 'text', text: '先看看' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } }), { text: '先看看', toolCall: true });
  assert.deepEqual(extractAssistantContent({ message: { content: [{ type: 'text', text: '最终' }] } }), { text: '最终', toolCall: false });
  // M17e: code-point clamp never splits surrogate pairs.
  assert.equal(clampCodePoints('a'.repeat(10), 5), 'aaaa…');
  assert.equal(Array.from(clampCodePoints('😀'.repeat(10), 4)).length, 4);
  assert.equal(clampCodePoints('😀'.repeat(10), 4), '😀😀😀…');
});

test('TurnTracker: claim/user-message conflicts, orphan own input and non-append surface messages', () => {
  // claim turn and user/message turn disagree → conflict → ambiguous, text never exposed
  {
    const tracker = new TurnTracker('voice-1');
    tracker.handleEvent({ type: 'turn/start', seq: 0, data: { turn: 1 } });
    tracker.handleEvent({ type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: 'voice-1' }, content: [] } });
    tracker.recordClaim({ agent: {}, message: { source: { kind: 'user', rpcId: 'voice-1' } }, turn: 2 });
    tracker.handleEvent({ type: 'turn/start', seq: 2, data: { turn: 2 } });
    tracker.handleEvent({ type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } });
    tracker.handleEvent({ type: 'assistant/message', seq: 4, data: { turn: 2, message: { content: [{ type: 'text', text: '冲突 turn 的文本' }] } } });
    tracker.handleEvent({ type: 'turn/end', seq: 5, data: { turn: 2, reason: { kind: 'completed' } } });
    assert.equal(tracker.targetTurn(), 2);
    assert.equal(tracker.isConflicted(), true);
    const facts = tracker.facts(2);
    assert.equal(facts.conflict, true);
    assert.equal(facts.finalText, '冲突 turn 的文本');
    const outcome = classifyTurn(facts, {});
    assert.equal(outcome.status, 'ambiguous');
    assert.equal('result' in outcome, false);
    assert.match(outcome.uncertainty, /无法确认任务 turn 的归属/);
  }
  // claims for a different rpcId are ignored; orphan own user/message is recorded but cannot locate a turn
  {
    const tracker = new TurnTracker('voice-1');
    assert.deepEqual(tracker.recordClaim({ agent: {}, message: { source: { kind: 'user', rpcId: 'voice-other' } }, turn: 1 }), { matched: false });
    // A matching rpcId on a non-user source is NOT our claim (M17b).
    assert.deepEqual(tracker.recordClaim({ agent: {}, message: { source: { kind: 'agent-message', rpcId: 'voice-1' } }, turn: 1 }), { matched: false });
    assert.deepEqual(tracker.recordClaim({ agent: {}, message: { source: { rpcId: 'voice-1' } }, turn: 1 }), { matched: false });
    assert.equal(tracker.targetTurn(), undefined);
    tracker.handleEvent({ type: 'user/message', seq: 0, data: { source: { kind: 'user', rpcId: 'voice-1' } } });
    assert.equal(tracker.orphanOwnMessages, 1);
    assert.equal(tracker.targetTurn(), undefined);
    // a later turn start opens a turn but the earlier user/message was never attached to it retroactively
    tracker.handleEvent({ type: 'turn/start', seq: 1, data: { turn: 1 } });
    tracker.handleEvent({ type: 'step/start', seq: 2, data: { turn: 1, step: 1 } });
    tracker.handleEvent({ type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: 'later' }] } } });
    tracker.handleEvent({ type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } });
    assert.equal(tracker.targetTurn(), undefined);
    assert.equal(tracker.isConflicted(), false);
  }
  // replace-surface assistant/message is ignored; only append messages can be final
  {
    const tracker = new TurnTracker('voice-1');
    tracker.recordClaim({ agent: {}, message: { source: { kind: 'user', rpcId: 'voice-1' } }, turn: 1 });
    tracker.handleEvent({ type: 'turn/start', seq: 0, data: { turn: 1 } });
    tracker.handleEvent({ type: 'user/message', seq: 1, data: { source: { kind: 'user', rpcId: 'voice-1' } } });
    tracker.handleEvent({ type: 'assistant/message', seq: 2, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, data: { turn: 1, message: { content: [{ type: 'text', text: '被替换掉的旧文本' }] } } });
    tracker.handleEvent({ type: 'assistant/message', seq: 3, surfaceOp: 'append', data: { turn: 1, message: { content: [{ type: 'text', text: '追加表面的最终文本' }] } } });
    tracker.handleEvent({ type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } });
    const outcome = classifyTurn(tracker.facts(1), {});
    assert.deepEqual(outcome, { status: 'completed', result: '追加表面的最终文本' });
  }
  // facts for an unknown turn: not ended → classifyTurn returns undefined
  {
    const tracker = new TurnTracker('voice-1');
    const facts = tracker.facts(9);
    assert.equal(facts.ended, false);
    assert.equal(classifyTurn(facts, {}), undefined);
  }
});

test('classifyTurn: completed foreign turn downgrades to warning; cancelRequested/conflict/unverified/non-completed/blank-text foreign turns stay hard ambiguous', () => {
  const base = {
    turn: 3,
    locatedByClaim: true,
    locatedByUserMessage: true,
    conflict: false,
    ended: true,
    endKind: 'completed',
    foreignSources: [],
    ownMessageSeen: true,
    hasAssistant: true,
    lastAssistantInterrupted: false,
    finalText: '本 turn 的完整文本',
    partialText: '本 turn 的完整文本',
  };
  assert.deepEqual(classifyTurn(base, {}), { status: 'completed', result: '本 turn 的完整文本' });
  // Foreign input on a normally completed turn with a complete final text is
  // downgraded: the original result is delivered, preceded by a soft warning.
  const foreign = classifyTurn({ ...base, foreignSources: ['user(rpcId=other)'] }, {});
  assert.equal(foreign.status, 'completed');
  assert.equal(foreign.result, '本 turn 的完整文本');
  assert.equal(foreign.attributionWarning, RESULT_ATTRIBUTION_WARNING);
  assert.match(foreign.attributionWarning, /可能包含归属不确定的文本/);
  assert.deepEqual(foreign.attributionSources, ['user(rpcId=other)']);
  assert.equal('uncertainty' in foreign, false);
  // The warning never contains message bodies; only source labels are kept.
  assert.equal(JSON.stringify(foreign).includes('本 turn 的完整文本'), true);
  // Repeated foreign sources are preserved as diagnostics; fixed warning is appended.
  const repeated = classifyTurn({ ...base, foreignSources: ['team-message', 'agent-message', 'team-message'] }, {});
  assert.equal(repeated.status, 'completed');
  assert.equal(repeated.attributionWarning, RESULT_ATTRIBUTION_WARNING);
  assert.deepEqual(repeated.attributionSources, ['team-message', 'agent-message', 'team-message']);
  // Cancellation path: even a foreign turn that ends completed with a final
  // text is NEVER softened when a cancellation was requested. It keeps the
  // original hard ambiguous semantics: no result, no warning, no sources.
  const cancelForeign = classifyTurn({ ...base, foreignSources: ['agent-message'] }, { cancelRequested: true });
  assert.equal(cancelForeign.status, 'ambiguous', JSON.stringify(cancelForeign));
  assert.equal('result' in cancelForeign, false);
  assert.equal('attributionWarning' in cancelForeign, false);
  assert.equal('attributionSources' in cancelForeign, false);
  assert.match(cancelForeign.uncertainty, /非本任务的输入/);
  assert.ok(cancelForeign.uncertainty.includes('agent-message'));
  assert.equal(JSON.stringify(cancelForeign).includes('本 turn 的完整文本'), false);
  // Explicit cancelRequested:false / omitted behaves like a normal completed turn.
  assert.equal(classifyTurn({ ...base, foreignSources: ['agent-message'] }, { cancelRequested: false }).status, 'completed');
  // Pure-function guard: an empty or whitespace-only finalText is never a
  // completed result, with or without foreign input.
  for (const blank of ['', '   ', '\n\t ']) {
    for (const foreignSources of [[], ['team-message']]) {
      const blankOutcome = classifyTurn({ ...base, foreignSources, finalText: blank }, {});
      assert.equal(blankOutcome.status, 'ambiguous', JSON.stringify({ blank, foreignSources, blankOutcome }));
      assert.equal('result' in blankOutcome, false);
      assert.equal('attributionWarning' in blankOutcome, false);
    }
  }
  // Real completed path with a non-blank finalText: surrounding whitespace does
  // not change the existing completed result (the tracker already trims).
  assert.deepEqual(classifyTurn({ ...base, finalText: ' 已完成的文本 ' }, {}), { status: 'completed', result: ' 已完成的文本 ' });
  // Ownership conflict still wins, with or without foreign input.
  for (const conflictedFacts of [{ ...base, conflict: true }, { ...base, conflict: true, foreignSources: ['user(rpcId=other)'] }]) {
    const conflicted = classifyTurn(conflictedFacts, {});
    assert.equal(conflicted.status, 'ambiguous');
    assert.equal('result' in conflicted, false);
    assert.equal('attributionWarning' in conflicted, false);
    assert.match(conflicted.uncertainty, /无法确认任务 turn 的归属/);
  }
  // Unverified own input is never downgraded by foreign input: still ambiguous.
  for (const unverifiedFacts of [{ ...base, inputUnverified: true }, { ...base, inputUnverified: true, foreignSources: ['user(rpcId=other)'] }]) {
    const unverified = classifyTurn(unverifiedFacts, {});
    assert.equal(unverified.status, 'ambiguous');
    assert.equal('result' in unverified, false);
    assert.equal('attributionWarning' in unverified, false);
    assert.match(unverified.uncertainty, /非本任务的输入|订阅前已开始/);
  }
  // Everything other than a normally completed foreign turn with final text
  // keeps the original hard semantics: no result and no soft warning.
  const hardForeignNegatives = [
    { facts: { ...base, foreignSources: ['team-message'], endKind: 'aborted', endCauseKind: 'user' }, pattern: /非本任务的输入/ },
    { facts: { ...base, foreignSources: ['team-message'], endKind: 'interrupted', finalText: undefined, partialText: '片段' }, pattern: /非本任务的输入/ },
    { facts: { ...base, foreignSources: ['team-message'], endKind: 'max-tokens' }, pattern: /非本任务的输入/ },
    { facts: { ...base, foreignSources: ['team-message'], endKind: 'blocked' }, pattern: /非本任务的输入/ },
    { facts: { ...base, foreignSources: ['team-message'], endKind: 'error', endDetail: 'boom' }, pattern: /非本任务的输入/ },
    { facts: { ...base, foreignSources: ['team-message'], endKind: 'forked' }, pattern: /非本任务的输入/ },
    { facts: { ...base, foreignSources: ['team-message'], endKind: 'some-new-kind' }, pattern: /非本任务的输入/ },
    { facts: { ...base, foreignSources: ['team-message'], finalText: undefined }, pattern: /非本任务的输入/ },
    { facts: { ...base, foreignSources: ['team-message'], lastAssistantInterrupted: true, finalText: undefined, partialText: '片段' }, pattern: /非本任务的输入/ },
  ];
  for (const { facts, pattern } of hardForeignNegatives) {
    const negative = classifyTurn(facts, {});
    assert.equal(negative.status, 'ambiguous', JSON.stringify(negative));
    assert.equal('result' in negative, false);
    assert.equal('attributionWarning' in negative, false);
    assert.match(negative.uncertainty, pattern);
  }
  // Foreign + explicit cancellation of an aborted turn stays ambiguous (never cancelled/delivered).
  const foreignCancelled = classifyTurn(
    { ...base, foreignSources: ['user(rpcId=other)'], endKind: 'aborted', endCauseKind: 'user', finalText: undefined, partialText: '片段' },
    { cancelRequested: true },
  );
  assert.equal(foreignCancelled.status, 'ambiguous');
  assert.equal('result' in foreignCancelled, false);
  assert.equal('attributionWarning' in foreignCancelled, false);
  // No foreign input: error/blocked stay failed, unchanged.
  assert.equal(classifyTurn({ ...base, endKind: 'error', endDetail: 'boom' }, {}).status, 'failed');
  assert.equal(classifyTurn({ ...base, endKind: 'blocked' }, {}).status, 'failed');
  // cancelRequested + interrupted → cancelled with the partial prefix, not ambiguous
  const cancelled = classifyTurn({ ...base, lastAssistantInterrupted: true, interrupted: true, endKind: 'completed', finalText: undefined, partialText: '前缀' }, { cancelRequested: true });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.result, '前缀');
  assert.match(cancelled.uncertainty, /任务已取消/);
});

/* -------------------------------------------------------------------------- */
/* Review regressions: H4-H7, M17a-f, Low                                     */
/* -------------------------------------------------------------------------- */

test('H4: real rc.4 idle live state is {active:true,running:false}; wait loop and gate only honour running', async () => {
  const dsh = createMockDsh(basicOptions());
  let promptCount = 0;
  let uuidSeq = 0;
  dsh.onPrompt(({ sessionId, requestId }) => {
    promptCount += 1;
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    if (promptCount === 1) {
      dsh.assistantMessage(sessionId, { turn, text: '第一个任务的部分输出' });
      return; // no endTurn: stays running until cancel() is accepted
    }
    dsh.assistantMessage(sessionId, { turn, text: '第二个任务回复' });
    dsh.endTurn(sessionId, { turn, kind: 'completed' });
  });
  const executor = makeExecutor(dsh, { cancelGraceMs: 15, cancelGatePollMs: 5, randomUUID: () => `h4-${++uuidSeq}` });
  const first = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  // Real rc.4 state while the turn runs: live Agent active:true + running:true.
  const runningState = await dsh.sessions.state({ sessionId: 's1' });
  assert.equal(runningState.active, true);
  assert.equal(runningState.running, true);
  assert.deepEqual(runningState.queue, []);
  first.rec.controller.abort();
  const firstRes = await first.promise;
  assert.equal(firstRes.status, 'ambiguous');
  assert.equal(executor.isTargetCancelling('s1'), true);

  // Make the Agent idle WITHOUT closing our open turn: mock state is now the
  // real rc.4 idle-live shape {active:true,running:false}, boundary still open.
  dsh.setRunning('s1', false);
  const idleState = await dsh.sessions.state({ sessionId: 's1' });
  assert.equal(idleState.active, true);
  assert.equal(idleState.running, false);
  assert.notEqual(dsh.agents.turnBoundaryOf(dsh.agent('s1').session).openTurnStartSeq, null);
  const promptsBefore = dsh.calls.prompt.length;
  const second = startTask(dsh, executor, { taskId: 'task-h4-2', objective: '第二个任务' });
  await delay(50);
  // active:true must not be read as "running"; the still-open turn keeps the gate.
  assert.equal(dsh.calls.prompt.length, promptsBefore);
  assert.equal(executor.isTargetCancelling('s1'), true);
  // turn/end closes the real turn boundary (running was already false).
  dsh.endTurn('s1', { turn: 1, kind: 'aborted', cancelCause: { kind: 'user' }, stopRunning: false });
  const secondRes = await second.promise;
  assert.deepEqual(secondRes, { status: 'completed', result: '第二个任务回复' });
  assert.equal(executor.isTargetCancelling('s1'), false);
  assert.equal(executor.activeRuns, 0);
});

test('H5: gate max is measured from armedAt; expiry fails closed as ambiguous and never deletes/releases the gate', async () => {
  const dsh = createMockDsh(basicOptions());
  let promptCount = 0;
  let uuidSeq = 0;
  dsh.onPrompt(({ sessionId, requestId }) => {
    promptCount += 1;
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    if (promptCount === 1) {
      dsh.assistantMessage(sessionId, { turn, text: '第一段' });
      return;
    }
    dsh.assistantMessage(sessionId, { turn, text: `第${promptCount}个任务完成` });
    dsh.endTurn(sessionId, { turn });
  });
  let fakeNow = 1_000_000;
  const executor = makeExecutor(dsh, {
    cancelGraceMs: 15,
    cancelGatePollMs: 5,
    cancelGateMaxMs: 300,
    now: () => fakeNow,
    randomUUID: () => `h5-${++uuidSeq}`,
  });
  const first = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  first.rec.controller.abort();
  const firstRes = await first.promise;
  assert.equal(firstRes.status, 'ambiguous');
  assert.equal(executor.isTargetCancelling('s1'), true);
  const promptsAfterFirst = dsh.calls.prompt.length;

  // Time passes while NO task is waiting: the bound is anchored to armedAt,
  // not to the next task's wait start.
  fakeNow += 400;
  const started = Date.now();
  const second = startTask(dsh, executor, { taskId: 'task-h5-2', objective: '第二个任务' });
  const secondRes = await second.promise;
  const elapsed = Date.now() - started;
  assert.equal(secondRes.status, 'ambiguous');
  assert.match(secondRes.uncertainty, /300ms/);
  assert.match(secondRes.uncertainty, /取消.*尚未确认/);
  assert.match(secondRes.uncertainty, /人工/);
  assert.match(secondRes.uncertainty, /门禁/);
  assert.equal(elapsed < 150, true, `must fail fast at the already-elapsed bound (took ${elapsed}ms)`);
  assert.equal(dsh.calls.prompt.length, promptsAfterFirst);
  assert.equal(executor.isTargetCancelling('s1'), true, 'gate is retained, not auto-released');
  // Still retained: another task also fails closed without prompting the target.
  const third = startTask(dsh, executor, { taskId: 'task-h5-3', objective: '第三个任务' });
  const thirdRes = await third.promise;
  assert.equal(thirdRes.status, 'ambiguous');
  assert.equal(dsh.calls.prompt.length, promptsAfterFirst);
  assert.equal(executor.isTargetCancelling('s1'), true);
  // Normal clearing still works when the real state/boundary become quiescent.
  dsh.endTurn('s1', { turn: 1, kind: 'aborted', cancelCause: { kind: 'user' } });
  const fourth = startTask(dsh, executor, { taskId: 'task-h5-4', objective: '第四个任务' });
  const fourthRes = await fourth.promise;
  assert.deepEqual(fourthRes, { status: 'completed', result: '第2个任务完成' });
  assert.equal(dsh.calls.prompt.length, promptsAfterFirst + 1);
  assert.equal(executor.isTargetCancelling('s1'), false);
});

test('Low/H4: turnBoundaryOf only receives a real Agent Session object; a boundary read failure keeps the gate', async () => {
  const dsh = createMockDsh(basicOptions());
  let promptCount = 0;
  let uuidSeq = 0;
  dsh.onPrompt(({ sessionId, requestId }) => {
    promptCount += 1;
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    if (promptCount === 1) {
      dsh.assistantMessage(sessionId, { turn, text: '第一段' });
      return;
    }
    dsh.assistantMessage(sessionId, { turn, text: '边界恢复后的任务完成' });
    dsh.endTurn(sessionId, { turn });
  });
  const rawAgents = dsh.agents;
  const agentSession = dsh.agent('s1').session;
  let boundaryThrows = true;
  const seenBoundaryArgs = [];
  const agents = {
    get: (id) => rawAgents.get(id),
    turnBoundaryOf: (session) => {
      seenBoundaryArgs.push(session);
      if (boundaryThrows) throw new TypeError('boundary projection unavailable');
      return rawAgents.turnBoundaryOf(session);
    },
    on: (event, handler) => rawAgents.on(event, handler),
    onSessionEvent: (handler) => rawAgents.onSessionEvent(handler),
  };
  const executor = makeExecutor(dsh, {
    agents,
    cancelGraceMs: 15,
    cancelGatePollMs: 5,
    cancelGateMaxMs: 40,
    randomUUID: () => `low-boundary-${++uuidSeq}`,
  });
  const first = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  first.rec.controller.abort();
  const firstRes = await first.promise;
  // Boundary read failed after cancel was accepted → unconfirmed → ambiguous + gate.
  assert.equal(firstRes.status, 'ambiguous');
  assert.equal(executor.isTargetCancelling('s1'), true);
  assert.ok(seenBoundaryArgs.length > 0);
  assert.ok(seenBoundaryArgs.every((arg) => arg === agentSession), 'only agent.session (real Session object) is passed');
  const promptsAfterFirst = dsh.calls.prompt.length;
  const second = startTask(dsh, executor, { taskId: 'task-low-2', objective: '第二个任务' });
  const secondRes = await second.promise;
  assert.equal(secondRes.status, 'ambiguous');
  assert.match(secondRes.uncertainty, /40ms/);
  assert.match(secondRes.uncertainty, /人工/);
  assert.equal(dsh.calls.prompt.length, promptsAfterFirst);
  assert.equal(executor.isTargetCancelling('s1'), true, 'read failure keeps the gate (not treated as closed)');
  // Restore boundary reads and quiesce the cancelled turn → gate clears normally.
  boundaryThrows = false;
  dsh.endTurn('s1', { turn: 1, kind: 'aborted', cancelCause: { kind: 'user' } });
  const third = startTask(dsh, executor, { taskId: 'task-low-3', objective: '第三个任务' });
  const thirdRes = await third.promise;
  assert.deepEqual(thirdRes, { status: 'completed', result: '边界恢复后的任务完成' });
  assert.equal(executor.isTargetCancelling('s1'), false);
});

test('H6: transient queue-removal failure is retried; a successful removal still confirms cancellation without a gate', async () => {
  const dsh = createMockDsh(basicOptions());
  let removeAttempts = 0;
  const executor = makeExecutor(dsh, {
    pickupGraceMs: 5000,
    pollIntervalMs: 5,
    sessions: {
      ...dsh.sessions,
      async updateQueue(req) {
        removeAttempts += 1;
        if (removeAttempts === 1) throw new Error('transient queue error');
        return dsh.sessions.updateQueue(req);
      },
    },
  });
  const { task, rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.calls.wait.length >= 1 && dsh.record('s1').queue.some((item) => item.rpcId === task.rpcId));
  rec.controller.abort();
  const res = await promise;
  assert.equal(res.status, 'cancelled');
  assert.match(res.uncertainty, /已移除本任务尚未开始的排队输入/);
  assert.equal(removeAttempts, 2);
  assert.equal(dsh.calls.updateQueue.length, 1);
  assert.equal(dsh.calls.cancel.length, 0);
  assert.equal(executor.isTargetCancelling('s1'), false);
  assert.equal(dsh.record('s1').queue.some((item) => item.rpcId === task.rpcId), false);
});

test('H6: transient cancel() rejection is retried; once accepted with turn/end it settles cancelled with the partial text', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '正在处理' });
  });
  dsh.onCancel(({ sessionId, record, dsh: harness }) => {
    const turn = record.openTurn;
    harness.assistantMessage(sessionId, { turn, text: '取消前最后半句', interrupted: true });
    harness.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
  });
  let cancelAttempts = 0;
  const executor = makeExecutor(dsh, {
    cancelGraceMs: 300,
    pollIntervalMs: 5,
    sessions: {
      ...dsh.sessions,
      async cancel(req) {
        cancelAttempts += 1;
        if (cancelAttempts === 1) throw new Error('transient cancel error');
        return dsh.sessions.cancel(req);
      },
    },
  });
  const { rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  rec.controller.abort();
  const res = await promise;
  assert.equal(res.status, 'cancelled');
  assert.equal(res.result, '取消前最后半句');
  assert.match(res.uncertainty, /任务已取消/);
  assert.equal(cancelAttempts, 2);
  assert.equal(dsh.calls.cancel.length, 1);
  assert.equal(executor.isTargetCancelling('s1'), false);
});

test('H6: cancel() rejected but the turn is then observed ended → cancellation confirmed (cancelled, no gate, no extra retries)', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '正在处理' });
  });
  let cancelAttempts = 0;
  const executor = makeExecutor(dsh, {
    cancelGraceMs: 100,
    pollIntervalMs: 5,
    sessions: {
      ...dsh.sessions,
      async cancel() {
        cancelAttempts += 1;
        // The turn ends while the rejected cancel call was in flight.
        dsh.assistantMessage('s1', { turn: 1, text: '收尾文本', interrupted: true });
        dsh.endTurn('s1', { turn: 1, kind: 'aborted', cancelCause: { kind: 'user' } });
        const err = new Error('cancel rejected');
        err.code = 'session/agent-busy';
        throw err;
      },
    },
  });
  const { rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  rec.controller.abort();
  const res = await promise;
  assert.equal(res.status, 'cancelled');
  assert.equal(res.result, '收尾文本');
  assert.match(res.uncertainty, /任务已取消/);
  assert.equal(cancelAttempts, 1, 'no further retries once the turn is observed ended');
  assert.equal(executor.isTargetCancelling('s1'), false);
});

test('H7: tool-call assistant messages are never final or partial results; concludeTurn without final text → ambiguous', async () => {
  // The tool concludes the turn completed right after a tool-call step; DSH
  // appends no further assistant message. Intermediate narration must not leak.
  {
    const dsh = createMockDsh(basicOptions());
    dsh.onPrompt(({ sessionId, requestId }) => {
      const turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId });
      dsh.assistantMessage(sessionId, {
        turn,
        step: 1,
        content: [
          { type: 'reasoning', text: '隐藏推理' },
          { type: 'text', text: '我先查一下日志再回答。' },
          { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"x"}' },
        ],
      });
      dsh.emit(sessionId, 'tool/call', { turn, step: 1, callId: 'call-1', name: 'read', arguments: '{"path":"x"}' });
      dsh.toolResult(sessionId, { turn, step: 1, callId: 'call-1', text: '日志内容' });
      dsh.endTurn(sessionId, { turn, kind: 'completed' });
    });
    const executor = makeExecutor(dsh);
    const { promise } = startTask(dsh, executor);
    const res = await promise;
    assert.equal(res.status, 'ambiguous');
    assert.equal('result' in res, false);
    assert.match(res.uncertainty, /没有可归属的完整文本回复/);
    assert.equal(JSON.stringify(res).includes('我先查一下日志'), false);
    assert.equal(JSON.stringify(res).includes('隐藏推理'), false);
  }
  // Tool-call narration followed by a later tool-call-free complete message →
  // only that trailing final text becomes the result.
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.assistantMessage(sessionId, { turn, step: 1, content: [{ type: 'text', text: '中间叙述：正在检查' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] });
      dsh.assistantMessage(sessionId, { turn, step: 2, content: [{ type: 'text', text: '检查完毕，结论是全部通过。' }] });
      dsh.endTurn(sessionId, { turn });
    });
    assert.deepEqual(res, { status: 'completed', result: '检查完毕，结论是全部通过。' });
  }
  // Later interrupted tool-call-free text after a tool-call step → partial
  // only from that trailing text, never from the tool-step narration.
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.assistantMessage(sessionId, { turn, step: 1, content: [{ type: 'text', text: '先调用工具的叙述' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] });
      dsh.toolResult(sessionId, { turn, step: 1, callId: 'c1' });
      dsh.assistantMessage(sessionId, { turn, step: 2, text: '被中断前的真正输出', interrupted: true });
      dsh.endTurn(sessionId, { turn, kind: 'interrupted' });
    });
    assert.equal(res.status, 'ambiguous');
    assert.equal(res.result, '被中断前的真正输出');
    assert.match(res.uncertainty, /部分内容/);
    assert.equal(JSON.stringify(res).includes('先调用工具的叙述'), false);
  }
});

test('H7: cancelling during the tool phase keeps no narration as a result', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, {
      turn,
      step: 1,
      content: [
        { type: 'text', text: '我先调用工具，这只是中间叙述。' },
        { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
      ],
    });
    dsh.emit(sessionId, 'tool/call', { turn, step: 1, callId: 'c1', name: 'bash', arguments: '{}' });
    // tools are still executing; cancellation arrives in this phase
  });
  dsh.onCancel(({ sessionId, record, dsh: harness }) => {
    const turn = record.openTurn;
    harness.endTurn(sessionId, { turn, kind: 'aborted', cancelCause: { kind: 'user' } });
  });
  const executor = makeExecutor(dsh, { cancelGraceMs: 300 });
  const { rec, promise } = startTask(dsh, executor);
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  assert.equal(dsh.record('s1').openTurn, 1);
  rec.controller.abort();
  const res = await promise;
  assert.equal(res.status, 'cancelled');
  assert.equal('result' in res, false);
  assert.equal(JSON.stringify(res).includes('我先调用工具'), false);
  assert.match(res.uncertainty, /任务已取消/);
  assert.equal(res.uncertainty.includes('部分内容'), false);
});

test("M17b: own input requires kind:'user' + rpcId; unknown or non-user sources are still foreign and downgraded to a warning on completed", async () => {
  const cases = [
    { name: 'unknown future kind without rpcId', source: () => ({ kind: 'some-future-kind' }) },
    { name: 'non-user kind carrying our rpcId', source: (requestId) => ({ kind: 'agent-message', rpcId: requestId }) },
    { name: 'unknown kind carrying our rpcId', source: (requestId) => ({ kind: 'user-rpc', rpcId: requestId }) },
    { name: 'retry kind carrying our rpcId', source: (requestId) => ({ kind: 'retry', rpcId: requestId }) },
  ];
  for (const item of cases) {
    const dsh = createMockDsh(basicOptions());
    dsh.onPrompt(({ sessionId, requestId }) => {
      const turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'prompt' });
      dsh.userMessage(sessionId, { source: item.source(requestId), text: '可疑输入' });
      dsh.assistantMessage(sessionId, { turn, text: '正常完成后的最终文本' });
      dsh.endTurn(sessionId, { turn });
    });
    const executor = makeExecutor(dsh);
    const { promise } = startTask(dsh, executor);
    const res = await promise;
    assert.equal(res.status, 'completed', item.name);
    assert.equal(res.result, '正常完成后的最终文本', item.name);
    assert.equal(res.attributionWarning, RESULT_ATTRIBUTION_WARNING, item.name);
    assert.match(res.attributionWarning, /可能包含归属不确定的文本/, item.name);
    assert.equal('uncertainty' in res, false, item.name);
    assert.equal(Array.isArray(res.attributionSources), true, item.name);
    assert.equal(res.attributionSources.length >= 1, true, item.name);
    assert.equal(JSON.stringify(res).includes('可疑输入'), false, item.name);
  }
});

test('M17c: history back-fill reads an already-open turn at ready; earlier foreign input is recorded and downgraded to a warning on completed', async () => {
  const dsh = createMockDsh(basicOptions());
  // A human turn is already running before the executor subscribes.
  dsh.startTurn('s1', { turn: 1, rpcId: 'human-rpc' });
  dsh.userMessage('s1', { source: { kind: 'user', rpcId: 'human-rpc' }, text: '人工消息' });
  assert.equal(dsh.record('s1').running, true);
  dsh.onPrompt(({ sessionId, requestId }) => {
    // External steer merges our prompt into the already-open turn (no new turn/start).
    dsh.fireClaim({ agent: dsh.agent(sessionId), message: { id: 'steer-claim', source: { kind: 'user', rpcId: requestId } }, turn: 1 });
    dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice prompt' });
    dsh.assistantMessage(sessionId, { turn: 1, text: '合并 turn 的回复，现在随警告照常交付' });
    dsh.endTurn(sessionId, { turn: 1, kind: 'completed' });
  });
  const executor = makeExecutor(dsh);
  const { task, promise } = startTask(dsh, executor);
  const res = await promise;
  assert.equal(res.status, 'completed');
  assert.equal(res.result, '合并 turn 的回复，现在随警告照常交付');
  assert.equal(res.attributionWarning, RESULT_ATTRIBUTION_WARNING);
  assert.equal('uncertainty' in res, false);
  assert.equal(Array.isArray(res.attributionSources), true);
  assert.equal(res.attributionSources.some((label) => String(label).includes('human-rpc')), true);
  assert.equal(JSON.stringify(res).includes('人工消息'), false, 'foreign message body must never leak');
  assert.equal(dsh.calls.events.length >= 1, true);
  assert.equal(dsh.calls.events[0].address.kind, 'session');
  assert.equal(task.turn, 1);
});

test('M17c: baseline history with only harness context lets a steered task complete when own input is the first real input', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.startTurn('s1', { turn: 1 }); // turn opened before subscription, no claim yet
  dsh.userMessage('s1', { source: { kind: 'runtime-context', form: 'snapshot' }, text: '环境上下文' });
  dsh.onPrompt(({ sessionId, requestId }) => {
    dsh.fireClaim({ agent: dsh.agent(sessionId), message: { id: 'steer-claim', source: { kind: 'user', rpcId: requestId } }, turn: 1 });
    dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice prompt' });
    dsh.assistantMessage(sessionId, { turn: 1, text: '基线历史补读后的完整结果' });
    dsh.endTurn(sessionId, { turn: 1, kind: 'completed' });
  });
  const executor = makeExecutor(dsh);
  const { promise } = startTask(dsh, executor);
  const res = await promise;
  assert.deepEqual(res, { status: 'completed', result: '基线历史补读后的完整结果' });
  assert.equal(dsh.calls.events.length >= 1, true);
  assert.equal(dsh.calls.events[0].turnWindow.minTurns, 1);
  assert.equal(dsh.calls.events[0].turnWindow.minMessages, 1);
});

test('M17c: if the open turn history cannot be read, own input in an unobserved turn fails closed as ambiguous', async () => {
  for (const mode of ['no-events-port', 'events-throw']) {
    const dsh = createMockDsh(basicOptions());
    dsh.startTurn('s1', { turn: 1 });
    dsh.userMessage('s1', { source: { kind: 'runtime-context', form: 'snapshot' }, text: '环境上下文' });
    dsh.onPrompt(({ sessionId, requestId }) => {
      dsh.fireClaim({ agent: dsh.agent(sessionId), message: { id: 'steer-claim', source: { kind: 'user', rpcId: requestId } }, turn: 1 });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice prompt' });
      dsh.assistantMessage(sessionId, { turn: 1, text: '没有基线时不应采用的文本' });
      dsh.endTurn(sessionId, { turn: 1, kind: 'completed' });
    });
    const sessions = mode === 'no-events-port'
      ? { ...dsh.sessions, events: undefined }
      : { ...dsh.sessions, events: async () => { throw new Error('history unavailable'); } };
    const executor = makeExecutor(dsh, { sessions });
    const { promise } = startTask(dsh, executor);
    const res = await promise;
    assert.equal(res.status, 'ambiguous', mode);
    assert.equal('result' in res, false, mode);
    assert.match(res.uncertainty, /订阅前已开始|首个输入/, mode);
    assert.equal(JSON.stringify(res).includes('没有基线时不应采用'), false, mode);
  }
});

test('M17a: progress tool is revoked synchronously on turn/end via session/event, before the next turn can capture tools', async () => {
  const dsh = createMockDsh(basicOptions());
  const executor = makeExecutor(dsh);
  const agent = dsh.agent('s1');
  const observations = [];
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    observations.push({ at: 'claimed', names: dsh.tools.visibleNames(agent) });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '本任务完成' });
    observations.push({ at: 'before-turn-end', names: dsh.tools.visibleNames(agent) });
    dsh.endTurn(sessionId, { turn });
    // Same synchronous tick: the session/event hook must already have revoked it.
    observations.push({ at: 'immediately-after-turn-end', names: dsh.tools.visibleNames(agent) });
    // DSH may open the next turn in the same loop before the async pump runs.
    const nextTurn = dsh.startTurn(sessionId, { setRunning: false });
    observations.push({ at: 'next-turn-tool-capture', names: dsh.tools.visibleNames(agent) });
    dsh.userMessage(sessionId, { source: { kind: 'user' }, text: '人工新 turn' });
    dsh.endTurn(sessionId, { turn: nextTurn, stopRunning: false });
  });
  const { rec, promise } = startTask(dsh, executor);
  const res = await promise;
  assert.deepEqual(res, { status: 'completed', result: '本任务完成' });
  assert.deepEqual(observations, [
    { at: 'claimed', names: [VOICE_PROGRESS_TOOL_NAME] },
    { at: 'before-turn-end', names: [VOICE_PROGRESS_TOOL_NAME] },
    { at: 'immediately-after-turn-end', names: [] },
    { at: 'next-turn-tool-capture', names: [] },
  ]);
  assert.equal(rec.progress.length, 0);
  // Hooks installed for the run are disposed when it ends.
  assert.equal(dsh.sessionEventHookCount, 0);
  assert.equal(dsh.claimHookCount, 0);
  // A late call in the next/human turn is denied even bypassing registry visibility.
  const late = await dsh.tools.invokeBypassingRegistry(agent, VOICE_PROGRESS_TOOL_NAME, { text: '人工 turn 伪造' });
  assert.equal(late.ok, false);
  assert.equal(late.error.code, 'TOOL_DENIED');
});

test('Low: partial progress-tool registration rolls back; a claim subscription without a disposer is inert after the run', async () => {
  {
    const dsh = createMockDsh(basicOptions());
    const events = [];
    const tools = {
      register() { events.push('register'); return () => { events.push('dispose-register'); }; },
      include() { events.push('include'); throw new Error('include failed'); },
      set() { events.push('set'); },
      guard() { events.push('guard'); return () => { events.push('dispose-guard'); }; },
    };
    const executor = new TaskExecutor({ sessions: dsh.sessions, workspaces: dsh.workspaceRegistry, titles: dsh.titles, settings: dsh.settings, agents: dsh.agents, tools });
    assert.equal(executor.progressToolInstalled, false);
    assert.deepEqual(events, ['register', 'include', 'dispose-register']);
  }
  {
    const dsh = createMockDsh(basicOptions());
    const events = [];
    const tools = {
      register() { events.push('register'); return () => { events.push('dispose-register'); }; },
      include() { events.push('include'); return () => { events.push('dispose-include'); }; },
      set() { events.push('set'); },
      guard() { events.push('guard'); throw new Error('guard install failed'); },
    };
    const executor = new TaskExecutor({ sessions: dsh.sessions, workspaces: dsh.workspaceRegistry, titles: dsh.titles, settings: dsh.settings, agents: dsh.agents, tools });
    assert.equal(executor.progressToolInstalled, false);
    assert.deepEqual(events, ['register', 'include', 'guard', 'dispose-include', 'dispose-register']);
  }
  {
    const dsh = createMockDsh(basicOptions());
    dsh.onPrompt(({ sessionId, requestId }) => dsh.completeTurn(sessionId, { rpcId: requestId, text: '完成' }));
    const raw = dsh.agents;
    const agents = {
      get: (id) => raw.get(id),
      turnBoundaryOf: (session) => raw.turnBoundaryOf(session),
      on: (event, handler) => { raw.on(event, handler); return undefined; },
      onSessionEvent: (handler) => raw.onSessionEvent(handler),
    };
    const executor = makeExecutor(dsh, { agents });
    const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '任务' });
    const res = await executor.run(task, dsh.runRecorder().options);
    assert.equal(res.status, 'completed');
    assert.equal(dsh.claimHookCount, 1, 'handler registered but no disposer was returned');
    const agent = dsh.agent('s1');
    delete task.turn;
    dsh.fireClaim({ agent, message: { id: 'late-claim', source: { kind: 'user', rpcId: task.rpcId } }, turn: 99 });
    assert.equal(task.turn, undefined, 'a hook without a disposer must not act after the run finished');
    assert.deepEqual(dsh.tools.visibleNames(agent), []);
  }
});

test('M17e: executor results and uncertainties are bounded in Unicode code points', async () => {
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.assistantMessage(sessionId, { turn, text: '😀'.repeat(MAX_RESULT_CHARS + 50) });
      dsh.endTurn(sessionId, { turn });
    });
    assert.equal(res.status, 'completed');
    assert.equal(Array.from(res.result).length, MAX_RESULT_CHARS);
    assert.equal(Array.from(res.result).at(-1), '…');
    assert.equal(res.result.isWellFormed(), true);
  }
  {
    const { res } = await runScript(({ dsh, sessionId, turn }) => {
      dsh.endTurn(sessionId, { turn, kind: 'error', errorCode: 'E_HUGE', errorMessage: 'E'.repeat(9000) });
    });
    assert.equal(res.status, 'failed');
    assert.equal(Array.from(res.uncertainty).length, MAX_UNCERTAINTY_CHARS);
    assert.equal(res.uncertainty.endsWith('…'), true);
  }
  {
    const bound = boundOutcome({ status: 'ambiguous', result: '答'.repeat(MAX_RESULT_CHARS + 10), uncertainty: '因'.repeat(MAX_UNCERTAINTY_CHARS + 10) });
    assert.equal(Array.from(bound.result).length, MAX_RESULT_CHARS);
    assert.equal(Array.from(bound.uncertainty).length, MAX_UNCERTAINTY_CHARS);
  }
});

test('M17f: Host dispose during an in-flight cancellation cleanup stops further target writes (MOSS abort first, then unload)', async () => {
  const dsh = createMockDsh(basicOptions());
  let releaseRemoval;
  let removalStarted;
  const removalStartedPromise = new Promise((resolve) => { removalStarted = resolve; });
  const removalGate = new Promise((resolve) => { releaseRemoval = resolve; });
  let updateQueueCalls = 0;
  const sessions = {
    ...dsh.sessions,
    async updateQueue(req) {
      updateQueueCalls += 1;
      removalStarted();
      await removalGate;
      return dsh.sessions.updateQueue(req);
    },
  };
  const executor = makeExecutor(dsh, { pickupGraceMs: 5000, sessions });
  const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '任务' });
  const rec = dsh.runRecorder();
  const promise = executor.run(task, rec.options);
  await waitUntil(() => dsh.calls.wait.length >= 1 && dsh.record('s1').queue.some((item) => item.rpcId === task.rpcId));
  rec.controller.abort(); // MOSS cancellation first: reason is NOT MANAGER_DISPOSED
  await removalStartedPromise;
  // Host begins unloading while the queue-removal await is still in flight.
  executor.dispose();
  assert.equal(executor.isDisposed, true);
  const stateCallsAtDispose = dsh.calls.state.length;
  releaseRemoval();
  const res = await promise;
  assert.equal(res.status, 'cancelled');
  assert.match(res.uncertainty, /插件已卸载/);
  assert.equal(updateQueueCalls, 1);
  assert.equal(dsh.calls.state.length, stateCallsAtDispose, 'no state read after dispose');
  assert.equal(dsh.calls.cancel.length, 0, 'no cancel() after dispose');
  assert.equal(executor.isTargetCancelling('s1'), false);
  assert.equal(executor.activeRuns, 0);
  // A run started after dispose touches nothing.
  const late = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '迟到任务' });
  const lateRes = await executor.run(late, dsh.runRecorder().options);
  assert.equal(lateRes.status, 'cancelled');
  assert.match(lateRes.uncertainty, /插件已卸载/);
  assert.equal(dsh.calls.state.length, stateCallsAtDispose);
  assert.equal(dsh.calls.prompt.length, 1);
});

test('M17f: dispose while a run is waiting settles immediately as disposed without reading/cancelling the target', async () => {
  const dsh = createMockDsh(basicOptions());
  dsh.onPrompt(({ sessionId, requestId }) => {
    const turn = dsh.startTurn(sessionId, { rpcId: requestId });
    dsh.userMessage(sessionId, { rpcId: requestId });
    dsh.assistantMessage(sessionId, { turn, text: '进行中' });
  });
  const executor = makeExecutor(dsh, { waitTimeoutMs: 30000, cancelGraceMs: 5000 });
  const { rec, promise } = startTask(dsh, executor);
  void rec;
  await waitUntil(() => dsh.agentEmitLog.length === 1 && dsh.calls.wait.length >= 1);
  const stateCallsBefore = dsh.calls.state.length;
  executor.markDisposing();
  const res = await promise;
  assert.equal(res.status, 'cancelled');
  assert.match(res.uncertainty, /插件已卸载/);
  assert.equal(dsh.calls.state.length, stateCallsBefore, 'no state read after dispose');
  assert.equal(dsh.calls.cancel.length, 0);
  assert.equal(dsh.calls.updateQueue.length, 0);
  assert.equal(dsh.record('s1').running, true, 'target turn left untouched');
  assert.equal(dsh.record('s1').openTurn, 1);
  assert.equal(executor.activeRuns, 0);
  assert.equal(executor.isTargetCancelling('s1'), false);
});

test('claim arriving during cancellation cleanup is still recorded and locates our turn', async () => {
  const dsh = createMockDsh(basicOptions());
  let taskRef;
  dsh.onPrompt(({ sessionId }) => {
    // The turn consumes our queued prompt and starts running, but its
    // agent/inbox/claimed signal is delivered only after the abort.
    dsh.startTurn(sessionId, { rpcId: taskRef.rpcId, claim: false, step: false });
    setTimeout(() => {
      dsh.fireClaim({
        agent: dsh.agent(sessionId),
        message: { id: 'late-claim-during-cancel', source: { kind: 'user', rpcId: taskRef.rpcId } },
        turn: 1,
      });
      dsh.assistantMessage(sessionId, { turn: 1, text: '竞态下仍可归属的半句' });
      dsh.endTurn(sessionId, { turn: 1, kind: 'aborted', cancelCause: { kind: 'user' } });
    }, 12);
  });
  const executor = makeExecutor(dsh, { pickupGraceMs: 500, cancelGraceMs: 300, pollIntervalMs: 5 });
  taskRef = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '任务' });
  const rec = dsh.runRecorder();
  const promise = executor.run(taskRef, rec.options);
  await waitUntil(() => dsh.calls.wait.length >= 1 && dsh.record('s1').openTurn === 1);
  rec.controller.abort(); // claim has not arrived yet
  const res = await promise;
  assert.equal(res.status, 'cancelled');
  assert.equal(res.result, '竞态下仍可归属的半句');
  assert.equal(taskRef.turn, 1, 'claim during cancelling was recorded');
  assert.equal(executor.isTargetCancelling('s1'), false);
});
