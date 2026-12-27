import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTsSourceImports } from './helpers/mock-dsh.mjs';

// src/*.ts uses `.js` relative specifiers; register the same resolve hook the
// other source-importing tests use before importing tools.ts directly.
registerTsSourceImports();
const tools = await import('../src/sessions/tools.ts');
const {
  dsh_session_create,
  applySessionCreatePermission,
  SESSION_CREATE_PERMISSION_MODE,
} = tools;

/**
 * Minimal fake host ctx for concertante_voice_session_create:
 * one whitelisted non-blank session (s1) in one workspace (ws-1 -> D:\work\proj),
 * plus a sessionController.create that mints the blank new session.
 */
function makeHarness(options = {}) {
  const createdId = options.createdId ?? 'sess-new-perm-0001';
  const allowed = ['s1'];
  const createdRows = new Map([
    ['s1', {
      sessionId: 's1',
      agentAvailable: true,
      updatedAt: 1000,
      running: false,
      blank: false,
      cwd: 'D:\\work\\proj',
      projections: { values: { title: '已有会话' } },
    }],
  ]);
  const workspaces = [{ id: 'ws-1', path: 'D:\\work\\proj', title: 'Proj', sessionIds: ['s1'] }];
  const calls = { create: [], list: 0, setTarget: [] };
  const ctx = {
    sessions: {
      async list() {
        calls.list += 1;
        return { items: [...createdRows.values()] };
      },
      async create(request) {
        calls.create.push(structuredClone(request));
        if (typeof options.onCreate === 'function') return options.onCreate(request, ctx);
        createdRows.set(createdId, {
          sessionId: createdId,
          agentAvailable: true,
          updatedAt: 2000,
          running: false,
          blank: true,
          cwd: 'D:\\work\\proj',
          projections: { values: {} },
        });
        const ws = workspaces.find((w) => w.id === request.workspaceId);
        if (ws && !ws.sessionIds.includes(createdId)) ws.sessionIds.unshift(createdId);
        return { sessionId: createdId };
      },
    },
    workspaces: {
      list: async () => workspaces,
      archivedSessionIds: [],
    },
    titles: { readTitleSnapshots: async () => [] },
    settings: {
      getAllowedSessionIds: () => [...allowed],
      addAllowedSession: (id) => {
        if (!allowed.includes(id)) allowed.push(id);
      },
      getCurrentTarget: () => 's1',
      setCurrentTarget: (id) => {
        calls.setTarget.push(id);
      },
    },
    now: () => 1700000000000,
  };
  return { ctx, calls, rows: createdRows, allowed, createdId };
}

/** Fake permission port shaped like DSH PermissionPresetService {names, setPreset}. */
function makePermissions(options = {}) {
  const calls = [];
  const applied = new Map();
  const names = options.names ?? ['workspace-write', 'danger-full-access', 'auto'];
  return {
    calls,
    applied,
    get names() {
      if (options.namesError) throw new Error('preset names unavailable');
      return names;
    },
    setPreset(request) {
      calls.push({ ...request });
      if (typeof options.onSet === 'function') return options.onSet(request, applied);
      if (options.throwAll) throw new Error('permission write failed');
      if (request.preset === 'auto' && options.throwAuto) throw new Error('unknown preset "auto"');
      applied.set(request.sessionId, request.preset);
      return { currentValue: request.preset };
    },
  };
}

const AUTO_NOTE = '权限模式：自动审查。';
const WORKSPACE_NOTE = '权限模式：工作区内修改（自动审查不可用）。';
const DEFAULT_NOTE = '权限模式：沿用会话默认（自动审查与工作区内修改均未能显式设置）。';

function assertOriginalSuccessSentenceFirst(out, harness) {
  const prefix = `已新建会话并自动加入白名单：sessionId=${harness.createdId}，工作区=proj。`;
  assert.equal(out.startsWith(prefix), true, `original success sentence must stay verbatim at the front; got: ${out}`);
}

