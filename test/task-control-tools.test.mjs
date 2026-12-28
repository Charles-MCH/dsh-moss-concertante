// Foreground task-control tools (dsh_task_cancel / dsh_task_update):
//  - schema + fixed wording, parameter validation, live whitelist gate,
//    terminal/ambiguous outcome mapping;
//  - immediate local cancellation (active abort, queued removal) with the
//    MOSS echo ignored and exactly one final receipt;
//  - mid-turn steer with the dedicated `moss-voice-update` source kind (not
//    foreign input, not a second claim, no attributionWarning/ambiguous);
//  - queued objective amendment taking effect when the task starts;
//  - direct-tool naming/ceiling (8 control tools, 120 direct tool limit).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMockDsh, delay, waitUntil } from './helpers/mock-dsh.mjs';

const control = await import('../src/sessions/task-control-tools.ts');
const toolsMod = await import('../src/sessions/tools.ts');
const execMod = await import('../src/executor/task-executor.ts');
const trackerMod = await import('../src/executor/turn-tracker.ts');
const delegationMod = await import('../src/delegation/manager.ts');
const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE, MOSS_LIMITS } = await import('../src/types.ts');
const { MOSS_CONTROL_TOOL_NAMES } = await import('../src/direct-tools/types.ts');
const catalogMod = await import('../src/direct-tools/catalog.ts');
const clientDirectTools = await import('../client/direct-tools.ts');

const {
  dsh_task_cancel,
  dsh_task_update,
  TASK_CANCEL_DESCRIPTION,
  TASK_UPDATE_DESCRIPTION,
  TASK_CONTROL_OPERATION_ABORTED_MESSAGE,
  TASK_NOT_FOUND_MAX_CHARS,
  TASK_NOT_FOUND_MAX_CANDIDATES,
} = control;
const { TaskExecutor, createVoiceUpdateMessage, VOICE_UPDATE_PREFIX } = execMod;
const { TurnTracker } = trackerMod;
const { DelegationStateManager, TASK_CANCELLED_CODE, TASK_CREATED_RECEIPT_PREFIX } = delegationMod;
const { QUEUED_AMEND_MAX_CODE_POINTS, QUEUED_AMEND_LIMIT_MESSAGE } = delegationMod;
const { OPERATION_ABORTED_MESSAGE } = toolsMod;

// Finalized source wording (read from src/sessions/task-control-tools.ts; do not rewrite).
const CANCEL_DESCRIPTION =
  '取消一个已派发的后台任务（正在执行或排队中）。正在执行的任务会立即被中止，排队中的任务会直接撤出队列。taskId 必须是 concertante_voice_tasks 返回的真实完整任务 id（形如 vt-…）或该任务完整的 delegationId（形如 dlg_…）；不确定时先调用 concertante_voice_tasks 查看。结果不确定的任务无法确认是否已停止，请让用户到目标会话里确认。只有本工具返回"已取消"或收到该任务的最终回执时，才可以说任务已取消；返回"正在停止"时只说正在停止；返回"未找到"时可以重新调用 concertante_voice_tasks 取真实 id 再重试一次。';
const UPDATE_DESCRIPTION =
  '给一个已派发的后台任务补充说明。正在执行的任务：说明会插入它正在进行的那一轮。还在排队（尚未开始）的任务：说明会并入任务目标，等它开始执行时一并生效。 taskId 须为完整的 vt-… 或 dlg_…，不确定先查 concertante_voice_tasks。已结束的任务不接受补充，请改派新任务。用户对任务有补充、调整、修正时调用此工具；工具返回成功才算补充生效；message 用一两句话写清用户补充的要求或更正。';

const CANCEL_TASK_ID_PARAM =
  '要取消的任务 id：必须是真实完整任务 id（形如 vt-…）或该任务完整的 delegationId（形如 dlg_…）。';
const UPDATE_TASK_ID_PARAM =
  '要补充说明的任务 id：必须是真实完整任务 id（形如 vt-…）或该任务完整的 delegationId（形如 dlg_…）。';

const ACTIVE_STATUS_LABELS = {
  queued: '排队中',
  running: '运行中',
  waiting_user: '等待用户回答',
  waiting_credential: '等待凭据',
};

/** Original fixed not-found sentence (0 candidates / candidate list failure). */
const notFoundFallbackText = (id) =>
  `未找到任务 ${id}。可调用 concertante_voice_tasks（不带参数）查看最近任务的精简列表。`;

/** R3 candidate wording: real taskId + status + 《targetTitle》 only. */
const notFoundCandidateText = (id, tasks) =>
  `未找到任务 ${id}。真实 taskId 形如 vt-…（也接受该任务的 delegationId，形如 dlg_…）。当前可取消/可补充的任务：${tasks
    .map((task) => `${task.taskId}（${ACTIVE_STATUS_LABELS[task.status]}，《${task.targetTitle}》）`)
    .join('、')}。请直接用上面的真实 id 重试。`;

/** Candidate item wording: real taskId + status + 《targetTitle》 only. */
const candidateItemsText = (tasks) =>
  tasks
    .map((task) => `${task.taskId}（${ACTIVE_STATUS_LABELS[task.status]}，《${task.targetTitle}》）`)
    .join('、');

/** Recovery suffix appended after a terminal/ambiguous fixed sentence (empty → verbatim sentence). */
const recoverySuffix = (action, tasks) =>
  tasks.length === 0 ? '' : `当前${action}的任务：${candidateItemsText(tasks)}。`;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function makeTask(overrides = {}) {
  return {
    taskId: 'task-1',
    delegationId: 'del-1',
    targetSessionId: 's1',
    targetTitle: '修复登录',
    objective: '修复登录超时',
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
    progress: [],
    ...overrides,
  };
}

function fakePort(overrides = {}) {
  const calls = { cancel: [], update: [], waitForTerminal: [] };
  const value = (candidate, ...args) => (typeof candidate === 'function' ? candidate(...args) : candidate);
  return {
    calls,
    async cancel(taskId, reason, signal) {
      calls.cancel.push({ taskId, reason, signal });
      return value(overrides.cancel ?? 'cancelled-active', taskId, reason, signal);
    },
    async update(taskId, message, signal) {
      calls.update.push({ taskId, message, signal });
      return value(overrides.update ?? 'steered', taskId, message, signal);
    },
    async waitForTerminal(taskId, timeoutMs, signal) {
      calls.waitForTerminal.push({ taskId, timeoutMs, signal });
      return value(overrides.waitForTerminal ?? true, taskId, timeoutMs, signal);
    },
  };
}

function ctxOf(dsh, extra = {}) {
  return {
    sessions: dsh.sessions,
    workspaces: dsh.workspaceRegistry,
    titles: dsh.titles,
    settings: dsh.settings,
    tasks: dsh.tasks,
    ...extra,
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

/* -------------------------------------------------------------------------- */
/* Schemas / fixed wording                                                    */
/* -------------------------------------------------------------------------- */

test('task-control tools: exact descriptions, closed schemas, required fields, and registration order', () => {
  assert.equal(dsh_task_cancel.name, 'concertante_voice_task_cancel');
  assert.equal(dsh_task_update.name, 'concertante_voice_task_update');
  assert.equal(dsh_task_cancel.description, CANCEL_DESCRIPTION);
  assert.equal(dsh_task_update.description, UPDATE_DESCRIPTION);
  assert.equal(TASK_CANCEL_DESCRIPTION, CANCEL_DESCRIPTION);
  assert.equal(TASK_UPDATE_DESCRIPTION, UPDATE_DESCRIPTION);
  assert.equal(TASK_CONTROL_OPERATION_ABORTED_MESSAGE, OPERATION_ABORTED_MESSAGE);

  assert.equal(dsh_task_cancel.parameters.type, 'object');
  assert.equal(dsh_task_cancel.parameters.additionalProperties, false);
  assert.deepEqual(dsh_task_cancel.parameters.required, ['taskId']);
  assert.deepEqual(Object.keys(dsh_task_cancel.parameters.properties).sort(), ['reason', 'taskId']);
  assert.equal(dsh_task_cancel.parameters.properties.taskId.type, 'string');
  assert.equal(dsh_task_cancel.parameters.properties.taskId.description, CANCEL_TASK_ID_PARAM);
  assert.equal(CANCEL_TASK_ID_PARAM.includes('真实完整任务 id（形如 vt-…）或该任务完整的 delegationId（形如 dlg_…）'), true);
  assert.equal(dsh_task_cancel.parameters.properties.reason.type, 'string');

  assert.equal(dsh_task_update.parameters.type, 'object');
  assert.equal(dsh_task_update.parameters.additionalProperties, false);
  assert.deepEqual(dsh_task_update.parameters.required, ['taskId', 'message']);
  assert.deepEqual(Object.keys(dsh_task_update.parameters.properties).sort(), ['message', 'taskId']);
  assert.equal(dsh_task_update.parameters.properties.taskId.type, 'string');
  assert.equal(dsh_task_update.parameters.properties.taskId.description, UPDATE_TASK_ID_PARAM);
  assert.equal(UPDATE_TASK_ID_PARAM.includes('真实完整任务 id（形如 vt-…）或该任务完整的 delegationId（形如 dlg_…）'), true);
  assert.equal(dsh_task_update.parameters.properties.message.type, 'string');

  const names = toolsMod.FOREGROUND_TOOLS.map((tool) => tool.name);
  assert.deepEqual(names, [
    'concertante_voice_sessions',
    'concertante_voice_session_select',
    'concertante_voice_session_create',
    'concertante_voice_tasks',
    'concertante_voice_pending_receipts',
    'concertante_voice_answer_question',
    'concertante_voice_task_cancel',
    'concertante_voice_task_update',
  ]);
  assert.equal(new Set(names).size, 8);
  assert.equal(toolsMod.foregroundToolSchemas().length, 8);
  // The original six tool objects still carry their own names/executors.
  for (const tool of toolsMod.FOREGROUND_TOOLS) {
    assert.equal(typeof tool.execute, 'function');
    assert.doesNotThrow(() => JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }));
  }
});

/* -------------------------------------------------------------------------- */
/* Parameter validation                                                       */
/* -------------------------------------------------------------------------- */

test('concertante_voice_task_cancel validates taskId/reason (code-point bound) before any lookup or port call', async () => {
  const task = makeTask();
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [task] });
  const port = fakePort({ cancel: 'cancelled-queued' });
  const ctx = ctxOf(dsh, { taskControl: port });
  const badTaskIds = [{}, { taskId: '' }, { taskId: '   ' }, { taskId: 42 }, { taskId: null }, { taskId: ['t'] }];
  for (const args of badTaskIds) {
    assert.equal(await dsh_task_cancel.execute(args, ctx), '参数错误：taskId 必须是非空字符串。');
  }
  assert.match(await dsh_task_cancel.execute({ taskId: 'task-1', reason: 7 }, ctx), /^参数错误：/);
  assert.match(await dsh_task_cancel.execute({ taskId: 'task-1', reason: 'x'.repeat(201) }, ctx), /^参数错误：/);
  assert.match(await dsh_task_cancel.execute({ taskId: 'task-1', reason: '😀'.repeat(201) }, ctx), /^参数错误：/);
  assert.equal(port.calls.cancel.length, 0);
  // 200 astral code points are accepted and passed through (trimmed); empty reason is omitted.
  const ok = await dsh_task_cancel.execute({ taskId: 'task-1', reason: `  ${'😀'.repeat(200)}  ` }, ctx);
  assert.equal(ok, '已取消排队中的任务 task-1。');
  assert.equal(port.calls.cancel.length, 1);
  assert.equal(port.calls.cancel[0].reason, '😀'.repeat(200));
  assert.equal(Array.from(port.calls.cancel[0].reason).length, 200);
  assert.equal(port.calls.cancel[0].taskId, 'task-1');
  await dsh_task_cancel.execute({ taskId: 'task-1', reason: '   ' }, ctx);
  assert.equal(port.calls.cancel[1].reason, undefined);
});

test('concertante_voice_task_update validates taskId/message (1–500 code points) before any lookup or port call', async () => {
  const task = makeTask();
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [task] });
  const port = fakePort({ update: 'steered' });
  const ctx = ctxOf(dsh, { taskControl: port });
  for (const args of [{}, { message: 'x' }, { taskId: '', message: 'x' }, { taskId: 7, message: 'x' }]) {
    assert.equal(await dsh_task_update.execute(args, ctx), '参数错误：taskId 必须是非空字符串。');
  }
  for (const message of [undefined, null, 42, ['x']]) {
    assert.match(await dsh_task_update.execute({ taskId: 'task-1', message }, ctx), /^参数错误：/);
  }
  for (const message of ['', '   ', '\n\t ']) {
    assert.equal(await dsh_task_update.execute({ taskId: 'task-1', message }, ctx), '参数错误：message 不能为空。');
  }
  assert.match(await dsh_task_update.execute({ taskId: 'task-1', message: 'x'.repeat(501) }, ctx), /^参数错误：/);
  assert.match(await dsh_task_update.execute({ taskId: 'task-1', message: '😀'.repeat(501) }, ctx), /^参数错误：/);
  assert.equal(port.calls.update.length, 0);
  // 500 astral code points accepted; message is trimmed before delivery.
  const ok = await dsh_task_update.execute({ taskId: 'task-1', message: `  ${'😀'.repeat(500)}  ` }, ctx);
  assert.equal(ok, '已把补充说明送进任务 task-1 正在执行的那一轮，后端会在当前步骤结束后看到。');
  assert.equal(port.calls.update.length, 1);
  assert.equal(port.calls.update[0].message, '😀'.repeat(500));
  assert.equal(Array.from(port.calls.update[0].message).length, 500);
});

test('both control tools short-circuit on an already-aborted ctx.signal with OPERATION_ABORTED_MESSAGE', async () => {
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask()] });
  const port = fakePort();
  const controller = new AbortController();
  controller.abort(new Error('caller aborted'));
  const ctx = ctxOf(dsh, { taskControl: port, signal: controller.signal });
  assert.equal(await dsh_task_cancel.execute({ taskId: 'task-1' }, ctx), OPERATION_ABORTED_MESSAGE);
  assert.equal(await dsh_task_update.execute({ taskId: 'task-1', message: 'x' }, ctx), OPERATION_ABORTED_MESSAGE);
  assert.equal(port.calls.cancel.length, 0);
  assert.equal(port.calls.update.length, 0);
});

/* -------------------------------------------------------------------------- */
/* Whitelist / terminal / ambiguous (tool-owned classification)               */
/* -------------------------------------------------------------------------- */

