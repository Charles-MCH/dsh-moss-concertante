// MOSS direct tools -> per-call foregroundToolCalls diagnostics.
//  - invoker observer: exactly one metadata-only entry per invoke(), sharing the
//    debug record's scrubbed/capped mossName, duration, status and output
//    code-point length (never arguments, output text or descriptions); an
//    observer that throws never affects the call.
//  - manager: direct entries land in host.moss.foregroundToolCalls once the
//    output submission settles (success, renamed alias, timeout, invalid args,
//    stale, submit failure/throw, early exit), with no new diagnostic fields.
//  - e2e: a real call persists the entry into diagnostics/<callId>.json while
//    the whole file never contains arguments, output text, descriptions or key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
// Static import first: registers the `.js` -> `.ts` resolve hook.
import { createMockDsh, waitUntil } from './helpers/mock-dsh.mjs';
import { startMockMoss } from './helpers/mock-moss-server.mjs';

const {
  DirectToolsInvoker,
  DIRECT_TOOLS_APPROVAL_TEXT,
  DIRECT_TOOLS_CANCELLED_TEXT,
  DIRECT_TOOLS_NON_TEXT_TEXT,
  DIRECT_TOOLS_SCRUB_FAILED_TEXT,
  DIRECT_TOOLS_STALE_TEXT,
  DIRECT_TOOLS_TIMEOUT_TEXT,
} = await import('../src/direct-tools/invoker.ts');
const { DirectToolsAgent } = await import('../src/direct-tools/agent.ts');
const { buildDirectToolCatalog, notReadyDirectToolCatalog } = await import('../src/direct-tools/catalog.ts');
const { normalizeDirectToolSettings } = await import('../src/direct-tools/settings.ts');
const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE } = await import('../src/types.ts');

const API_KEY = 'sk-test-direct-diagnostics-key-0123456789';
const ARG_MARKER = 'ARG-MARKER-7f3a9c-DO-NOT-PERSIST';
const OUTPUT_MARKER = 'OUTPUT-MARKER-b84c2e-DO-NOT-PERSIST';
const DESCRIPTION_MARKER = 'DESCRIPTION-MARKER-55aa-DO-NOT-PERSIST';

const DIAGNOSTIC_VALUE_KEYS = ['durationMs', 'mossName', 'outputCodePoints', 'realName', 'status'];
const RING_ENTRY_KEYS = [
  'argsValid', 'at', 'callId', 'durationMs', 'found', 'name', 'ok', 'outputChars', 'responseId', 'submitted',
];

function directLogs(records) {
  return records.debug
    .filter((args) => args[0] === 'dsh-moss-concertante: direct tool call')
    .map((args) => args[1]);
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

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-direct-diagnostics-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Deterministic timeout seam: replace `AbortSignal.timeout` with manually advanced signals. */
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
  };
}

