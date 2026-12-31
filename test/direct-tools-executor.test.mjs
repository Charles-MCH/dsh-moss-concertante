// MOSS direct tools: dedicated Agent lifecycle + guard, independent executor
// (whitelist / argument policy / concurrency / cancellation / text projection /
// scrub), manager offer wiring and the mock-MOSS end-to-end route.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
// Static import first: registers the `.js` -> `.ts` resolve hook.
import { createMockDsh, waitUntil } from './helpers/mock-dsh.mjs';
import { startMockMoss } from './helpers/mock-moss-server.mjs';

const { DirectToolsAgent, inferNamePrefix, readService, definitionToListerEntry } = await import('../src/direct-tools/agent.ts');
const {
  DirectToolsInvoker,
  DIRECT_TOOLS_AGENT_BUSY_TEXT,
  DIRECT_TOOLS_AGENT_UNAVAILABLE_TEXT,
  DIRECT_TOOLS_APPROVAL_TEXT,
  DIRECT_TOOLS_CANCELLED_TEXT,
  DIRECT_TOOLS_EMPTY_TEXT,
  DIRECT_TOOLS_FORBIDDEN_ARG_FIELDS,
  DIRECT_TOOLS_NON_TEXT_TEXT,
  DIRECT_TOOLS_SCRUB_FAILED_TEXT,
  DIRECT_TOOLS_STALE_TEXT,
  DIRECT_TOOLS_TIMEOUT_TEXT,
  DIRECT_TOOLS_TRUNCATION_SUFFIX,
} = await import('../src/direct-tools/invoker.ts');
const {
  buildDirectToolCatalog,
  notReadyDirectToolCatalog,
} = await import('../src/direct-tools/catalog.ts');
const { normalizeDirectToolSettings } = await import('../src/direct-tools/settings.ts');
const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE } = await import('../src/types.ts');

const API_KEY = 'sk-test-direct-tools';
const FOREGROUND_NAMES = [
  'concertante_voice_sessions',
  'concertante_voice_session_select',
  'concertante_voice_session_create',
  'concertante_voice_tasks',
  'concertante_voice_pending_receipts',
  'concertante_voice_answer_question',
  'concertante_voice_task_cancel',
  'concertante_voice_task_update',
];
const SPOKEN_SUFFIX = '（语音直供：结果会被朗读，请简短转述）';

/**
 * Deterministic clock seam for timeouts: replace `AbortSignal.timeout(ms)`
 * with manually advanced abort signals (no real wall-clock wait). Only the
 * test file's calls are affected; the original is restored after the test.
 */
function installManualTimeoutClock(t) {
  const originalTimeout = AbortSignal.timeout;
  let now = 0;
  const entries = [];
  AbortSignal.timeout = (ms) => {
    const controller = new AbortController();
    const delayMs = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0;
    entries.push({ at: now + delayMs, aborted: false, controller });
    return controller.signal;
  };
  t.after(() => {
    AbortSignal.timeout = originalTimeout;
  });
  return {
    advance(ms) {
      now += ms;
      for (const entry of entries) {
        if (entry.aborted || entry.at > now) continue;
        entry.aborted = true;
        entry.controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      }
    },
    pendingCount() {
      return entries.filter((entry) => !entry.aborted).length;
    },
  };
}

/** Deterministic `setTimeout` seam for grace / bounded-dispose timers. */
function installControlledSetTimeout(t) {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    mock.timers.reset();
  });
  return {
    tick(ms) {
      mock.timers.tick(ms);
    },
  };
}

/** Advance only microtasks (no real timer / I/O wait). */
async function flushMicrotasks(turns = 50) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