test('control tools re-read the whitelist at execution time; unknown or hidden tasks read as 未找到 (port never called)', async () => {
  const taskS1 = makeTask({ taskId: 'task-s1', targetSessionId: 's1' });
  const taskS2 = makeTask({ taskId: 'task-s2', targetSessionId: 's2', delegationId: 'del-2' });
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [taskS1, taskS2] });
  const port = fakePort();
  const ctx = ctxOf(dsh, { taskControl: port });
  const visibleHint = (id) => notFoundCandidateText(id, [taskS1]);
  assert.equal(await dsh_task_cancel.execute({ taskId: 'nope' }, ctx), visibleHint('nope'));
  assert.equal(await dsh_task_update.execute({ taskId: 'nope', message: 'x' }, ctx), visibleHint('nope'));
  // target session s2 is outside the whitelist → hidden exactly like dsh_tasks
  assert.equal(await dsh_task_cancel.execute({ taskId: 'task-s2' }, ctx), visibleHint('task-s2'));
  assert.equal(await dsh_task_update.execute({ taskId: 'task-s2', message: 'x' }, ctx), visibleHint('task-s2'));
  // ... also when called through its delegationId alias: not found, never disclosed
  assert.equal(await dsh_task_cancel.execute({ taskId: 'del-2' }, ctx), visibleHint('del-2'));
  assert.equal(await dsh_task_update.execute({ taskId: 'del-2', message: 'x' }, ctx), visibleHint('del-2'));
  for (const id of ['nope', 'task-s2', 'del-2']) {
    const hint = visibleHint(id);
    // The caller's own input is echoed as "未找到任务 <id>。"; beyond that the
    // hidden taskId must never appear as a candidate.
    const beyondEcho = hint.replace(`未找到任务 ${id}。`, '');
    assert.equal(beyondEcho.includes('task-s2'), false, 'hidden taskId must not leak as a candidate');
    assert.equal(hint.includes('《修复登录》'), true, 'only the visible active task is offered');
  }
  // live re-read: removing s1 from the whitelist hides its task immediately;
  // no visible candidate remains, so the original fixed sentence comes back.
  dsh.settings._allowed.splice(0, dsh.settings._allowed.length);
  assert.equal(await dsh_task_cancel.execute({ taskId: 'task-s1' }, ctx), notFoundFallbackText('task-s1'));
  assert.equal(await dsh_task_update.execute({ taskId: 'task-s1', message: 'x' }, ctx), notFoundFallbackText('task-s1'));
  assert.equal(await dsh_task_cancel.execute({ taskId: 'del-1' }, ctx), notFoundFallbackText('del-1'));
  assert.equal(await dsh_task_update.execute({ taskId: 'del-1', message: 'x' }, ctx), notFoundFallbackText('del-1'));
  assert.equal(port.calls.cancel.length, 0);
  assert.equal(port.calls.update.length, 0);
});

test('terminal / ambiguous tasks never reach the control port and return the fixed texts', async () => {
  const cases = [
    ['completed', '任务 task-1 已经完成，无需取消。'],
    ['failed', '任务 task-1 已经失败，无需取消。'],
    ['cancelled', '任务 task-1 已经取消。'],
    ['ambiguous', '任务 task-1 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认。'],
  ];
  for (const [status, cancelText] of cases) {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask({ status })] });
    const port = fakePort();
    const ctx = ctxOf(dsh, { taskControl: port });
    assert.equal(await dsh_task_cancel.execute({ taskId: 'task-1' }, ctx), cancelText, `cancel(${status})`);
    // m-1: `ambiguous` gets its own "结果不确定，无法确认是否还能补充" sentence,
    // while the genuinely ended statuses keep "已结束，无法补充说明".
    const updateText =
      status === 'ambiguous'
        ? '任务 task-1 的结果不确定，无法确认是否还能补充；请让用户到目标会话里确认。'
        : '任务 task-1 已结束，无法补充说明；请改派新任务。';
    assert.equal(
      await dsh_task_update.execute({ taskId: 'task-1', message: 'x' }, ctx),
      updateText,
      `update(${status})`,
    );
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
});

/* -------------------------------------------------------------------------- */
/* Fixed return texts per port outcome                                        */
/* -------------------------------------------------------------------------- */

test('concertante_voice_task_cancel maps every port outcome to its fixed text (confirmed ≤3000ms, timeout/unconfirmed, errors)', async () => {
  // Port 'not-found' after our own lookup uses the new R3 wording; the still-active
  // visible record is the only candidate offered.
  const notFoundText = notFoundCandidateText('task-1', [makeTask()]);
  const ambiguousText = '任务 task-1 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认。';
  const stoppingText = '已对任务 task-1 发出取消指令，正在停止，尚未确认；最终结果会通过回执告知，不要说已取消。';
  // M2: even though task-1 still reads running in the store, it just got a
  // terminal/ambiguous outcome, so it must never be re-offered as a candidate
  // (and it is the only task in this fixture → no candidate sentence at all).

  const run = async (overrides, extra = {}) => {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask()] });
    const port = fakePort(overrides);
    const ctx = ctxOf(dsh, { taskControl: extra.noPort ? undefined : port });
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctx);
    return { out, port, dsh };
  };

  assert.equal((await run({ cancel: 'cancelled-queued' })).out, '已取消排队中的任务 task-1。');
  assert.equal((await run({ cancel: 'not-found' })).out, notFoundText);
  assert.equal((await run({ cancel: 'ambiguous' })).out, ambiguousText);

  // 'terminal' outcome re-reads the task to report its exact terminal status.
  for (const [status, expected] of [
    ['completed', '任务 task-1 已经完成，无需取消。'],
    ['failed', '任务 task-1 已经失败，无需取消。'],
    ['cancelled', '任务 task-1 已经取消。'],
    ['ambiguous', ambiguousText],
  ]) {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask()] });
    const task = dsh.tasks._records[0];
    const port = fakePort({
      cancel: () => {
        task.status = status;
        return 'terminal';
      },
    });
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctxOf(dsh, { taskControl: port }));
    assert.equal(out, expected, `terminal → ${status}`);
  }
  // terminal but re-read says still running → fail safe to the ambiguous wording
  assert.equal((await run({ cancel: 'terminal' })).out, ambiguousText);

  // Active cancel confirmed as cancelled within 3000ms.
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask()] });
    const task = dsh.tasks._records[0];
    const port = fakePort({
      cancel: 'cancelled-active',
      waitForTerminal: () => {
        task.status = 'cancelled';
        return true;
      },
    });
    const signal = new AbortController().signal;
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctxOf(dsh, { taskControl: port, signal }));
    assert.equal(out, '已取消任务 task-1。');
    assert.equal(port.calls.waitForTerminal.length, 1);
    assert.equal(port.calls.waitForTerminal[0].timeoutMs, 3000);
    assert.equal(port.calls.waitForTerminal[0].signal, signal);
  }
  // Not confirmed within the budget → "正在停止" wording.
  assert.equal((await run({ cancel: 'cancelled-active', waitForTerminal: false })).out, stoppingText);
  // waitForTerminal not provided at all → same unconfirmed wording.
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask()] });
    const port = fakePort({ cancel: 'cancelled-active' });
    delete port.waitForTerminal;
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctxOf(dsh, { taskControl: port }));
    assert.equal(out, stoppingText);
  }
  // Confirmed terminal but the final status was not 'cancelled' → report that terminal status.
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask()] });
    const task = dsh.tasks._records[0];
    const port = fakePort({
      cancel: 'cancelled-active',
      waitForTerminal: () => {
        task.status = 'completed';
        return true;
      },
    });
    assert.equal(
      await dsh_task_cancel.execute({ taskId: 'task-1' }, ctxOf(dsh, { taskControl: port })),
      '任务 task-1 已经完成，无需取消。',
    );
  }
  // Exceptions and a missing port map to the fixed error texts.
  assert.equal((await run({ cancel: () => { throw new Error('boom'); } })).out, '取消任务 task-1 失败：boom');
  assert.equal((await run({}, { noPort: true })).out, '取消任务 task-1 失败：任务控制通道当前不可用。');
});

test('concertante_voice_task_update maps every port outcome to its fixed text (steered / no-open-turn / queued-amended / terminal / ambiguous / errors)', async () => {
  // Port 'not-found' after our own lookup uses the new R3 wording; the still-active
  // visible record is the only candidate offered.
  const notFoundText = notFoundCandidateText('task-1', [makeTask()]);
  const ambiguousText = '任务 task-1 的结果不确定，无法确认是否还能补充；请让用户到目标会话里确认。';
  // M2: the task that just got a terminal/ambiguous outcome is excluded from
  // recovery candidates even though its stored record still reads running; it
  // is the only task here, so the fixed sentence stays verbatim.
  const run = async (overrides, extra = {}) => {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask()] });
    const port = fakePort(overrides);
    const ctx = ctxOf(dsh, { taskControl: extra.noPort ? undefined : port });
    const out = await dsh_task_update.execute({ taskId: 'task-1', message: '改成表格' }, ctx);
    return { out, port, dsh };
  };
  assert.equal(
    (await run({ update: 'steered' })).out,
    '已把补充说明送进任务 task-1 正在执行的那一轮，后端会在当前步骤结束后看到。',
  );
  const noOpenTurn = (await run({ update: 'no-open-turn' })).out;
  assert.equal(noOpenTurn, '任务 task-1 当前没有可补充的正在执行的一轮，暂时无法补充；请稍后重试，或改派新任务。');
  assert.equal(noOpenTurn.includes('当前可补充的任务'), false, 'no-open-turn never lists candidates');
  assert.equal(
    (await run({ update: 'queued-amended' })).out,
    '任务 task-1 还在排队，补充说明已并入任务目标，开始执行时生效。',
  );
  assert.equal(
    (await run({ update: 'terminal' })).out,
    '任务 task-1 正在取消或已结束，无法补充说明；请改派新任务。',
  );
  // m-1: ambiguous uses its dedicated sentence, not "已结束".
  assert.equal((await run({ update: 'ambiguous' })).out, ambiguousText);
  assert.equal((await run({ update: 'not-found' })).out, notFoundText);
  assert.equal((await run({ update: () => { throw new Error('boom'); } })).out, '补充说明发送失败：boom');
  assert.equal((await run({}, { noPort: true })).out, '补充说明发送失败：任务控制通道当前不可用。');
});

test('task-control outcome callback: reported once from the single exit; ok only for the success texts (not-found / terminal / bad args / aborted are false)', async () => {
  const cancelRun = async (overrides, args = { taskId: 'task-1' }, extra = {}) => {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask()] });
    const port = fakePort(overrides);
    const outcomes = [];
    const ctx = ctxOf(dsh, {
      taskControl: extra.noPort ? undefined : port,
      taskControlOutcome: (kind, ok, taskId) => outcomes.push([kind, ok, taskId]),
      ...(extra.signal ? { signal: extra.signal } : {}),
    });
    const out = await dsh_task_cancel.execute(args, ctx);
    return { out, outcomes };
  };
  const updateRun = async (overrides, args = { taskId: 'task-1', message: '改成表格' }, extra = {}) => {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask()] });
    const port = fakePort(overrides);
    const outcomes = [];
    const ctx = ctxOf(dsh, {
      taskControl: extra.noPort ? undefined : port,
      taskControlOutcome: (kind, ok, taskId) => outcomes.push([kind, ok, taskId]),
      ...(extra.signal ? { signal: extra.signal } : {}),
    });
    const out = await dsh_task_update.execute(args, ctx);
    return { out, outcomes };
  };

  // Successful cancels: "已取消" and the "已对任务 " (stopping) wording.
  {
    const { out, outcomes } = await cancelRun({ cancel: 'cancelled-queued' });
    assert.equal(out, '已取消排队中的任务 task-1。');
    assert.deepEqual(outcomes, [['cancel', true, 'task-1']]);
  }
  {
    const { out, outcomes } = await cancelRun({ cancel: 'cancelled-active', waitForTerminal: false });
    assert.equal(out.startsWith('已对任务 '), true);
    assert.deepEqual(outcomes, [['cancel', true, 'task-1']]);
  }
  // Failed cancels: not-found, terminal, bad arguments, abort, port error, missing port.
  {
    const { outcomes } = await cancelRun({ cancel: 'not-found' });
    assert.deepEqual(outcomes, [['cancel', false, 'task-1']]);
  }
  {
    const { outcomes } = await cancelRun({ cancel: 'terminal' });
    assert.deepEqual(outcomes, [['cancel', false, 'task-1']]);
  }
  {
    const { outcomes } = await cancelRun({}, { taskId: '' });
    assert.deepEqual(outcomes, [['cancel', false, undefined]]);
  }
  {
    const aborted = new AbortController();
    aborted.abort();
    const { outcomes } = await cancelRun({}, { taskId: 'task-1' }, { signal: aborted.signal });
    assert.deepEqual(outcomes, [['cancel', false, undefined]]);
  }
  {
    const { outcomes } = await cancelRun({ cancel: () => { throw new Error('boom'); } });
    assert.deepEqual(outcomes, [['cancel', false, 'task-1']]);
  }
  {
    const { outcomes } = await cancelRun({}, { taskId: 'task-1' }, { noPort: true });
    assert.deepEqual(outcomes, [['cancel', false, 'task-1']]);
  }
  // Successful updates: "已把补充说明送进" and "还在排队，补充说明已并入".
  {
    const { out, outcomes } = await updateRun({ update: 'steered' });
    assert.equal(out.startsWith('已把补充说明送进'), true);
    assert.deepEqual(outcomes, [['update', true, 'task-1']]);
  }
  {
    const { out, outcomes } = await updateRun({ update: 'queued-amended' });
    assert.equal(out.includes('还在排队，补充说明已并入'), true);
    assert.deepEqual(outcomes, [['update', true, 'task-1']]);
  }
  // Failed updates: no-open-turn, ambiguous, terminal, not-found, bad arguments, abort, missing port.
  for (const overrides of [{ update: 'no-open-turn' }, { update: 'ambiguous' }, { update: 'terminal' }, { update: 'not-found' }]) {
    const { outcomes } = await updateRun(overrides);
    assert.deepEqual(outcomes, [['update', false, 'task-1']], JSON.stringify(overrides));
  }
  {
    const { outcomes } = await updateRun({}, { taskId: 'task-1', message: '   ' });
    assert.deepEqual(outcomes, [['update', false, undefined]]);
  }
  {
    const aborted = new AbortController();
    aborted.abort();
    const { outcomes } = await updateRun({}, undefined, { signal: aborted.signal });
    assert.deepEqual(outcomes, [['update', false, undefined]]);
  }
  {
    const { outcomes } = await updateRun({}, undefined, { noPort: true });
    assert.deepEqual(outcomes, [['update', false, 'task-1']]);
  }
  // An alias note appended at the end does not change the prefix classification.
  {
    const alias = 'dlg_outcome_alias_1';
    const realId = 'vt-outcome-alias-1';
    const dsh = createMockDsh({
      allowed: ['s1'],
      sessions: [],
      tasks: [makeTask({ taskId: realId, delegationId: alias, status: 'queued' })],
    });
    const port = fakePort({ cancel: 'cancelled-queued' });
    const outcomes = [];
    const out = await dsh_task_cancel.execute(
      { taskId: alias },
      ctxOf(dsh, { taskControl: port, taskControlOutcome: (kind, ok, taskId) => outcomes.push([kind, ok, taskId]) }),
    );
    assert.equal(out.startsWith('已取消'), true);
    assert.equal(out.includes(alias), true);
    assert.deepEqual(outcomes, [['cancel', true, realId]]);
  }
  // Alias + not-found: the alias never resolved, so no taskId is reported.
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [] });
    const outcomes = [];
    const out = await dsh_task_cancel.execute(
      { taskId: 'dlg_unknown_alias' },
      ctxOf(dsh, { taskControl: fakePort({}), taskControlOutcome: (kind, ok, taskId) => outcomes.push([kind, ok, taskId]) }),
    );
    assert.match(out, /^未找到任务 /);
    assert.deepEqual(outcomes, [['cancel', false, undefined]]);
  }
  // Alias + abort: abort is checked before resolution, so no taskId is reported.
  {
    const aborted = new AbortController();
    aborted.abort();
    const dsh = createMockDsh({
      allowed: ['s1'],
      sessions: [],
      tasks: [makeTask({ taskId: 'vt-abort-alias-1', delegationId: 'dlg_abort_alias_1', status: 'queued' })],
    });
    const outcomes = [];
    const out = await dsh_task_update.execute(
      { taskId: 'dlg_abort_alias_1', message: '改成表格' },
      ctxOf(dsh, {
        taskControl: fakePort({}),
        taskControlOutcome: (kind, ok, taskId) => outcomes.push([kind, ok, taskId]),
        signal: aborted.signal,
      }),
    );
    assert.equal(out, '操作已取消：请求已中止，未执行任何写入或变更。');
    assert.deepEqual(outcomes, [['update', false, undefined]]);
  }
});