/** Standalone Agent + invoker with an optional diagnostics observer. */
async function createInvokerEnv(t, config = {}) {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [{ sessionId: 's1', title: '会话', updatedAt: 1 }] });
  if (typeof config.register === 'function') config.register(dsh);
  else registerTool(dsh, 'demo_read', (args) => `read:${JSON.stringify(args)}`);
  const { logger, records } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const current = { ...(config.settings ?? onSettings(['demo_read'])) };
  const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => current, logger });
  // Unit harness: freeze the same real names the manager would freeze for an offer.
  agent.setFrozenRealNames(current.tools);
  await agent.ensure();
  const getCatalog = async () => {
    const status = await agent.ensure();
    if (!status.ready) return notReadyDirectToolCatalog(status.error);
    return buildDirectToolCatalog(await agent.listVisible(), normalizeDirectToolSettings(current), Date.now());
  };
  const invoker = new DirectToolsInvoker({
    ctx: host,
    getCatalog,
    getAgent: () => agent.getAgent(),
    getSettings: () => current,
    scrub: config.scrub ?? ((text) => text),
    onAgentStuck: (stuckAgent) => agent.poisonIfCurrent(stuckAgent),
    ...(typeof config.onDiagnostic === 'function' ? { onDiagnostic: config.onDiagnostic } : {}),
    ...(config.stuckGraceMs !== undefined ? { stuckGraceMs: config.stuckGraceMs } : {}),
    logger,
    now: config.now ?? Date.now,
    randomUUID: config.randomUUID,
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
/* Invoker observer: same-source metadata, aliases, failures, observer throws  */
/* -------------------------------------------------------------------------- */

test('direct-tools diagnostics (invoker observer): success emits one metadata-only entry sharing the debug record’s scrubbed name/duration/status/output length; renamed alias, scrub failure and a throwing observer never affect the call', async (t) => {
  const SECRET = 'sk-LIVE-0123456789abcdefghijklmnopqrstuvwxyz';
  const seen = [];
  let observerThrows = false;
  let scrubThrowsOnHint = false;
  const env = await createInvokerEnv(t, {
    settings: { enabled: true, tools: ['demo_read'], hideDedicatedAgent: true, timeoutMs: 500, maxOutputCodePoints: 800 },
    scrub: (text) => {
      if (scrubThrowsOnHint && text.startsWith('sk-DIAG-')) throw new Error('scrub boom');
      return text.replaceAll(SECRET, '[REDACTED]').replaceAll('sk-DIAG-', '[k]');
    },
    onDiagnostic: (entry) => {
      seen.push(entry);
      if (observerThrows) throw new Error('observer boom');
    },
  });
  const { invoker, records } = env;
  const signal = new AbortController().signal;

  // Success through a renamed MOSS alias: `mossName` is what MOSS called.
  const args = JSON.stringify({ q: ARG_MARKER });
  let out = await invoker.invoke('demo_read', args, signal, 'demo_lookup_alias');
  assert.equal(out, `read:${JSON.stringify({ q: ARG_MARKER })}`);
  assert.equal(seen.length, 1, 'exactly one observer entry per invoke()');
  let entry = seen[0];
  assert.deepEqual(Object.keys(entry).sort(), DIAGNOSTIC_VALUE_KEYS);
  assert.equal(entry.mossName, 'demo_lookup_alias');
  assert.equal(entry.realName, 'demo_read');
  assert.equal(entry.status, 'ok');
  assert.equal(typeof entry.durationMs, 'number');
  assert.equal(entry.durationMs >= 0, true);
  assert.equal(entry.outputCodePoints, Array.from(out).length);
  assert.equal(JSON.stringify(seen).includes(ARG_MARKER), false, 'arguments never reach the observer');
  assert.equal(JSON.stringify(seen).includes('read:'), false, 'output text never reaches the observer');

  // Same source values as the existing debug record (timed/measured once).
  let logs = directLogs(records);
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], {
    mossName: entry.mossName,
    name: entry.realName,
    durationMs: entry.durationMs,
    status: entry.status,
    outputCodePoints: entry.outputCodePoints,
  });

  // Unrenamed call: MOSS called the real name itself.
  out = await invoker.invoke('demo_read', '{}', signal);
  assert.equal(out, 'read:{}');
  assert.equal(seen.length, 2);
  entry = seen[1];
  assert.equal(entry.mossName, 'demo_read');
  assert.equal(entry.realName, 'demo_read');
  assert.equal(entry.outputCodePoints, Array.from('read:{}').length);

  // Remote-controlled alias: scrubbed + capped at 64 code points, as in the log.
  await invoker.invoke('demo_read', '{}', signal, `sk-DIAG-${'z'.repeat(100)}`);
  logs = directLogs(records);
  entry = seen.at(-1);
  assert.equal(entry.mossName.startsWith('[k]'), true);
  assert.equal(entry.mossName.includes('sk-DIAG-'), false);
  assert.equal(Array.from(entry.mossName).length <= 64, true);
  assert.equal(logs.at(-1).mossName, entry.mossName);

  // Scrub failure on the alias records an empty name (never the raw alias).
  scrubThrowsOnHint = true;
  out = await invoker.invoke('demo_read', '{}', signal, 'sk-DIAG-raw-hidden');
  scrubThrowsOnHint = false;
  assert.equal(out, 'read:{}');
  assert.equal(seen.at(-1).mossName, '');
  assert.equal(JSON.stringify(seen).includes('sk-DIAG-'), false);

  // An observer that throws must not affect the returned text or later calls.
  observerThrows = true;
  const before = seen.length;
  out = await invoker.invoke('demo_read', JSON.stringify({ q: 'still-works' }), signal);
  observerThrows = false;
  assert.equal(out, 'read:{"q":"still-works"}');
  assert.equal(seen.length, before + 1, 'the observer was called once even though it threw');
  assert.equal(await invoker.invoke('demo_read', '{}', signal), 'read:{}');
});