test('auto available: sets auto on the freshly created session only and appends the auto note after the original success sentence', async () => {
  const harness = makeHarness();
  const permissions = makePermissions();
  harness.ctx.permissions = permissions;

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.includes('可立即调用 concertante_voice_session_select 选择它（选会话不会自动派发任务）。'), true);
  assert.equal(out.endsWith(AUTO_NOTE), true, `expected auto note at the end; got: ${out}`);

  // Only the new session id is ever passed to the permission port.
  assert.deepEqual(permissions.calls, [{ sessionId: harness.createdId, preset: 'auto' }]);
  assert.equal(permissions.applied.get(harness.createdId), 'auto');
  assert.equal(permissions.applied.has('s1'), false);
  // The whitelist got the new session; the previous target session is untouched.
  assert.deepEqual(harness.allowed, ['s1', harness.createdId]);
  assert.equal(harness.calls.setTarget.length, 0);
  // Session create request is unchanged: only workspaceId.
  assert.deepEqual(harness.calls.create, [{ workspaceId: 'ws-1' }]);
});

test('auto unavailable (preset names lacks auto): degrades explicitly to workspace-write without trying auto', async () => {
  const harness = makeHarness();
  const permissions = makePermissions({ names: ['workspace-write', 'danger-full-access'] });
  harness.ctx.permissions = permissions;

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(WORKSPACE_NOTE), true, `expected workspace-write fallback note; got: ${out}`);
  assert.deepEqual(permissions.calls, [{ sessionId: harness.createdId, preset: 'workspace-write' }]);
  assert.equal(permissions.applied.get(harness.createdId), 'workspace-write');
  assert.equal(permissions.applied.has('s1'), false);
  assert.deepEqual(harness.allowed, ['s1', harness.createdId]);
  assert.equal(harness.calls.setTarget.length, 0);
});

test('setting auto throws: creation still succeeds, falls back to workspace-write', async () => {
  const harness = makeHarness();
  const permissions = makePermissions({ throwAuto: true });
  harness.ctx.permissions = permissions;

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(WORKSPACE_NOTE), true, `expected workspace-write fallback note; got: ${out}`);
  assert.deepEqual(
    permissions.calls.map((call) => call.preset),
    ['auto', 'workspace-write'],
  );
  assert.equal(permissions.calls.every((call) => call.sessionId === harness.createdId), true);
  assert.equal(permissions.applied.get(harness.createdId), 'workspace-write');
  assert.equal(harness.allowed.includes(harness.createdId), true);
  assert.equal(harness.rows.has(harness.createdId), true);
});

test('both auto and the workspace-write fallback throw: creation still succeeds and the note says the default was kept', async () => {
  const harness = makeHarness();
  const permissions = makePermissions({ throwAll: true });
  harness.ctx.permissions = permissions;

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(DEFAULT_NOTE), true, `expected default-kept note; got: ${out}`);
  assert.deepEqual(
    permissions.calls.map((call) => call.preset),
    ['auto', 'workspace-write'],
  );
  assert.equal(permissions.applied.size, 0);
  assert.deepEqual(harness.allowed, ['s1', harness.createdId]);
  assert.equal(harness.calls.setTarget.length, 0);
});

test('missing permission port: creation still succeeds, degrades without throwing', async () => {
  const harness = makeHarness();

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(DEFAULT_NOTE), true, `expected default-kept fallback note; got: ${out}`);
  assert.deepEqual(harness.allowed, ['s1', harness.createdId]);
  assert.equal(harness.calls.setTarget.length, 0);
});

test('malformed/throwing permission port is consumed defensively: names getter throws -> explicit workspace-write fallback', async () => {
  const harness = makeHarness();
  const permissions = makePermissions({ namesError: true });
  harness.ctx.permissions = permissions;

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(WORKSPACE_NOTE), true, `expected workspace-write fallback note; got: ${out}`);
  assert.deepEqual(permissions.calls, [{ sessionId: harness.createdId, preset: 'workspace-write' }]);
});