/* -------------------------------------------------------------------------- */
/* R2: delegationId alias resolution (real taskId used everywhere downstream)  */
/* -------------------------------------------------------------------------- */

const REAL_TASK_ID = 'vt-12345678-90ab-4cde-8f01-234567890abc';
const DELEGATION_ALIAS = 'dlg_0123456789abcdef01234567';

function aliasTask(overrides = {}) {
  return makeTask({ taskId: REAL_TASK_ID, delegationId: DELEGATION_ALIAS, ...overrides });
}

test('R2 alias (running): cancel/update accept the full delegationId, call the port with the real taskId, and report it with the alias note', async () => {
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [aliasTask({ status: 'running' })] });
    const task = dsh.tasks._records[0];
    const port = fakePort({
      cancel: 'cancelled-active',
      waitForTerminal: () => {
        task.status = 'cancelled';
        return true;
      },
    });
    const out = await dsh_task_cancel.execute(
      { taskId: `  ${DELEGATION_ALIAS}  `, reason: '不做了' },
      ctxOf(dsh, { taskControl: port }),
    );
    assert.equal(out, `已取消任务 ${REAL_TASK_ID}（按 delegationId ${DELEGATION_ALIAS} 匹配）。`);
    assert.deepEqual(port.calls.cancel.map((call) => call.taskId), [REAL_TASK_ID]);
    assert.equal(port.calls.cancel[0].reason, '不做了');
    assert.deepEqual(port.calls.waitForTerminal.map((call) => call.taskId), [REAL_TASK_ID]);
  }
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [aliasTask({ status: 'running' })] });
    const port = fakePort({ update: 'steered' });
    const out = await dsh_task_update.execute(
      { taskId: DELEGATION_ALIAS, message: '把结论改成表格' },
      ctxOf(dsh, { taskControl: port }),
    );
    assert.equal(
      out,
      `已把补充说明送进任务 ${REAL_TASK_ID} 正在执行的那一轮，后端会在当前步骤结束后看到（按 delegationId ${DELEGATION_ALIAS} 匹配）。`,
    );
    assert.deepEqual(port.calls.update.map((call) => call.taskId), [REAL_TASK_ID]);
    assert.equal(port.calls.update[0].message, '把结论改成表格');
  }
});

test('R2 alias (queued): cancel and queued-amended update resolve the delegationId to the real queued task', async () => {
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [aliasTask({ status: 'queued' })] });
    const port = fakePort({ cancel: 'cancelled-queued' });
    const out = await dsh_task_cancel.execute({ taskId: DELEGATION_ALIAS }, ctxOf(dsh, { taskControl: port }));
    assert.equal(out, `已取消排队中的任务 ${REAL_TASK_ID}（按 delegationId ${DELEGATION_ALIAS} 匹配）。`);
    assert.deepEqual(port.calls.cancel.map((call) => call.taskId), [REAL_TASK_ID]);
  }
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [aliasTask({ status: 'queued' })] });
    const port = fakePort({ update: 'queued-amended' });
    const out = await dsh_task_update.execute(
      { taskId: DELEGATION_ALIAS, message: '补充要求' },
      ctxOf(dsh, { taskControl: port }),
    );
    assert.equal(
      out,
      `任务 ${REAL_TASK_ID} 还在排队，补充说明已并入任务目标，开始执行时生效（按 delegationId ${DELEGATION_ALIAS} 匹配）。`,
    );
    assert.deepEqual(port.calls.update.map((call) => call.taskId), [REAL_TASK_ID]);
  }
});

test('R2 alias (terminal): completed/ambiguous tasks are resolved by delegationId, report the real id + alias note, and never reach the port', async () => {
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [aliasTask({ status: 'completed' })] });
    const port = fakePort();
    const ctx = ctxOf(dsh, { taskControl: port });
    assert.equal(
      await dsh_task_cancel.execute({ taskId: DELEGATION_ALIAS }, ctx),
      `任务 ${REAL_TASK_ID} 已经完成，无需取消（按 delegationId ${DELEGATION_ALIAS} 匹配）。`,
    );
    assert.equal(
      await dsh_task_update.execute({ taskId: DELEGATION_ALIAS, message: 'x' }, ctx),
      `任务 ${REAL_TASK_ID} 已结束，无法补充说明；请改派新任务（按 delegationId ${DELEGATION_ALIAS} 匹配）。`,
    );
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [aliasTask({ status: 'ambiguous' })] });
    const port = fakePort();
    const ctx = ctxOf(dsh, { taskControl: port });
    assert.equal(
      await dsh_task_cancel.execute({ taskId: DELEGATION_ALIAS }, ctx),
      `任务 ${REAL_TASK_ID} 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认（按 delegationId ${DELEGATION_ALIAS} 匹配）。`,
    );
    assert.equal(
      await dsh_task_update.execute({ taskId: DELEGATION_ALIAS, message: 'x' }, ctx),
      `任务 ${REAL_TASK_ID} 的结果不确定，无法确认是否还能补充；请让用户到目标会话里确认（按 delegationId ${DELEGATION_ALIAS} 匹配）。`,
    );
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
});

test('R2 alias: an alias/real id pointing outside the live whitelist reads as 未找到 and never discloses the hidden task or its content', async () => {
  const hidden = makeTask({
    taskId: 'vt-hidden-secret-id',
    delegationId: 'dlg_hidden_0123456789abcdef',
    targetSessionId: 's2',
    targetTitle: '机密会话标题-不可泄露',
    objective: '机密目标全文-不可泄露',
    status: 'running',
    updatedAt: 999,
  });
  // Only the hidden task exists → no visible candidate → original fixed sentence.
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [hidden] });
    const port = fakePort();
    const ctx = ctxOf(dsh, { taskControl: port });
    for (const [tool, args] of [
      [dsh_task_cancel, { taskId: hidden.delegationId }],
      [dsh_task_update, { taskId: hidden.delegationId, message: 'x' }],
    ]) {
      const out = await tool.execute(args, ctx);
      assert.equal(out, notFoundFallbackText(hidden.delegationId));
      for (const secret of ['vt-hidden-secret-id', '机密会话标题', '机密目标全文', '修复登录']) {
        assert.equal(out.includes(secret), false, `hidden content leaked: ${secret}`);
      }
    }
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
  // A visible active task exists → it alone is offered as the candidate.
  {
    const visible = makeTask({
      taskId: 'vt-visible-0001',
      delegationId: 'dlg_visible',
      targetSessionId: 's1',
      targetTitle: '可见会话',
      objective: '可见目标',
      status: 'running',
      updatedAt: 1,
    });
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [visible, hidden] });
    const port = fakePort();
    const ctx = ctxOf(dsh, { taskControl: port });
    const expected = notFoundCandidateText(hidden.delegationId, [visible]);
    assert.equal(await dsh_task_cancel.execute({ taskId: hidden.delegationId }, ctx), expected);
    assert.equal(await dsh_task_update.execute({ taskId: hidden.delegationId, message: 'x' }, ctx), expected);
    for (const secret of ['vt-hidden-secret-id', '机密会话标题', '机密目标全文']) {
      assert.equal(expected.includes(secret), false, `hidden content leaked: ${secret}`);
    }
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
});

test('R2 alias: multiple records with the same delegationId prefer live (non-tombstone) then newest updatedAt; no unique winner means 未找到 (never guess)', async () => {
  const DUP = 'dlg_dup_0123456789abcdef012345';
  const runCancel = async (tasks) => {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks });
    const port = fakePort({ cancel: 'cancelled-queued' });
    const out = await dsh_task_cancel.execute({ taskId: DUP }, ctxOf(dsh, { taskControl: port }));
    return { out, port };
  };
  // Several live records: the newest updatedAt wins.
  {
    const { out, port } = await runCancel([
      makeTask({ taskId: 'vt-old', delegationId: DUP, updatedAt: 100, status: 'queued' }),
      makeTask({ taskId: 'vt-new', delegationId: DUP, updatedAt: 300, status: 'queued' }),
      makeTask({ taskId: 'vt-mid', delegationId: DUP, updatedAt: 200, status: 'queued' }),
    ]);
    assert.equal(out, `已取消排队中的任务 vt-new（按 delegationId ${DUP} 匹配）。`);
    assert.deepEqual(port.calls.cancel.map((call) => call.taskId), ['vt-new']);
  }
  // A live record beats a newer tombstone with the same delegationId.
  {
    const { out, port } = await runCancel([
      makeTask({ taskId: 'vt-live', delegationId: DUP, updatedAt: 1, status: 'queued' }),
      makeTask({ taskId: 'vt-tombstone-newer', delegationId: DUP, updatedAt: 999, status: 'cancelled' }),
    ]);
    assert.equal(out, `已取消排队中的任务 vt-live（按 delegationId ${DUP} 匹配）。`);
    assert.deepEqual(port.calls.cancel.map((call) => call.taskId), ['vt-live']);
  }
  // Only tombstones: newest updatedAt still decides uniquely.
  {
    const { out, port } = await runCancel([
      makeTask({ taskId: 'vt-tombstone-old', delegationId: DUP, updatedAt: 1, status: 'cancelled' }),
      makeTask({ taskId: 'vt-tombstone-new', delegationId: DUP, updatedAt: 2, status: 'cancelled' }),
    ]);
    assert.equal(out, `任务 vt-tombstone-new 已经取消（按 delegationId ${DUP} 匹配）。`);
    assert.equal(port.calls.cancel.length, 0);
  }
  // Tie at the newest updatedAt among live records → not found; neither tool guesses.
  {
    const dsh = createMockDsh({
      allowed: ['s1'],
      sessions: [],
      tasks: [
        makeTask({ taskId: 'vt-tie-a', delegationId: DUP, updatedAt: 500, status: 'running' }),
        makeTask({ taskId: 'vt-tie-b', delegationId: DUP, updatedAt: 500, status: 'running' }),
      ],
    });
    const port = fakePort();
    const ctx = ctxOf(dsh, { taskControl: port });
    const cancelOut = await dsh_task_cancel.execute({ taskId: DUP }, ctx);
    const updateOut = await dsh_task_update.execute({ taskId: DUP, message: 'x' }, ctx);
    assert.ok(cancelOut.startsWith(`未找到任务 ${DUP}。`), cancelOut);
    assert.ok(updateOut.startsWith(`未找到任务 ${DUP}。`), updateOut);
    assert.equal(cancelOut.includes('已取消'), false);
    assert.equal(updateOut.includes('已把补充说明'), false);
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
  // Tie at the newest updatedAt among tombstones → also not found.
  {
    const { out, port } = await runCancel([
      makeTask({ taskId: 'vt-tombstone-a', delegationId: DUP, updatedAt: 7, status: 'cancelled' }),
      makeTask({ taskId: 'vt-tombstone-b', delegationId: DUP, updatedAt: 7, status: 'cancelled' }),
    ]);
    assert.ok(out.startsWith(`未找到任务 ${DUP}。`), out);
    assert.equal(port.calls.cancel.length, 0);
  }
});

/* -------------------------------------------------------------------------- */
/* R3: not-found returns inline candidates (≤3, whitelisted active only)      */
/* -------------------------------------------------------------------------- */