test('direct-tools diagnostics (invoker observer): failure paths emit their executor status code with the returned text length; true results stay ok', async (t) => {
  const seen = [];
  let scrubImpl = (text) => text.replaceAll('SECRET-TOKEN', '***');
  const slow = { started: 0 };
  const env = await createInvokerEnv(t, {
    settings: {
      enabled: true,
      tools: ['demo_read', 'demo_slow', 'demo_approval', 'demo_throw', 'demo_nontext', 'demo_secret'],
      hideDedicatedAgent: true,
      timeoutMs: 60,
      maxOutputCodePoints: 800,
    },
    scrub: (text) => scrubImpl(text),
    onDiagnostic: (entry) => seen.push(entry),
    register(dsh) {
      registerTool(dsh, 'demo_read', (args) => `read:${JSON.stringify(args)}`);
      registerTool(dsh, 'demo_slow', (_args, exec) => new Promise((_resolve, reject) => {
        slow.started += 1;
        const onAbort = () => reject(new Error('aborted'));
        if (exec.signal.aborted) onAbort();
        else exec.signal.addEventListener('abort', onAbort, { once: true });
      }));
      registerTool(dsh, 'demo_approval', () => {
        const error = new Error('approval.request() outside an open turn');
        error.name = 'ApprovalError';
        error.code = 'APPROVAL_UNAVAILABLE';
        throw error;
      });
      registerTool(dsh, 'demo_throw', () => {
        throw new Error(`工具出错 ${OUTPUT_MARKER}`);
      });
      registerTool(dsh, 'demo_nontext', () => ({ __content: [{ type: 'image', data: 'aW1hZ2U=' }] }));
      registerTool(dsh, 'demo_secret', () => `正文 SECRET-TOKEN ${OUTPUT_MARKER}`);
    },
  });
  const { invoker } = env;
  const signal = new AbortController().signal;
  const timeouts = installManualTimeoutClock(t);
  const expectLast = (status, text) => {
    const entry = seen.at(-1);
    assert.deepEqual(Object.keys(entry).sort(), DIAGNOSTIC_VALUE_KEYS);
    assert.equal(entry.status, status);
    assert.equal(entry.outputCodePoints, Array.from(text).length);
    assert.equal(entry.durationMs >= 0, true);
    return entry;
  };
  let out;

  // timeout
  const slowCall = invoker.invoke('demo_slow', '{}', signal);
  await waitUntil(() => slow.started === 1, { timeoutMs: 2000, intervalMs: 2 });
  timeouts.advance(60);
  out = await slowCall;
  assert.equal(out, DIRECT_TOOLS_TIMEOUT_TEXT);
  assert.equal(expectLast('timeout', out).mossName, 'demo_slow');

  // invalid arguments (route hit, arguments rejected before execution)
  out = await invoker.invoke('demo_read', '{bad', signal);
  assert.match(out, /^参数错误：/);
  assert.equal(expectLast('invalid-arguments', out).mossName, 'demo_read');

  // stale / not offered by the fresh catalog
  out = await invoker.invoke('demo_never_offered', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_STALE_TEXT);
  assert.equal(expectLast('stale', out).realName, 'demo_never_offered');

  // approval-required fails closed
  out = await invoker.invoke('demo_approval', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_APPROVAL_TEXT);
  expectLast('approval-required', out);

  // tool-error: scrubbed error text is the returned text, metadata only
  out = await invoker.invoke('demo_throw', '{}', signal);
  assert.equal(out, `工具执行失败：工具出错 ${OUTPUT_MARKER}`);
  expectLast('tool-error', out);

  // Text success
  out = await invoker.invoke('demo_secret', '{}', signal);
  assert.equal(out, `正文 *** ${OUTPUT_MARKER}`);
  expectLast('ok', out);
  out = await invoker.invoke('demo_read', '{}', signal);
  assert.equal(out, 'read:{}');
  expectLast('ok', out);

  // Non-text stays the executor's existing `ok` status with the fixed sentence.
  out = await invoker.invoke('demo_nontext', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_NON_TEXT_TEXT);
  expectLast('ok', out);

  // scrub-failed: the scrubber throws for the result.
  scrubImpl = () => {
    throw new Error('scrub boom');
  };
  out = await invoker.invoke('demo_read', '{}', signal);
  assert.equal(out, DIRECT_TOOLS_SCRUB_FAILED_TEXT);
  const scrubFailed = expectLast('scrub-failed', out);
  assert.equal(scrubFailed.mossName, '', 'a mossName that cannot be scrubbed is recorded empty');
  scrubImpl = (text) => text.replaceAll('SECRET-TOKEN', '***');

  // cancelled: hang-up aborts the in-flight call.
  const cancelCall = invoker.invoke('demo_slow', '{}', signal);
  await waitUntil(() => slow.started === 2, { timeoutMs: 2000, intervalMs: 2 });
  invoker.cancelAll('hangup');
  out = await cancelCall;
  assert.equal(out, DIRECT_TOOLS_CANCELLED_TEXT);
  expectLast('cancelled', out);

  // disposed: the executor is unloaded, a fixed sentence is still returned.
  await invoker.dispose();
  out = await invoker.invoke('demo_read', '{}', signal);
  assert.equal(out, '工具执行失败：直供执行器已卸载。');
  expectLast('disposed', out);

  // Metadata only: no arguments, output body or error text ever observed.
  const serialized = JSON.stringify(seen);
  for (const needle of [OUTPUT_MARKER, 'SECRET-TOKEN', '正文', '工具出错', '参数错误']) {
    assert.equal(serialized.includes(needle), false, `observer never receives ${needle}`);
  }
});