test('a switch that reports a different currentValue counts as failed and is followed by the workspace-write fallback', async () => {
  const harness = makeHarness();
  const permissions = makePermissions({
    onSet(request, applied) {
      if (request.preset === 'auto') return { currentValue: 'danger-full-access' };
      applied.set(request.sessionId, request.preset);
      return { currentValue: request.preset };
    },
  });
  harness.ctx.permissions = permissions;

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(WORKSPACE_NOTE), true, `expected workspace-write fallback note; got: ${out}`);
  assert.deepEqual(
    permissions.calls.map((call) => call.preset),
    ['auto', 'workspace-write'],
  );
  assert.equal(permissions.applied.get(harness.createdId), 'workspace-write');
});

test('aborted while creating: the session is reported as not auto-added and no permission write is made', async () => {
  const harness = makeHarness();
  const controller = new AbortController();
  const permissions = makePermissions();
  harness.ctx.permissions = permissions;
  harness.ctx.signal = controller.signal;
  const originalCreate = harness.ctx.sessions.create;
  harness.ctx.sessions.create = async (request) => {
    const created = await originalCreate(request);
    controller.abort(new Error('cancelled during create'));
    return created;
  };

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assert.equal(out.includes('未自动加入白名单'), true);
  assert.equal(out.includes('已新建会话并自动加入白名单'), false);
  assert.equal(permissions.calls.length, 0);
  assert.equal(permissions.applied.size, 0);
});

test('SESSION_CREATE_PERMISSION_MODE defaults to auto; the workspace-write mode never calls auto', async () => {
  assert.equal(SESSION_CREATE_PERMISSION_MODE, 'auto');

  const harness = makeHarness();
  const permissions = makePermissions(); // auto IS available, but the mode forbids trying it
  harness.ctx.permissions = permissions;

  const note = await applySessionCreatePermission(harness.ctx, harness.createdId, 'workspace-write');

  assert.equal(note, '权限模式：工作区内修改。');
  assert.deepEqual(permissions.calls, [{ sessionId: harness.createdId, preset: 'workspace-write' }]);
  assert.equal(permissions.calls.some((call) => call.preset === 'auto'), false);
  assert.equal(permissions.applied.get(harness.createdId), 'workspace-write');
  assert.equal(permissions.applied.has('s1'), false);
});

test('workspace-write mode with a missing port reports the default-kept wording without throwing', async () => {
  const harness = makeHarness();

  const note = await applySessionCreatePermission(harness.ctx, harness.createdId, 'workspace-write');

  assert.equal(note, '权限模式：沿用会话默认（工作区内修改未能显式设置）。');
  assert.equal(harness.calls.setTarget.length, 0);
});

/* -------------------------------------------------------------------------- */
/* M1: permission write happens only after the whitelist write succeeded      */
/* -------------------------------------------------------------------------- */

test('M1: whitelist re-check failure (createdNotAdded) never touches the permission port', async () => {
  const harness = makeHarness();
  const permissions = makePermissions();
  harness.ctx.permissions = permissions;
  const originalCreate = harness.ctx.sessions.create;
  harness.ctx.sessions.create = async (request) => {
    const created = await originalCreate(request);
    // Whitelist becomes empty while create() is in flight → re-check fails.
    harness.allowed.splice(0, harness.allowed.length);
    return created;
  };

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assert.equal(out.includes('未自动加入白名单'), true, `expected createdNotAdded; got: ${out}`);
  assert.equal(out.includes('已新建会话并自动加入白名单'), false);
  assert.equal(permissions.calls.length, 0, 'no permission write on the createdNotAdded path');
  assert.equal(permissions.applied.size, 0);
  assert.deepEqual(harness.allowed, [], 'whitelist still vetoed the new session');
});