/** Poll a predicate across microtasks only; fails deterministically if unmet. */
async function flushUntil(predicate, turns = 2000) {
  for (let i = 0; i < turns; i += 1) {
    if (await predicate()) return;
    await Promise.resolve();
  }
  throw new Error('flushUntil: condition was not met within the microtask budget');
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

function toolDef(name, execute, extra = {}) {
  const { description, parameters, ...rest } = extra;
  return {
    name,
    description: description ?? `测试工具 ${name}`,
    parameters: parameters ?? { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute,
    ...rest,
  };
}

function registerTool(dsh, name, execute, extra = {}) {
  return dsh.tools.register(toolDef(name, execute, extra));
}

function createHost(dsh, options = {}) {
  const { logger } = options.loggerPair ?? makeLogger();
  const eventListeners = new Map();
  const emit = (event, payload) => {
    for (const handler of [...(eventListeners.get(event) ?? [])]) handler(payload);
  };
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
        if (String(ref) === 'MOSS_LIVE_API_KEY') return { value: options.mossKey ?? API_KEY, source: 'file' };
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
    connection: {
      rpc: {
        handle() {
          return () => {};
        },
      },
    },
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
    emit,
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

function onSettings(tools, overrides = {}) {
  return {
    enabled: true,
    tools: [...tools],
    hideDedicatedAgent: true,
    timeoutMs: 2500,
    maxOutputCodePoints: 800,
    ...overrides,
  };
}

function offSettings(tools = [], overrides = {}) {
  return onSettings(tools, { enabled: false, ...overrides });
}

function callTool(dsh, agent, name, args = {}) {
  return dsh.tools.execute({
    calls: [{
      type: 'tool-call',
      id: `call-${name}-${Math.random().toString(36).slice(2)}`,
      name,
      arguments: JSON.stringify(args),
    }],
    agent,
    signal: new AbortController().signal,
  });
}

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-direct-executor-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Standalone Agent + catalog-backed invoker for unit tests. */
async function setupInvoker(t, options = {}) {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [{ sessionId: 's1', title: '会话', updatedAt: 1 }] });
  registerTool(dsh, 'demo_read', (args) => `read:${JSON.stringify(args)}`);
  registerTool(dsh, 'demo_write', () => 'write-ran');
  if (typeof options.register === 'function') options.register(dsh);
  const { logger, records } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const current = { ...(options.settings ?? onSettings(['demo_read'])) };
  const agent = new DirectToolsAgent({
    ctx: host,
    dataDir: dir,
    getSettings: () => current,
    logger,
    randomUUID: options.randomUUID,
  });
  // Unit harness: freeze the same real names the manager would freeze for an offer.
  agent.setFrozenRealNames(current.tools);
  // Make the Agent ready up-front so timing-sensitive tests only advance
  // microtasks / controlled timers (no real fs or timer windows in the window).
  await agent.ensure();
  const getCatalog = async () => {
    const status = await agent.ensure();
    if (!status.ready) return notReadyDirectToolCatalog(status.error);
    return buildDirectToolCatalog(await agent.listVisible(), normalizeDirectToolSettings(current), Date.now());
  };
  const scrubImpl = options.scrub ?? ((text) => text);
  const invoker = new DirectToolsInvoker({
    ctx: host,
    getCatalog,
    getAgent: () => agent.getAgent(),
    getSettings: () => current,
    scrub: scrubImpl,
    onAgentStuck: (stuckAgent) => agent.poisonIfCurrent(stuckAgent),
    ...(options.stuckGraceMs !== undefined ? { stuckGraceMs: options.stuckGraceMs } : {}),
    logger,
    now: Date.now,
    randomUUID: options.randomUUID,
  });
  t.after(async () => {
    try {
      await invoker.dispose();
    } catch {
      /* ignore */
    }
    try {
      await agent.dispose();
    } catch {
      /* ignore */
    }
  });
  return { dir, dsh, host, logger, records, current, agent, invoker, getCatalog };
}

/* -------------------------------------------------------------------------- */
/* Dedicated Agent lifecycle + guard                                           */
/* -------------------------------------------------------------------------- */

test('direct-tools agent: lazy create in empty workspace, standard preset, frozen-real-name guard allows/denies incl. own-scope + active loaders, normal dispose order (handle then guard), hide rebuild', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  let readCalls = 0;
  let writeCalls = 0;
  let ownScopeCalls = 0;
  registerTool(dsh, 'demo_read', () => {
    readCalls += 1;
    return 'read-ok';
  });
  registerTool(dsh, 'demo_write', () => {
    writeCalls += 1;
    return 'write-ran';
  });
  const { logger, records } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const current = onSettings(['demo_read']);
  const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => current, logger });

  assert.equal(dsh.createdAgents.length, 0, 'Agent is lazy: nothing is created before ensure()');
  const first = await agent.ensure();
  assert.equal(first.ready, true, JSON.stringify(first));
  assert.match(first.sessionId ?? '', /^moss-direct-tools-/);
  assert.equal(dsh.createdAgents.length, 1);
  const firstRecord = dsh.createdAgents[0];
  assert.equal(firstRecord.sessionId, first.sessionId);
  assert.equal(firstRecord.options.sessionId, first.sessionId);
  assert.equal(firstRecord.options.meta.cwd, path.join(dir, 'direct-tools-workspace'));
  assert.equal(firstRecord.options.meta.agentPreset, 'standard');
  assert.equal(firstRecord.options.meta.origin, 'subagent');
  assert.equal(dsh.presetResolveCalls.length, 1);
  assert.equal(dsh.presetMountCalls.length, 1);
  assert.equal(dsh.presetMountCalls[0].id, 'standard');
  assert.equal(dsh.presetMountCalls[0].agent, firstRecord.agent);

  const workspace = path.join(dir, 'direct-tools-workspace');
  assert.equal((await stat(workspace)).isDirectory(), true);
  assert.deepEqual(await readdir(workspace), [], 'dedicated workspace stays empty');

  // Idempotent ensure: same Agent, no new creation.
  const again = await agent.ensure();
  assert.equal(again.ready, true);
  assert.equal(again.sessionId, first.sessionId);
  assert.equal(dsh.createdAgents.length, 1);

  const live = agent.getAgent();
  assert.equal(live, firstRecord.agent);
  assert.equal(live.id, first.sessionId, 'the Agent id IS the SessionId');
  assert.equal(dsh.tools.scopedGuardCount(live), 1);
  assert.equal(agent.isReady(), true);
  assert.equal(agent.sessionId(), first.sessionId);

  // Nothing is allowed until the manager freezes this call's real names.
  let res = await callTool(dsh, live, 'demo_read');
  assert.equal(res.results[0].result.isError, true);
  assert.equal(res.results[0].result.error.message, '工具「demo_read」未开放给 MOSS 语音直供');
  assert.equal(readCalls, 0);
  agent.setFrozenRealNames(['demo_read']);

  // Guard: visible but not in the frozen set -> denied with the fixed Chinese reason.
  res = await callTool(dsh, live, 'demo_write');
  assert.equal(res.results[0].result.isError, true);
  assert.equal(res.results[0].result.error.message, '工具「demo_write」未开放给 MOSS 语音直供');
  assert.equal(writeCalls, 0, 'denied tool body never runs');
  assert.equal(dsh.tools.guardCalls.at(-1).denied.code, 'TOOL_DENIED');

  // Guard: frozen real name + visible -> allowed, body runs.
  res = await callTool(dsh, live, 'demo_read', { q: 1 });
  assert.equal(res.results[0].result.isError, false, JSON.stringify(res));
  assert.equal(res.results[0].result.content[0].text, 'read-ok');
  assert.equal(readCalls, 1);

  // A tool registered in the Agent's OWN setup scope is still denied by the guard.
  firstRecord.agentCtx.tools.register(toolDef('demo_own_scope', () => {
    ownScopeCalls += 1;
    return 'own-scope-ran';
  }));
  assert.equal(dsh.tools.getAll(live).some((definition) => definition.name === 'demo_own_scope'), true);
  res = await callTool(dsh, live, 'demo_own_scope');
  assert.equal(res.results[0].result.isError, true);
  assert.equal(res.results[0].result.error.message, '工具「demo_own_scope」未开放给 MOSS 语音直供');
  assert.equal(ownScopeCalls, 0, 'own-scope registration never bypasses the allowlist');

  // The guard is frozen for the call: changing live settings does not widen or
  // silently re-target its allow set (the invoker's fresh catalog check is the
  // real-time gate; the manager freezes a new set on the next call prepare).
  current.tools = [];
  res = await callTool(dsh, live, 'demo_read');
  assert.equal(res.results[0].result.isError, false);
  assert.equal(readCalls, 2);
  current.tools = ['demo_read'];
  agent.setFrozenRealNames([]);
  res = await callTool(dsh, live, 'demo_read');
  assert.equal(res.results[0].result.isError, true, 'clearing the frozen set closes the guard');
  assert.equal(res.results[0].result.error.message, '工具「demo_read」未开放给 MOSS 语音直供');
  agent.setFrozenRealNames(['demo_read']);

  // lister mapping: real names/descriptions/parameters untouched, sources conservative.
  registerTool(dsh, 'read', () => 'file', { description: 'Read a file.' });
  registerTool(dsh, 'mcp__srv__lookup', () => 'mcp', { presentCall: () => ({ kind: 'edit' }) });
  registerTool(dsh, 'demo_present', () => 'present', { presentCall: () => ({ kind: 'execute' }) });
  const entries = await agent.listVisible();
  const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.demo_read.sourceKind, 'unknown');
  assert.equal(byName.demo_read.sourceName, 'demo', 'unknown tools group by their leading name segment');
  assert.equal(byName.demo_read.parameters.type, 'object');
  assert.equal(byName.read.sourceKind, 'dsh');
  assert.equal(byName.read.sourceName, 'dsh');
  assert.equal(byName.mcp__srv__lookup.sourceKind, 'mcp');
  assert.equal(byName.mcp__srv__lookup.sourceName, 'srv');
  assert.equal(byName.mcp__srv__lookup.presentCallKind, 'edit');
  assert.equal(byName.demo_present.presentCallKind, 'execute');
  assert.equal(byName.demo_present.sourceName, 'demo');

  // hideDedicatedAgent change -> next ensure() rebuilds (origin omitted when not hidden).
  current.hideDedicatedAgent = false;
  const rebuilt = await agent.ensure();
  assert.equal(rebuilt.ready, true);
  assert.notEqual(rebuilt.sessionId, first.sessionId);
  assert.equal(dsh.createdAgents.length, 2);
  assert.equal(dsh.disposedAgents.includes(first.sessionId), true);
  assert.equal(dsh.tools.scopedGuardCount(firstRecord.agent), 0);
  assert.deepEqual(
    dsh.tools.agentEventsFor(firstRecord.agent),
    ['handle-dispose', 'guard-dispose'],
    'normal disposal: handle.dispose() first, then withdraw the guard (L-3)',
  );
  const secondRecord = dsh.createdAgents[1];
  assert.notEqual(secondRecord.options.meta.origin, 'subagent');
  assert.equal(Object.prototype.hasOwnProperty.call(secondRecord.options.meta, 'origin'), false);
  assert.equal(dsh.tools.scopedGuardCount(secondRecord.agent), 1);
  // Frozen real names survive an Agent rebuild for the same call generation.
  res = await callTool(dsh, secondRecord.agent, 'demo_read');
  assert.equal(res.results[0].result.isError, false);
  assert.equal(readCalls, 3);

  // Dispose is idempotent, withdraws the guard and disposes the handle.
  const secondAgent = secondRecord.agent;
  await agent.dispose();
  await agent.dispose();
  assert.equal(agent.isReady(), false);
  assert.equal(agent.getAgent(), undefined);
  assert.equal(dsh.tools.scopedGuardCount(secondAgent), 0);
  assert.equal(secondRecord.disposed, true);
  assert.equal(dsh.disposedAgents.length, 2);
  assert.deepEqual(dsh.tools.agentEventsFor(secondAgent), ['handle-dispose', 'guard-dispose']);
  const afterDispose = await agent.ensure();
  assert.equal(afterDispose.ready, false);
  assert.match(afterDispose.error ?? '', /销毁/);
  assert.equal(dsh.createdAgents.length, 2);
});

test('direct-tools agent: external agent/disposed for the current Agent clears state and the next ensure() rebuilds (frozen names preserved)', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  let readCalls = 0;
  registerTool(dsh, 'demo_read', () => {
    readCalls += 1;
    return 'read-ok';
  });
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const current = onSettings(['demo_read']);
  const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => current, logger });
  t.after(async () => {
    await agent.dispose();
  });
  const first = await agent.ensure();
  assert.equal(first.ready, true);
  agent.setFrozenRealNames(['demo_read']);
  const firstRecord = dsh.createdAgents[0];
  const live = agent.getAgent();
  assert.equal(live, firstRecord.agent);

  // Somebody else disposes the current Agent and DSH emits agent/disposed.
  await firstRecord.handle.dispose();
  host.emit('agent/disposed', { agent: live });
  assert.equal(agent.isReady(), false);
  assert.equal(agent.getAgent(), undefined);
  assert.equal(agent.sessionId(), undefined);
  assert.equal(dsh.tools.scopedGuardCount(live), 0, 'the disposed Agent guard is withdrawn');
  assert.match(agent.status().error ?? '', /不可用/);

  // Next ensure rebuilds a fresh Agent; frozen names still apply to the new guard.
  const rebuilt = await agent.ensure();
  assert.equal(rebuilt.ready, true);
  assert.notEqual(rebuilt.sessionId, first.sessionId);
  assert.equal(dsh.createdAgents.length, 2);
  const secondAgent = agent.getAgent();
  assert.ok(secondAgent);
  assert.notEqual(secondAgent, live);
  let res = await callTool(dsh, secondAgent, 'demo_read');
  assert.equal(res.results[0].result.isError, false, JSON.stringify(res));
  assert.equal(readCalls, 1);
  // A stale reference to the old Agent is not revived by the new guard.
  res = await callTool(dsh, live, 'demo_read');
  assert.equal(res.results[0].result.isError, true);
  assert.equal(readCalls, 1);
  // Disposing an unrelated Agent must not clear the current one.
  host.emit('agent/disposed', { agent: { id: 'other-agent' } });
  assert.equal(agent.isReady(), true);
  assert.equal(agent.getAgent(), secondAgent);
});

/* -------------------------------------------------------------------------- */
/* Invoker: entry check + parameter policy                                    */
/* -------------------------------------------------------------------------- */