/* -------------------------------------------------------------------------- */
/* Manager: direct entries in host.moss.foregroundToolCalls                    */
/* -------------------------------------------------------------------------- */

test('direct-tools diagnostics (manager): direct calls land in host.moss.foregroundToolCalls with existing fields only — renamed alias, timeout, invalid args, stale, submit failure/throw, early exit; pendingToolCalls never hangs', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [{ sessionId: 's1', title: '会话', updatedAt: 1 }] });
  let hangStarted = 0;
  registerTool(dsh, 'demo_weather', (args) => `天气：${args.city}`, {
    description: `${DESCRIPTION_MARKER}`,
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  });
  registerTool(dsh, 'demo-lookup', (args) => `查找：${args.q}`, {
    description: `${DESCRIPTION_MARKER}`,
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  });
  registerTool(dsh, 'demo_hang', (_args, exec) => new Promise((_resolve, reject) => {
    hangStarted += 1;
    const onAbort = () => reject(new Error('aborted'));
    if (exec.signal.aborted) onAbort();
    else exec.signal.addEventListener('abort', onAbort, { once: true });
  }));
  registerTool(dsh, 'demo_disabled', () => 'should-not-run', { description: `${DESCRIPTION_MARKER}` });
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const manager = new GlobalVoiceManager({ ctx: host, store: new JsonStore({ dataDir: dir }), logger, now: Date.now });
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
  });
  await manager.ensureReady();
  await manager.updateSettings({
    directTools: {
      enabled: true,
      tools: ['demo_weather', 'demo-lookup', 'demo_hang', 'demo_disabled'],
      hideDedicatedAgent: true,
      // Normalized settings clamp timeoutMs to >= 500; the manual clock advances by that deadline.
      timeoutMs: 500,
      maxOutputCodePoints: 800,
    },
  });
  await manager.prepareDirectTools();
  assert.equal(manager.directToolsOffer.mapping.get('demo_lookup'), 'demo-lookup');
  assert.equal(manager.directToolsOffer.mapping.get('demo_weather'), 'demo_weather');

  const outputs = [];
  const conn = {
    submitToolResult: async (callId, output) => {
      outputs.push({ callId, output });
      return { ok: true };
    },
  };
  const ring = async () => {
    const state = await manager.getState();
    return state.diagnostics.moss.foregroundToolCalls;
  };
  const waitRing = (count) => waitUntil(async () => (await ring()).length >= count, {
    timeoutMs: 4000,
    intervalMs: 5,
    label: `direct diagnostics ring has ${count} entries`,
  });
  const emit = (callId, name, args, responseId) => manager.onFunctionCall(conn, {
    ...(callId !== undefined ? { callId } : {}),
    name,
    arguments: args,
    ...(responseId !== undefined ? { responseId } : {}),
  });
  const timeouts = installManualTimeoutClock(t);

  // 1) Success via a renamed alias: `name` is the MOSS-called alias, not the real hyphenated name.
  emit('call_diag_ok', 'demo_lookup', JSON.stringify({ q: ARG_MARKER }), 'run_diag_ok');
  await waitUntil(() => outputs.length === 1, { timeoutMs: 4000, intervalMs: 5 });
  await waitRing(1);
  let entry = (await ring())[0];
  assert.deepEqual(Object.keys(entry).sort(), RING_ENTRY_KEYS, 'no new diagnostic fields were added');
  assert.equal(entry.name, 'demo_lookup');
  assert.equal(entry.callId, 'call_diag_ok');
  assert.equal(entry.responseId, 'run_diag_ok');
  assert.equal(typeof entry.at, 'number');
  assert.equal(entry.durationMs >= 0, true);
  assert.equal(entry.found, true);
  assert.equal(entry.argsValid, true);
  assert.equal(entry.ok, true);
  assert.equal(entry.submitted, true);
  assert.equal(entry.errorCode, undefined);
  const okOutput = outputs[0].output;
  assert.equal(okOutput, `查找：${ARG_MARKER}`);
  assert.equal(entry.outputChars, Array.from(okOutput).length);
  assert.equal(manager.pendingToolCalls.has('call_diag_ok'), false);
  let ringJson = JSON.stringify(await ring());
  for (const needle of [ARG_MARKER, '查找：', DESCRIPTION_MARKER, OUTPUT_MARKER]) {
    assert.equal(ringJson.includes(needle), false, `diagnostics never contain ${needle}`);
  }

  // 2) Timeout: ok false, errorCode 'timeout', the fixed sentence is still submitted.
  emit('call_diag_timeout', 'demo_hang', '{}', 'run_diag_timeout');
  await waitUntil(() => hangStarted === 1, { timeoutMs: 4000, intervalMs: 5 });
  timeouts.advance(500);
  await waitUntil(() => outputs.length === 2, { timeoutMs: 4000, intervalMs: 5 });
  await waitRing(2);
  entry = (await ring())[1];
  assert.equal(entry.name, 'demo_hang');
  assert.equal(entry.callId, 'call_diag_timeout');
  assert.equal(entry.responseId, 'run_diag_timeout');
  assert.equal(entry.found, true);
  assert.equal(entry.argsValid, true);
  assert.equal(entry.ok, false);
  assert.equal(entry.errorCode, 'timeout');
  assert.equal(entry.submitted, true);
  assert.equal(entry.outputChars, Array.from(DIRECT_TOOLS_TIMEOUT_TEXT).length);
  assert.equal(outputs[1].output, DIRECT_TOOLS_TIMEOUT_TEXT);
  assert.equal(manager.pendingToolCalls.has('call_diag_timeout'), false);
  ringJson = JSON.stringify(await ring());
  assert.equal(ringJson.includes(DIRECT_TOOLS_TIMEOUT_TEXT), false, 'returned text is never stored');

  // 3) Invalid arguments: argsValid false, ok false, errorCode 'invalid-arguments', still submitted.
  emit('call_diag_badargs', 'demo_weather', '{bad', 'run_diag_badargs');
  await waitUntil(() => outputs.length === 3, { timeoutMs: 4000, intervalMs: 5 });
  await waitRing(3);
  entry = (await ring())[2];
  assert.equal(entry.name, 'demo_weather');
  assert.equal(entry.callId, 'call_diag_badargs');
  assert.equal(entry.argsValid, false);
  assert.equal(entry.ok, false);
  assert.equal(entry.errorCode, 'invalid-arguments');
  assert.equal(entry.found, true);
  assert.equal(entry.submitted, true);
  assert.equal(entry.outputChars, Array.from(outputs[2].output).length);
  assert.match(outputs[2].output, /^参数错误：/);
  assert.equal(manager.pendingToolCalls.has('call_diag_badargs'), false);
  ringJson = JSON.stringify(await ring());
  assert.equal(ringJson.includes('参数错误'), false, 'returned error text is never stored');

  // 4) Stale: offered when frozen, disabled mid-call -> fresh catalog rejects it.
  await manager.updateSettings({ directTools: { tools: ['demo_weather', 'demo-lookup', 'demo_hang'] } });
  emit('call_diag_stale', 'demo_disabled', '{}', 'run_diag_stale');
  await waitUntil(() => outputs.length === 4, { timeoutMs: 4000, intervalMs: 5 });
  await waitRing(4);
  entry = (await ring())[3];
  assert.equal(entry.name, 'demo_disabled');
  assert.equal(entry.callId, 'call_diag_stale');
  assert.equal(entry.argsValid, true);
  assert.equal(entry.ok, false);
  assert.equal(entry.errorCode, 'stale');
  assert.equal(entry.found, true);
  assert.equal(entry.submitted, true);
  assert.equal(entry.outputChars, Array.from(DIRECT_TOOLS_STALE_TEXT).length);
  assert.equal(outputs[3].output, DIRECT_TOOLS_STALE_TEXT);
  assert.equal(manager.pendingToolCalls.has('call_diag_stale'), false);

  // 5) submitToolResult returns { ok: false }: executor ok, submitted false, no errorCode.
  const originalSubmit = conn.submitToolResult;
  conn.submitToolResult = async (callId, output) => {
    outputs.push({ callId, output });
    return { ok: false, reason: 'not-connected' };
  };
  emit('call_diag_submit_fail', 'demo_weather', JSON.stringify({ city: 'x' }), 'run_diag_submit_fail');
  await waitUntil(() => outputs.length === 5, { timeoutMs: 4000, intervalMs: 5 });
  await waitRing(5);
  entry = (await ring())[4];
  assert.equal(entry.name, 'demo_weather');
  assert.equal(entry.ok, true, 'the direct tool itself ran');
  assert.equal(entry.submitted, false);
  assert.equal(entry.errorCode, undefined);
  assert.equal(entry.outputChars, Array.from(outputs[4].output).length);
  assert.equal(manager.pendingToolCalls.has('call_diag_submit_fail'), false);

  // 6) submitToolResult throws: submitted false, never throws out, pending cleared.
  let submitThrew = 0;
  conn.submitToolResult = () => {
    submitThrew += 1;
    throw new Error('submit boom');
  };
  emit('call_diag_submit_throw', 'demo_weather', JSON.stringify({ city: 'y' }), 'run_diag_submit_throw');
  await waitUntil(() => submitThrew === 1, { timeoutMs: 4000, intervalMs: 5 });
  await waitRing(6);
  entry = (await ring())[5];
  assert.equal(entry.name, 'demo_weather');
  assert.equal(entry.callId, 'call_diag_submit_throw');
  assert.equal(entry.ok, true);
  assert.equal(entry.submitted, false);
  assert.equal(entry.errorCode, undefined);
  assert.equal(entry.outputChars, Array.from('天气：y').length);
  await waitUntil(() => !manager.pendingToolCalls.has('call_diag_submit_throw'), { timeoutMs: 4000, intervalMs: 5 });
  conn.submitToolResult = originalSubmit;

  // 7) Early exit: a direct function call without a tracked callId records nothing and hangs nothing.
  emit(undefined, 'demo_weather', '{}', 'run_diag_no_callid');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await ring()).length, 6, 'no diagnostic entry without a tracked callId');
  assert.equal(manager.pendingToolCalls.size, 0, 'pendingToolCalls is never left hanging');

  // Whole ring is metadata only: no arguments, output text, descriptions or fixed sentences.
  const mossJson = JSON.stringify((await manager.getState()).diagnostics.moss);
  for (const needle of [
    ARG_MARKER, OUTPUT_MARKER, DESCRIPTION_MARKER, '天气：', '查找：', '参数错误',
    DIRECT_TOOLS_TIMEOUT_TEXT, DIRECT_TOOLS_STALE_TEXT,
  ]) {
    assert.equal(mossJson.includes(needle), false, `diagnostics never contain ${needle}`);
  }
});

