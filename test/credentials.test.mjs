// A1: backend credential tools (voice_get_credential / voice_request_credential)
// — implementation notes §7 / FR-11.
//
// Run with the rest of the suite: npx tsc -p tsconfig.json && node --test test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createMockDsh, MockToolRegistry } from './helpers/mock-dsh.mjs';

const {
  GlobalVoiceManager,
  MOSS_KEY_REF,
} = await import('../src/manager.ts');
const {
  createCredentialTools,
  credentialCallerOf,
  isValidCredentialRef,
  VOICE_GET_CREDENTIAL_TOOL_NAME,
  VOICE_REQUEST_CREDENTIAL_TOOL_NAME,
  MOSS_KEY_CREDENTIAL_REF,
  CREDENTIAL_REFUSAL_TEXT,
  CREDENTIAL_WAITING_MESSAGE,
  CREDENTIAL_REQUEST_REFUSED_TEXT,
  CREDENTIAL_AUDIT_MESSAGE,
} = await import('../src/credentials/tools.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE, DEFAULT_SETTINGS } = await import('../src/types.ts');

const API_KEY = 'sk-test-moss-key-123456';
const SECRET = 'hunter2-xyz';
const REF = 'GITHUB_TOKEN';
const GET = VOICE_GET_CREDENTIAL_TOOL_NAME;
const REQUEST = VOICE_REQUEST_CREDENTIAL_TOOL_NAME;

/* -------------------------------------------------------------------------- */
/* Harnesses                                                                  */
/* -------------------------------------------------------------------------- */

function makeAudit() {
  const logs = [];
  const make = (level) => (message, meta) => logs.push({ level, message, meta });
  return {
    logs,
    logger: { info: make('info'), warn: make('warn'), debug: make('debug'), error: make('error') },
    infos: () => logs.filter((entry) => entry.level === 'info'),
  };
}

function execFor(agent, callId, name = GET, args = {}) {
  return {
    name,
    callId,
    rootCallId: callId,
    agent,
    arguments: args,
    signal: new AbortController().signal,
  };
}

/** Direct tool factory harness (no manager): injectable vault/settings/log/scrub. */
function makeDirect(overrides = {}) {
  const settings = overrides.settings ?? { credentials: {} };
  const vault = overrides.vault ?? new Map([[REF, SECRET]]);
  const audit = makeAudit();
  const reminders = [];
  const reads = [];
  let clock = overrides.now ?? 1_800_000_000_000;
  const tools = createCredentialTools({
    credentials: 'credentials' in overrides
      ? overrides.credentials
      : { resolve: async (ref) => (vault.has(ref) ? { value: vault.get(ref), source: 'file' } : undefined) },
    getSettings: overrides.getSettings ?? (() => settings),
    logger: overrides.logger ?? audit.logger,
    now: () => clock,
    ...(overrides.scrub ? { scrub: overrides.scrub } : {}),
    requestCredential: overrides.requestCredential ?? ((input) => { reminders.push(input); }),
    onCredentialRead: overrides.onCredentialRead ?? ((ref) => { reads.push(ref); }),
  });
  return {
    tools,
    getTool: tools.getTool,
    requestTool: tools.requestTool,
    settings,
    vault,
    audit,
    reminders,
    reads,
    tick: (ms) => { clock += ms; },
    setNow: (value) => { clock = value; },
    now: () => clock,
  };
}

/** Minimal structural fake Cordis ctx for a real GlobalVoiceManager. */
function createFakeHost(dsh, opts = {}) {
  const credentials = new Map(Object.entries(opts.credentials ?? { [MOSS_KEY_REF]: API_KEY }));
  const listeners = new Map();
  const effects = [];
  const logs = [];
  const makeLogger = (level) => (...args) => logs.push({ level, args });
  const ctx = {
    sessionController: dsh.sessions,
    workspaceRegistry: dsh.workspaceRegistry,
    sessionQuery: dsh.titles,
    tools: dsh.tools,
    agents: dsh.agents,
    credentials: {
      async resolve(ref) {
        if (opts.resolveError) throw new Error(opts.resolveError);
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
  };
  return { ctx, credentials, listeners, logs, effects };
}

function mockOptions() {
  return {
    allowed: ['s1'],
    snapshots: { s1: '凭据处理会话' },
    sessions: [{ sessionId: 's1', title: '凭据处理会话', cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
  };
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-cred-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Dispatch a tool registered on the mock registry regardless of per-Agent visibility. */
function dispatchTool(dsh, agent, name, args, options = {}) {
  const definition = dsh.tools.definitions.get(name);
  assert.ok(definition, `tool ${name} must be registered`);
  return dsh.tools.dispatch(definition, agent, name, args, options);
}

/* -------------------------------------------------------------------------- */
/* Tool shapes                                                                */
/* -------------------------------------------------------------------------- */

test('A1 tool shapes: DSH ToolDefinition-compatible (name/description/parameters/output.render/execute), no value-bearing parameters, MOSS ref constants aligned', () => {
  const h = makeDirect();
  assert.deepEqual(h.tools.tools.map((tool) => tool.name), [GET, REQUEST]);
  assert.equal(MOSS_KEY_CREDENTIAL_REF, MOSS_KEY_REF);
  assert.equal(MOSS_KEY_CREDENTIAL_REF, 'MOSS_LIVE_API_KEY');
  for (const tool of h.tools.tools) {
    assert.equal(typeof tool.name, 'string');
    assert.ok(tool.description.length > 30, `${tool.name} needs a model-facing description`);
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.additionalProperties, false);
    assert.equal(tool.output.schema.type, 'object');
    assert.equal(typeof tool.output.render, 'function');
    assert.equal(typeof tool.execute, 'function');
    assert.equal(Object.keys(tool.parameters.properties).includes('value'), false);
  }
  assert.deepEqual(h.getTool.parameters.required, ['ref']);
  assert.deepEqual(h.requestTool.parameters.required, ['ref', 'reason']);
  // get output is { value: string }; the renderer emits canonical JSON text.
  assert.deepEqual(h.getTool.output.schema.required, ['value']);
  const rendered = h.getTool.output.render({}, { value: SECRET });
  assert.deepEqual(rendered, [{ type: 'text', text: JSON.stringify({ value: SECRET }) }]);
  const waitRendered = h.requestTool.output.render({}, { status: 'waiting', message: CREDENTIAL_WAITING_MESSAGE });
  assert.deepEqual(JSON.parse(waitRendered[0].text), { status: 'waiting', message: CREDENTIAL_WAITING_MESSAGE });
  // Ref grammar mirrors the Host credentials RPC.
  assert.equal(isValidCredentialRef('GITHUB_TOKEN'), true);
  assert.equal(isValidCredentialRef('bad ref!'), false);
  assert.equal(isValidCredentialRef(''), false);
  assert.equal(isValidCredentialRef(null), false);
});

/* -------------------------------------------------------------------------- */
/* voice_get_credential                                                       */
/* -------------------------------------------------------------------------- */

test('A1 concertante_backend_get_credential refuses with ONE uniform text when the opt-in switch is off, ref unknown/unconfigured/invalid, or resolver fails — never leaks value or existence', async () => {
  const agent = { id: 'agent:s1', sessionId: 's1', session: { id: 's1', sessionId: 's1' } };
  const exec = execFor(agent, 'call-deny-1');

  // 1. saved value exists, but the per-ref opt-in is off → refusal
  {
    const h = makeDirect({ settings: { credentials: { [REF]: { allowBackendModelRead: false } } } });
    await assert.rejects(() => h.getTool.execute({ ref: REF }, exec), (error) => {
      assert.equal(error.message, CREDENTIAL_REFUSAL_TEXT);
      assert.equal(error.message.includes(REF), false, 'refusal must not echo the ref');
      return true;
    });
    assert.equal(h.reads.length, 0, 'a refused read must not signal onCredentialRead');
    assert.equal(JSON.stringify(h.audit.logs).includes(SECRET), false);
    const info = h.audit.infos();
    assert.equal(info.length, 1);
    assert.equal(info[0].message.includes(CREDENTIAL_AUDIT_MESSAGE), true);
    assert.equal(info[0].meta.tool, GET);
    assert.equal(info[0].meta.ref, REF);
    assert.equal(info[0].meta.outcome, 'refused');
    assert.equal(info[0].meta.at, h.now());
    assert.deepEqual(info[0].meta.caller, { agentId: 'agent:s1', sessionId: 's1', callId: 'call-deny-1', rootCallId: 'call-deny-1' });
    assert.equal(JSON.stringify(info).includes(SECRET), false);
  }

  // 2. no settings entry at all (unknown ref) → same refusal
  {
    const h = makeDirect({ settings: { credentials: {} } });
    await assert.rejects(() => h.getTool.execute({ ref: 'UNKNOWN_REF' }, exec), { message: CREDENTIAL_REFUSAL_TEXT });
  }

  // 3. allowBackendModelRead true, but nothing stored (resolve → undefined) → same refusal
  {
    const h = makeDirect({ settings: { credentials: { [REF]: { allowBackendModelRead: true } } }, vault: new Map() });
    await assert.rejects(() => h.getTool.execute({ ref: REF }, exec), { message: CREDENTIAL_REFUSAL_TEXT });
    const info = h.audit.infos();
    assert.equal(info.at(-1).meta.outcome, 'refused');
    assert.equal(info.at(-1).meta.detail, 'not-configured');
    assert.equal(JSON.stringify(h.audit.logs).includes(SECRET), false);
  }

  // 4. allow true + empty-string resolved value → refusal
  {
    const h = makeDirect({
      settings: { credentials: { [REF]: { allowBackendModelRead: true } } },
      credentials: { resolve: async () => ({ value: '' }) },
    });
    await assert.rejects(() => h.getTool.execute({ ref: REF }, exec), { message: CREDENTIAL_REFUSAL_TEXT });
  }

  // 5. resolver throws (error text contains the secret) → uniform refusal, error text not logged/returned
  {
    const h = makeDirect({
      settings: { credentials: { [REF]: { allowBackendModelRead: true } } },
      credentials: { resolve: async () => { throw new Error(`decrypt failed for ${SECRET}`); } },
    });
    await assert.rejects(() => h.getTool.execute({ ref: REF }, exec), { message: CREDENTIAL_REFUSAL_TEXT });
    assert.equal(JSON.stringify(h.audit.logs).includes(SECRET), false);
    assert.equal(h.audit.infos().at(-1).meta.detail, 'resolve-failed');
  }

  // 6. credentials service missing entirely → refusal
  {
    const h = makeDirect({ settings: { credentials: { [REF]: { allowBackendModelRead: true } } }, credentials: undefined });
    await assert.rejects(() => h.getTool.execute({ ref: REF }, exec), { message: CREDENTIAL_REFUSAL_TEXT });
  }

  // 7. invalid / missing / non-string refs → same refusal, never a different message
  {
    const h = makeDirect({ settings: { credentials: { [REF]: { allowBackendModelRead: true } } } });
    for (const args of [{}, { ref: '' }, { ref: 'bad ref!' }, { ref: 'a'.repeat(129) }, { ref: 42 }, { ref: null }, { ref: { $ne: null } }]) {
      await assert.rejects(() => h.getTool.execute(args, exec), { message: CREDENTIAL_REFUSAL_TEXT }, JSON.stringify(args));
    }
    // args omitted entirely → exec.arguments fallback (also missing) → refusal
    await assert.rejects(() => h.getTool.execute(undefined, execFor(agent, 'c2', GET, {})), { message: CREDENTIAL_REFUSAL_TEXT });
    // An inherited (prototype) settings entry must never authorise a read.
    const inherited = Object.create({ [REF]: { allowBackendModelRead: true } });
    const proto = makeDirect({ settings: { credentials: inherited }, getSettings: () => ({ credentials: inherited }) });
    await assert.rejects(() => proto.getTool.execute({ ref: REF }, exec), { message: CREDENTIAL_REFUSAL_TEXT });
  }

  // 8. MOSS_LIVE_API_KEY is ALWAYS refused — even if settings/vault claim it is allowed.
  {
    const h = makeDirect({
      settings: { credentials: { [MOSS_KEY_REF]: { allowBackendModelRead: true } } },
      vault: new Map([[MOSS_KEY_REF, API_KEY]]),
    });
    await assert.rejects(() => h.getTool.execute({ ref: MOSS_KEY_REF }, exec), (error) => {
      assert.equal(error.message, CREDENTIAL_REFUSAL_TEXT);
      assert.equal(error.message.includes(API_KEY), false);
      return true;
    });
    assert.equal(h.reads.length, 0);
    const info = h.audit.infos().at(-1);
    assert.equal(info.meta.ref, MOSS_KEY_REF);
    assert.equal(info.meta.outcome, 'refused');
    assert.equal(info.meta.detail, 'moss-key');
    assert.equal(JSON.stringify(h.audit.logs).includes(API_KEY), false);
  }
});

test('A1 concertante_backend_get_credential returns {value} only when allowBackendModelRead===true and a value is stored; toggling applies live; audit has ref+caller+time but never the value', async () => {
  const settings = { credentials: { [REF]: { allowBackendModelRead: true } } };
  const h = makeDirect({ settings });
  // Real rc.4 Agent shape: Agent.id IS the session id; session.id is the Session.
  const agent = { id: 'sess-42', session: { id: 'sess-42' } };
  const exec = execFor(agent, 'call-allow-1');

  const result = await h.getTool.execute({ ref: REF }, exec);
  assert.deepEqual(result, { value: SECRET });
  assert.deepEqual(h.reads, [REF], 'successful read tells the Host to clear its reminder');
  // The model-facing renderer carries the canonical {value} JSON.
  const rendered = h.getTool.output.render({ ref: REF }, result);
  assert.deepEqual(JSON.parse(rendered[0].text), { value: SECRET });

  const info = h.audit.infos();
  assert.equal(info.length, 1);
  assert.equal(info[0].meta.audit, 'credential');
  assert.equal(info[0].meta.tool, GET);
  assert.equal(info[0].meta.ref, REF);
  assert.equal(info[0].meta.outcome, 'allowed');
  assert.equal(info[0].meta.at, h.now());
  assert.deepEqual(info[0].meta.caller, { agentId: 'sess-42', sessionId: 'sess-42', callId: 'call-allow-1', rootCallId: 'call-allow-1' });
  assert.match(info[0].message, /tool=concertante_backend_get_credential/);
  assert.match(info[0].message, /ref=GITHUB_TOKEN/);
  assert.match(info[0].message, /agent=sess-42/);
  assert.match(info[0].message, /session=sess-42/);
  assert.match(info[0].message, new RegExp(`at=${h.now()}`));
  // THE invariant: the plaintext never appears in any log (message or meta).
  assert.equal(JSON.stringify(h.audit.logs).includes(SECRET), false);
  assert.equal(JSON.stringify(h.audit.logs).includes(API_KEY), false);

  // Live toggle: turning the per-ref switch off refuses immediately; other refs unaffected.
  settings.credentials[REF].allowBackendModelRead = false;
  await assert.rejects(() => h.getTool.execute({ ref: REF }, exec), { message: CREDENTIAL_REFUSAL_TEXT });
  settings.credentials.BANK_PIN = { allowBackendModelRead: true };
  h.vault.set('BANK_PIN', '9999');
  assert.deepEqual(await h.getTool.execute({ ref: 'BANK_PIN' }, exec), { value: '9999' });
  // Per-ref isolation: GITHUB_TOKEN still refused while BANK_PIN is readable.
  await assert.rejects(() => h.getTool.execute({ ref: REF }, exec), { message: CREDENTIAL_REFUSAL_TEXT });

  // A plain string returned by the credentials port is accepted too.
  const plain = makeDirect({
    settings: { credentials: { [REF]: { allowBackendModelRead: true } } },
    credentials: { resolve: async () => SECRET },
  });
  assert.deepEqual(await plain.getTool.execute({ ref: REF }, exec), { value: SECRET });
  // exec.arguments fallback when args is undefined.
  assert.deepEqual(await plain.getTool.execute(undefined, execFor(agent, 'call-allow-2', GET, { ref: REF })), { value: SECRET });

  // Caller extraction: absent agent / partial shapes never throw.
  assert.deepEqual(credentialCallerOf({ callId: 'c', rootCallId: 'r' }), { callId: 'c', rootCallId: 'r' });
  assert.deepEqual(credentialCallerOf(undefined), {});
  assert.deepEqual(credentialCallerOf({ agent: { id: 's1', session: { id: 's1' } } }), { agentId: 's1', sessionId: 's1' });
  assert.deepEqual(credentialCallerOf({ agent: { id: 'agent:x', sessionId: 's9' } }), { agentId: 'agent:x', sessionId: 's9' });
});

/* -------------------------------------------------------------------------- */
/* voice_request_credential                                                   */
/* -------------------------------------------------------------------------- */

test('A1 concertante_backend_request_credential returns the fixed waiting shape, pushes a scrubbed reminder+caller and audits ref+reason+caller without any value', async () => {
  const agent = { id: 'agent:s1', sessionId: 's1', session: { id: 's1', sessionId: 's1' } };
  const scrub = (text) => text.split(SECRET).join('<redacted>');
  const h = makeDirect({
    settings: { credentials: {} },
    vault: new Map([[REF, SECRET]]),
    scrub,
  });
  const exec = execFor(agent, 'call-req-1', REQUEST);
  const reason = `登录 GitHub 需要密码 ${SECRET}`;
  const result = await h.requestTool.execute({ ref: REF, reason }, exec);
  assert.deepEqual(result, { status: 'waiting', message: '已通知用户在手机/设置页录入，请稍后重试' });
  assert.equal(result.message, CREDENTIAL_WAITING_MESSAGE);
  // The model-facing renderer is exactly the fixed JSON object.
  assert.deepEqual(JSON.parse(h.requestTool.output.render({}, result)[0].text), { status: 'waiting', message: CREDENTIAL_WAITING_MESSAGE });

  // Reminder payload: ref + scrubbed reason + caller, never a value.
  assert.equal(h.reminders.length, 1);
  assert.deepEqual(h.reminders[0], {
    ref: REF,
    reason: '登录 GitHub 需要密码 <redacted>',
    caller: { agentId: 'agent:s1', sessionId: 's1', callId: 'call-req-1', rootCallId: 'call-req-1' },
  });
  assert.equal(JSON.stringify(h.reminders).includes(SECRET), false);

  // Audit: ref + scrubbed reason + caller + time; never the value.
  const info = h.audit.infos();
  assert.equal(info.length, 1);
  assert.equal(info[0].meta.audit, 'credential');
  assert.equal(info[0].meta.tool, REQUEST);
  assert.equal(info[0].meta.ref, REF);
  assert.equal(info[0].meta.outcome, 'requested');
  assert.equal(info[0].meta.reason, '登录 GitHub 需要密码 <redacted>');
  assert.equal(info[0].meta.at, h.now());
  assert.deepEqual(info[0].meta.caller, { agentId: 'agent:s1', sessionId: 's1', callId: 'call-req-1', rootCallId: 'call-req-1' });
  assert.match(info[0].message, /tool=concertante_backend_request_credential/);
  assert.match(info[0].message, /ref=GITHUB_TOKEN/);
  assert.match(info[0].message, /reason=登录 GitHub 需要密码 <redacted>/);
  assert.equal(JSON.stringify(h.audit.logs).includes(SECRET), false);

  // A reason containing only a secret is fully scrubbed before push/audit; long reasons are clamped.
  const long = makeDirect({ scrub, vault: new Map([[REF, SECRET]]) });
  const onlySecret = await long.requestTool.execute({ ref: REF, reason: SECRET }, execFor(agent, 'c-r2', REQUEST));
  assert.deepEqual(onlySecret, { status: 'waiting', message: CREDENTIAL_WAITING_MESSAGE });
  assert.equal(long.reminders[0].reason, '<redacted>');
  assert.equal(JSON.stringify(long.audit.logs).includes(SECRET), false);
  const longReason = 'x'.repeat(2000);
  await long.requestTool.execute({ ref: REF, reason: longReason }, execFor(agent, 'c-r3', REQUEST));
  assert.ok(long.reminders[1].reason.length <= 500, `reason must be clamped, got ${long.reminders[1].reason.length}`);
  assert.equal(long.reminders[1].reason.endsWith('…'), true);

  // Fixed return even when the reminder sink throws (the model polls voice_get_credential itself).
  const broken = makeDirect({ requestCredential: () => { throw new Error(`sink exploded ${SECRET}`); }, logger: makeAudit().logger });
  const brokenResult = await broken.requestTool.execute({ ref: REF, reason: 'need it' }, exec);
  assert.deepEqual(brokenResult, { status: 'waiting', message: CREDENTIAL_WAITING_MESSAGE });

  // args fallback via exec.arguments.
  const fallback = makeDirect();
  assert.deepEqual(await fallback.requestTool.execute(undefined, execFor(agent, 'c-r4', REQUEST, { ref: REF, reason: 'need it' })), {
    status: 'waiting',
    message: CREDENTIAL_WAITING_MESSAGE,
  });
  assert.equal(fallback.reminders.length, 1);

  // MOSS key / invalid ref / missing reason → refused BEFORE any reminder; still audited.
  const denied = makeDirect();
  await assert.rejects(() => denied.requestTool.execute({ ref: MOSS_KEY_REF, reason: 'give me the MOSS key' }, exec), { message: CREDENTIAL_REQUEST_REFUSED_TEXT });
  await assert.rejects(() => denied.requestTool.execute({ ref: 'bad ref!', reason: 'x' }, exec), { message: CREDENTIAL_REQUEST_REFUSED_TEXT });
  await assert.rejects(() => denied.requestTool.execute({ ref: REF, reason: '' }, exec), /reason/);
  await assert.rejects(() => denied.requestTool.execute({ ref: REF }, exec), /reason/);
  assert.equal(denied.reminders.length, 0);
  assert.equal(denied.audit.infos().length, 4);
  assert.deepEqual(denied.audit.infos().map((entry) => entry.meta.outcome), ['refused', 'refused', 'refused', 'refused']);
});

/* -------------------------------------------------------------------------- */
/* Manager wiring                                                             */
/* -------------------------------------------------------------------------- */

test('A1 manager registers both tools globally via ctx.tools.register at apply, enforces settings.credentials live, and unregisters on dispose', async () => {
  await withTempDir(async (dir) => {
    const dsh = createMockDsh(mockOptions());
    const fake = createFakeHost(dsh);
    const store = new JsonStore({ dataDir: dir });
    const manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      logger: fake.ctx.logger,
      createToolRegistry: () => new MockToolRegistry(),
      now: () => 1_800_000_000_000,
    });
    try {
      await manager.ensureReady();
      // Registered on the Host ctx.tools (global backend tools), not per-Agent visible sets.
      assert.equal(dsh.tools.definitions.has(GET), true);
      assert.equal(dsh.tools.definitions.has(REQUEST), true);
      const registeredNames = dsh.tools.registerCalls.map((tool) => tool.name);
      assert.deepEqual(registeredNames, [GET, REQUEST]);
      const state0 = await manager.getState();
      assert.equal(state0.credentialToolsAvailable, true);
      assert.deepEqual(state0.pendingCredentialRequests, []);

      const agent = dsh.agent('s1');
      const dispatch = (name, args, options) => dispatchTool(dsh, agent, name, args, options);

      // Saved credential, opt-in OFF (default) → refusal through the real manager/tool.
      await manager.setCredential(REF, SECRET);
      const denied = await dispatch(GET, { ref: REF }, { callId: 'call-m-1' });
      assert.equal(denied.ok, false);
      assert.equal(denied.error.message, CREDENTIAL_REFUSAL_TEXT);

      // Enable the per-ref switch → plaintext is returned; audit logs carry caller/time but no value.
      const toggled = await manager.toggleBackendRead(REF, true);
      assert.equal(toggled.allowBackendModelRead, true);
      const allowed = await dispatch(GET, { ref: REF }, { callId: 'call-m-2' });
      assert.equal(allowed.ok, true, JSON.stringify(allowed));
      assert.deepEqual(allowed.value, { value: SECRET });
      const rendered = dsh.tools.definitions.get(GET).output.render({ ref: REF }, allowed.value);
      assert.deepEqual(JSON.parse(rendered[0].text), { value: SECRET });

      const auditInfos = fake.logs
        .filter((entry) => entry.level === 'info')
        .map((entry) => entry.args)
        .filter((args) => args[1] && args[1].audit === 'credential');
      const allowedAudit = auditInfos.find((args) => args[1].outcome === 'allowed');
      assert.ok(allowedAudit, 'an allowed read must emit a logger.info audit line');
      assert.equal(allowedAudit[1].tool, GET);
      assert.equal(allowedAudit[1].ref, REF);
      assert.equal(allowedAudit[1].at, 1_800_000_000_000);
      assert.deepEqual(allowedAudit[1].caller, { agentId: 'agent:s1', sessionId: 's1', callId: 'call-m-2', rootCallId: 'call-m-2' });
      assert.equal(typeof allowedAudit[0], 'string');
      assert.match(allowedAudit[0], /credential audit/);
      assert.equal(JSON.stringify(fake.logs).includes(SECRET), false, 'no log line/meta may contain the plaintext');
      // Persisted settings only hold the ref + flag, never the value.
      const settingsFile = await readFile(path.join(dir, 'settings.json'), 'utf8');
      assert.equal(settingsFile.includes(SECRET), false);
      assert.equal(settingsFile.includes(API_KEY), false);

      // MOSS key can never be enabled or read, even though ctx.credentials holds it.
      await assert.rejects(() => manager.toggleBackendRead(MOSS_KEY_REF, true), /MOSS/);
      const mossDenied = await dispatch(GET, { ref: MOSS_KEY_REF }, { callId: 'call-m-3' });
      assert.equal(mossDenied.ok, false);
      assert.equal(mossDenied.error.message, CREDENTIAL_REFUSAL_TEXT);
      assert.equal(JSON.stringify(mossDenied).includes(API_KEY), false);

      // Turning the switch back off refuses again immediately; deleting also refuses.
      await manager.toggleBackendRead(REF, false);
      assert.equal((await dispatch(GET, { ref: REF }, { callId: 'call-m-4' })).ok, false);
      await manager.deleteCredential(REF);
      assert.equal((await dispatch(GET, { ref: REF }, { callId: 'call-m-5' })).ok, false);
    } finally {
      await manager.dispose();
    }
    // dispose() unregisters both global tools.
    assert.equal(dsh.tools.definitions.has(GET), false);
    assert.equal(dsh.tools.definitions.has(REQUEST), false);
  });
});

test('A1 manager reminders: pendingCredentialRequests/state/onCredentialRequest/remoteNotifier; per-ref dedupe with stable requestId and throttled re-push; cleared on save/read/toggle/dismiss/TTL/dispose', async () => {
  await withTempDir(async (dir) => {
    const dsh = createMockDsh(mockOptions());
    const fake = createFakeHost(dsh);
    const store = new JsonStore({ dataDir: dir });
    let clock = 1_800_000_100_000;
    let uuidSeq = 0;
    const manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      logger: fake.ctx.logger,
      createToolRegistry: () => new MockToolRegistry(),
      now: () => clock,
      randomUUID: () => `id-${++uuidSeq}`,
      credentialReminderIntervalMs: 30_000,
      credentialReminderTtlMs: 600_000,
    });
    try {
      await manager.ensureReady();
      // Save the password (opt-in off) so the Host knows the active secret to scrub.
      await manager.setCredential(REF, SECRET);
      const agent = dsh.agent('s1');
      const pushedNotices = [];
      const remoteNotices = [];
      manager.onCredentialRequest((notice) => pushedNotices.push(notice));
      manager.setRemoteNotifier((notice) => remoteNotices.push(notice));

      const ask = (args, callId) => dispatchTool(dsh, agent, REQUEST, args, { callId });
      const reason = `需要登录 GitHub 的密码 ${SECRET}`;
      const first = await ask({ ref: REF, reason }, 'call-cred-1');
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.deepEqual(first.value, { status: 'waiting', message: '已通知用户在手机/设置页录入，请稍后重试' });
      assert.deepEqual(dsh.tools.definitions.get(REQUEST).output.render({}, first.value), [
        { type: 'text', text: JSON.stringify({ status: 'waiting', message: CREDENTIAL_WAITING_MESSAGE }) },
      ]);

      assert.equal(pushedNotices.length, 1);
      assert.equal(remoteNotices.length, 1);
      assert.equal(remoteNotices[0].type, 'credential-request');
      assert.deepEqual(remoteNotices[0].request, pushedNotices[0]);
      const notice = pushedNotices[0];
      assert.equal(notice.requestId, 'cred_id-1');
      assert.equal(notice.ref, REF);
      assert.equal(notice.reason, '需要登录 GitHub 的密码 <redacted>');
      assert.equal(notice.createdAt, clock);
      assert.equal(notice.lastRequestedAt, clock);
      assert.equal(notice.notifyCount, 1);
      assert.deepEqual(notice.caller, { agentId: 'agent:s1', sessionId: 's1', callId: 'call-cred-1', rootCallId: 'call-cred-1' });
      assert.equal(JSON.stringify(pushedNotices).includes(SECRET), false, 'reminder must never contain the value');
      assert.equal(JSON.stringify(remoteNotices).includes(SECRET), false);

      // Visible through pendingCredentialRequests() and the state RPC snapshot.
      assert.deepEqual(manager.pendingCredentialRequests(), [notice]);
      const state = await manager.getState();
      assert.deepEqual(state.pendingCredentialRequests, [notice]);

      // Audit: ref + scrubbed reason + caller, outcome requested, never the value.
      const audits = fake.logs
        .filter((entry) => entry.level === 'info')
        .map((entry) => entry.args)
        .filter((args) => args[1] && args[1].audit === 'credential');
      const requestedAudit = audits.find((args) => args[1].tool === REQUEST);
      assert.ok(requestedAudit);
      assert.equal(requestedAudit[1].ref, REF);
      assert.equal(requestedAudit[1].outcome, 'requested');
      assert.equal(requestedAudit[1].reason, '需要登录 GitHub 的密码 <redacted>');
      assert.deepEqual(requestedAudit[1].caller, { agentId: 'agent:s1', sessionId: 's1', callId: 'call-cred-1', rootCallId: 'call-cred-1' });
      assert.equal(JSON.stringify(fake.logs).includes(SECRET), false, 'audit logs must not contain the plaintext');
      assert.equal(JSON.stringify(fake.logs).includes(API_KEY), false);

      // Polling retry inside the throttle window — a real retry is a NEW tool call with a NEW callId.
      // Fixed return, no new push, same requestId, lastRequestedAt/caller updated.
      clock += 1_000;
      const second = await ask({ ref: REF, reason }, 'call-cred-1b');
      assert.equal(second.ok, true);
      assert.deepEqual(second.value, first.value);
      assert.equal(pushedNotices.length, 1, 'identical retry within the throttle window must not re-push');
      assert.equal(remoteNotices.length, 1);
      const pendingAfterRetry = manager.pendingCredentialRequests();
      assert.equal(pendingAfterRetry.length, 1);
      assert.equal(pendingAfterRetry[0].requestId, notice.requestId);
      assert.equal(pendingAfterRetry[0].notifyCount, 1);
      assert.equal(pendingAfterRetry[0].lastRequestedAt, clock);
      assert.equal(pendingAfterRetry[0].caller.callId, 'call-cred-1b', 'the reminder tracks the latest caller for audit/UI');

      // After the interval, the same request re-pushes with the SAME requestId and bumped notifyCount.
      clock += 30_000;
      const third = await ask({ ref: REF, reason }, 'call-cred-1c');
      assert.equal(third.ok, true);
      assert.equal(pushedNotices.length, 2);
      assert.equal(pushedNotices[1].requestId, notice.requestId);
      assert.equal(pushedNotices[1].notifyCount, 2);
      assert.equal(pushedNotices[1].lastRequestedAt, clock);
      assert.equal(pushedNotices[1].caller.callId, 'call-cred-1c');

      // A changed reason (or caller) pushes immediately, still one pending entry per ref.
      clock += 100;
      await ask({ ref: REF, reason: '需要填 GitHub 登录表单' }, 'call-cred-2');
      assert.equal(pushedNotices.length, 3);
      assert.equal(pushedNotices[2].requestId, notice.requestId);
      assert.equal(pushedNotices[2].reason, '需要填 GitHub 登录表单');
      assert.equal(pushedNotices[2].notifyCount, 3);
      assert.equal(manager.pendingCredentialRequests().length, 1);

      // A second ref gets its own reminder + requestId.
      clock += 100;
      const other = await ask({ ref: 'BANK_PIN', reason: '需要支付密码' }, 'call-cred-3');
      assert.equal(other.ok, true);
      assert.equal(manager.pendingCredentialRequests().length, 2);
      const pinNotice = manager.pendingCredentialRequests().find((item) => item.ref === 'BANK_PIN');
      assert.ok(pinNotice);
      assert.notEqual(pinNotice.requestId, notice.requestId);

      // Saving a value for the ref answers its reminder; other refs stay pending.
      await manager.setCredential(REF, 'new-value-123');
      assert.deepEqual(manager.pendingCredentialRequests().map((item) => item.ref), ['BANK_PIN']);

      // Read success clears that ref's reminder (enable read without going through toggleBackendRead).
      await manager.setCredential('BANK_PIN', '9999');
      await ask({ ref: 'BANK_PIN', reason: '需要支付密码' }, 'call-cred-4');
      assert.equal(manager.pendingCredentialRequests().some((item) => item.ref === 'BANK_PIN'), true);
      await manager.updateSettings({ credentials: { [REF]: { allowBackendModelRead: true }, BANK_PIN: { allowBackendModelRead: true } } });
      const readBack = await dispatchTool(dsh, agent, GET, { ref: 'BANK_PIN' }, { callId: 'call-cred-5' });
      assert.equal(readBack.ok, true, JSON.stringify(readBack));
      assert.deepEqual(readBack.value, { value: '9999' });
      assert.deepEqual(manager.pendingCredentialRequests(), []);
      assert.equal(manager.pendingCredentialRequests().length, 0);

      // Toggling "backend readable" on clears that ref's pending reminder too.
      await ask({ ref: REF, reason: '还要再填一次' }, 'call-cred-6');
      assert.equal(manager.pendingCredentialRequests().some((item) => item.ref === REF), true);
      await manager.toggleBackendRead(REF, true);
      assert.equal(manager.pendingCredentialRequests().some((item) => item.ref === REF), false);

      // Explicit dismiss (UI hook).
      await ask({ ref: 'OTHER_SECRET', reason: '需要另一个密钥' }, 'call-cred-7');
      assert.equal(manager.pendingCredentialRequests().length, 1);
      assert.equal(manager.dismissCredentialRequest('OTHER_SECRET'), true);
      assert.equal(manager.dismissCredentialRequest('OTHER_SECRET'), false);
      assert.deepEqual(manager.pendingCredentialRequests(), []);

      // TTL: an unanswered reminder expires after credentialReminderTtlMs without a new request.
      await ask({ ref: 'TTL_SECRET', reason: '需要录入' }, 'call-cred-8');
      assert.equal(manager.pendingCredentialRequests().length, 1);
      clock += 600_001;
      assert.deepEqual(manager.pendingCredentialRequests(), []);
      assert.equal(manager.pendingCredentialRequests().length, 0);

      // All audit entries for the request tool never carried a value.
      assert.equal(JSON.stringify(fake.logs).includes(SECRET), false);
      assert.equal(JSON.stringify(fake.logs).includes('9999'), false, 'a short credential value must not be logged either');
    } finally {
      await manager.dispose();
    }
    assert.deepEqual(manager.pendingCredentialRequests(), [], 'dispose clears pending reminders');
  });
});

test('A1 manager: audit timestamps/caller ids survive a sessionAgent caller; disposed manager clears reminders and refuses reads', async () => {
  await withTempDir(async (dir) => {
    const dsh = createMockDsh(mockOptions());
    const fake = createFakeHost(dsh);
    const store = new JsonStore({ dataDir: dir });
    let clock = 1_800_000_200_000;
    const manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      logger: fake.ctx.logger,
      createToolRegistry: () => new MockToolRegistry(),
      now: () => clock,
      randomUUID: () => 'fixed',
    });
    await manager.ensureReady();
    await manager.setCredential(REF, SECRET, true);
    const agent = { id: 'agent:custom', sessionId: 's1', session: { id: 's1', sessionId: 's1' } };
    const capturedGet = dsh.tools.definitions.get(GET);
    const directGet = await capturedGet.execute(
      { ref: REF },
      { name: GET, arguments: { ref: REF }, callId: 'call-x1', rootCallId: 'root-x1', agent },
    );
    assert.deepEqual(directGet, { value: SECRET });
    const audits = fake.logs.filter((entry) => entry.level === 'info').map((entry) => entry.args).filter((args) => args[1]?.audit === 'credential');
    const allowed = audits.find((args) => args[1].outcome === 'allowed');
    assert.ok(allowed);
    assert.deepEqual(allowed[1].caller, { agentId: 'agent:custom', sessionId: 's1', callId: 'call-x1', rootCallId: 'root-x1' });
    assert.equal(allowed[1].at, clock);

    // Reminder is cleared by dispose; reads after dispose are refused even if a captured definition is invoked.
    const captured = dsh.tools.definitions.get(REQUEST);
    await dispatchTool(dsh, agent, REQUEST, { ref: 'LATE_SECRET', reason: 'late' }, { callId: 'call-x2' });
    assert.equal(manager.pendingCredentialRequests().length, 1);
    await manager.dispose();
    assert.deepEqual(manager.pendingCredentialRequests(), []);
    await assert.rejects(() => capturedGet.execute({ ref: REF }, execFor(agent, 'call-x3')), { message: CREDENTIAL_REFUSAL_TEXT });
    assert.deepEqual(await captured.execute({ ref: 'LATE_SECRET', reason: 'late' }, execFor(agent, 'call-x4', REQUEST)), {
      status: 'waiting',
      message: CREDENTIAL_WAITING_MESSAGE,
    });
    assert.deepEqual(manager.pendingCredentialRequests(), [], 'a disposed manager never records new reminders');
  });
});