test('M1: whitelist re-check failure when only the derived workspace changed never touches the permission port', async () => {
  const harness = makeHarness();
  const permissions = makePermissions();
  harness.ctx.permissions = permissions;
  const originalCreate = harness.ctx.sessions.create;
  harness.ctx.sessions.create = async (request) => {
    const created = await originalCreate(request);
    // Keep a non-empty whitelist but move the only visible session out of ws-1
    // so the chosen workspace is no longer derived.
    harness.allowed.splice(0, harness.allowed.length, 's1');
    harness.ctx.workspaces.list = async () => [];
    return created;
  };

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assert.equal(out.includes('未自动加入白名单'), true, `expected createdNotAdded; got: ${out}`);
  assert.equal(out.includes('不再被允许'), true);
  assert.equal(permissions.calls.length, 0, 'no permission write when the workspace is no longer derived');
  assert.equal(permissions.applied.size, 0);
});

test('M1: addAllowedSession throwing never touches the permission port', async () => {
  const harness = makeHarness();
  const permissions = makePermissions();
  harness.ctx.permissions = permissions;
  harness.ctx.settings.addAllowedSession = () => {
    throw new Error('disk full');
  };

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assert.equal(out.includes('自动加入白名单失败'), true, `expected whitelist-write failure; got: ${out}`);
  assert.equal(out.includes('disk full'), true);
  assert.equal(out.includes('已新建会话并自动加入白名单'), false);
  assert.equal(permissions.calls.length, 0, 'no permission write when the whitelist write throws');
  assert.equal(permissions.applied.size, 0);
});

test('M1: abort after the whitelist write leaves the permission untouched', async () => {
  const harness = makeHarness();
  const controller = new AbortController();
  const permissions = makePermissions();
  harness.ctx.permissions = permissions;
  harness.ctx.signal = controller.signal;
  const originalAdd = harness.ctx.settings.addAllowedSession;
  harness.ctx.settings.addAllowedSession = (id) => {
    originalAdd(id);
    controller.abort(new Error('cancelled after whitelist write'));
  };

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assert.equal(out.includes('已新建会话并自动加入白名单'), false, `must not claim full success; got: ${out}`);
  assert.equal(out.includes('未显式设置权限模式'), true, `expected post-write abort note; got: ${out}`);
  assert.deepEqual(harness.allowed, ['s1', harness.createdId], 'whitelist write already happened');
  assert.equal(permissions.calls.length, 0, 'no permission write on the post-write abort path');
  assert.equal(permissions.applied.size, 0);
});

/* -------------------------------------------------------------------------- */
/* n4: malformed permission ports are consumed defensively                    */
/* -------------------------------------------------------------------------- */

test('n4: setPreset not a function degrades to the default-kept wording without throwing', async () => {
  const harness = makeHarness();
  harness.ctx.permissions = { names: ['auto', 'workspace-write'], setPreset: 'not-a-function' };

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(DEFAULT_NOTE), true, `expected default-kept note; got: ${out}`);
  assert.equal(out.includes('新建会话失败'), false);
  assert.deepEqual(harness.allowed, ['s1', harness.createdId]);
});

test('n4: names not an array is treated as auto-unavailable and falls back to an explicit workspace-write write', async () => {
  const harness = makeHarness();
  const calls = [];
  const applied = new Map();
  harness.ctx.permissions = {
    names: 'auto', // malformed: not an array → auto is not considered available
    setPreset(request) {
      calls.push({ ...request });
      applied.set(request.sessionId, request.preset);
      return { currentValue: request.preset };
    },
  };

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(WORKSPACE_NOTE), true, `expected workspace-write fallback note; got: ${out}`);
  assert.equal(out.includes('新建会话失败'), false);
  assert.deepEqual(calls, [{ sessionId: harness.createdId, preset: 'workspace-write' }]);
  assert.equal(applied.get(harness.createdId), 'workspace-write');
});

test('n4: a throwing setPreset getter is caught inside the helper and never surfaces as 新建会话失败', async () => {
  const harness = makeHarness();
  harness.ctx.permissions = {
    names: ['auto'],
    get setPreset() {
      throw new Error('malformed port');
    },
  };

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.includes('新建会话失败'), false);
  assert.equal(out.endsWith(DEFAULT_NOTE), true, `expected default-kept note; got: ${out}`);
  assert.deepEqual(harness.allowed, ['s1', harness.createdId]);
});