test('direct-tools invoker: only sendable real names validated in a fresh catalog route; stale names and MOSS aliases are rejected; bad JSON / oversize / escalation fields rejected', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [{ sessionId: 's1', title: '会话', updatedAt: 1 }] });
  let writeCalls = 0;
  const lookupCalls = [];
  registerTool(dsh, 'demo-lookup', (args) => {
    lookupCalls.push(args);
    return JSON.stringify(args);
  }, { parameters: { type: 'object', properties: { q: { type: 'string' } } } });
  registerTool(dsh, 'demo_write', () => {
    writeCalls += 1;
    return 'SHOULD-NOT-RUN';
  });
  const { logger, records } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const current = onSettings(['demo-lookup']);
  const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => current, logger });
  agent.setFrozenRealNames(current.tools);
  const invoker = new DirectToolsInvoker({
    ctx: host,
    getCatalog: async () => buildDirectToolCatalog(await agent.listVisible(), normalizeDirectToolSettings(current), Date.now()),
    getAgent: () => agent.getAgent(),
    getSettings: () => current,
    scrub: (text) => text,
    logger,
  });
  t.after(async () => {
    await invoker.dispose();
    await agent.dispose();
  });
  await agent.ensure();
  const signal = new AbortController().signal;

  // The invoker receives the REAL DSH name resolved by the manager's frozen alias map.
  let out = await invoker.invoke('demo-lookup', JSON.stringify({ q: 'hello' }), signal);
  assert.equal(out, '{"q":"hello"}');
  assert.deepEqual(lookupCalls.at(-1), { q: 'hello' });

  // A MOSS alias is not a real DSH name; disabled and unknown real names are stale.
  out = await invoker.invoke('demo_lookup', JSON.stringify({ q: 'x' }), signal);
  assert.equal(out, DIRECT_TOOLS_STALE_TEXT);
  out = await invoker.invoke('demo_write', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_STALE_TEXT);
  assert.equal(writeCalls, 0);
  out = await invoker.invoke('nope_not_a_tool', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_STALE_TEXT);
  assert.equal(lookupCalls.length, 1);

  // Invalid JSON.
  const before = lookupCalls.length;
  out = await invoker.invoke('demo-lookup', '{bad', signal);
  assert.match(out, /^参数错误：/);
  // Non-object JSON.
  out = await invoker.invoke('demo-lookup', '[]', signal);
  assert.match(out, /^参数错误：/);
  out = await invoker.invoke('demo-lookup', 'null', signal);
  assert.match(out, /^参数错误：/);
  // Oversized serialized arguments (> 16 KB).
  out = await invoker.invoke('demo-lookup', JSON.stringify({ text: 'a'.repeat(16 * 1024 + 10) }), signal);
  assert.match(out, /^参数错误：/);
  assert.match(out, /16 KB/);
  // Every escalation field is refused by name.
  for (const field of DIRECT_TOOLS_FORBIDDEN_ARG_FIELDS) {
    const value = field === 'timeoutMs' ? 123 : field === 'run_in_background' ? true : 'x';
    out = await invoker.invoke('demo-lookup', JSON.stringify({ q: 'ok', [field]: value }), signal);
    assert.match(out, /^参数错误：/, `${field} must be rejected`);
    assert.ok(out.includes(field), `the rejected field ${field} is named`);
  }
  assert.equal(lookupCalls.length, before, 'no invalid-argument call reached the tool body');

  // Empty arguments behave like {} (MOSS may send an empty string).
  out = await invoker.invoke('demo-lookup', '', signal);
  assert.equal(out, '{}');
});

/* -------------------------------------------------------------------------- */
/* Invoker: projection, timeout, approval, scrub                               */
/* -------------------------------------------------------------------------- */

test('direct-tools invoker: timeout text, approval fail-closed, isError 120-cp truncation, text-only projection, empty-text/empty-block distinction, scrub-before-truncation (secret across boundary on success+error), scrub failure, metadata-only diagnostics incl. scrubbed/64-cp mossName', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [{ sessionId: 's1', title: '会话', updatedAt: 1 }] });
  const SECRET = 'sk-LIVE-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJ';
  let slowStarted = 0;
  registerTool(dsh, 'demo_slow', (_args, exec) => new Promise((_resolve, reject) => {
    slowStarted += 1;
    const onAbort = () => reject(new Error('aborted'));
    if (exec.signal.aborted) onAbort();
    else exec.signal.addEventListener('abort', onAbort, { once: true });
  }));
  registerTool(dsh, 'demo_throw', () => {
    throw new Error('错'.repeat(200));
  });
  registerTool(dsh, 'demo_approval', () => {
    const error = new Error('approval.request() outside an open turn');
    error.name = 'ApprovalError';
    error.code = 'APPROVAL_UNAVAILABLE';
    throw error;
  });
  registerTool(dsh, 'demo_text', () => ({
    __content: [
      { type: 'text', text: '第一行' },
      { type: 'image', data: 'aW1hZ2U=' },
      { type: 'text', text: '第二行' },
    ],
  }));
  registerTool(dsh, 'demo_nontext', () => ({ __content: [{ type: 'image', data: 'aW1hZ2U=' }] }));
  registerTool(dsh, 'demo_trunc', () => ({ __content: [{ type: 'text', text: '😀'.repeat(30) }] }));
  registerTool(dsh, 'demo_secret', () => '秘密 SECRET-TOKEN 结束');
  registerTool(dsh, 'demo_empty', () => ({ __content: [{ type: 'text', text: '' }] }));
  registerTool(dsh, 'demo_secret_boundary', () => `${'a'.repeat(10)}${SECRET}tail`);
  registerTool(dsh, 'demo_throw_boundary', () => {
    throw new Error(`${SECRET}${'x'.repeat(200)}`);
  });
  const tools = [
    'demo_slow', 'demo_throw', 'demo_approval', 'demo_text', 'demo_nontext', 'demo_trunc', 'demo_secret',
    'demo_empty', 'demo_secret_boundary', 'demo_throw_boundary',
  ];
  const { logger, records } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  // Raw (un-normalised) limits so the unit test runs fast / with small output.
  const current = { enabled: true, tools, hideDedicatedAgent: true, timeoutMs: 60, maxOutputCodePoints: 20 };
  const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => current, logger });
  agent.setFrozenRealNames(current.tools);
  const normalScrub = (text) => text
    .replaceAll(SECRET, '[REDACTED]')
    .replaceAll('SECRET-TOKEN', '***')
    .replaceAll('sk-DIAG-', '[k]');
  let scrubImpl = normalScrub;
  const invoker = new DirectToolsInvoker({
    ctx: host,
    getCatalog: async () => buildDirectToolCatalog(await agent.listVisible(), normalizeDirectToolSettings(current), Date.now()),
    getAgent: () => agent.getAgent(),
    getSettings: () => current,
    scrub: (text) => scrubImpl(text),
    logger,
  });
  t.after(async () => {
    await invoker.dispose();
    await agent.dispose();
  });
  await agent.ensure();
  const timeouts = installManualTimeoutClock(t);
  const signal = new AbortController().signal;

  // Timeout: fixed sentence, driven by the deterministic timeout clock (no real wait).
  const slowCall = invoker.invoke('demo_slow', '{}', signal);
  await flushUntil(() => slowStarted === 1);
  timeouts.advance(60);
  let out = await slowCall;
  assert.equal(out, DIRECT_TOOLS_TIMEOUT_TEXT);
  await flushMicrotasks(50);

  // Approval-required tools fail closed (never ask MOSS / the voice user to approve).
  out = await invoker.invoke('demo_approval', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_APPROVAL_TEXT);

  // isError -> "工具执行失败：" + error.message truncated to 120 code points.
  out = await invoker.invoke('demo_throw', '{}', signal);
  assert.equal(out, `工具执行失败：${'错'.repeat(120)}`);
  assert.equal(Array.from(out).length, Array.from('工具执行失败：').length + 120);

  // Text blocks are joined with newlines; non-text blocks are dropped.
  out = await invoker.invoke('demo_text', '{}', signal);
  assert.equal(out, '第一行\n第二行');

  // No text blocks -> fixed sentence, never an image/file/JSON dump.
  out = await invoker.invoke('demo_nontext', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_NON_TEXT_TEXT);

  // L-1: a successful result whose text blocks are empty is NOT a scrub failure.
  out = await invoker.invoke('demo_empty', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_EMPTY_TEXT);

  // Truncation is by Unicode code points (no broken surrogate pair) + suffix.
  out = await invoker.invoke('demo_trunc', '{}', signal);
  assert.equal(out, `${'😀'.repeat(20)}${DIRECT_TOOLS_TRUNCATION_SUFFIX}`);

  // The plugin scrubber runs last.
  out = await invoker.invoke('demo_secret', '{}', signal);
  assert.equal(out, '秘密 *** 结束');

  // M-1: the COMPLETE text is scrubbed before truncation. A secret starting
  // near the output boundary must not leak its prefix.
  out = await invoker.invoke('demo_secret_boundary', '{}', signal);
  assert.equal(out, `${'a'.repeat(10)}[REDACTED]${DIRECT_TOOLS_TRUNCATION_SUFFIX}`);
  assert.equal(out.includes('sk-LIVE'), false, 'no secret prefix leaks across the truncation boundary');
  // M-1 error path: scrub the COMPLETE error message first, then truncate to 120 code points.
  out = await invoker.invoke('demo_throw_boundary', '{}', signal);
  assert.equal(out, `工具执行失败：[REDACTED]${'x'.repeat(110)}`);
  assert.equal(out.includes('sk-LIVE'), false, 'no secret prefix leaks from an error message');

  // L-4: a MOSS alias hint is scrubbed and capped at 64 code points in diagnostics.
  out = await invoker.invoke('demo_text', '{}', signal, `sk-DIAG-${'z'.repeat(80)}`);
  assert.equal(out, '第一行\n第二行');

  // Scrub failure / empty scrub result -> fixed failure sentence.
  scrubImpl = () => {
    throw new Error('scrub boom');
  };
  out = await invoker.invoke('demo_text', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_SCRUB_FAILED_TEXT);
  scrubImpl = () => '';
  out = await invoker.invoke('demo_secret', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_SCRUB_FAILED_TEXT);
  scrubImpl = normalScrub;

  // Diagnostics: metadata only — never arguments or output/error text.
  const debugRecords = records.debug
    .filter((args) => args[0] === 'dsh-moss-concertante: direct tool call')
    .map((args) => args[1]);
  assert.ok(debugRecords.length >= 11);
  for (const meta of debugRecords) {
    assert.deepEqual(
      Object.keys(meta).sort(),
      ['durationMs', 'mossName', 'name', 'outputCodePoints', 'status'],
    );
    assert.equal(typeof meta.mossName, 'string');
    assert.equal(typeof meta.name, 'string');
    assert.equal(typeof meta.durationMs, 'number');
    assert.equal(typeof meta.status, 'string');
    assert.equal(typeof meta.outputCodePoints, 'number');
  }
  const logText = JSON.stringify(records);
  assert.equal(logText.includes('SECRET-TOKEN'), false, 'secret/output text never logged');
  assert.equal(logText.includes('sk-LIVE'), false, 'secret prefix never logged');
  assert.equal(logText.includes('sk-DIAG-'), false, 'unscrubbed mossName hint never logged');
  assert.equal(logText.includes('秘密'), false, 'output text never logged');
  assert.equal(logText.includes('第一行'), false, 'output text never logged');
  assert.equal(logText.includes('错错错'), false, 'error text never logged');
  assert.ok(debugRecords.some((meta) => meta.status === 'timeout'));
  assert.ok(debugRecords.some((meta) => meta.status === 'approval-required'));
  assert.ok(debugRecords.some((meta) => meta.status === 'scrub-failed'));
  const hinted = debugRecords.filter((meta) => meta.mossName.startsWith('[k]'));
  assert.ok(hinted.length >= 1, 'the mossName hint was scrubbed before logging');
  assert.equal(hinted.every((meta) => Array.from(meta.mossName).length <= 64), true);
});