test('R3 not-found: 1/2/3 candidates are inlined newest-updatedAt first with real taskId + status + 《title》 only; 0 candidates falls back to the original sentence', async () => {
  const activeTasks = [
    makeTask({ taskId: 'vt-c1', delegationId: 'dlg-c1', targetTitle: '会话一', objective: '目标一-不得出现', status: 'running', updatedAt: 100 }),
    makeTask({ taskId: 'vt-c2', delegationId: 'dlg-c2', targetTitle: '会话二', objective: '目标二-不得出现', status: 'queued', updatedAt: 300 }),
    makeTask({ taskId: 'vt-c3', delegationId: 'dlg-c3', targetTitle: '会话三', objective: '目标三-不得出现', status: 'waiting_user', updatedAt: 500 }),
  ];
  // Stored out of order on purpose: candidates must be sorted by updatedAt desc.
  // Each case lists exactly 1/2/3 active visible tasks so the candidate count itself is exercised.
  const listedByCount = {
    1: [activeTasks[2]],
    2: [activeTasks[0], activeTasks[2]],
    3: [...activeTasks],
  };
  for (const count of [1, 2, 3]) {
    const listed = listedByCount[count];
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: listed });
    const port = fakePort();
    const ctx = ctxOf(dsh, { taskControl: port });
    const newestFirst = [...listed].sort((a, b) => b.updatedAt - a.updatedAt);
    assert.equal(newestFirst.length, count);
    const expected = notFoundCandidateText('dlg_unknown', newestFirst);
    for (const [tool, args] of [
      [dsh_task_cancel, { taskId: 'dlg_unknown' }],
      [dsh_task_update, { taskId: 'dlg_unknown', message: 'x' }],
    ]) {
      const out = await tool.execute(args, ctx);
      assert.equal(out, expected, `candidates=${count} ${tool.name}`);
      assert.ok(Array.from(out).length <= TASK_NOT_FOUND_MAX_CHARS, `≤600 code points, got ${Array.from(out).length}`);
      assert.equal(out.includes('不得出现'), false, 'objective text must never be inlined');
    }
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
  // 0 candidates (only terminal tasks) → original fixed sentence.
  {
    const dsh = createMockDsh({
      allowed: ['s1'],
      sessions: [],
      tasks: [makeTask({ taskId: 'vt-done', status: 'completed' }), makeTask({ taskId: 'vt-failed', status: 'failed' })],
    });
    const port = fakePort();
    const ctx = ctxOf(dsh, { taskControl: port });
    for (const [tool, args] of [
      [dsh_task_cancel, { taskId: 'dlg_none' }],
      [dsh_task_update, { taskId: 'dlg_none', message: 'x' }],
    ]) {
      assert.equal(await tool.execute(args, ctx), notFoundFallbackText('dlg_none'));
    }
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
});

test('R3 not-found candidates: only whitelisted non-terminal tasks, at most 3, newest first; hidden/terminal/objective content never appears', async () => {
  const tasks = [
    makeTask({ taskId: 'vt-hidden', delegationId: 'dlg-hidden', targetSessionId: 's2', targetTitle: '秘密标题', objective: '秘密目标', status: 'running', updatedAt: 999 }),
    makeTask({ taskId: 'vt-terminal', delegationId: 'dlg-terminal', targetTitle: '已完成会话', status: 'completed', updatedAt: 900 }),
    makeTask({ taskId: 'vt-ambiguous', delegationId: 'dlg-ambiguous', targetTitle: '不确定会话', status: 'ambiguous', updatedAt: 850 }),
    makeTask({ taskId: 'vt-a', delegationId: 'dlg-a', targetTitle: '最旧', objective: '旧目标全文', status: 'waiting_credential', updatedAt: 10 }),
    makeTask({ taskId: 'vt-b', delegationId: 'dlg-b', targetTitle: '次新', status: 'running', updatedAt: 40 }),
    makeTask({ taskId: 'vt-c', delegationId: 'dlg-c', targetTitle: '最新', status: 'queued', updatedAt: 70 }),
    makeTask({ taskId: 'vt-d', delegationId: 'dlg-d', targetTitle: '中间', status: 'waiting_user', updatedAt: 25 }),
  ];
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks });
  const port = fakePort();
  const ctx = ctxOf(dsh, { taskControl: port });
  // visible active sorted: vt-c(70), vt-b(40), vt-d(25), vt-a(10) → top 3 only.
  const expectedTasks = [tasks[5], tasks[4], tasks[6]];
  const expected = notFoundCandidateText('dlg_nope', expectedTasks);
  for (const [tool, args] of [
    [dsh_task_cancel, { taskId: 'dlg_nope' }],
    [dsh_task_update, { taskId: 'dlg_nope', message: 'x' }],
  ]) {
    const out = await tool.execute(args, ctx);
    assert.equal(out, expected);
    assert.equal(TASK_NOT_FOUND_MAX_CANDIDATES, 3);
    for (const forbidden of ['vt-hidden', '秘密标题', '秘密目标', 'vt-terminal', '已完成会话', 'vt-ambiguous', '不确定会话', 'vt-a', '旧目标全文']) {
      assert.equal(out.includes(forbidden), false, `must not inline ${forbidden}`);
    }
    assert.equal(out.includes('vt-c') && out.includes('vt-b') && out.includes('vt-d'), true);
    assert.ok(Array.from(out).length <= TASK_NOT_FOUND_MAX_CHARS);
  }
  assert.equal(port.calls.cancel.length, 0);
  assert.equal(port.calls.update.length, 0);
});

test('R3 not-found: the whole return text stays ≤600 code points with long titles or a very long input identifier', async () => {
  const longTitle = '超长会话标题🚀'.repeat(60);
  const tasks = [0, 1, 2].map((index) =>
    makeTask({
      taskId: `vt-long-${index}`,
      delegationId: `dlg_long_${index}`,
      targetTitle: longTitle,
      objective: '机密objective全文'.repeat(40),
      status: 'running',
      updatedAt: 10 + index,
    }),
  );
  for (const identifier of ['dlg_unknown', 'd'.repeat(2000)]) {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [...tasks] });
    const port = fakePort();
    const ctx = ctxOf(dsh, { taskControl: port });
    for (const [tool, args] of [
      [dsh_task_cancel, { taskId: identifier }],
      [dsh_task_update, { taskId: identifier, message: 'x' }],
    ]) {
      const out = await tool.execute(args, ctx);
      const length = Array.from(out).length;
      assert.ok(length <= TASK_NOT_FOUND_MAX_CHARS, `${tool.name} got ${length} code points`);
      assert.ok(length <= 600);
      assert.equal(out.includes('机密objective'), false);
      assert.equal(out.includes('vt-long-2'), true, 'the newest candidate is still named');
    }
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
  // The exported pure builder applies the same cap.
  const direct = control.taskNotFoundText(
    'x'.repeat(5000),
    tasks.map((task) => ({ taskId: task.taskId, status: task.status, targetTitle: task.targetTitle })),
  );
  assert.ok(Array.from(direct).length <= TASK_NOT_FOUND_MAX_CHARS);
});

/* -------------------------------------------------------------------------- */
/* Terminal / ambiguous recovery: inline active candidates after fixed text   */
/* -------------------------------------------------------------------------- */

test('terminal / ambiguous recovery: update and cancel append 0/1/2/3 candidates after the fixed sentence, newest first and whitelisted non-terminal only', async () => {
  const activePool = [
    makeTask({ taskId: 'vt-c1', delegationId: 'dlg-c1', targetTitle: '会话一', objective: '机密目标一', status: 'running', updatedAt: 100 }),
    makeTask({ taskId: 'vt-c2', delegationId: 'dlg-c2', targetTitle: '会话二', objective: '机密目标二', status: 'queued', updatedAt: 300 }),
    makeTask({ taskId: 'vt-c3', delegationId: 'dlg-c3', targetTitle: '会话三', objective: '机密目标三', status: 'waiting_user', updatedAt: 450 }),
    makeTask({ taskId: 'vt-c4', delegationId: 'dlg-c4', targetTitle: '会话四', objective: '机密目标四', status: 'waiting_credential', updatedAt: 50 }),
  ];
  const hiddenActive = makeTask({
    taskId: 'vt-hidden',
    delegationId: 'dlg-hidden',
    targetSessionId: 's2',
    targetTitle: '秘密标题',
    objective: '秘密目标',
    status: 'running',
    updatedAt: 9999,
  });
  const otherTerminal = makeTask({
    taskId: 'vt-other-done',
    delegationId: 'dlg-other-done',
    targetTitle: '另一条已结束',
    status: 'failed',
    updatedAt: 9998,
  });
  const baseText = {
    completed: {
      cancel: '任务 vt-target 已经完成，无需取消。',
      update: '任务 vt-target 已结束，无法补充说明；请改派新任务。',
    },
    ambiguous: {
      cancel: '任务 vt-target 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认。',
      update: '任务 vt-target 的结果不确定，无法确认是否还能补充；请让用户到目标会话里确认。',
    },
  };
  for (const status of ['completed', 'ambiguous']) {
    // count=4 exercises the ≤3 candidate cap (the oldest visible active task is dropped).
    for (const count of [0, 1, 2, 3, 4]) {
      const target = makeTask({
        taskId: 'vt-target',
        delegationId: 'dlg-target',
        targetTitle: '目标会话',
        status,
        updatedAt: 900,
      });
      // Stored in a shuffled order on purpose: output must be newest-updatedAt first.
      const listed = [...activePool.slice(0, count)].reverse();
      const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [target, hiddenActive, otherTerminal, ...listed] });
      const port = fakePort();
      const ctx = ctxOf(dsh, { taskControl: port });
      const expectedCandidates = [...activePool.slice(0, count)]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, TASK_NOT_FOUND_MAX_CANDIDATES);
      const cancelOut = await dsh_task_cancel.execute({ taskId: 'vt-target' }, ctx);
      const updateOut = await dsh_task_update.execute({ taskId: 'vt-target', message: 'x' }, ctx);
      assert.equal(
        cancelOut,
        `${baseText[status].cancel}${recoverySuffix('可取消', expectedCandidates)}`,
        `cancel ${status} count=${count}`,
      );
      assert.equal(
        updateOut,
        `${baseText[status].update}${recoverySuffix('可补充', expectedCandidates)}`,
        `update ${status} count=${count}`,
      );
      for (const out of [cancelOut, updateOut]) {
        assert.ok(Array.from(out).length <= TASK_NOT_FOUND_MAX_CHARS, `≤600 code points, got ${Array.from(out).length}`);
        assert.equal(out.includes('机密'), false, 'objective text must never be inlined');
        assert.equal(out.includes('vt-hidden') || out.includes('秘密标题'), false, 'hidden task must never leak');
        assert.equal(out.includes('vt-other-done') || out.includes('另一条已结束'), false, 'terminal tasks are not candidates');
        assert.equal(
          out.includes('当前可取消的任务') && out.includes('当前可补充的任务'),
          false,
          'only its own action label appears',
        );
      }
      if (count === 0) {
        assert.equal(cancelOut, baseText[status].cancel, '0 candidates leaves the fixed sentence verbatim');
        assert.equal(updateOut, baseText[status].update, '0 candidates leaves the fixed sentence verbatim');
      }
      if (count === 4) {
        assert.equal(expectedCandidates.length, 3);
        assert.equal(cancelOut.includes('vt-c4'), false, 'only the newest 3 candidates are listed');
        assert.equal(updateOut.includes('vt-c4'), false, 'only the newest 3 candidates are listed');
      }
      assert.equal(port.calls.cancel.length, 0);
      assert.equal(port.calls.update.length, 0);
    }
  }
});

test('port terminal / ambiguous / default outcomes append candidates; no-open-turn and stopping outcomes never do', async () => {
  const targetTask = () => makeTask({ taskId: 'task-1', targetTitle: '目标会话', status: 'running', updatedAt: 100 });
  const otherNewest = makeTask({ taskId: 'vt-other-new', targetTitle: '新会话', status: 'running', updatedAt: 900 });
  const otherOlder = makeTask({ taskId: 'vt-other-old', targetTitle: '旧会话', status: 'queued', updatedAt: 50 });
  // M2: the current task (task-1) is never a candidate, even while its stored
  // record still reads running; only the other two active tasks are offered.
  const withoutTarget = [otherNewest, otherOlder];
  const setup = (overrides) => {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [targetTask(), otherNewest, otherOlder] });
    const port = fakePort(overrides);
    return { dsh, port, ctx: ctxOf(dsh, { taskControl: port }) };
  };

  // update: terminal → ending wording + candidates (the record still reads running, but task-1 is excluded).
  {
    const { ctx } = setup({ update: 'terminal' });
    const out = await dsh_task_update.execute({ taskId: 'task-1', message: 'x' }, ctx);
    assert.equal(
      out,
      `任务 task-1 正在取消或已结束，无法补充说明；请改派新任务。当前可补充的任务：${candidateItemsText(withoutTarget)}。`,
    );
    assert.equal(out.includes('当前可补充的任务：task-1'), false, 'current task must not be re-offered');
  }
  // update: ambiguous → ambiguous wording + candidates (current task excluded).
  {
    const { ctx } = setup({ update: 'ambiguous' });
    const out = await dsh_task_update.execute({ taskId: 'task-1', message: 'x' }, ctx);
    assert.equal(
      out,
      `任务 task-1 的结果不确定，无法确认是否还能补充；请让用户到目标会话里确认。当前可补充的任务：${candidateItemsText(withoutTarget)}。`,
    );
  }
  // update: unknown/default outcome → ended wording + candidates (current task excluded).
  {
    const { ctx } = setup({ update: 'some-future-outcome' });
    const out = await dsh_task_update.execute({ taskId: 'task-1', message: 'x' }, ctx);
    assert.equal(
      out,
      `任务 task-1 已结束，无法补充说明；请改派新任务。当前可补充的任务：${candidateItemsText(withoutTarget)}。`,
    );
  }
  // update: no-open-turn never lists candidates even when active tasks exist.
  {
    const { ctx } = setup({ update: 'no-open-turn' });
    const out = await dsh_task_update.execute({ taskId: 'task-1', message: 'x' }, ctx);
    assert.equal(out, '任务 task-1 当前没有可补充的正在执行的一轮，暂时无法补充；请稍后重试，或改派新任务。');
    assert.equal(out.includes('当前可补充的任务'), false);
  }
  // update: successful outcomes never carry the recovery sentence.
  for (const outcome of ['steered', 'queued-amended']) {
    const { ctx } = setup({ update: outcome });
    const out = await dsh_task_update.execute({ taskId: 'task-1', message: 'x' }, ctx);
    assert.equal(out.includes('当前可补充的任务'), false, `${outcome} carries no candidates`);
  }

  // cancel: port ambiguous → ambiguous wording + candidates (target still reads running, but is excluded).
  {
    const { ctx } = setup({ cancel: 'ambiguous' });
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctx);
    assert.equal(
      out,
      `任务 task-1 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认。当前可取消的任务：${candidateItemsText(withoutTarget)}。`,
    );
    assert.equal(out.includes('当前可取消的任务：task-1'), false, 'current task must not be re-offered');
  }
  // cancel: terminal outcome with the record now completed → completed wording + candidates (target excluded by status).
  {
    const { dsh, ctx } = setup({ cancel: () => { dsh.tasks._records[0].status = 'completed'; return 'terminal'; } });
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctx);
    assert.equal(
      out,
      `任务 task-1 已经完成，无需取消。当前可取消的任务：${candidateItemsText(withoutTarget)}。`,
    );
  }
  // cancel: terminal outcome but re-read still says running → ambiguous wording + candidates (target still active in the store, but excluded).
  {
    const { ctx } = setup({ cancel: 'terminal' });
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctx);
    assert.equal(
      out,
      `任务 task-1 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认。当前可取消的任务：${candidateItemsText(withoutTarget)}。`,
    );
    assert.equal(out.includes('当前可取消的任务：task-1'), false, 'current task must not be re-offered');
  }
  // cancel: default/unknown outcome stays "正在停止" with no candidates.
  {
    const { ctx } = setup({ cancel: 'some-future-outcome' });
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctx);
    assert.equal(out, '已对任务 task-1 发出取消指令，正在停止，尚未确认；最终结果会通过回执告知，不要说已取消。');
    assert.equal(out.includes('当前可取消的任务'), false);
  }
  // cancel: confirmed terminal but not 'cancelled' → terminal wording + candidates.
  {
    const { dsh, ctx } = setup({
      cancel: 'cancelled-active',
      waitForTerminal: () => { dsh.tasks._records[0].status = 'completed'; return true; },
    });
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctx);
    assert.equal(
      out,
      `任务 task-1 已经完成，无需取消。当前可取消的任务：${candidateItemsText(withoutTarget)}。`,
    );
  }
  // cancel: confirmed 'cancelled' stays the success sentence with no candidates.
  {
    const { dsh, ctx } = setup({
      cancel: 'cancelled-active',
      waitForTerminal: () => { dsh.tasks._records[0].status = 'cancelled'; return true; },
    });
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctx);
    assert.equal(out, '已取消任务 task-1。');
  }
});