test('n4: a throwing ctx.permissions getter is caught inside applySessionCreatePermission and creation still succeeds', async () => {
  const harness = makeHarness();
  Object.defineProperty(harness.ctx, 'permissions', {
    configurable: true,
    get() {
      throw new Error('permission service unavailable');
    },
  });

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.includes('新建会话失败'), false);
  assert.equal(out.endsWith(DEFAULT_NOTE), true, `expected default-kept note; got: ${out}`);
  assert.deepEqual(harness.allowed, ['s1', harness.createdId]);
});

test('n4: the helper itself resolves (never rejects) for a throwing ctx.permissions getter', async () => {
  const ctx = {};
  Object.defineProperty(ctx, 'permissions', {
    configurable: true,
    get() {
      throw new Error('permission service unavailable');
    },
  });

  const note = await applySessionCreatePermission(ctx, 'sess-new-perm-0001');
  assert.equal(note, '权限模式：沿用会话默认（自动审查与工作区内修改均未能显式设置）。');
  const wsNote = await applySessionCreatePermission(ctx, 'sess-new-perm-0001', 'workspace-write');
  assert.equal(wsNote, '权限模式：沿用会话默认（工作区内修改未能显式设置）。');
});

/* -------------------------------------------------------------------------- */
/* sessionCreatePermission setting: auto / workspace-write / default          */
/* -------------------------------------------------------------------------- */

const SETTING_DEFAULT_NOTE = '权限模式：沿用会话默认。';
const SETTING_WORKSPACE_NOTE = '权限模式：工作区内修改。';
const SETTING_WORKSPACE_FALLBACK_NOTE = '权限模式：沿用会话默认（工作区内修改未能显式设置）。';

test('setting default: keeps the session default, never even reads the permission port, and appends the default note', async () => {
  const harness = makeHarness();
  harness.ctx.settings.getSessionCreatePermission = () => 'default';
  let portReads = 0;
  Object.defineProperty(harness.ctx, 'permissions', {
    configurable: true,
    get() {
      portReads += 1;
      throw new Error('permission port must not be touched in default mode');
    },
  });

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(SETTING_DEFAULT_NOTE), true, `expected default note; got: ${out}`);
  assert.equal(portReads, 0, 'default mode must not read or call the permission port');
  assert.deepEqual(harness.allowed, ['s1', harness.createdId]);
  assert.equal(harness.calls.setTarget.length, 0);
});

test('setting workspace-write: never tries auto (even when auto is available) and appends the workspace note', async () => {
  const harness = makeHarness();
  harness.ctx.settings.getSessionCreatePermission = () => 'workspace-write';
  const permissions = makePermissions({ names: ['workspace-write', 'auto'] });
  harness.ctx.permissions = permissions;

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(SETTING_WORKSPACE_NOTE), true, `expected workspace note; got: ${out}`);
  assert.deepEqual(permissions.calls, [{ sessionId: harness.createdId, preset: 'workspace-write' }]);
  assert.equal(permissions.calls.some((call) => call.preset === 'auto'), false);
  assert.equal(permissions.applied.get(harness.createdId), 'workspace-write');
  assert.equal(permissions.applied.has('s1'), false);
});

test('setting workspace-write with a failing port: only tries workspace-write and reports the default-kept wording', async () => {
  const harness = makeHarness();
  harness.ctx.settings.getSessionCreatePermission = () => 'workspace-write';
  const permissions = makePermissions({ throwAll: true });
  harness.ctx.permissions = permissions;

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(SETTING_WORKSPACE_FALLBACK_NOTE), true, `expected workspace-write fallback note; got: ${out}`);
  assert.deepEqual(permissions.calls.map((call) => call.preset), ['workspace-write']);
  assert.equal(permissions.applied.size, 0);
  assert.deepEqual(harness.allowed, ['s1', harness.createdId]);
});