/* -------------------------------------------------------------------------- */
/* Invoker: semaphore + cancellation semantics                                 */
/* -------------------------------------------------------------------------- */

test('direct-tools invoker: per-Agent FIFO serialization (second call starts only after the first settles); cancelReads aborts only read calls; cancelAll aborts the rest and later calls still work', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [{ sessionId: 's1', title: '会话', updatedAt: 1 }] });
  const gateResolvers = [];
  const startedSlow = { read: 0, write: 0 };
  let writeAborted = false;
  let readAborted = false;
  registerTool(dsh, 'demo_read_slow', (_args, exec) => new Promise((_resolve, reject) => {
    startedSlow.read += 1;
    const onAbort = () => {
      readAborted = true;
      reject(new Error('aborted'));
    };
    if (exec.signal.aborted) onAbort();
    else exec.signal.addEventListener('abort', onAbort, { once: true });
  }), { description: 'Slow lookup' });
  registerTool(dsh, 'demo_write_slow', (_args, exec) => new Promise((_resolve, reject) => {
    startedSlow.write += 1;
    const onAbort = () => {
      writeAborted = true;
      reject(new Error('aborted'));
    };
    if (exec.signal.aborted) onAbort();
    else exec.signal.addEventListener('abort', onAbort, { once: true });
  }), { description: 'Slow mutation' });
  registerTool(dsh, 'demo_quick', () => 'quick-ok');
  registerTool(dsh, 'demo_gate', () => new Promise((resolve) => {
    gateResolvers.push(resolve);
  }));
  const tools = ['demo_read_slow', 'demo_write_slow', 'demo_quick', 'demo_gate'];
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const current = { enabled: true, tools, hideDedicatedAgent: true, timeoutMs: 5000, maxOutputCodePoints: 800 };
  const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => current, logger });
  agent.setFrozenRealNames(current.tools);
  const invoker = new DirectToolsInvoker({
    ctx: host,
    getCatalog: async () => buildDirectToolCatalog(await agent.listVisible(), normalizeDirectToolSettings(current), Date.now()),
    getAgent: () => agent.getAgent(),
    getSettings: () => current,
    scrub: (text) => text,
    logger,
  });
  t.after(async () => {
    await invoker.dispose();
    await agent.dispose();
  });
  await agent.ensure();
  const signal = new AbortController().signal;

  let readSettled = false;
  let writeSettled = false;
  const readCall = invoker.invoke('demo_read_slow', '{}', signal).then((value) => {
    readSettled = true;
    return value;
  });
  const writeCall = invoker.invoke('demo_write_slow', '{}', signal).then((value) => {
    writeSettled = true;
    return value;
  });
  await flushUntil(() => startedSlow.read === 1);
  await flushMicrotasks(50);
  assert.equal(startedSlow.write, 0, 'the second call waits: a real DSH Agent runs one maintenance at a time');
  assert.equal(writeSettled, false);

  // Barge-in: only the in-flight read call is aborted; the queued write call
  // then starts on the now-idle Agent and keeps running.
  invoker.cancelReads();
  assert.equal(await readCall, DIRECT_TOOLS_CANCELLED_TEXT);
  assert.equal(readAborted, true);
  assert.equal(readSettled, true);
  await flushUntil(() => startedSlow.write === 1);
  await flushMicrotasks(50);
  assert.equal(writeSettled, false, 'cancelReads must not pretend a write call was cancelled');
  assert.equal(writeAborted, false);

  // Hang-up/stop: cancelAll aborts the remaining write call too.
  invoker.cancelAll('hangup');
  assert.equal(await writeCall, DIRECT_TOOLS_CANCELLED_TEXT);
  assert.equal(writeAborted, true);
  assert.equal(writeSettled, true);

  // Cancellation is per-call: later calls still work.
  assert.equal(await invoker.invoke('demo_quick', '{}', signal), 'quick-ok');

  // Own FIFO queue: three calls -> exactly one starts; each next starts only
  // after the previous one settled (real runMaintenance never overlaps).
  const first = invoker.invoke('demo_gate', '{}', signal);
  const second = invoker.invoke('demo_gate', '{}', signal);
  const third = invoker.invoke('demo_gate', '{}', signal);
  await flushUntil(() => gateResolvers.length === 1);
  await flushMicrotasks(50);
  assert.equal(gateResolvers.length, 1, 'only the first call is executing');
  gateResolvers[0]('one');
  await flushUntil(() => gateResolvers.length === 2);
  await flushMicrotasks(50);
  assert.equal(gateResolvers.length, 2, 'the third call still waits behind the second');
  gateResolvers[1]('two');
  await flushUntil(() => gateResolvers.length === 3);
  gateResolvers[2]('three');
  const results = await Promise.all([first, second, third]);
  assert.deepEqual(results, ['one', 'two', 'three']);
  assert.equal(invoker.activeCount(), 0);
  await invoker.dispose();
  assert.equal(await invoker.invoke('demo_quick', '{}', signal), '工具执行失败：直供执行器已卸载。');
});

test('direct-tools invoker: queue wait shares the same total timeout; a queued call times out without starting its tool; settling inside grace avoids poison', async (t) => {
  const gateResolvers = [];
  let gateStarts = 0;
  const env = await setupInvoker(t, {
    settings: { enabled: true, tools: ['demo_gate', 'demo_read'], hideDedicatedAgent: true, timeoutMs: 40, maxOutputCodePoints: 800 },
    stuckGraceMs: 500,
    register(dsh) {
      registerTool(dsh, 'demo_gate', () => new Promise((resolve) => {
        gateStarts += 1;
        gateResolvers.push(resolve);
      }));
    },
  });
  const { invoker, dsh } = env;
  const timeouts = installManualTimeoutClock(t);
  const timers = installControlledSetTimeout(t);
  const signal = new AbortController().signal;
  let secondSettled = false;
  const first = invoker.invoke('demo_gate', '{}', signal);
  const second = invoker.invoke('demo_read', '{}', signal).then((value) => {
    secondSettled = true;
    return value;
  });
  await flushUntil(() => gateStarts === 1 && gateResolvers.length === 1);
  await flushMicrotasks(50);
  assert.equal(secondSettled, false, 'the queued call is still waiting for the slot');
  // Both calls created their timeout at t=0; advancing to the deadline aborts both.
  timeouts.advance(40);
  assert.equal(await first, DIRECT_TOOLS_TIMEOUT_TEXT);
  assert.equal(await second, DIRECT_TOOLS_TIMEOUT_TEXT);
  assert.equal(gateStarts, 1, 'the queued second call never started its tool');
  gateResolvers[0]('late-gate');
  await flushMicrotasks(300);
  // The grace timer must have been cleared when the first job settled inside
  // the grace window: ticking past it must not poison the Agent.
  timers.tick(500);
  await flushMicrotasks(50);
  assert.equal(env.agent.isReady(), true, 'settling inside the grace period keeps the Agent');
  const out = await invoker.invoke('demo_read', '{}', signal);
  assert.equal(out, 'read:{}');
  assert.equal(dsh.createdAgents.length, 1, 'settling inside the grace period does not poison the Agent');
});

test('direct-tools invoker: tool ignoring abort -> timeout -> grace -> Agent poisoned and replaced -> next call succeeds; late result discarded; poison order is guard then handle', async (t) => {
  const pending = [];
  const env = await setupInvoker(t, {
    settings: { enabled: true, tools: ['demo_hang', 'demo_read'], hideDedicatedAgent: true, timeoutMs: 20, maxOutputCodePoints: 800 },
    stuckGraceMs: 30,
    register(dsh) {
      registerTool(dsh, 'demo_hang', () => new Promise((resolve) => {
        pending.push(resolve);
      }));
    },
  });
  const { invoker, dsh, agent, records } = env;
  const timeouts = installManualTimeoutClock(t);
  const timers = installControlledSetTimeout(t);
  const signal = new AbortController().signal;
  await agent.ensure();
  const firstAgent = agent.getAgent();
  assert.ok(firstAgent);
  const call = invoker.invoke('demo_hang', '{}', signal);
  await flushUntil(() => pending.length === 1);
  timeouts.advance(20);
  const out = await call;
  assert.equal(out, DIRECT_TOOLS_TIMEOUT_TEXT);
  assert.equal(dsh.createdAgents.length, 1);
  const firstRecord = dsh.createdAgents[0];
  assert.equal(firstRecord.disposed, false, 'still inside the grace period');
  timers.tick(30);
  await flushMicrotasks(100);
  assert.equal(firstRecord.disposed, true, 'grace expiry poisons and evicts the stuck Agent');
  assert.equal(agent.isReady(), false, 'the poisoned Agent was detached from local state');
  assert.equal(agent.getAgent(), undefined);
  const events = dsh.tools.agentEventsFor(firstAgent);
  assert.ok(events.includes('guard-dispose'), 'poison path withdraws the guard');
  assert.ok(events.includes('handle-dispose'), 'bounded handle.dispose was attempted');
  assert.ok(events.indexOf('guard-dispose') < events.indexOf('handle-dispose'), 'poison order: guard first, then handle');

  // The next call lazily rebuilds a fresh Agent (and re-runs the on-demand/listing path).
  const out2 = await invoker.invoke('demo_read', '{}', signal);
  assert.equal(out2, 'read:{}');
  assert.equal(dsh.createdAgents.length, 2);
  assert.notEqual(agent.getAgent(), firstAgent);
  assert.equal(agent.isReady(), true);

  // A late result from the abandoned old batch is discarded: no extra output/record.
  const directLogs = () => records.debug
    .filter((args) => args[0] === 'dsh-moss-concertante: direct tool call')
    .map((args) => args[1]);
  const logsBefore = directLogs().length;
  pending[0]('late-result-from-old-batch');
  await flushMicrotasks(100);
  assert.equal(directLogs().length, logsBefore, 'late result of an abandoned batch is dropped');
  assert.equal(dsh.createdAgents.length, 2);
});