test('alias + terminal recovery: the alias note stays before the fixed period and the candidate sentence follows it', async () => {
  const live = makeTask({
    taskId: 'vt-live',
    delegationId: 'dlg_live',
    targetSessionId: 's1',
    targetTitle: '活着的任务',
    status: 'running',
    updatedAt: 9,
  });
  const cases = [
    ['completed', '已经完成，无需取消', '已结束，无法补充说明；请改派新任务'],
    [
      'ambiguous',
      '的结果不确定，无法确认是否已停止；请让用户到目标会话里确认',
      '的结果不确定，无法确认是否还能补充；请让用户到目标会话里确认',
    ],
  ];
  for (const [status, cancelBody, updateBody] of cases) {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [aliasTask({ status }), live] });
    const port = fakePort();
    const ctx = ctxOf(dsh, { taskControl: port });
    assert.equal(
      await dsh_task_cancel.execute({ taskId: DELEGATION_ALIAS }, ctx),
      `任务 ${REAL_TASK_ID} ${cancelBody}（按 delegationId ${DELEGATION_ALIAS} 匹配）。当前可取消的任务：vt-live（运行中，《活着的任务》）。`,
      `cancel alias ${status}`,
    );
    assert.equal(
      await dsh_task_update.execute({ taskId: DELEGATION_ALIAS, message: 'x' }, ctx),
      `任务 ${REAL_TASK_ID} ${updateBody}（按 delegationId ${DELEGATION_ALIAS} 匹配）。当前可补充的任务：vt-live（运行中，《活着的任务》）。`,
      `update alias ${status}`,
    );
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
});

test('terminal recovery: whole text stays ≤600 code points with long titles and a long alias', async () => {
  const longTitle = '超长会话标题🚀'.repeat(60);
  const longAlias = `dlg_${'a'.repeat(300)}`;
  const tasks = [
    makeTask({
      taskId: REAL_TASK_ID,
      delegationId: longAlias,
      targetTitle: longTitle,
      objective: '机密objective全文'.repeat(40),
      status: 'completed',
      updatedAt: 999,
    }),
    ...[0, 1, 2].map((index) =>
      makeTask({
        taskId: `vt-long-${index}`,
        delegationId: `dlg_long_${index}`,
        targetTitle: longTitle,
        objective: '机密objective全文'.repeat(40),
        status: 'running',
        updatedAt: 10 + index,
      }),
    ),
  ];
  for (const [tool, args] of [
    [dsh_task_cancel, { taskId: longAlias }],
    [dsh_task_update, { taskId: longAlias, message: 'x' }],
  ]) {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [...tasks] });
    const port = fakePort();
    const out = await tool.execute(args, ctxOf(dsh, { taskControl: port }));
    const length = Array.from(out).length;
    assert.ok(length <= TASK_NOT_FOUND_MAX_CHARS, `${tool.name} got ${length} code points`);
    assert.ok(length <= 600);
    assert.equal(out.includes('机密objective'), false);
    assert.equal(out.startsWith(`任务 ${REAL_TASK_ID} `), true, 'the fixed sentence stays the prefix');
    assert.equal(out.includes(`（按 delegationId ${longAlias} 匹配）`), true);
    assert.equal(out.includes('vt-long-2'), true, 'the newest candidate is still named');
    assert.equal(port.calls.cancel.length, 0);
    assert.equal(port.calls.update.length, 0);
  }
});

/* -------------------------------------------------------------------------- */
/* M2: the current task is excluded from recovery candidates                  */
/* -------------------------------------------------------------------------- */

test('M2: recovery candidates exclude the current task by resolved real taskId — record still running, alias input', async () => {
  const target = aliasTask({ targetTitle: '目标会话', status: 'running', updatedAt: 500 });
  const live = makeTask({
    taskId: 'vt-live',
    delegationId: 'dlg-live',
    targetTitle: '活着的任务',
    status: 'waiting_user',
    updatedAt: 10,
  });
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [target, live] });
  const port = fakePort({ update: 'terminal', cancel: 'ambiguous' });
  const ctx = ctxOf(dsh, { taskControl: port });

  // The port says the task is ending while the stored record still reads
  // running: the fixed sentence must not re-offer that same task (even though
  // the caller used the delegationId alias — exclusion uses the resolved id).
  const updateOut = await dsh_task_update.execute({ taskId: DELEGATION_ALIAS, message: 'x' }, ctx);
  assert.equal(
    updateOut,
    `任务 ${REAL_TASK_ID} 正在取消或已结束，无法补充说明；请改派新任务（按 delegationId ${DELEGATION_ALIAS} 匹配）。当前可补充的任务：vt-live（等待用户回答，《活着的任务》）。`,
  );
  assert.equal(updateOut.includes(`当前可补充的任务：${REAL_TASK_ID}`), false);
  assert.equal(updateOut.includes('（运行中，《目标会话》）'), false);

  const cancelOut = await dsh_task_cancel.execute({ taskId: DELEGATION_ALIAS }, ctx);
  assert.equal(
    cancelOut,
    `任务 ${REAL_TASK_ID} 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认（按 delegationId ${DELEGATION_ALIAS} 匹配）。当前可取消的任务：vt-live（等待用户回答，《活着的任务》）。`,
  );
  assert.equal(cancelOut.includes(`当前可取消的任务：${REAL_TASK_ID}`), false);

  // Unchanged: the not-found path (taskNotFoundFor) still lists active records,
  // including the one whose id was just missing.
  const notFound = await dsh_task_cancel.execute({ taskId: 'vt-missing' }, ctx);
  assert.equal(notFound.includes('vt-missing'), true);
  assert.equal(notFound.includes(`${REAL_TASK_ID}（运行中，《目标会话》）`), true, 'not-found path keeps its own candidate rule');
});

/* -------------------------------------------------------------------------- */
/* Waiting-task wording for update success                                    */
/* -------------------------------------------------------------------------- */

test('update success wording: waiting_user / waiting_credential tasks note that the supplement is seen only after the approval or answer; other or unknown statuses add nothing', async () => {
  const steeredText = '已把补充说明送进任务 task-1 正在执行的那一轮，后端会在当前步骤结束后看到。';
  const waitingNote = '（任务正在等待审批或回答，审批结束后才会被看到）';
  for (const status of ['waiting_user', 'waiting_credential']) {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask({ status })] });
    const port = fakePort({ update: 'steered' });
    const out = await dsh_task_update.execute({ taskId: 'task-1', message: 'x' }, ctxOf(dsh, { taskControl: port }));
    assert.equal(out, `${steeredText}${waitingNote}`, `steered(${status})`);
  }
  for (const status of ['running', 'queued']) {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask({ status })] });
    const port = fakePort({ update: 'steered' });
    const out = await dsh_task_update.execute({ taskId: 'task-1', message: 'x' }, ctxOf(dsh, { taskControl: port }));
    assert.equal(out, steeredText, `steered(${status})`);
    assert.equal(out.includes('等待审批'), false);
  }
  // Unknown/missing status from the record → the note is not added.
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask({ status: undefined })] });
    const port = fakePort({ update: 'steered' });
    const out = await dsh_task_update.execute({ taskId: 'task-1', message: 'x' }, ctxOf(dsh, { taskControl: port }));
    assert.equal(out, steeredText);
  }
  // The note is about a supplement being seen; it is not part of cancel's success wording.
  {
    const dsh = createMockDsh({ allowed: ['s1'], sessions: [], tasks: [makeTask({ status: 'waiting_user' })] });
    const port = fakePort({ cancel: 'cancelled-queued' });
    const out = await dsh_task_cancel.execute({ taskId: 'task-1' }, ctxOf(dsh, { taskControl: port }));
    assert.equal(out, '已取消排队中的任务 task-1。');
  }
});

/* -------------------------------------------------------------------------- */
/* DelegationStateManager: immediate local cancel + queued amendment          */
/* -------------------------------------------------------------------------- */

function createDelegationHarness(options = {}) {
  const sent = [];
  const cancelRequests = [];
  const handlers = new Map();
  const taskMap = new Map();
  const outboxFrames = new Map();
  const runs = [];
  const outbox = {
    async append(frame) {
      outboxFrames.set(frame.id, { ...frame });
    },
    async ackByEventId(eventId) {
      for (const [id, frame] of [...outboxFrames]) if (frame.eventId === eventId) outboxFrames.delete(id);
    },
    async pendingAll() {
      return [...outboxFrames.values()].map((frame) => ({ ...frame }));
    },
    async pendingForDelegation(delegationId) {
      return [...outboxFrames.values()].filter((frame) => frame.delegationId === delegationId).map((frame) => ({ ...frame }));
    },
    async removeFrame(id) {
      return outboxFrames.delete(id);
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
    async sendDelegationCancel(delegationId) {
      cancelRequests.push(delegationId);
      if (typeof options.sendDelegationCancel === 'function') return options.sendDelegationCancel(delegationId);
      if (options.sendDelegationCancelError) throw options.sendDelegationCancelError;
      return true;
    },
    on(event, handler) {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
    },
    off(event, handler) {
      handlers.get(event)?.delete(handler);
    },
    emit(event, payload) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload);
    },
  };
  const executor = {
    run(task, context) {
      const d = deferred();
      const entry = { task, context, signal: context.signal, deferred: d };
      runs.push(entry);
      context.signal.addEventListener('abort', () => {
        if (options.autoSettleOnAbort === false) return;
        d.resolve({ status: 'cancelled', uncertainty: '任务已取消。' });
      });
      return d.promise;
    },
  };
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    ...(options.logger ?? {}),
  };
  const manager = new DelegationStateManager({
    outbox,
    tasks,
    connection,
    executor,
    currentTargetProvider: () => ({ sessionId: 's1', title: '修复登录' }),
    allowedSessionIds: ['s1'],
    spokenProgressHoldMs: 0,
    taskCreatedReceipt: false,
    logger,
  });
  const liveTaskIdByDelegation = new Map();
  manager.on('task-created', (task) => {
    if (task && typeof task.delegationId === 'string') liveTaskIdByDelegation.set(task.delegationId, task.taskId);
  });
  const byDelegation = (delegationId) => {
    const taskId = liveTaskIdByDelegation.get(delegationId);
    const task = taskId !== undefined ? manager.getTask(taskId) : undefined;
    return task ? { taskId, task: structuredClone(task) } : undefined;
  };
  const emit = (event, payload) => connection.emit(event, payload);
  /** Wait until the delegation's task exists (inbound events may be queued behind restore). */
  const waitTask = (delegationId) =>
    waitUntil(() => byDelegation(delegationId) ?? false, { timeoutMs: 1000, intervalMs: 2 });
  return { manager, sent, cancelRequests, tasks, outbox, runs, executor, byDelegation, waitTask, emit, logger };
}

test('cancelTaskLocally (active): aborts immediately with TASK_CANCELLED + voice cancelReason, notifies MOSS, executor settles the single final receipt', async () => {
  const h = createDelegationHarness({ autoSettleOnAbort: false });
  try {
    h.emit('delegation-created', { delegationId: 'dlg-a', objective: '长任务' });
    const a = await h.waitTask('dlg-a');
    assert.ok(a);
    assert.equal(h.runs.length, 1);
    assert.equal(a.task.status, 'running');

    const outcome = await h.manager.cancelTaskLocally(a.taskId, '用户改主意了');
    assert.equal(outcome, 'cancelled-active');
    const signal = h.runs[0].signal;
    assert.equal(signal.aborted, true, 'the active run signal aborts synchronously');
    assert.equal(signal.reason.code, TASK_CANCELLED_CODE);
    assert.equal(signal.reason.reason, '用户改主意了');
    // The running ActiveRun carries the cancellation flags; the local reason
    // category is the new 'voice' string (not a server-provided reason).
    assert.equal(h.manager.active.cancelRequested, true);
    assert.equal(h.manager.active.cancelReason, 'voice');
    assert.deepEqual(h.cancelRequests, ['dlg-a'], 'best-effort session.delegation.cancel is sent');
    // Not terminal yet: the executor produces the terminal state + the ONE final frame.
    assert.equal(h.manager.getTask(a.taskId).status, 'running');
    assert.equal(finalFramesFor(h.sent, 'dlg-a').length, 0);

    h.runs[0].deferred.resolve({ status: 'cancelled', uncertainty: '任务已取消。' });
    await waitUntil(() => h.manager.getTask(a.taskId)?.status === 'cancelled', { timeoutMs: 1000 });
    await waitUntil(() => finalFramesFor(h.sent, 'dlg-a').length === 1, { timeoutMs: 1000 });
    const frames = finalFramesFor(h.sent, 'dlg-a');
    assert.equal(frames[0].kind, 'commentary');
    assert.equal(frames[0].status, 'failed');
    assert.match(String(frames[0].content), /任务已取消/);

    // The later MOSS `delegation-cancelled` echo for the now-terminal task is ignored:
    // no second abort, no extra frame, no status change.
    const sentBefore = h.sent.length;
    h.emit('delegation-cancelled', { delegation_id: 'dlg-a', reason: 'cancelled_by_user' });
    await delay(20);
    assert.equal(h.sent.length, sentBefore, 'echo must not emit another receipt');
    assert.equal(finalFramesFor(h.sent, 'dlg-a').length, 1, 'exactly one final receipt');
    assert.equal(h.manager.getTask(a.taskId).status, 'cancelled');
  } finally {
    h.manager.dispose();
  }
});