test('setting auto (read through ctx.settings): probes auto and falls back to workspace-write when auto is unavailable', async () => {
  const harness = makeHarness();
  harness.ctx.settings.getSessionCreatePermission = () => 'auto';
  const permissions = makePermissions({ names: ['workspace-write'] });
  harness.ctx.permissions = permissions;

  const out = await dsh_session_create.execute({ workspaceId: 'ws-1' }, harness.ctx);

  assertOriginalSuccessSentenceFirst(out, harness);
  assert.equal(out.endsWith(WORKSPACE_NOTE), true, `expected workspace-write fallback note; got: ${out}`);
  assert.deepEqual(permissions.calls, [{ sessionId: harness.createdId, preset: 'workspace-write' }]);
});

test('missing settings getter keeps the legacy auto default and still applies auto', async () => {
  const harness = makeHarness();
  const permissions = makePermissions();
  harness.ctx.permissions = permissions;
  assert.equal('getSessionCreatePermission' in harness.ctx.settings, false);

  const note = await applySessionCreatePermission(harness.ctx, harness.createdId);

  assert.equal(note, AUTO_NOTE);
  assert.deepEqual(permissions.calls, [{ sessionId: harness.createdId, preset: 'auto' }]);
});

test('illegal settings values normalize to auto (never throw, never skip auto)', async () => {
  const illegalValues = ['bogus', '', 'AUTO', 'workspace-write ', null, 42, {}, true, undefined];
  for (const value of illegalValues) {
    const harness = makeHarness();
    harness.ctx.settings.getSessionCreatePermission = () => value;
    const permissions = makePermissions();
    harness.ctx.permissions = permissions;

    const note = await applySessionCreatePermission(harness.ctx, harness.createdId);

    assert.equal(note, AUTO_NOTE, `illegal setting ${JSON.stringify(value)} must resolve to auto`);
    assert.deepEqual(
      permissions.calls,
      [{ sessionId: harness.createdId, preset: 'auto' }],
      `illegal setting ${JSON.stringify(value)} must run the auto sequence`,
    );
  }
});

test('an illegal explicit mode override also normalizes to auto', async () => {
  const harness = makeHarness();
  const permissions = makePermissions();
  harness.ctx.permissions = permissions;

  const note = await applySessionCreatePermission(harness.ctx, harness.createdId, 'bogus');

  assert.equal(note, AUTO_NOTE);
  assert.deepEqual(permissions.calls, [{ sessionId: harness.createdId, preset: 'auto' }]);
});

test('a throwing getSessionCreatePermission getter or throwing ctx.settings getter degrades to auto', async () => {
  const throwingGetter = makeHarness();
  throwingGetter.ctx.settings.getSessionCreatePermission = () => {
    throw new Error('settings read failed');
  };
  const permissions1 = makePermissions();
  throwingGetter.ctx.permissions = permissions1;

  const note1 = await applySessionCreatePermission(throwingGetter.ctx, throwingGetter.createdId);
  assert.equal(note1, AUTO_NOTE);
  assert.deepEqual(permissions1.calls, [{ sessionId: throwingGetter.createdId, preset: 'auto' }]);

  const permissions2 = makePermissions();
  const ctx2 = { permissions: permissions2 };
  Object.defineProperty(ctx2, 'settings', {
    configurable: true,
    get() {
      throw new Error('settings unavailable');
    },
  });
  const note2 = await applySessionCreatePermission(ctx2, 'sess-new-perm-0002');
  assert.equal(note2, AUTO_NOTE);
  assert.deepEqual(permissions2.calls, [{ sessionId: 'sess-new-perm-0002', preset: 'auto' }]);
});

test('explicit default override never touches the permission port even when the setting is auto', async () => {
  const harness = makeHarness();
  harness.ctx.settings.getSessionCreatePermission = () => 'auto';
  let portReads = 0;
  Object.defineProperty(harness.ctx, 'permissions', {
    configurable: true,
    get() {
      portReads += 1;
      throw new Error('permission port must not be touched');
    },
  });

  const note = await applySessionCreatePermission(harness.ctx, harness.createdId, 'default');

  assert.equal(note, SETTING_DEFAULT_NOTE);
  assert.equal(portReads, 0);
});