test('direct-tools invoker: runMaintenance already-active-work and disposed-agent errors map to fixed Chinese text without leaking the internal Agent id', async (t) => {
  const env = await setupInvoker(t, { settings: onSettings(['demo_read']) });
  const { invoker, agent } = env;
  const signal = new AbortController().signal;
  await agent.ensure();
  const live = agent.getAgent();
  const original = live.runMaintenance;
  live.runMaintenance = () => {
    throw new Error('agent "moss-direct-tools-SECRET-ID" already has active work');
  };
  let out = await invoker.invoke('demo_read', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_AGENT_BUSY_TEXT);
  assert.equal(out.includes('SECRET-ID'), false, 'internal Agent id never reaches MOSS');
  live.runMaintenance = () => {
    throw new Error('agent "moss-direct-tools-SECRET-ID" lifecycle disposed');
  };
  out = await invoker.invoke('demo_read', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_AGENT_UNAVAILABLE_TEXT);
  assert.equal(out.includes('SECRET-ID'), false, 'internal Agent id never reaches MOSS');
  live.runMaintenance = original;
  assert.equal(await invoker.invoke('demo_read', '{}', signal), 'read:{}');
});

test('direct-tools invoker: a hanging getCatalog (ensure / on-demand loader) is bounded by the same total timeout and abandonment invokes the stuck callback + releases the queue', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  registerTool(dsh, 'demo_read', () => 'read-ok');
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const current = { enabled: true, tools: ['demo_read'], hideDedicatedAgent: true, timeoutMs: 30, maxOutputCodePoints: 800 };
  const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => current, logger });
  let stuck = 0;
  let hangCatalog = true;
  let catalogCalls = 0;
  const invoker = new DirectToolsInvoker({
    ctx: host,
    getCatalog: async () => {
      catalogCalls += 1;
      if (hangCatalog) return new Promise((_resolve) => {});
      const status = await agent.ensure();
      if (!status.ready) return notReadyDirectToolCatalog(status.error);
      return buildDirectToolCatalog(await agent.listVisible(), normalizeDirectToolSettings(current), Date.now());
    },
    getAgent: () => agent.getAgent(),
    getSettings: () => current,
    scrub: (text) => text,
    onAgentStuck: () => {
      stuck += 1;
    },
    stuckGraceMs: 25,
    logger,
  });
  t.after(async () => {
    await invoker.dispose();
    await agent.dispose();
  });
  await agent.ensure();
  agent.setFrozenRealNames(['demo_read']);
  const timeouts = installManualTimeoutClock(t);
  const timers = installControlledSetTimeout(t);
  const call = invoker.invoke('demo_read', '{}', new AbortController().signal);
  await flushUntil(() => catalogCalls === 1);
  assert.equal(stuck, 0, 'the grace period has not elapsed yet');
  timeouts.advance(30);
  const out = await call;
  assert.equal(out, DIRECT_TOOLS_TIMEOUT_TEXT);
  timers.tick(25);
  await flushMicrotasks(50);
  assert.equal(stuck, 1, 'abandonment fires the stuck callback after the determined grace');
  hangCatalog = false;
  const next = await invoker.invoke('demo_read', '{}', new AbortController().signal);
  assert.equal(next, 'read-ok', 'the queue slot was released after abandonment');
});

/* -------------------------------------------------------------------------- */
/* On-demand MCP loader                                                        */
/* -------------------------------------------------------------------------- */

test('direct-tools agent: plugin calls the on-demand MCP loader internally, loader is never listed, loaded tools stay guard-gated', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const loaderCalls = [];
  let badCalls = 0;
  let otherToolCalls = 0;
  const catalogText = [
    '### On-demand tools from MCP server srv',
    '',
    'These tools are not in your tool list. Before calling one, load it with mcp__srv__load_tools.',
    '',
    '- lookup: Lookup things',
    '- other_tool',
  ].join('\n');
  registerTool(dsh, 'mcp__srv__load_tools', (args) => {
    loaderCalls.push(args);
    for (const rawName of args.tools ?? []) {
      const publicName = `mcp__srv__${rawName}`;
      if (!dsh.tools.definitions.has(publicName)) {
        registerTool(dsh, publicName, () => {
          if (rawName === 'other_tool') otherToolCalls += 1;
          return `loaded:${rawName}`;
        });
      }
    }
    return `Loaded: ${(args.tools ?? []).join(', ')}`;
  }, {
    description: 'Add tools from MCP server srv to your tool list.',
    parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } }, required: ['tools'] },
    guidance: { section: 'mcp:srv:tools', order: 1, text: () => catalogText },
  });
  registerTool(dsh, 'mcp__bad__load_tools', () => {
    badCalls += 1;
    throw new Error('loader exploded');
  }, {
    description: 'Add tools from MCP server bad to your tool list.',
    parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } }, required: ['tools'] },
    guidance: { section: 'mcp:bad:tools', order: 2, text: () => '- broken: Broken tool' },
  });
  const { logger, records } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const current = onSettings(['mcp__srv__lookup']);
  const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => current, logger });
  t.after(async () => {
    await agent.dispose();
  });
  const ready = await agent.ensure();
  assert.equal(ready.ready, true);
  const live = agent.getAgent();
  assert.ok(live);

  // Before loading: only loader tools are visible, and none of them is listable.
  const before = await agent.listVisible();
  assert.equal(before.some((entry) => /load_tools$/.test(entry.name)), false, 'MCP loaders are never listed');
  assert.equal(before.some((entry) => entry.name === 'mcp__srv__lookup'), false);

  // L-2: a loader name is allowed ONLY while the plugin itself is calling it.
  let res = await callTool(dsh, live, 'mcp__srv__load_tools', { tools: ['lookup'] });
  assert.equal(res.results[0].result.isError, true);
  assert.equal(res.results[0].result.error.message, '工具「mcp__srv__load_tools」未开放给 MOSS 语音直供');
  assert.equal(loaderCalls.length, 0);
  agent.setFrozenRealNames(['mcp__srv__lookup']);

  // The plugin loads every on-demand server itself; a failing loader only logs debug.
  await agent.loadOnDemandServers();
  assert.equal(loaderCalls.length, 1);
  assert.deepEqual(loaderCalls[0], { tools: ['lookup', 'other_tool'] });
  assert.equal(badCalls, 1);
  assert.equal(dsh.tools.definitions.has('mcp__srv__lookup'), true);
  assert.equal(dsh.tools.definitions.has('mcp__srv__other_tool'), true);
  assert.equal(
    records.debug.some((args) => args[0] === 'dsh-moss-concertante: on-demand MCP loader failed'),
    true,
    'loader failure is debug-logged',
  );
  // Second scan does not re-call a successfully loaded server.
  await agent.loadOnDemandServers();
  assert.equal(loaderCalls.length, 1);

  const after = await agent.listVisible();
  const byName = Object.fromEntries(after.map((entry) => [entry.name, entry]));
  assert.ok(byName.mcp__srv__lookup);
  assert.equal(byName.mcp__srv__lookup.sourceKind, 'mcp');
  assert.equal(byName.mcp__srv__lookup.sourceName, 'srv');
  assert.ok(byName.mcp__srv__other_tool);
  assert.equal(after.some((entry) => /load_tools$/.test(entry.name)), false, 'MCP loaders are never listed after loading');

  // Once the plugin's loader call finished, the loader name is denied again.
  res = await callTool(dsh, live, 'mcp__srv__load_tools', { tools: ['lookup'] });
  assert.equal(res.results[0].result.isError, true);
  assert.equal(res.results[0].result.error.message, '工具「mcp__srv__load_tools」未开放给 MOSS 语音直供');
  assert.equal(loaderCalls.length, 1, 'external callers cannot reach the loader');

  // Loaded tools are not automatically allowed: only the frozen real name passes.
  res = await callTool(dsh, live, 'mcp__srv__lookup');
  assert.equal(res.results[0].result.isError, false, JSON.stringify(res));
  assert.equal(res.results[0].result.content[0].text, 'loaded:lookup');
  res = await callTool(dsh, live, 'mcp__srv__other_tool');
  assert.equal(res.results[0].result.isError, true);
  assert.equal(res.results[0].result.error.message, '工具「mcp__srv__other_tool」未开放给 MOSS 语音直供');
  assert.equal(otherToolCalls, 0);
});

/* -------------------------------------------------------------------------- */
/* Manager offer wiring                                                        */
/* -------------------------------------------------------------------------- */