test('cancelTaskLocally (queued): removes the waiting task immediately while the first task keeps running; echo ignored; one final', async () => {
  const h = createDelegationHarness();
  try {
    h.emit('delegation-created', { delegationId: 'dlg-a', objective: 'A' });
    h.emit('delegation-created', { delegationId: 'dlg-b', objective: 'B' });
    const a = await h.waitTask('dlg-a');
    const b = await h.waitTask('dlg-b');
    assert.ok(a && b);
    assert.equal(h.runs.length, 1, 'only A started');
    assert.equal(h.manager.getTask(b.taskId).status, 'queued');

    const startedAt = Date.now();
    const outcome = await h.manager.cancelTaskLocally(b.taskId, '不做了');
    assert.equal(outcome, 'cancelled-queued');
    assert.ok(Date.now() - startedAt < 500, 'queued cancel resolves immediately');
    assert.equal(h.manager.getTask(b.taskId).status, 'cancelled');
    assert.equal(h.runs.length, 1, 'B was never started');
    assert.equal(h.runs[0].task.taskId, a.taskId);
    assert.equal(h.runs[0].signal.aborted, false, 'the running task is untouched');
    assert.deepEqual(h.cancelRequests, ['dlg-b']);
    await waitUntil(() => finalFramesFor(h.sent, 'dlg-b').length === 1, { timeoutMs: 1000 });
    assert.equal(finalFramesFor(h.sent, 'dlg-b')[0].status, 'failed');

    // Echo for the already-cancelled queued task is ignored.
    const sentBefore = h.sent.length;
    h.emit('delegation-cancelled', { delegation_id: 'dlg-b', reason: 'cancelled_by_user' });
    await delay(20);
    assert.equal(h.sent.length, sentBefore);
    assert.equal(h.manager.getTask(b.taskId).status, 'cancelled');

    // Finishing A must not revive B.
    h.runs[0].deferred.resolve({ status: 'completed', result: 'done' });
    await waitUntil(() => h.manager.getTask(a.taskId)?.status === 'completed', { timeoutMs: 1000 });
    await delay(10);
    assert.equal(h.runs.length, 1, 'the cancelled queued task never runs after A finishes');
  } finally {
    h.manager.dispose();
  }
});

test('cancelTaskLocally: terminal → terminal, ambiguous → ambiguous, unknown/missing → ambiguous (no change, no extra cancel/frame)', async () => {
  const h = createDelegationHarness();
  try {
    // m-4: a task id this instance has never seen in memory is NOT ours to
    // settle locally; never fall back to a persisted clone.
    assert.equal(await h.manager.cancelTaskLocally('missing'), 'ambiguous');

    h.emit('delegation-created', { delegationId: 'dlg-ok', objective: 'ok' });
    const ok = await h.waitTask('dlg-ok');
    h.runs[0].deferred.resolve({ status: 'completed', result: 'done' });
    await waitUntil(() => h.manager.getTask(ok.taskId)?.status === 'completed', { timeoutMs: 1000 });
    await waitUntil(() => finalFramesFor(h.sent, 'dlg-ok').length === 1, { timeoutMs: 1000 });
    const okSent = h.sent.length;
    assert.equal(await h.manager.cancelTaskLocally(ok.taskId, 'reason'), 'terminal');
    assert.equal(h.manager.getTask(ok.taskId).status, 'completed');
    assert.equal(h.sent.length, okSent);
    assert.equal(h.cancelRequests.length, 0);

    h.emit('delegation-created', { delegationId: 'dlg-amb', objective: 'amb' });
    const amb = await h.waitTask('dlg-amb');
    const ambRun = h.runs.find((run) => run.task.taskId === amb.taskId);
    assert.ok(ambRun);
    ambRun.deferred.resolve({ status: 'ambiguous', uncertainty: '不确定' });
    await waitUntil(() => h.manager.getTask(amb.taskId)?.status === 'ambiguous', { timeoutMs: 1000 });
    await waitUntil(() => finalFramesFor(h.sent, 'dlg-amb').length === 1, { timeoutMs: 1000 });
    const ambSent = h.sent.length;
    assert.equal(await h.manager.cancelTaskLocally(amb.taskId, 'reason'), 'ambiguous');
    assert.equal(h.manager.getTask(amb.taskId).status, 'ambiguous');
    assert.equal(h.sent.length, ambSent);
    assert.equal(h.cancelRequests.length, 0);
  } finally {
    h.manager.dispose();
  }
});

test('cancelTaskLocally (m-4): a record that exists only in the persisted store (not this instance) → ambiguous, no terminal frame, no session.delegation.cancel, stored record untouched', async () => {
  const h = createDelegationHarness();
  try {
    const storedOnly = makeTask({
      taskId: 'vt-old',
      delegationId: 'dlg-old',
      status: 'running',
      objective: '上一轮进程留下的旧任务',
    });
    await h.tasks.upsert(storedOnly);
    const sentBefore = h.sent.length;
    assert.equal(await h.manager.cancelTaskLocally('vt-old', '用户改主意了'), 'ambiguous');
    await delay(20);
    assert.equal(h.sent.length, sentBefore, 'no terminal frame is produced for a foreign record');
    assert.equal(finalFramesFor(h.sent, 'dlg-old').length, 0);
    assert.equal(h.cancelRequests.length, 0, 'no session.delegation.cancel is sent');
    assert.equal(h.manager.getTask('vt-old'), undefined, 'the persisted clone is never loaded into memory');
    const stored = await h.tasks.get('vt-old');
    assert.equal(stored.status, 'running', 'the persisted record is not cancelled locally');
  } finally {
    h.manager.dispose();
  }
});

test('cancelTaskLocally: a failing MOSS cancel notification only logs; the local abort still wins', async () => {
  const warnings = [];
  const h = createDelegationHarness({
    autoSettleOnAbort: false,
    sendDelegationCancelError: new Error('transport down'),
    logger: { warn: (...args) => warnings.push(args) },
  });
  try {
    h.emit('delegation-created', { delegationId: 'dlg-x', objective: 'x' });
    const x = await h.waitTask('dlg-x');
    const outcome = await h.manager.cancelTaskLocally(x.taskId, 'reason');
    assert.equal(outcome, 'cancelled-active');
    assert.equal(h.runs[0].signal.aborted, true);
    assert.equal(h.manager.getTask(x.taskId).status, 'running');
    assert.ok(warnings.length >= 1, 'the failed notification is logged');
  } finally {
    h.manager.dispose();
  }
});

test('delegation-cancelled echo keeps its original local behaviour (active reason preserved, no extra server cancel)', async () => {
  const h = createDelegationHarness({ autoSettleOnAbort: false });
  try {
    h.emit('delegation-created', { delegationId: 'dlg-echo', objective: 'e' });
    const e = await h.waitTask('dlg-echo');
    h.emit('delegation-cancelled', { delegation_id: 'dlg-echo', reason: 'cancelled_by_user' });
    assert.equal(h.runs[0].signal.aborted, true);
    assert.equal(h.runs[0].signal.reason.reason, 'cancelled_by_user');
    assert.equal(h.manager.active.cancelRequested, true);
    assert.equal(h.manager.active.cancelReason, 'cancelled_by_user');
    assert.equal(h.cancelRequests.length, 0, 'the echo handler never sends another cancel');
    h.runs[0].deferred.resolve({ status: 'cancelled' });
    await waitUntil(() => h.manager.getTask(e.taskId)?.status === 'cancelled', { timeoutMs: 1000 });
    await waitUntil(() => finalFramesFor(h.sent, 'dlg-echo').length === 1, { timeoutMs: 1000 });
    const before = h.sent.length;
    h.emit('delegation-cancelled', { delegation_id: 'dlg-echo', reason: 'cancelled_by_user' });
    await delay(20);
    assert.equal(h.sent.length, before);
  } finally {
    h.manager.dispose();
  }
});

test('amendQueuedTask appends 【用户补充】 to the queued objective, persists it, and the queued task starts from the amended objective', async () => {
  const h = createDelegationHarness();
  try {
    h.emit('delegation-created', { delegationId: 'dlg-a', objective: '先做 A' });
    h.emit('delegation-created', { delegationId: 'dlg-b', objective: '再做 B' });
    const a = await h.waitTask('dlg-a');
    const b = await h.waitTask('dlg-b');
    assert.equal(h.manager.amendQueuedTask(a.taskId, '不行'), 'not-queued', 'active task is not amendable');
    assert.equal(h.manager.amendQueuedTask('missing', 'x'), 'not-queued');
    assert.equal(h.manager.amendQueuedTask(b.taskId, '   '), 'not-queued');
    assert.equal(h.manager.amendQueuedTask(b.taskId, '输出改成 JSON'), 'queued-amended');
    assert.equal(h.manager.getTask(b.taskId).objective, '再做 B\n\n【用户补充】输出改成 JSON');
    await waitUntil(async () => (await h.tasks.get(b.taskId))?.objective === '再做 B\n\n【用户补充】输出改成 JSON', { timeoutMs: 1000 });
    assert.equal(h.manager.amendQueuedTask(b.taskId, '再加表格'), 'queued-amended');
    assert.equal(h.manager.getTask(b.taskId).objective, '再做 B\n\n【用户补充】输出改成 JSON\n\n【用户补充】再加表格');
    assert.equal(h.manager.getTask(b.taskId).status, 'queued', 'still queued while A runs');

    // A finishes → B starts with the SAME TaskRecord carrying the amended objective.
    h.runs[0].deferred.resolve({ status: 'completed', result: 'done' });
    await waitUntil(() => h.runs.length === 2, { timeoutMs: 1000 });
    assert.equal(h.runs[1].task.taskId, b.taskId);
    assert.equal(h.runs[1].task.objective, '再做 B\n\n【用户补充】输出改成 JSON\n\n【用户补充】再加表格');
    // Active and terminal tasks refuse further amendments.
    assert.equal(h.manager.amendQueuedTask(a.taskId, 'late'), 'not-queued');
    h.runs[1].deferred.resolve({ status: 'completed', result: 'done' });
    await waitUntil(() => h.manager.getTask(b.taskId)?.status === 'completed', { timeoutMs: 1000 });
    assert.equal(h.manager.amendQueuedTask(b.taskId, 'after'), 'not-queued');
  } finally {
    h.manager.dispose();
  }
});

test('amendQueuedTask (m-6): queued objective is capped at 4000 code points — exactly-at-cap passes, over-cap is refused without mutation or task-updated, consecutive supplements stop at the cap', async () => {
  const h = createDelegationHarness();
  try {
    const PREFIX = '\n\n【用户补充】';
    assert.equal(QUEUED_AMEND_MAX_CODE_POINTS, 4000);
    h.emit('delegation-created', { delegationId: 'dlg-a', objective: '先做 A' });
    h.emit('delegation-created', { delegationId: 'dlg-b', objective: '再做 B' });
    const a = await h.waitTask('dlg-a');
    const b = await h.waitTask('dlg-b');
    assert.ok(a && b);

    // 1) Consecutive supplements on the queued task: 7 × (8 + 500) fit, the 8th exceeds.
    for (let i = 0; i < 7; i += 1) {
      assert.equal(h.manager.amendQueuedTask(b.taskId, '补'.repeat(500)), 'queued-amended', `amendment ${i + 1}`);
    }
    const acceptedObjective = h.manager.getTask(b.taskId).objective;
    assert.equal(Array.from(acceptedObjective).length, 4 + 7 * (8 + 500));
    await waitUntil(async () => (await h.tasks.get(b.taskId))?.objective === acceptedObjective, { timeoutMs: 1000 });

    const updatesBeforeReject = [];
    const listener = (task) => updatesBeforeReject.push(task.taskId);
    h.manager.on('task-updated', listener);
    assert.throws(
      () => h.manager.amendQueuedTask(b.taskId, '补'.repeat(500)),
      (error) => error instanceof Error && error.message === QUEUED_AMEND_LIMIT_MESSAGE,
      'over-cap supplement is refused with the fixed text',
    );
    h.manager.off('task-updated', listener);
    assert.equal(QUEUED_AMEND_LIMIT_MESSAGE, '补充说明过多，任务目标已达上限；请等任务开始后再补充，或改派新任务');
    assert.equal(h.manager.getTask(b.taskId).objective, acceptedObjective, 'the rejected supplement does not mutate the objective');
    assert.equal(h.manager.getTask(b.taskId).status, 'queued');
    assert.deepEqual(updatesBeforeReject, [], 'a rejected supplement emits no task-updated');
    await delay(20);
    assert.equal((await h.tasks.get(b.taskId)).objective, acceptedObjective, 'the persisted objective is unchanged');

    // 2) Exactly at the cap passes; one more refuses.
    const message = '甲'.repeat(5);
    const baseLength = 4000 - Array.from(PREFIX).length - 5;
    assert.equal(baseLength > 0, true);
    const exactBase = '基'.repeat(baseLength);
    h.emit('delegation-created', { delegationId: 'dlg-c', objective: exactBase });
    const c = await h.waitTask('dlg-c');
    assert.ok(c);
    // A finishes so C leaves the queue and C is promoted? No: keep A running; B and C
    // are both queued behind A. C's objective is the exact-cap base.
    assert.equal(h.manager.getTask(c.taskId).status, 'queued');
    assert.equal(h.manager.amendQueuedTask(c.taskId, message), 'queued-amended');
    assert.equal(Array.from(h.manager.getTask(c.taskId).objective).length, 4000);
    assert.equal(h.manager.getTask(c.taskId).objective, `${exactBase}${PREFIX}${message}`);
    assert.throws(
      () => h.manager.amendQueuedTask(c.taskId, '乙'),
      (error) => error instanceof Error && error.message === QUEUED_AMEND_LIMIT_MESSAGE,
    );
    assert.equal(Array.from(h.manager.getTask(c.taskId).objective).length, 4000, 'objective stays at the cap after refusal');
    assert.equal(h.manager.getTask(a.taskId).status, 'running', 'the running task is untouched');
  } finally {
    h.manager.dispose();
  }
});