test('direct-tools diagnostics (manager): concurrent direct calls — a queued call that times out while another is still running — keep each diagnostic correlated to its own call closure', async (t) => {
  const dir = await makeTempDir(t);
  const dsh = createMockDsh({ allowed: ['s1'], sessions: [{ sessionId: 's1', title: '会话', updatedAt: 1 }] });
  const gate = { resolvers: [], started: 0 };
  registerTool(dsh, 'demo_gate', () => new Promise((resolve) => {
    gate.started += 1;
    gate.resolvers.push(resolve);
  }));
  registerTool(dsh, 'demo_quick', () => 'Q'.repeat(17));
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger } });
  const manager = new GlobalVoiceManager({ ctx: host, store: new JsonStore({ dataDir: dir }), logger, now: Date.now });
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
  });
  await manager.ensureReady();
  await manager.updateSettings({
    directTools: {
      enabled: true,
      tools: ['demo_gate', 'demo_quick'],
      hideDedicatedAgent: true,
      timeoutMs: 1000,
      maxOutputCodePoints: 800,
    },
  });
  await manager.prepareDirectTools();
  const outputs = [];
  const conn = {
    submitToolResult: async (callId, output) => {
      outputs.push({ callId, output });
      return { ok: true };
    },
  };
  const ring = async () => (await manager.getState()).diagnostics.moss.foregroundToolCalls;
  const timeouts = installManualTimeoutClock(t);

  // First call occupies the serialized invoker slot.
  manager.onFunctionCall(conn, { callId: 'call_corr_gate', name: 'demo_gate', arguments: '{}', responseId: 'run_corr_gate' });
  await waitUntil(() => gate.started === 1, { timeoutMs: 4000, intervalMs: 5 });
  // Shorten the deadline only for the queued second call.
  // (500 is the normalized minimum; the first call already captured its 1000 ms deadline.)
  await manager.updateSettings({ directTools: { timeoutMs: 500 } });
  manager.onFunctionCall(conn, { callId: 'call_corr_queued', name: 'demo_quick', arguments: '{}', responseId: 'run_corr_queued' });
  await new Promise((resolve) => setTimeout(resolve, 15));
  timeouts.advance(500);

  // The queued call records its timeout while the first call is STILL running.
  await waitUntil(async () => (await ring()).some((entry) => entry.callId === 'call_corr_queued'), {
    timeoutMs: 4000,
    intervalMs: 5,
    label: 'queued direct call timed out and recorded',
  });
  let calls = await ring();
  assert.equal(calls.length, 1, 'the queued call settled first');
  assert.equal(calls[0].callId, 'call_corr_queued');
  assert.equal(calls[0].name, 'demo_quick');
  assert.equal(calls[0].ok, false);
  assert.equal(calls[0].errorCode, 'timeout');
  assert.equal(calls[0].submitted, true);
  assert.equal(calls[0].outputChars, Array.from(DIRECT_TOOLS_TIMEOUT_TEXT).length);
  assert.equal(gate.resolvers.length, 1, 'the first call is still running');
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].callId, 'call_corr_queued');

  // Resolving the first call now records its own entry with its own output length.
  gate.resolvers[0]('G'.repeat(29));
  await waitUntil(async () => (await ring()).some((entry) => entry.callId === 'call_corr_gate'), {
    timeoutMs: 4000,
    intervalMs: 5,
    label: 'first direct call recorded after settling',
  });
  calls = await ring();
  assert.equal(calls.length, 2);
  const byId = Object.fromEntries(calls.map((entry) => [entry.callId, entry]));
  assert.equal(byId.call_corr_gate.name, 'demo_gate');
  assert.equal(byId.call_corr_gate.ok, true);
  assert.equal(byId.call_corr_gate.submitted, true);
  assert.equal(byId.call_corr_gate.outputChars, 29, 'the gate call kept its own output length');
  assert.equal(byId.call_corr_queued.errorCode, 'timeout');
  assert.equal(byId.call_corr_queued.outputChars, Array.from(DIRECT_TOOLS_TIMEOUT_TEXT).length);
  await waitUntil(() => manager.pendingToolCalls.size === 0, { timeoutMs: 4000, intervalMs: 5 });

  // Two calls that time out together in the same tick must still each record
  // their own MOSS-called name (a shared "last diagnostic" field would cross them).
  manager.onFunctionCall(conn, { callId: 'call_corr_both_a', name: 'demo_gate', arguments: '{}', responseId: 'run_corr_both' });
  await waitUntil(() => gate.started === 2, { timeoutMs: 4000, intervalMs: 5 });
  manager.onFunctionCall(conn, { callId: 'call_corr_both_b', name: 'demo_quick', arguments: '{}', responseId: 'run_corr_both' });
  await new Promise((resolve) => setTimeout(resolve, 15));
  timeouts.advance(500);
  await waitUntil(async () => (await ring()).length === 4, {
    timeoutMs: 4000,
    intervalMs: 5,
    label: 'both simultaneous timeouts recorded',
  });
  calls = await ring();
  const bothById = Object.fromEntries(calls.map((entry) => [entry.callId, entry]));
  assert.equal(bothById.call_corr_both_a.name, 'demo_gate');
  assert.equal(bothById.call_corr_both_a.errorCode, 'timeout');
  assert.equal(bothById.call_corr_both_a.outputChars, Array.from(DIRECT_TOOLS_TIMEOUT_TEXT).length);
  assert.equal(bothById.call_corr_both_b.name, 'demo_quick');
  assert.equal(bothById.call_corr_both_b.errorCode, 'timeout');
  assert.equal(bothById.call_corr_both_b.outputChars, Array.from(DIRECT_TOOLS_TIMEOUT_TEXT).length);
  assert.equal(manager.pendingToolCalls.size, 0);
  gate.resolvers[1]('late-result-discarded');
  await new Promise((resolve) => setTimeout(resolve, 10));
});