test('manager direct tools: master switch off adds no tools and creates no Agent; on adds mossName + spoken suffix + original schema, skips oversized schema; off again removes them; dispose cleans up', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const originalParameters = {
    type: 'object',
    properties: { q: { type: 'string', description: '查询词' } },
    required: ['q'],
    additionalProperties: false,
  };
  registerTool(dsh, 'demo-lookup', () => 'ok', { description: '查询演示数据。', parameters: originalParameters });
  registerTool(dsh, 'demo_huge', () => 'huge', {
    description: '超大 schema。',
    parameters: { type: 'object', properties: { payload: { type: 'string', description: 'x'.repeat(7000) } } },
  });
  const { logger, records } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const manager = new GlobalVoiceManager({ ctx: host, store: new JsonStore({ dataDir: dir }), logger });
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
  });
  await manager.ensureReady();

  // Default off: configure tool list is exactly the eight foreground control tools.
  let configure = manager.buildConfigureOptions(DEFAULT_PROFILE);
  assert.deepEqual(configure.tools.map((tool) => tool.name), FOREGROUND_NAMES);
  await manager.prepareDirectTools();
  assert.equal(dsh.createdAgents.length, 0, 'switch off: prepare does not create the dedicated Agent');
  configure = manager.buildConfigureOptions(DEFAULT_PROFILE);
  assert.deepEqual(configure.tools.map((tool) => tool.name), FOREGROUND_NAMES);

  // Switch on: fresh catalog -> MOSS alias + suffix + original parameters.
  await manager.updateSettings({
    directTools: {
      enabled: true,
      tools: ['demo-lookup', 'demo_huge'],
      hideDedicatedAgent: true,
      timeoutMs: 1000,
      maxOutputCodePoints: 800,
    },
  });
  await manager.prepareDirectTools();
  assert.equal(dsh.createdAgents.length, 1);
  configure = manager.buildConfigureOptions(DEFAULT_PROFILE);
  const names = configure.tools.map((tool) => tool.name);
  assert.equal(names.length, 9);
  for (const control of FOREGROUND_NAMES) assert.ok(names.includes(control));
  assert.equal(names.includes('demo_lookup'), true, 'MOSS sees the alias, not the hyphenated real name');
  assert.equal(names.includes('demo-lookup'), false);
  assert.equal(names.includes('demo_huge'), false, 'a schema over 6000 chars is skipped');
  const direct = configure.tools.find((tool) => tool.name === 'demo_lookup');
  assert.ok(direct);
  assert.equal(direct.description, `查询演示数据。${SPOKEN_SUFFIX}`);
  assert.deepEqual(direct.parameters, originalParameters);
  assert.equal(
    records.debug.some((args) => args[0] === 'dsh-moss-concertante: skipping direct tool with oversized parameters schema'
      && args[1]?.name === 'demo_huge'),
    true,
    'oversized schema is debug-logged by real name only',
  );
  assert.equal(JSON.stringify(records).includes('x'.repeat(100)), false, 'schema contents are not logged');

  // Switch off again: prepare clears the offer and configure drops all direct tools.
  await manager.updateSettings({ directTools: { enabled: false } });
  await manager.prepareDirectTools();
  configure = manager.buildConfigureOptions(DEFAULT_PROFILE);
  assert.deepEqual(configure.tools.map((tool) => tool.name), FOREGROUND_NAMES);

  // Plugin unload/dispose: guard withdrawn, Agent handle disposed.
  const record = dsh.createdAgents[0];
  await manager.dispose();
  assert.equal(record.disposed, true);
  assert.equal(dsh.tools.scopedGuardCount(record.agent), 0);
});

test('manager direct tools (M-4): switch off catalog uses unscoped ctx.tools.getAll without creating an Agent or calling an MCP loader; missing getAll is not-ready; switch on ensures + loads', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  let loaderCalls = 0;
  registerTool(dsh, 'demo_global', () => 'global-ok');
  registerTool(dsh, 'mcp__srv__load_tools', () => {
    loaderCalls += 1;
    return 'Loaded';
  }, {
    description: 'Add tools from MCP server srv to your tool list.',
    parameters: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } }, required: ['tools'] },
    guidance: { section: 'mcp:srv:tools', order: 1, text: () => '- demo_mcp_tool: Demo' },
  });
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const manager = new GlobalVoiceManager({ ctx: host, store: new JsonStore({ dataDir: dir }), logger });
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
  });
  await manager.ensureReady();

  // Default off: unscoped listing works, but no Agent is created and no loader runs.
  let catalog = await manager.directToolsCatalog();
  assert.equal(catalog.listerReady, true);
  assert.equal(catalog.entries.some((entry) => entry.name === 'demo_global'), true, 'unscoped tools are listed');
  assert.equal(catalog.entries.some((entry) => /load_tools$/.test(entry.name)), false, 'loaders are never listed');
  assert.equal(dsh.createdAgents.length, 0);
  assert.equal(loaderCalls, 0);

  // Unscoped getAll unavailable -> notReady catalog, still no Agent / loader.
  const originalGetAll = host.tools.getAll;
  host.tools.getAll = undefined;
  const missing = await manager.directToolsCatalog();
  assert.equal(missing.listerReady, false);
  assert.equal(typeof missing.listerError, 'string');
  assert.equal(dsh.createdAgents.length, 0);
  assert.equal(loaderCalls, 0);
  host.tools.getAll = originalGetAll;

  // Switch on: the dedicated Agent is ensured and on-demand MCP loading runs.
  await manager.updateSettings({ directTools: { enabled: true, tools: ['demo_global'], hideDedicatedAgent: true } });
  catalog = await manager.directToolsCatalog();
  assert.equal(catalog.listerReady, true);
  assert.equal(dsh.createdAgents.length, 1);
  assert.equal(loaderCalls, 1);
  assert.equal(catalog.entries.some((entry) => entry.name === 'demo_global'), true);
  assert.equal(catalog.entries.some((entry) => /load_tools$/.test(entry.name)), false);
});

test('manager direct tools (M-3): the frozen alias -> real mapping is stable across catalog snapshots; stale real names are rejected instead of re-resolving to a newly natural alias', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  let hyphenCalls = 0;
  let naturalCalls = 0;
  registerTool(dsh, 'bar-baz', () => {
    hyphenCalls += 1;
    return 'from-hyphen';
  });
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const manager = new GlobalVoiceManager({ ctx: host, store: new JsonStore({ dataDir: dir }), logger });
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
  });
  await manager.ensureReady();
  await manager.updateSettings({
    directTools: { enabled: true, tools: ['bar-baz'], hideDedicatedAgent: true, timeoutMs: 1000, maxOutputCodePoints: 800 },
  });
  await manager.prepareDirectTools();
  assert.equal(manager.directToolsOffer.mapping.get('bar_baz'), 'bar-baz');
  let configure = manager.buildConfigureOptions(DEFAULT_PROFILE);
  assert.ok(configure.tools.some((tool) => tool.name === 'bar_baz'));

  // Mid-call a natural `bar_baz` tool appears and is enabled. The fresh
  // catalog now assigns `bar_baz` to the NATURAL tool, but MOSS still holds the
  // frozen snapshot whose `bar_baz` means the hyphenated tool.
  registerTool(dsh, 'bar_baz', () => {
    naturalCalls += 1;
    return 'from-natural';
  });
  await manager.updateSettings({ directTools: { tools: ['bar-baz', 'bar_baz'] } });
  const fresh = await manager.directToolsCatalog();
  const freshByName = Object.fromEntries(fresh.entries.map((entry) => [entry.name, entry]));
  assert.equal(freshByName.bar_baz.mossName, 'bar_baz', 'fresh catalog gives the natural alias to the natural tool');
  assert.notEqual(freshByName['bar-baz'].mossName, 'bar_baz', 'the hyphenated tool gets another alias in the fresh catalog');
  assert.equal(manager.directToolsOffer.mapping.get('bar_baz'), 'bar-baz', 'the call snapshot stays frozen');

  const outputs = [];
  const fakeConn = {
    submitToolResult: async (callId, output) => {
      outputs.push({ callId, output });
      return { ok: true };
    },
  };
  manager.onFunctionCall(fakeConn, {
    callId: 'call_frozen_alias',
    name: 'bar_baz',
    arguments: '{}',
    responseId: 'run_frozen_alias',
  });
  await flushUntil(() => outputs.length === 1);
  assert.equal(outputs[0].output, 'from-hyphen', 'frozen alias still routes to the real name offered to MOSS');
  assert.equal(hyphenCalls, 1);
  assert.equal(naturalCalls, 0, 'the newly natural alias must not steal the MOSS call');
  await flushUntil(() => !manager.pendingToolCalls.has('call_frozen_alias'));

  // Disable the frozen real tool mid-call: the invoker's fresh catalog rejects
  // it as stale; there is no fallback to the natural tool now named bar_baz.
  await manager.updateSettings({ directTools: { tools: ['bar_baz'] } });
  manager.onFunctionCall(fakeConn, {
    callId: 'call_frozen_stale',
    name: 'bar_baz',
    arguments: '{}',
    responseId: 'run_frozen_stale',
  });
  await flushUntil(() => outputs.length === 2);
  assert.equal(outputs[1].output, DIRECT_TOOLS_STALE_TEXT);
  assert.equal(naturalCalls, 0);
  await flushUntil(() => !manager.pendingToolCalls.has('call_frozen_stale'));

  // The next prepare (reconnect/new call) freezes the new snapshot.
  await manager.prepareDirectTools();
  assert.equal(manager.directToolsOffer.mapping.get('bar_baz'), 'bar_baz');
  configure = manager.buildConfigureOptions(DEFAULT_PROFILE);
  assert.ok(configure.tools.some((tool) => tool.name === 'bar_baz'));
});