test('steer path (running task) is not subject to the queued-objective 4000 code-point cap', async () => {
  const dsh = createMockDsh(makeExecOptions());
  const executor = makeExec(dsh);
  try {
    const longObjective = '目'.repeat(4500);
    const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: longObjective });
    const rec = dsh.runRecorder();
    let turn;
    let requestId;
    dsh.onPrompt(({ sessionId, requestId: rid }) => {
      requestId = rid;
      turn = dsh.startTurn(sessionId, { rpcId: rid });
      dsh.userMessage(sessionId, { rpcId: rid, text: longObjective });
    });
    const promise = executor.run(task, rec.options);
    await waitUntil(() => requestId !== undefined, { timeoutMs: 1000 });
    const supplement = '补充'.repeat(200);
    assert.equal(executor.steerTaskUpdate(requestId, supplement), 'steered');
    assert.equal(dsh.steerCalls.length, 1);
    assert.deepEqual(dsh.steerCalls[0].message.content, [{ type: 'text', text: `【用户补充】${supplement}` }]);
    dsh.claimSteer('s1');
    dsh.assistantMessage('s1', { turn, text: '已完成。' });
    dsh.endTurn('s1', { turn, kind: 'completed' });
    const res = await promise;
    assert.equal(res.status, 'completed');
  } finally {
    executor.dispose();
  }
});

test('waitForTerminal polls the tasks port until terminal; respects timeout and abort', async () => {
  const h = createDelegationHarness();
  try {
    h.emit('delegation-created', { delegationId: 'dlg-w', objective: 'w' });
    const w = await h.waitTask('dlg-w');
    assert.equal(await h.manager.waitForTerminal(w.taskId, 0), false);
    assert.equal(await h.manager.waitForTerminal('missing', 0), false);
    const controller = new AbortController();
    const abortedWait = h.manager.waitForTerminal(w.taskId, 3000, controller.signal);
    controller.abort();
    assert.equal(await abortedWait, false);
    const waiting = h.manager.waitForTerminal(w.taskId, 1000);
    h.runs[0].deferred.resolve({ status: 'cancelled', uncertainty: 'cancel' });
    assert.equal(await waiting, true);
    assert.equal(await h.manager.waitForTerminal(w.taskId, 0), true);
  } finally {
    h.manager.dispose();
  }
});

test('waitForTerminal (m-5): terminal live task needs no store read, task-updated wakes the waiter promptly, and fallback store polling stays at >=100ms intervals', async () => {
  const h = createDelegationHarness();
  try {
    h.emit('delegation-created', { delegationId: 'dlg-w', objective: 'w' });
    const w = await h.waitTask('dlg-w');
    let gets = 0;
    const originalGet = h.tasks.get.bind(h.tasks);
    h.tasks.get = async (taskId) => {
      gets += 1;
      return originalGet(taskId);
    };
    // Terminal live record → true without any store read.
    h.runs[0].deferred.resolve({ status: 'completed', result: 'done' });
    await waitUntil(() => h.manager.getTask(w.taskId)?.status === 'completed', { timeoutMs: 1000 });
    assert.equal(await h.manager.waitForTerminal(w.taskId, 1000), true);
    assert.equal(gets, 0, 'the live terminal record is enough; the store is not read');

    // A second task waits: no 20ms hot polling; the terminal event wakes it
    // immediately instead of waiting out the 100ms fallback interval.
    h.emit('delegation-created', { delegationId: 'dlg-w2', objective: 'w2' });
    const w2 = await h.waitTask('dlg-w2');
    const run2 = h.runs.find((run) => run.task.taskId === w2.taskId);
    assert.ok(run2);
    gets = 0;
    const waiting = h.manager.waitForTerminal(w2.taskId, 3000);
    await delay(150);
    assert.ok(gets <= 2, `fallback store reads stay bounded (<=1 per 100ms), got ${gets}`);
    const startedAt = Date.now();
    run2.deferred.resolve({ status: 'completed', result: 'done2' });
    assert.equal(await waiting, true);
    assert.ok(Date.now() - startedAt < 150, 'the terminal task-updated event wakes the waiter immediately');

    // Timeout still returns false for a non-terminal task; abort too.
    h.emit('delegation-created', { delegationId: 'dlg-w3', objective: 'w3' });
    const w3 = await h.waitTask('dlg-w3');
    assert.equal(await h.manager.waitForTerminal(w3.taskId, 0), false);
    const controller = new AbortController();
    const abortedWait = h.manager.waitForTerminal(w3.taskId, 3000, controller.signal);
    await delay(20);
    controller.abort();
    assert.equal(await abortedWait, false);
  } finally {
    h.manager.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* TaskExecutor.steerTaskUpdate + TurnTracker source kind                     */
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
    randomUUID: () => `11111111-2222-4333-8444-${String(++seq).padStart(12, '0')}`,
    pickupGraceMs: 15,
    pollIntervalMs: 5,
    catchUpTimeoutMs: 300,
    cancelGraceMs: 80,
    waitTimeoutMs: 300,
    ...extra,
  });
}

test('TurnTracker treats concertante-voice-update as own-task context: not foreign, not a second claim, no conflict', () => {
  assert.equal(trackerMod.INTERNAL_CONTEXT_SOURCE_KINDS.has('concertante-voice-update'), true);
  assert.equal(trackerMod.INTERNAL_CONTEXT_SOURCE_KINDS.has('moss-voice-update'), true);
  assert.equal(trackerMod.VOICE_UPDATE_SOURCE_KIND, 'concertante-voice-update');
  const updateSource = { kind: 'concertante-voice-update' };
  assert.equal(trackerMod.isForeignUserSource(updateSource, 'voice-1'), false);
  assert.equal(trackerMod.isOwnUserSource(updateSource, 'voice-1'), false);

  const tracker = new TurnTracker('voice-1');
  const own = { kind: 'user', rpcId: 'voice-1' };
  assert.deepEqual(tracker.recordClaim({ agent: {}, message: { source: own }, turn: 1 }), { matched: true, turn: 1 });
  tracker.handleEvent({ type: 'turn/start', seq: 1, data: { turn: 1 } });
  tracker.handleEvent({
    type: 'user/message',
    seq: 2,
    data: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'task' }], source: own },
  });
  // The next step boundary claims the steered update message: same turn, NOT a second own claim.
  assert.deepEqual(tracker.recordClaim({ agent: {}, message: { source: updateSource }, turn: 1 }), { matched: false });
  tracker.handleEvent({
    type: 'user/message',
    seq: 3,
    data: { id: 'm2', role: 'user', content: [{ type: 'text', text: '【用户补充】x' }], source: updateSource },
  });
  tracker.handleEvent({
    type: 'assistant/message',
    seq: 4,
    data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '完成' }] } },
  });
  tracker.handleEvent({ type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } });
  const facts = tracker.facts(1);
  assert.deepEqual(facts.foreignSources, []);
  assert.equal(facts.conflict, false);
  assert.equal(facts.ownMessageSeen, true);
  assert.equal(tracker.isConflicted(), false);
  assert.deepEqual(trackerMod.classifyTurn(facts, { cancelRequested: false }), { status: 'completed', result: '完成' });
});

test('steerTaskUpdate delivers a dedicated concertante-voice-update UserMessage into the own open turn; completion stays clean (no warning/ambiguous)', async () => {
  const dsh = createMockDsh(makeExecOptions());
  const executor = makeExec(dsh);
  try {
    const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '修复登录超时' });
    const rec = dsh.runRecorder();
    let turn;
    let requestId;
    dsh.onPrompt(({ sessionId, requestId: rid }) => {
      requestId = rid;
      turn = dsh.startTurn(sessionId, { rpcId: rid });
      dsh.userMessage(sessionId, { rpcId: rid, text: '修复登录超时' });
    });
    const promise = executor.run(task, rec.options);
    await waitUntil(() => requestId !== undefined, { timeoutMs: 1000 });
    assert.equal(executor.steerTaskUpdate(requestId, '  把结论改成表格  '), 'steered');
    assert.equal(dsh.steerCalls.length, 1);
    const call = dsh.steerCalls[0];
    assert.equal(call.sessionId, 's1');
    assert.equal(call.agent, dsh.agent('s1'));
    const message = call.message;
    assert.equal(message.role, 'user');
    assert.equal(typeof message.id, 'string');
    assert.ok(message.id.length > 0);
    assert.deepEqual(message.source, { kind: 'concertante-voice-update' });
    assert.equal('rpcId' in message.source, false, 'must not reuse the task rpcId or carry a new one');
    assert.deepEqual(message.content, [{ type: 'text', text: '【用户补充】把结论改成表格' }]);
    assert.equal(VOICE_UPDATE_PREFIX, '【用户补充】');
    assert.deepEqual(createVoiceUpdateMessage('x').source, { kind: 'concertante-voice-update' });

    // The next step boundary claims the steered message inside the same turn.
    assert.equal(dsh.claimSteer('s1'), 1);
    const updateEvent = dsh.record('s1').events.find(
      (event) => event.type === 'user/message' && event.data?.source?.kind === 'concertante-voice-update',
    );
    assert.ok(updateEvent, 'the steered message appears as a user/message of the own turn');
    assert.equal(updateEvent.data.role, 'user');

    dsh.assistantMessage('s1', { turn, text: '已按补充要求改成表格。' });
    dsh.endTurn('s1', { turn, kind: 'completed' });
    const res = await promise;
    assert.deepEqual(res, { status: 'completed', result: '已按补充要求改成表格。' });
    assert.equal(res.attributionWarning, undefined);
    assert.equal(res.attributionSources, undefined);
    assert.equal(task.attributionWarning, undefined);
    assert.equal(task.attributionSources, undefined);
    // Once the task has settled its turn is no longer open: never steer an idle Agent.
    assert.equal(executor.steerTaskUpdate(requestId, '太晚了'), 'no-open-turn');
    assert.equal(dsh.steerCalls.length, 1);
  } finally {
    executor.dispose();
  }
});

test('steerTaskUpdate refuses when the task has no open turn and never calls agent.steer (unclaimed, unknown, blank, idle)', async () => {
  const dsh = createMockDsh(makeExecOptions());
  const executor = makeExec(dsh);
  try {
    const task = dsh.newTask({ targetSessionId: 's1', targetTitle: '修复登录', objective: '修复登录超时' });
    const rec = dsh.runRecorder();
    let requestId;
    dsh.onPrompt(({ requestId: rid }) => {
      requestId = rid;
      // Prompt accepted, but the target Agent has NOT opened/claimed a turn yet.
    });
    const promise = executor.run(task, rec.options);
    await waitUntil(() => requestId !== undefined, { timeoutMs: 1000 });
    assert.equal(executor.steerTaskUpdate(requestId, '太早了'), 'no-open-turn');
    assert.equal(executor.steerTaskUpdate('voice-unknown', 'x'), 'no-open-turn');
    assert.equal(executor.steerTaskUpdate('', 'x'), 'no-open-turn');
    assert.equal(executor.steerTaskUpdate(requestId, '   '), 'no-open-turn');
    assert.equal(dsh.steerCalls.length, 0, 'agent.steer is never called without an own open turn');
    rec.controller.abort(new Error('stop the test run'));
    const res = await promise;
    assert.equal(res.status, 'cancelled');
    assert.equal(dsh.steerCalls.length, 0);
    // An unrelated idle live Agent is never steered either.
    assert.equal(executor.steerTaskUpdate('voice-idle', 'x'), 'no-open-turn');
    assert.equal(dsh.steerCalls.length, 0);
  } finally {
    executor.dispose();
  }
});

test('a turn containing a steered update ends exactly like the same turn without it (aborted / error)', async () => {
  const runOne = async (variant, withUpdate) => {
    const dsh = createMockDsh(makeExecOptions());
    const executor = makeExec(dsh);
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
      await waitUntil(() => requestId !== undefined, { timeoutMs: 1000 });
      if (withUpdate) {
        assert.equal(executor.steerTaskUpdate(requestId, '补充要求'), 'steered');
        assert.equal(dsh.claimSteer('s1'), 1);
      }
      dsh.assistantMessage('s1', { turn, text: '部分输出', interrupted: variant === 'aborted' });
      if (variant === 'aborted') {
        dsh.endTurn('s1', { turn, kind: 'aborted', cancelCause: { kind: 'parent' } });
      } else {
        dsh.endTurn('s1', { turn, kind: 'error', errorCode: 'MOCK', errorMessage: 'boom' });
      }
      const res = await promise;
      return { res, warning: task.attributionWarning, sources: task.attributionSources };
    } finally {
      executor.dispose();
    }
  };
  for (const variant of ['aborted', 'error']) {
    const baseline = await runOne(variant, false);
    const updated = await runOne(variant, true);
    assert.deepEqual(updated.res, baseline.res, `${variant}: the update must not change the outcome`);
    assert.equal(updated.warning, undefined);
    assert.equal(updated.sources, undefined);
    assert.equal(updated.res.attributionWarning, undefined);
  }
  assert.equal((await runOne('aborted', true)).res.status, 'ambiguous');
  assert.equal((await runOne('error', true)).res.status, 'failed');
});

/* -------------------------------------------------------------------------- */
/* Direct-tool naming / ceiling: 8 control tools → 120 direct tools           */
/* -------------------------------------------------------------------------- */