/* -------------------------------------------------------------------------- */
/* End-to-end: real manager + mock MOSS + persisted diagnostics/<callId>.json  */
/* -------------------------------------------------------------------------- */

test('e2e direct tools diagnostics: a real call persists the metadata-only foregroundToolCalls entry into diagnostics/<callId>.json; arguments, output text, description and key never appear in the file', async (t) => {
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
  registerTool(dsh, 'demo_weather', (args) => `天气：${args.city}-${OUTPUT_MARKER}`, {
    description: `查询某城市天气。${DESCRIPTION_MARKER}`,
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  });
  const { logger } = makeLogger();
  const host = createHost(dsh, { loggerPair: { logger }, mossKey: API_KEY });
  const store = new JsonStore({ dataDir: dir });
  manager = new GlobalVoiceManager({
    ctx: host,
    store,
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
  const callId = manager.getCallSnapshot().callId;
  assert.equal(typeof callId, 'string');

  await waitUntil(() => mock.received('session.update').length >= 1, { timeoutMs: 4000, intervalMs: 10 });
  mock.injectFunctionCall({
    callId: 'call_direct_diag_e2e',
    name: 'demo_weather',
    arguments: JSON.stringify({ city: ARG_MARKER }),
    responseId: 'run_direct_diag_e2e',
  });
  await waitUntil(
    () => mock.received('conversation.item.create').some((entry) => entry.frame.item?.call_id === 'call_direct_diag_e2e'),
    { timeoutMs: 5000, intervalMs: 10 },
  );
  const item = mock.received('conversation.item.create')
    .find((entry) => entry.frame.item?.call_id === 'call_direct_diag_e2e').frame.item;
  assert.equal(item.type, 'function_call_output');
  assert.equal(item.output, `天气：${ARG_MARKER}-${OUTPUT_MARKER}`);
  await waitUntil(
    () => mock.received('response.create').some((entry) =>
      Array.isArray(entry.frame.response?.call_ids) && entry.frame.response.call_ids.includes('call_direct_diag_e2e')),
    { timeoutMs: 5000, intervalMs: 10 },
  );

  // Wait until the debounced mid-call persistence wrote the settled entry.
  await waitUntil(async () => {
    try {
      const diag = await store.readCallDiagnostics(callId);
      const entries = diag?.host?.moss?.foregroundToolCalls;
      return Array.isArray(entries)
        && entries.some((entry) => entry.callId === 'call_direct_diag_e2e' && entry.submitted === true);
    } catch {
      return false;
    }
  }, { timeoutMs: 6000, intervalMs: 25, label: 'direct diagnostics persisted mid-call' });

  const filePath = path.join(dir, 'diagnostics', `${callId}.json`);
  const raw = await readFile(filePath, 'utf8');
  const file = JSON.parse(raw);
  assert.equal(file.schema, 'moss-concertante/call-diagnostics/v1');
  assert.equal(file.callId, callId);
  const entries = file.host.moss.foregroundToolCalls;
  assert.equal(Array.isArray(entries), true);
  const entry = entries.find((candidate) => candidate.callId === 'call_direct_diag_e2e');
  assert.ok(entry, 'the direct call entry is persisted');
  assert.deepEqual(Object.keys(entry).sort(), RING_ENTRY_KEYS, 'no new diagnostic fields were added');
  assert.equal(entry.name, 'demo_weather');
  assert.equal(entry.responseId, 'run_direct_diag_e2e');
  assert.equal(entry.found, true);
  assert.equal(entry.argsValid, true);
  assert.equal(entry.ok, true);
  assert.equal(entry.submitted, true);
  assert.equal(entry.errorCode, undefined);
  assert.equal(typeof entry.at, 'number');
  assert.equal(entry.durationMs >= 0, true);
  assert.equal(entry.outputChars, Array.from(item.output).length);
  // Whole persisted file: never arguments, output body, tool description or the API key.
  for (const needle of [ARG_MARKER, OUTPUT_MARKER, '天气：', '查询某城市天气', DESCRIPTION_MARKER, API_KEY]) {
    assert.equal(raw.includes(needle), false, `persisted diagnostics file must not contain ${needle}`);
  }

  // Normal stop keeps the entry and the final persisted file is still clean.
  await manager.stopCall();
  const finalRaw = await readFile(filePath, 'utf8');
  const finalFile = JSON.parse(finalRaw);
  assert.equal(finalFile.schema, 'moss-concertante/call-diagnostics/v1');
  assert.equal(
    finalFile.host.moss.foregroundToolCalls.some((candidate) => candidate.callId === 'call_direct_diag_e2e' && candidate.submitted === true),
    true,
  );
  for (const needle of [ARG_MARKER, OUTPUT_MARKER, '天气：', DESCRIPTION_MARKER, API_KEY]) {
    assert.equal(finalRaw.includes(needle), false, `final diagnostics file must not contain ${needle}`);
  }
  await manager.dispose();
  manager = null;
});