test('manager direct tools (M-5): a hanging catalog (ensure/loader) is bounded by the same call timeout and still submits the timeout output, clearing pendingToolCalls', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  registerTool(dsh, 'demo_read', () => 'read-ok');
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const manager = new GlobalVoiceManager({ ctx: host, store: new JsonStore({ dataDir: dir }), logger });
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
  });
  await manager.ensureReady();
  await manager.updateSettings({
    directTools: { enabled: true, tools: ['demo_read'], hideDedicatedAgent: true, timeoutMs: 500, maxOutputCodePoints: 800 },
  });
  await manager.prepareDirectTools();
  assert.ok(manager.directToolsOffer?.mapping.get('demo_read') === 'demo_read');
  manager.directToolsInvoker.setStuckGraceMs(20);
  let catalogCalls = 0;
  manager.directToolsCatalog = () => {
    catalogCalls += 1;
    return new Promise(() => {});
  };
  const timeouts = installManualTimeoutClock(t);
  const timers = installControlledSetTimeout(t);
  const outputs = [];
  const fakeConn = {
    submitToolResult: async (callId, output) => {
      outputs.push({ callId, output });
      return { ok: true };
    },
  };
  manager.onFunctionCall(fakeConn, {
    callId: 'call_catalog_timeout',
    name: 'demo_read',
    arguments: '{}',
    responseId: 'run_catalog_timeout',
  });
  await flushUntil(() => catalogCalls === 1);
  assert.equal(outputs.length, 0, 'no output before the deadline fires');
  timeouts.advance(500);
  await flushUntil(() => outputs.length === 1);
  assert.equal(outputs[0].callId, 'call_catalog_timeout');
  assert.equal(outputs[0].output, DIRECT_TOOLS_TIMEOUT_TEXT);
  await flushUntil(() => !manager.pendingToolCalls.has('call_catalog_timeout'));
  assert.equal(manager.pendingToolCalls.has('call_catalog_timeout'), false, 'pendingToolCalls is not left hanging');
  timers.tick(20);
  await flushMicrotasks(50);
});

test('manager direct tools (L-5): response.interrupted with playback_timeout does NOT cancel reads; real upstream barge-in and local interruptPlayback do', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const manager = new GlobalVoiceManager({ ctx: host, store: new JsonStore({ dataDir: dir }), logger });
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
  });
  await manager.ensureReady();
  let cancellations = 0;
  manager.directToolsInvoker.cancelReads = () => {
    cancellations += 1;
  };
  manager.onConnectionFrame({ action: 'response.interrupted', data: { run_id: 'r_timeout', reason: 'playback_timeout' } });
  assert.equal(cancellations, 0, 'playback_timeout is not a user barge-in');
  manager.onConnectionFrame({ action: 'response.interrupted', data: { run_id: 'r_barge', reason: 'barge_in' } });
  assert.equal(cancellations, 1, 'real upstream barge-in cancels read-only calls');
  manager.onConnectionFrame({ action: 'response.interrupted', data: { run_id: 'r_status', status: 'interrupted' } });
  assert.equal(cancellations, 2, 'an interruption without a timeout reason is treated as a real barge-in');
  manager.interruptPlayback();
  assert.equal(cancellations, 3, 'local barge-in cancels read-only calls');
});

test('manager direct tools: 128-tool ceiling drops excess direct tools with a warning (never more than 128)', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const { logger, records } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const manager = new GlobalVoiceManager({ ctx: host, store: new JsonStore({ dataDir: dir }), logger });
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
  });
  await manager.ensureReady();
  await manager.updateSettings({ directTools: { enabled: true, tools: [], hideDedicatedAgent: true } });
  const catalogEntries = Array.from({ length: 130 }, (_, index) => ({
    name: `cap_tool_${index}`,
    mossName: `cap_tool_${index}`,
    renamed: false,
    sourceKind: 'unknown',
    sourceName: '',
    description: '容量测试。',
    riskHint: 'read',
    riskReasons: [],
    heavy: false,
    heavyReasons: [],
    builtinExcluded: false,
    available: true,
    enabled: true,
    descHash: 'capacity',
  }));
  const listerEntries = catalogEntries.map((entry) => ({
    name: entry.name,
    description: entry.description,
    parameters: { type: 'object', properties: {} },
  }));
  const fakeCatalog = {
    generatedAt: 1,
    listerReady: true,
    enabledCount: catalogEntries.length,
    totalCount: catalogEntries.length,
    entries: catalogEntries,
  };
  manager.directToolsOffer = manager.buildDirectToolOffer(fakeCatalog, listerEntries);
  const configure = manager.buildConfigureOptions(DEFAULT_PROFILE);
  assert.equal(configure.tools.length, 128);
  assert.equal(configure.tools.filter((tool) => tool.name.startsWith('cap_tool_')).length, 120);
  assert.equal(configure.tools.filter((tool) => FOREGROUND_NAMES.includes(tool.name)).length, 8);
  assert.equal(
    records.warn.some((args) => args[0] === 'dsh-moss-concertante: direct tools exceed the MOSS tool ceiling; excess dropped'),
    true,
    'dropping excess tools logs a warning',
  );
  assert.equal(configure.tools.some((tool) => tool.name === 'cap_tool_122'), false);
});

/* -------------------------------------------------------------------------- */
/* Manager unload cancels in-flight direct calls                               */
/* -------------------------------------------------------------------------- */

test('manager direct tools: dispose cancels an in-flight direct call through the invoker and refuses later calls', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  let started = 0;
  let aborted = false;
  registerTool(dsh, 'demo_slow_read', (_args, exec) => new Promise((_resolve, reject) => {
    started += 1;
    const onAbort = () => {
      aborted = true;
      reject(new Error('aborted'));
    };
    if (exec.signal.aborted) onAbort();
    else exec.signal.addEventListener('abort', onAbort, { once: true });
  }), { description: 'Slow lookup' });
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const manager = new GlobalVoiceManager({ ctx: host, store: new JsonStore({ dataDir: dir }), logger });
  await manager.ensureReady();
  await manager.updateSettings({
    directTools: { enabled: true, tools: ['demo_slow_read'], hideDedicatedAgent: true, timeoutMs: 5000, maxOutputCodePoints: 800 },
  });
  await manager.prepareDirectTools();
  assert.equal(dsh.createdAgents.length, 1);
  const call = manager.directToolsInvoker.invoke('demo_slow_read', '{}', new AbortController().signal);
  await flushUntil(() => started === 1);
  await manager.dispose();
  assert.equal(await call, DIRECT_TOOLS_CANCELLED_TEXT);
  assert.equal(aborted, true);
  assert.equal(dsh.createdAgents[0].disposed, true);
  assert.equal(dsh.tools.scopedGuardCount(dsh.createdAgents[0].agent), 0);
  assert.equal(
    await manager.directToolsInvoker.invoke('demo_slow_read', '{}', new AbortController().signal),
    '工具执行失败：直供执行器已卸载。',
  );
});

/* -------------------------------------------------------------------------- */
/* End-to-end: mock MOSS -> function_call -> direct tool -> output -> response.create */
/* -------------------------------------------------------------------------- */