test('control-tool names match the foreground tools, never collide with direct tools, and the direct limit is 120', () => {
  assert.equal(MOSS_CONTROL_TOOL_NAMES.length, 8);
  assert.deepEqual(
    [...MOSS_CONTROL_TOOL_NAMES].sort(),
    toolsMod.FOREGROUND_TOOLS.map((tool) => tool.name).sort(),
  );
  assert.equal(MOSS_LIMITS.toolsMax - MOSS_CONTROL_TOOL_NAMES.length, 120);
  assert.equal(catalogMod.DIRECT_TOOL_OVER_LIMIT_REASON, '超过 MOSS 工具上限 128');
  assert.equal(clientDirectTools.DIRECT_TOOL_CONTROL_TOOL_COUNT, 8);
  assert.equal(clientDirectTools.DIRECT_TOOL_ENABLED_LIMIT, 120);

  // A direct tool named exactly like a control tool is renamed by the alias pass.
  const entries = ['concertante_voice_task_cancel', 'concertante_voice_task_update'].map((name) => ({
    name,
    description: 'Collision probe.',
    parameters: { type: 'object', properties: {} },
  }));
  const aliasMap = catalogMod.assignMossToolNames(entries.map((entry) => entry.name));
  for (const controlName of ['concertante_voice_task_cancel', 'concertante_voice_task_update']) {
    const alias = aliasMap.get(controlName);
    assert.ok(alias, `alias assigned for ${controlName}`);
    assert.notEqual(alias, controlName, `${controlName} must be renamed`);
    assert.ok(alias.startsWith(controlName), `${controlName} alias keeps a readable prefix`);
    assert.match(alias, /^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
  }

  // Catalog ceiling: with 130 selected tools only the first 120 stay enabled.
  const bulk = Array.from({ length: 130 }, (_, index) => `tool_${String(index).padStart(3, '0')}`);
  const catalog = catalogMod.buildDirectToolCatalog(
    bulk.map((name) => ({ name, description: 'Bulk probe.', parameters: { type: 'object', properties: {} } })),
    {
      enabled: true,
      tools: bulk,
      reviewed: [],
      hideDedicatedAgent: true,
      timeoutMs: 2500,
      maxOutputCodePoints: 800,
    },
    5000,
  );
  assert.equal(catalog.enabledCount, 120);
  assert.equal(catalog.enabledCount + MOSS_CONTROL_TOOL_NAMES.length, 128);
  assert.equal(catalogMod.selectEnabledDirectTools(catalog).length, 120);
  assert.deepEqual(new Set(catalogMod.selectEnabledDirectTools(catalog).map((item) => item.name)), new Set(bulk.slice(0, 120)));
  for (const item of catalog.entries.slice(120)) {
    assert.equal(item.unavailableReason, catalogMod.DIRECT_TOOL_OVER_LIMIT_REASON);
  }
});

/* -------------------------------------------------------------------------- */
/* GlobalVoiceManager end-to-end: toolContext wiring + real delegation/executor */
/* -------------------------------------------------------------------------- */

/** Minimal Cordis-like host for a real GlobalVoiceManager (mirrors direct-tools tests). */
function createHost(dsh, logger) {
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
        if (String(ref) === 'MOSS_LIVE_API_KEY') return { value: 'sk-test-task-control', source: 'file' };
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

async function withManager(t, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-task-control-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const dsh = createMockDsh({
    allowed: ['s1'],
    sessions: [{ sessionId: 's1', title: '修复登录', cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
  });
  const { logger, records } = makeLogger();
  const host = createHost(dsh, logger);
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
      cancelGraceMs: 200,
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
  await run({ manager, dsh, store, logger, records, sent, cancelRequests, emitDelegation, toolCtx, taskByDelegation });
}

test('E2E cancel via concertante_voice_task_cancel: cancelling the queued task and the running task both take effect immediately without any MOSS echo; one final receipt each', async (t) => {
  await withManager(t, async ({ manager, dsh, store, sent, cancelRequests, emitDelegation, toolCtx, taskByDelegation }) => {
    dsh.onPrompt(({ sessionId, requestId }) => {
      dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice task' });
    });
    dsh.onCancel(({ sessionId, record, dsh: harness }) => {
      harness.endTurn(sessionId, { turn: record.openTurn, kind: 'aborted', cancelCause: { kind: 'user' } });
    });

    emitDelegation('delegation-created', { delegationId: 'dlg-a', objective: '第一个长任务' });
    await waitUntil(() => dsh.calls.prompt.length === 1, { timeoutMs: 2000 });
    emitDelegation('delegation-created', { delegationId: 'dlg-b', objective: '排队的任务' });
    await waitUntil(async () => (await taskByDelegation('dlg-b'))?.status === 'queued', { timeoutMs: 2000 });
    const taskA = await taskByDelegation('dlg-a');
    const taskB = await taskByDelegation('dlg-b');
    assert.ok(taskA && taskB);
    assert.equal(taskA.status, 'running');
    assert.equal(taskB.status, 'queued');

    // 1) Cancel the QUEUED task while the first task is still running.
    const cancelB = await dsh_task_cancel.execute({ taskId: taskB.taskId, reason: '不做了' }, toolCtx());
    assert.equal(cancelB, `已取消排队中的任务 ${taskB.taskId}。`);
    assert.equal((await taskByDelegation('dlg-b')).status, 'cancelled');
    assert.equal(dsh.calls.prompt.length, 1, 'the queued task never started');
    assert.deepEqual(cancelRequests, ['dlg-b']);
    await waitUntil(() => finalFramesFor(sent, 'dlg-b').length === 1, { timeoutMs: 2000 });
    assert.equal(finalFramesFor(sent, 'dlg-b')[0].status, 'failed');
    assert.equal(dsh.calls.prompt.length, 1, 'the queued task was removed before it could start');

    // 2) Cancel the ACTIVE task while it is still executing: confirmed cancelled within 3000ms,
    //    without any MOSS `delegation-cancelled` echo ever being delivered.
    const startedAt = Date.now();
    const cancelA = await dsh_task_cancel.execute({ taskId: taskA.taskId, reason: '用户改主意了' }, toolCtx());
    assert.equal(cancelA, `已取消任务 ${taskA.taskId}。`);
    assert.ok(Date.now() - startedAt < 3000, 'active cancellation is confirmed inside the tool budget');
    assert.equal((await taskByDelegation('dlg-a')).status, 'cancelled');
    assert.ok(cancelRequests.includes('dlg-a'));
    assert.ok(dsh.calls.cancel.length >= 1, 'the executor issued the DSH-side cancel');
    await waitUntil(() => finalFramesFor(sent, 'dlg-a').length === 1, { timeoutMs: 2000 });
    assert.equal(finalFramesFor(sent, 'dlg-a')[0].status, 'failed');

    // 3) Late MOSS echoes for both already-terminal tasks are ignored: no extra final receipts.
    const sentBefore = sent.length;
    emitDelegation('delegation-cancelled', { delegation_id: 'dlg-a', reason: 'cancelled_by_user' });
    emitDelegation('delegation-cancelled', { delegation_id: 'dlg-b', reason: 'cancelled_by_user' });
    await delay(50);
    assert.equal(sent.length, sentBefore, 'echo produces no additional frame');
    assert.equal(finalFramesFor(sent, 'dlg-a').length, 1);
    assert.equal(finalFramesFor(sent, 'dlg-b').length, 1);
    assert.equal((await store.list()).find((task) => task.taskId === taskA.taskId).status, 'cancelled');
    assert.equal((await store.list()).find((task) => task.taskId === taskB.taskId).status, 'cancelled');
    assert.equal(dsh.calls.prompt.length, 1, 'the cancelled queued task never started');
  });
});

test('E2E update via concertante_voice_task_update: active own open turn is steered with concertante-voice-update; completed stays clean', async (t) => {
  await withManager(t, async ({ dsh, store, sent, emitDelegation, toolCtx, taskByDelegation }) => {
    let turn;
    dsh.onPrompt(({ sessionId, requestId }) => {
      turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice task' });
    });
    emitDelegation('delegation-created', { delegationId: 'dlg-u', objective: '写一份报告' });
    await waitUntil(() => dsh.calls.prompt.length === 1, { timeoutMs: 2000 });
    const task = await taskByDelegation('dlg-u');
    assert.ok(task);
    assert.equal(task.status, 'running');

    const out = await dsh_task_update.execute({ taskId: task.taskId, message: '把结论改成表格' }, toolCtx());
    assert.equal(out, `已把补充说明送进任务 ${task.taskId} 正在执行的那一轮，后端会在当前步骤结束后看到。`);
    assert.equal(dsh.steerCalls.length, 1);
    const message = dsh.steerCalls[0].message;
    assert.deepEqual(message.source, { kind: 'concertante-voice-update' });
    assert.deepEqual(message.content, [{ type: 'text', text: '【用户补充】把结论改成表格' }]);
    assert.equal(dsh.steerCalls[0].agent, dsh.agent('s1'));

    // Next step boundary claims the message; the turn then completes normally.
    assert.equal(dsh.claimSteer('s1'), 1);
    dsh.assistantMessage('s1', { turn, text: '报告如下（表格）。' });
    dsh.endTurn('s1', { turn, kind: 'completed' });
    await waitUntil(() => finalFramesFor(sent, 'dlg-u').length === 1, { timeoutMs: 3000 });
    const final = finalFramesFor(sent, 'dlg-u')[0];
    assert.equal(final.status, 'completed');
    assert.equal(final.content, '报告如下（表格）。', 'no attributionWarning prefix');
    const stored = (await store.list()).find((record) => record.taskId === task.taskId);
    assert.equal(stored.status, 'completed');
    assert.equal(stored.result, '报告如下（表格）。');
    assert.equal(stored.attributionWarning, undefined);
    assert.equal(stored.attributionSources, undefined);

    // Updating a finished task is refused with the fixed text (and never reaches the Agent).
    const late = await dsh_task_update.execute({ taskId: task.taskId, message: '再改一次' }, toolCtx());
    assert.equal(late, `任务 ${task.taskId} 已结束，无法补充说明；请改派新任务。`);
    assert.equal(dsh.steerCalls.length, 1);
  });
});

test('E2E update via concertante_voice_task_update: queued objective is amended and the prompt built when the task starts contains the supplement', async (t) => {
  await withManager(t, async ({ dsh, store, sent, emitDelegation, toolCtx, taskByDelegation }) => {
    let promptCount = 0;
    dsh.onPrompt(({ sessionId, requestId }) => {
      promptCount += 1;
      const turn = dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice task' });
      // First task stays open until the test ends its turn explicitly;
      // the pumped second task completes on its own.
      if (promptCount === 1) return;
      dsh.assistantMessage(sessionId, { turn, text: '第二个任务已完成。' });
      dsh.endTurn(sessionId, { turn, kind: 'completed' });
    });
    emitDelegation('delegation-created', { delegationId: 'dlg-first', objective: '第一个任务' });
    await waitUntil(() => dsh.calls.prompt.length === 1, { timeoutMs: 2000 });
    emitDelegation('delegation-created', { delegationId: 'dlg-queued', objective: '第二个任务' });
    await waitUntil(async () => (await taskByDelegation('dlg-queued'))?.status === 'queued', { timeoutMs: 2000 });
    const queued = await taskByDelegation('dlg-queued');
    assert.ok(queued);

    const out = await dsh_task_update.execute({ taskId: queued.taskId, message: '输出改成 JSON' }, toolCtx());
    assert.equal(out, `任务 ${queued.taskId} 还在排队，补充说明已并入任务目标，开始执行时生效。`);
    assert.equal(dsh.steerCalls.length, 0, 'a queued task is never steered');
    await waitUntil(async () => {
      const stored = (await store.list()).find((record) => record.taskId === queued.taskId);
      return stored?.objective === '第二个任务\n\n【用户补充】输出改成 JSON';
    }, { timeoutMs: 2000 });

    // Finish the first task: the queued task is pumped and its prompt carries the amended objective.
    const firstTurn = dsh.record('s1').openTurn;
    dsh.assistantMessage('s1', { turn: firstTurn, text: '第一个任务已完成。' });
    dsh.endTurn('s1', { turn: firstTurn, kind: 'completed' });
    await waitUntil(() => dsh.calls.prompt.length === 2, { timeoutMs: 3000 });
    const secondPrompt = dsh.calls.prompt[1];
    assert.equal(secondPrompt.sessionId, 's1');
    const promptText = secondPrompt.content.map((part) => part.text ?? '').join('\n');
    assert.ok(promptText.includes('第二个任务'), 'original objective kept');
    assert.ok(promptText.includes('【用户补充】输出改成 JSON'), 'the supplement is part of the prompt the target Agent receives');
    assert.ok(promptText.indexOf('第二个任务') < promptText.indexOf('【用户补充】输出改成 JSON'));

    await waitUntil(() => finalFramesFor(sent, 'dlg-queued').some((frame) => frame.status === 'completed'), { timeoutMs: 3000 });
    const stored = (await store.list()).find((record) => record.taskId === queued.taskId);
    assert.equal(stored.status, 'completed');
    assert.equal(stored.result, '第二个任务已完成。');

    // Cancel of a completed task returns the fixed terminal text via the real wiring.
    const cancelDone = await dsh_task_cancel.execute({ taskId: queued.taskId }, toolCtx());
    assert.equal(cancelDone, `任务 ${queued.taskId} 已经完成，无需取消。`);
  });
});

test('E2E update via concertante_voice_task_update (m-6): an over-cap queued supplement is refused with the fixed text and leaves the queued objective untouched', async (t) => {
  await withManager(t, async ({ dsh, store, emitDelegation, toolCtx, taskByDelegation }) => {
    dsh.onPrompt(({ sessionId, requestId }) => {
      dsh.startTurn(sessionId, { rpcId: requestId });
      dsh.userMessage(sessionId, { rpcId: requestId, text: 'voice task' });
      // First task stays open so the second stays queued.
    });
    emitDelegation('delegation-created', { delegationId: 'dlg-first', objective: '第一个任务' });
    await waitUntil(() => dsh.calls.prompt.length === 1, { timeoutMs: 2000 });
    emitDelegation('delegation-created', { delegationId: 'dlg-queued', objective: '第二个任务' });
    await waitUntil(async () => (await taskByDelegation('dlg-queued'))?.status === 'queued', { timeoutMs: 2000 });
    const queued = await taskByDelegation('dlg-queued');
    assert.ok(queued);
    const big = '补'.repeat(500);
    const baseLen = Array.from('第二个任务').length;
    for (let i = 0; i < 7; i += 1) {
      const out = await dsh_task_update.execute({ taskId: queued.taskId, message: big }, toolCtx());
      assert.equal(out, `任务 ${queued.taskId} 还在排队，补充说明已并入任务目标，开始执行时生效。`, `amendment ${i + 1}`);
    }
    await waitUntil(async () => {
      const stored = (await store.list()).find((record) => record.taskId === queued.taskId);
      return stored?.objective !== undefined && Array.from(stored.objective).length === baseLen + 7 * (8 + 500);
    }, { timeoutMs: 2000 });
    const before = (await store.list()).find((record) => record.taskId === queued.taskId).objective;
    assert.equal(Array.from(before).length, baseLen + 7 * (8 + 500));

    const refused = await dsh_task_update.execute({ taskId: queued.taskId, message: big }, toolCtx());
    assert.equal(refused, `补充说明发送失败：${QUEUED_AMEND_LIMIT_MESSAGE}`);
    assert.equal(QUEUED_AMEND_LIMIT_MESSAGE, '补充说明过多，任务目标已达上限；请等任务开始后再补充，或改派新任务');
    assert.equal(dsh.steerCalls.length, 0, 'the queued task is never steered');
    await waitUntil(async () => {
      const stored = (await store.list()).find((record) => record.taskId === queued.taskId);
      return stored?.objective === before && stored?.status === 'queued';
    }, { timeoutMs: 2000 });
    const after = (await store.list()).find((record) => record.taskId === queued.taskId);
    assert.equal(after.objective, before, 'objective unchanged after refusal');
    assert.equal(after.status, 'queued', 'task stays queued');
  });
});