test('e2e direct tools: MOSS session.update offers the alias; function_call runs the dedicated Agent tool and submits output before response.create; unknown names keep the existing prompt', async (t) => {
  const dir = await makeTempDir(t);
  const mock = await startMockMoss({ port: 0, apiKey: API_KEY, pingIntervalMs: 0 });
  let manager = null;
  t.after(async () => {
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
  });
  const dsh = createMockDsh({
    allowed: ['s1'],
    snapshots: { s1: '测试会话' },
    sessions: [{ sessionId: 's1', title: '测试会话', updatedAt: 1000 }],
  });
  const weatherCalls = [];
  const parameters = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
  registerTool(dsh, 'demo_weather', (args) => {
    weatherCalls.push(args);
    return `天气：${typeof args.city === 'string' ? args.city : '未知'}`;
  }, { description: '查询某城市天气。', parameters });
  const { logger, records } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger }, mossKey: API_KEY });
  manager = new GlobalVoiceManager({
    ctx: host,
    store: new JsonStore({ dataDir: dir }),
    mossUrl: mock.url,
    mossModel: 'moss-live-1.0',
    logger,
    now: Date.now,
  });
  await manager.ensureReady();
  const settingsRes = await manager.updateSettings({
    directTools: {
      enabled: true,
      tools: ['demo_weather'],
      hideDedicatedAgent: true,
      timeoutMs: 1500,
      maxOutputCodePoints: 800,
    },
    profile: { ...DEFAULT_PROFILE, wakePolicy: 'none' },
  });
  assert.ok(settingsRes);
  const snapshot = await manager.startCall();
  assert.equal(snapshot.state, 'attached');

  // configure offers eight control tools + the direct tool (alias + spoken suffix + original schema).
  await waitUntil(() => mock.received('session.update').length >= 1, { timeoutMs: 4000, intervalMs: 10 });
  const patch = mock.received('session.update')[0].frame.session;
  const toolNames = patch.tools.map((tool) => tool.name);
  assert.equal(toolNames.length, 9, JSON.stringify(toolNames));
  for (const control of FOREGROUND_NAMES) assert.ok(toolNames.includes(control));
  assert.ok(toolNames.includes('demo_weather'));
  const offered = patch.tools.find((tool) => tool.name === 'demo_weather');
  assert.equal(offered.description, `查询某城市天气。${SPOKEN_SUFFIX}`);
  assert.deepEqual(offered.parameters, parameters);
  assert.equal(dsh.createdAgents.length, 1, 'the dedicated Agent exists before configure');
  // L-8: while a call is live, a direct-tools settings update must describe
  // immediate call-time effect and next-call MOSS list refresh — not "下次通话生效".
  const liveNotice = await manager.updateSettings({ directTools: { enabled: true } });
  assert.match(liveNotice.notice, /立即生效/);
  assert.equal(liveNotice.notice.includes('下次通话生效'), false);
  assert.match(liveNotice.notice, /下次通话或重连后更新/);

  // MOSS calls the direct tool -> output is submitted, then one aggregated response.create.
  mock.injectFunctionCall({
    callId: 'call_direct_weather',
    name: 'demo_weather',
    arguments: JSON.stringify({ city: '上海' }),
  });
  await waitUntil(
    () => mock.received('conversation.item.create').some((entry) => entry.frame.item?.call_id === 'call_direct_weather'),
    { timeoutMs: 5000, intervalMs: 10 },
  );
  const item = mock.received('conversation.item.create')
    .find((entry) => entry.frame.item?.call_id === 'call_direct_weather').frame.item;
  assert.equal(item.type, 'function_call_output');
  assert.equal(item.output, '天气：上海');
  assert.equal(weatherCalls.length, 1);
  assert.deepEqual(weatherCalls[0], { city: '上海' });
  await waitUntil(
    () => mock.received('response.create').some((entry) =>
      Array.isArray(entry.frame.response?.call_ids) && entry.frame.response.call_ids.includes('call_direct_weather')),
    { timeoutMs: 5000, intervalMs: 10 },
  );
  // Diagnostics record the call metadata but never the tool arguments or output.
  const directDbg = records.debug.filter((args) => args[0] === 'dsh-moss-concertante: direct tool call').map((args) => args[1]);
  assert.equal(directDbg.length, 1);
  assert.equal(directDbg[0].mossName, 'demo_weather');
  assert.equal(directDbg[0].name, 'demo_weather');
  assert.equal(directDbg[0].status, 'ok');
  assert.equal(JSON.stringify(records).includes('上海'), false, 'tool output/arguments never in diagnostics');

  // A name outside the eight controls and outside the direct mapping keeps the old unknown prompt.
  mock.injectFunctionCall({ callId: 'call_unknown_name', name: 'not_a_direct_tool', arguments: '{}' });
  await waitUntil(
    () => mock.received('conversation.item.create').some((entry) => entry.frame.item?.call_id === 'call_unknown_name'),
    { timeoutMs: 5000, intervalMs: 10 },
  );
  const unknownItem = mock.received('conversation.item.create')
    .find((entry) => entry.frame.item?.call_id === 'call_unknown_name').frame.item;
  assert.equal(unknownItem.type, 'function_call_output');
  assert.match(unknownItem.output, /^未知工具：not_a_direct_tool/);
  assert.match(unknownItem.output, /concertante_voice_sessions/);

  // Normal stop + unload cleans the dedicated Agent and its guard.
  await manager.stopCall();
  assert.equal(manager.getCallState(), 'idle');
  const record = dsh.createdAgents[0];
  await manager.dispose();
  manager = null;
  assert.equal(record.disposed, true);
  assert.equal(dsh.tools.scopedGuardCount(record.agent), 0);
});

/* -------------------------------------------------------------------------- */
/* Optional service access / name-prefix grouping                              */
/* -------------------------------------------------------------------------- */

test('readService prefers ctx.get and never throws on a non-injected Cordis property', () => {
  // Real Cordis: `ctx.agentPresets` on a context without `inject` throws.
  const throwing = {
    get(name) {
      return name === 'tools' ? { ok: true } : undefined;
    },
    get agentPresets() {
      throw new Error('cannot get property "agentPresets" without inject');
    },
    get agents() {
      throw new Error('cannot get property "agents" without inject');
    },
  };
  assert.deepEqual(readService(throwing, 'tools'), { ok: true });
  assert.equal(readService(throwing, 'agentPresets'), undefined);
  assert.equal(readService(throwing, 'agents'), undefined);
  // Plain object without `get`: falls back to the property.
  assert.deepEqual(readService({ agentPresets: { id: 1 } }, 'agentPresets'), { id: 1 });
  assert.equal(readService({ agentPresets: { id: 1 } }, 'missing'), undefined);
  // A throwing `get` falls back to the guarded property read.
  const throwingGet = {
    get() {
      throw new Error('boom');
    },
    tools: { ok: 2 },
  };
  assert.deepEqual(readService(throwingGet, 'tools'), { ok: 2 });
  assert.equal(readService(null, 'tools'), undefined);
  assert.equal(readService(undefined, 'tools'), undefined);

  // m-8: swallowed lookup errors are debug-logged with service/stage/error
  // type and a message capped at 200 code points (never the raw Cordis error
  // beyond the cap), and handed to the optional failure observer.
  const logged = [];
  const failures = [];
  const longMessage = `cannot get property "agentPresets" without inject ${'x'.repeat(300)}`;
  const throwingBoth = {
    get() {
      throw new RangeError('get failed');
    },
    get agentPresets() {
      throw new Error(longMessage);
    },
  };
  const logger = {
    debug(...args) {
      logged.push(args);
    },
  };
  assert.equal(
    readService(throwingBoth, 'agentPresets', logger, (failure) => failures.push(failure)),
    undefined,
  );
  assert.equal(logged.length, 2, 'both the ctx.get failure and the property failure are logged');
  assert.equal(failures.length, 2);
  for (const [message, payload] of logged) {
    assert.match(String(message), /service lookup failed/);
    assert.equal(payload.service, 'agentPresets');
    assert.ok(payload.stage === 'get' || payload.stage === 'property');
    assert.equal(typeof payload.errorType, 'string');
    assert.ok(Array.from(payload.message).length <= 200, 'logged error message is capped at 200 code points');
  }
  assert.equal(logged[0][1].stage, 'get');
  assert.equal(logged[0][1].errorType, 'RangeError');
  assert.equal(logged[1][1].stage, 'property');
  assert.equal(logged[1][1].errorType, 'Error');
  assert.equal(Array.from(logged[1][1].message).length, 200);
  assert.equal(longMessage.includes(logged[1][1].message), true);
  assert.equal(failures[1].stage, 'property');
  assert.equal(Array.from(failures[1].message).length, 200);

  // Successful lookups never log; a throwing logger/observer never breaks the lookup.
  const okLogged = [];
  assert.deepEqual(readService({ tools: { ok: 3 } }, 'tools', { debug: (...a) => okLogged.push(a) }), { ok: 3 });
  assert.equal(okLogged.length, 0);
  const brokenLogger = {
    debug() {
      throw new Error('logger down');
    },
  };
  let observerCalled = false;
  assert.equal(
    readService({
      get() {
        throw new Error('boom');
      },
    }, 'tools', brokenLogger, () => {
      observerCalled = true;
      throw new Error('observer down');
    }),
    undefined,
  );
  assert.equal(observerCalled, true);
});

test('inferNamePrefix derives a display group from the leading name segment', () => {
  assert.equal(inferNamePrefix('calendar_list'), 'calendar');
  assert.equal(inferNamePrefix('email_send'), 'email');
  assert.equal(inferNamePrefix('a_b'), '', 'a one-letter segment is not a usable group label');
  assert.equal(inferNamePrefix('ab_c'), 'ab');
  assert.equal(inferNamePrefix('read'), '');
  assert.equal(inferNamePrefix('_hidden'), '');
  assert.equal(inferNamePrefix('X_tool'), '');
  assert.equal(inferNamePrefix('mcp__srv__lookup'), 'mcp');
  assert.equal(inferNamePrefix(''), '');

  // A name outside the known DSH list is labelled 'unknown' and grouped by its
  // name prefix for display (no automatic review gate / no 'dsh' source).
  const unknownEntry = definitionToListerEntry({ name: 'future_bundled_tool', description: 'x' });
  assert.equal(unknownEntry.sourceKind, 'unknown');
  assert.equal(unknownEntry.sourceName, 'future');
  const knownEntry = definitionToListerEntry({ name: 'read', description: 'x' });
  assert.equal(knownEntry.sourceKind, 'dsh');
  assert.equal(knownEntry.sourceName, 'dsh');
});

test('direct-tools agent: a context whose agentPresets property throws degrades to not-ready without crashing', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  // Real Cordis behaviour for a service the plugin did not inject: the property
  // getter itself throws, and `ctx.get(name)` is the optional accessor.
  const throwingHost = Object.create(host, {
    agentPresets: {
      get() {
        throw new Error('cannot get property "agentPresets" without inject');
      },
    },
  });
  const agent = new DirectToolsAgent({
    ctx: throwingHost,
    dataDir: dir,
    getSettings: () => onSettings(['demo_read']),
    logger,
  });
  const status = await agent.ensure();
  assert.equal(status.ready, false);
  assert.match(status.error ?? '', /agentPresets/);
  assert.match(status.error ?? '', /read-failed/, 'the not-ready reason carries the short read-failed code');
  assert.doesNotMatch(status.error ?? '', /without inject/, 'the raw Cordis error is not surfaced');
  assert.equal(dsh.createdAgents.length, 0, 'no Agent is created without a preset service');
  await agent.dispose();

  // The optional accessor path: `ctx.get('agentPresets')` returns the service
  // even though the property getter throws.
  const viaGet = Object.create(host, {
    agentPresets: {
      get() {
        throw new Error('cannot get property "agentPresets" without inject');
      },
    },
    get: {
      value(name) {
        return name === 'agentPresets' ? host.agentPresets : undefined;
      },
    },
  });
  const agent2 = new DirectToolsAgent({
    ctx: viaGet,
    dataDir: dir,
    getSettings: () => onSettings([]),
    logger,
  });
  const status2 = await agent2.ensure();
  assert.equal(status2.ready, true, JSON.stringify(status2));
  await agent2.dispose();
});
