// Workspace-shape tests for DSH. Official 0.4.0-alpha.1+ (workspace storage v3,
// including rc.1) records carry `defaultEnvironmentId` and resolve their
// directory through `workspaceRegistry.environments`; alpha.1 and rc.1 share
// the same v3 shape. The `path` shape exists only in 0.3.x, pre-tag local
// trees (labeled alpha.1 before the v3 merge) and old test fixtures/mocks;
// `engines.dsh ^0.4.0-alpha.1` excludes 0.3.x, so that branch is defensive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDsh } from './helpers/mock-dsh.mjs';

const whitelist = await import('../src/sessions/whitelist.ts');
const tools = await import('../src/sessions/tools.ts');
const { dsh_sessions, dsh_session_create } = tools;
const {
  UNNAMED_WORKSPACE,
  deriveWorkspaces,
  pathBaseName,
  resolveWorkspaceDirectory,
  workspaceDisplayName,
  workspaceOfSession,
} = whitelist;

function ctxOf(dsh, extra = {}) {
  return {
    sessions: dsh.sessions,
    workspaces: dsh.workspaceRegistry,
    titles: dsh.titles,
    settings: dsh.settings,
    ...extra,
  };
}

function visibleRows(visible) {
  return Object.fromEntries(visible.sessions.map((row) => [row.sessionId, row]));
}

/* -------------------------------------------------------------------------- */
/* legacy/mock-only path shape (not produced by supported DSH)                */
/* -------------------------------------------------------------------------- */

test('legacy/mock-only path shape (not produced by supported DSH): membership first, legacy cwd fallback, path basename and derive stay unchanged', async () => {
  const dsh = createMockDsh({
    allowed: ['s1', 's2', 's5'],
    archivedSessionIds: [],
    sessions: [
      { sessionId: 's1', title: '一', cwd: 'D:\\work\\alpha', updatedAt: 1 },
      { sessionId: 's2', title: '二', cwd: 'D:\\work\\alpha', updatedAt: 2 },
      { sessionId: 's5', title: '五', cwd: '/home/u/beta', updatedAt: 5 },
    ],
    workspaces: [
      { id: 'ws-alpha', path: 'D:\\work\\alpha', title: 'Alpha 项目', sessionIds: ['s1'] },
      { id: 'ws-beta', path: '/home/u/beta', title: 'Beta 项目', sessionIds: ['s5'] },
      { id: 'ws-secret', path: 'D:\\work\\secret', title: 'Secret 项目', sessionIds: ['secret1'] },
    ],
  });
  // Mock-only legacy registry (0.3.x / pre-tag local tree shape): no
  // `environments` member at all. Every real 0.4.0-alpha.1+ registry exposes it.
  assert.equal('environments' in dsh.workspaceRegistry, false);
  const listed = await dsh.workspaceRegistry.list();
  const visible = await whitelist.computeVisibleSessions(ctxOf(dsh));
  const rows = visibleRows(visible);

  // s1: membership. s2: no membership, cwd equals ws-alpha.path -> legacy 0.3.x/mock-only fallback.
  assert.equal(rows.s1.workspace, 'alpha');
  assert.equal(rows.s1.workspaceId, 'ws-alpha');
  assert.equal(rows.s2.workspace, 'alpha');
  assert.equal(rows.s2.workspaceId, 'ws-alpha');
  assert.equal(rows.s5.workspace, 'beta');
  assert.equal(rows.s5.workspaceId, 'ws-beta');

  // resolveWorkspaceDirectory: the legacy/mock-only shape returns ws.path without touching environments.
  assert.equal(resolveWorkspaceDirectory(listed[0], dsh.workspaceRegistry), 'D:\\work\\alpha');
  assert.equal(resolveWorkspaceDirectory(listed[2]), 'D:\\work\\secret');

  // derive with the registry (tool path) and without it (two-arg direct call) both work.
  const derived = deriveWorkspaces(visible.sessions, listed, dsh.workspaceRegistry);
  assert.deepEqual(derived.map((ws) => ws.id).sort(), ['ws-alpha', 'ws-beta']);
  const alpha = derived.find((ws) => ws.id === 'ws-alpha');
  assert.equal(alpha.base, 'alpha');
  assert.equal(alpha.path, 'D:\\work\\alpha');
  assert.equal(alpha.title, 'Alpha 项目');
  assert.equal(derived.some((ws) => ws.id === 'ws-secret'), false);
  const legacyDerived = deriveWorkspaces(visible.sessions, listed);
  assert.equal(legacyDerived.find((ws) => ws.id === 'ws-alpha').base, 'alpha');

  // Listing text never exposes the un-derived workspace.
  const out = await dsh_sessions.execute({}, ctxOf(dsh));
  assert.equal(out.includes('ws-secret'), false);
  assert.equal(out.includes('Secret 项目'), false);
});

/* -------------------------------------------------------------------------- */
/* v3 shape (DSH 0.4.0-alpha.1+): membership is the sole authority;            */
/* environments map one-to-one to workspaces even when directories are shared */
/* -------------------------------------------------------------------------- */

test('v3 shape (DSH 0.4.0-alpha.1+): two workspaces sharing one directory never mis-attribute a session by cwd', async () => {
  const dsh = createMockDsh({
    allowed: ['sA', 'sB', 'sFree', 'sC'],
    archivedSessionIds: [],
    sessions: [
      { sessionId: 'sA', title: 'A 会话', cwd: 'D:\\shared', updatedAt: 1 },
      { sessionId: 'sB', title: 'B 会话', cwd: 'D:\\shared', updatedAt: 2 },
      { sessionId: 'sFree', title: '未归属会话', cwd: 'D:\\shared', updatedAt: 3 },
      { sessionId: 'sC', title: 'C 会话', cwd: 'D:\\elsewhere', updatedAt: 4 },
      { sessionId: 'sSecret', title: '机密会话', cwd: 'D:\\shared', updatedAt: 5 },
    ],
    // Real DSH 0.4.0-alpha.1+ (rc.1) enforces a one-to-one mapping between a
    // workspace's default environment id and the workspace; shared directories
    // are represented by distinct environment ids pointing at the same
    // directory, never by two workspaces sharing one environment id.
    workspaces: [
      { id: 'ws-a', title: 'A 工作区', defaultEnvironmentId: 'env-a', sessionIds: ['sA', 'sC'] },
      { id: 'ws-b', title: 'B 工作区', defaultEnvironmentId: 'env-b', sessionIds: ['sB'] },
      { id: 'ws-secret', title: 'Secret 工作区', defaultEnvironmentId: 'env-secret', sessionIds: ['sSecret'] },
    ],
    workspaceEnvironments: { 'env-a': 'D:\\shared', 'env-b': 'D:\\shared', 'env-secret': 'D:\\shared' },
  });
  const workspaces = await dsh.workspaceRegistry.list();
  assert.equal(workspaces.every((ws) => ws.path === undefined), true, 'v3 records carry no path');
  assert.equal(workspaces.every((ws) => typeof ws.defaultEnvironmentId === 'string'), true);
  // One environment id per workspace (real rc.1 rejects a second workspace
  // sharing an environment id), while env-a and env-b resolve to one directory.
  assert.equal(new Set(workspaces.map((ws) => ws.defaultEnvironmentId)).size, workspaces.length);
  assert.equal(dsh.workspaceRegistry.environments.mainDirectory('env-a'), 'D:\\shared');
  assert.equal(dsh.workspaceRegistry.environments.mainDirectory('env-b'), 'D:\\shared');

  // Membership wins even when the cwd points at another shared workspace.
  assert.equal(workspaceOfSession(workspaces, 'sB', 'D:\\shared')?.id, 'ws-b');
  assert.equal(workspaceOfSession(workspaces, 'sB', 'D:\\elsewhere')?.id, 'ws-b');
  // No membership + shared cwd directory: NOT attributed to ws-a or ws-b.
  assert.equal(workspaceOfSession(workspaces, 'sFree', 'D:\\shared'), undefined);
  // Membership wins even when cwd does not match the workspace's directory.
  assert.equal(workspaceOfSession(workspaces, 'sC', 'D:\\elsewhere')?.id, 'ws-a');

  const visible = await whitelist.computeVisibleSessions(ctxOf(dsh));
  const rows = visibleRows(visible);
  assert.equal(rows.sA.workspaceId, 'ws-a');
  assert.equal(rows.sB.workspaceId, 'ws-b');
  assert.equal(rows.sC.workspaceId, 'ws-a');
  assert.equal('workspaceId' in rows.sFree, false);
  // Directory basename wins over the workspace title for all attributed rows.
  assert.equal(rows.sA.workspace, 'shared');
  assert.equal(rows.sB.workspace, 'shared');
  assert.equal(rows.sC.workspace, 'shared');
  // Unattributed session still gets a non-empty name from its own cwd.
  assert.equal(rows.sFree.workspace, 'shared');

  // derive only visible owned workspaces; the shared directory does not pull in others.
  const derived = deriveWorkspaces(visible.sessions, workspaces, dsh.workspaceRegistry);
  assert.deepEqual(derived.map((ws) => ws.id).sort(), ['ws-a', 'ws-b']);
  for (const ws of derived) {
    assert.equal(ws.base, 'shared');
    assert.equal(ws.path, 'D:\\shared');
    assert.ok(ws.base.trim().length > 0);
  }
  assert.equal(derived.some((ws) => ws.id === 'ws-secret'), false);
  assert.equal(JSON.stringify(derived).includes('Secret'), false);
});

/* -------------------------------------------------------------------------- */
/* v3 shape (DSH 0.4.0-alpha.1+): display-name fallback chain                  */
/* -------------------------------------------------------------------------- */

test('v3 shape (DSH 0.4.0-alpha.1+): attributed sessions use directory basename -> sanitized title -> id prefix; only unattributed sessions use cwd basename', async () => {
  const dsh = createMockDsh({
    allowed: ['s1', 's2', 's3', 's4', 's5', 's6', 's7-unattached'],
    archivedSessionIds: [],
    sessions: [
      { sessionId: 's1', title: '一', cwd: 'D:\\ignored\\cwd', updatedAt: 1 },
      { sessionId: 's2', title: '二', cwd: 'D:\\ignored\\cwd', updatedAt: 2 },
      { sessionId: 's3', title: '三', cwd: '/home/owner/cwd-base', updatedAt: 3 },
      { sessionId: 's4', title: '四', cwd: '/other/proj', updatedAt: 4 },
      { sessionId: 's5', title: '五', updatedAt: 5 },
      { sessionId: 's6', title: '六', cwd: '/home/owner/cwd-base', updatedAt: 6 },
      { sessionId: 's7-unattached', title: '七', updatedAt: 7 },
    ],
    // Synthetic defensive state: a workspace whose default environment cannot
    // be resolved is rejected at startup by real DSH 0.4.0-alpha.1+ (rc.1),
    // so these unknown-environment workspaces only exercise fallback safety.
    workspaces: [
      { id: 'ws-ok', title: 'Title OK', defaultEnvironmentId: 'env-ok', sessionIds: ['s1'] },
      { id: 'ws-throw', title: '  Fallback Title  ', defaultEnvironmentId: 'env-missing', sessionIds: ['s2'] },
      { id: 'ws-blank-title', title: '   ', defaultEnvironmentId: 'env-missing', sessionIds: ['s3'] },
      { id: 'ws-no-title', defaultEnvironmentId: 'env-missing', sessionIds: ['s4'] },
      { id: 'ws-id-fallback', title: '   ', defaultEnvironmentId: 'env-missing', sessionIds: ['s5'] },
    ],
    workspaceEnvironments: { 'env-ok': '/repo/from-env' },
  });
  const workspaces = await dsh.workspaceRegistry.list();
  const visible = await whitelist.computeVisibleSessions(ctxOf(dsh));
  const rows = visibleRows(visible);

  // 1. resolved directory basename beats the title.
  assert.equal(rows.s1.workspace, 'from-env');
  // 2. environment unknown (mainDirectory throws) -> sanitized title.
  assert.equal(rows.s2.workspace, 'Fallback Title');
  // 3. title blank + env unknown + attributed -> workspace id prefix; the
  // session's own cwd never names an attributed session.
  assert.equal(rows.s3.workspace, 'ws-blank');
  // 4. title absent + env unknown + attributed -> workspace id prefix.
  assert.equal(rows.s4.workspace, 'ws-no-ti');
  // 5. everything unavailable except the id -> id prefix, never empty.
  assert.equal(rows.s5.workspace, 'ws-id-fa');
  // 6. unattributed session -> its own cwd basename still applies.
  assert.equal(rows.s6.workspace, 'cwd-base');
  assert.equal('workspaceId' in rows.s6, false);
  // 7. unattributed + no cwd -> session id prefix, never empty.
  assert.equal(rows['s7-unattached'].workspace, 's7-unatt');
  assert.equal('workspaceId' in rows['s7-unattached'], false);
  for (const row of visible.sessions) {
    assert.equal(typeof row.workspace, 'string');
    assert.ok(row.workspace.trim().length > 0, `session ${row.sessionId} workspace name must be non-empty`);
  }

  // Direct resolution: success, throw and missing env.
  assert.equal(resolveWorkspaceDirectory(workspaces[0], dsh.workspaceRegistry), '/repo/from-env');
  assert.equal(resolveWorkspaceDirectory(workspaces[1], dsh.workspaceRegistry), undefined);
  assert.equal(resolveWorkspaceDirectory(workspaces[1]), undefined);

  // Derived workspaces have no session cwd in their chain: dir -> title -> id prefix.
  const derived = deriveWorkspaces(visible.sessions, workspaces, dsh.workspaceRegistry);
  const byId = Object.fromEntries(derived.map((ws) => [ws.id, ws]));
  assert.equal(byId['ws-ok'].base, 'from-env');
  assert.equal(byId['ws-ok'].path, '/repo/from-env');
  assert.equal(byId['ws-throw'].base, 'Fallback Title');
  assert.equal(byId['ws-throw'].path, undefined);
  assert.equal(byId['ws-blank-title'].base, 'ws-blank');
  assert.equal(byId['ws-blank-title'].path, undefined);
  assert.equal(byId['ws-no-title'].base, 'ws-no-ti');
  assert.equal(byId['ws-no-title'].title, undefined);
  assert.equal(byId['ws-id-fallback'].base, 'ws-id-fa');
  for (const ws of derived) {
    assert.equal(typeof ws.base, 'string');
    assert.ok(ws.base.trim().length > 0, `derived ${ws.id} base must be non-empty`);
  }
});

/* -------------------------------------------------------------------------- */
/* Defensive directory reads                                                  */
/* -------------------------------------------------------------------------- */

test('resolveWorkspaceDirectory / workspaceDisplayName / workspaceOfSession are defensive against malformed or throwing inputs', () => {
  const v3Record = { id: 'ws-1', defaultEnvironmentId: 'env-1', sessionIds: [] };
  const legacy = { id: 'ws-old', path: 'C:\\legacy\\dir', sessionIds: [] };

  // Missing registry / missing environments / missing method.
  assert.equal(resolveWorkspaceDirectory(v3Record), undefined);
  assert.equal(resolveWorkspaceDirectory(v3Record, {}), undefined);
  assert.equal(resolveWorkspaceDirectory(v3Record, { environments: {} }), undefined);
  // A throwing `environments` getter degrades instead of propagating.
  const throwingGetter = { get environments() { throw new Error('environment store unavailable'); } };
  assert.equal(resolveWorkspaceDirectory(v3Record, throwingGetter), undefined);
  // A throwing mainDirectory read (EnvironmentUnknownError shape).
  const unknownEnv = { environments: { mainDirectory() { throw new Error('ENVIRONMENT_UNKNOWN'); } } };
  assert.equal(resolveWorkspaceDirectory(v3Record, unknownEnv), undefined);
  // Empty / whitespace / non-string directory results are treated as unavailable.
  assert.equal(resolveWorkspaceDirectory(v3Record, { environments: { mainDirectory: () => '' } }), undefined);
  assert.equal(resolveWorkspaceDirectory(v3Record, { environments: { mainDirectory: () => '   ' } }), undefined);
  assert.equal(resolveWorkspaceDirectory(v3Record, { environments: { mainDirectory: () => undefined } }), undefined);
  // Missing / blank defaultEnvironmentId.
  assert.equal(resolveWorkspaceDirectory({ id: 'ws-x', sessionIds: [] }, { environments: { mainDirectory: () => '/x' } }), undefined);
  assert.equal(resolveWorkspaceDirectory({ id: 'ws-x', defaultEnvironmentId: '  ', sessionIds: [] }, { environments: { mainDirectory: () => '/x' } }), undefined);
  // Legacy path wins and needs no environment service.
  assert.equal(resolveWorkspaceDirectory(legacy, throwingGetter), 'C:\\legacy\\dir');
  assert.equal(resolveWorkspaceDirectory(undefined, unknownEnv), undefined);
  // N4: a merged legacy/v3 fixture carrying both fields resolves `path` first
  // (path exists only in 0.3.x / pre-tag local trees / old fixtures, never in
  // official DSH 0.4.0-alpha.1+ records).
  const bothFields = { id: 'ws-both', path: 'C:\\legacy\\wins', defaultEnvironmentId: 'env-1', sessionIds: [] };
  const envLoses = { environments: { mainDirectory: () => 'D:\\env\\loses' } };
  assert.equal(resolveWorkspaceDirectory(bothFields, envLoses), 'C:\\legacy\\wins');
  assert.equal(workspaceDisplayName(bothFields, envLoses), 'wins');

  // N4: missing or non-array sessionIds never throw and never attribute by
  // membership (v3 records carry no `path`, so cwd fallback does not apply).
  const missingIds = { id: 'ws-missing', defaultEnvironmentId: 'env-1' };
  const nonArrayIds = { id: 'ws-non-array', defaultEnvironmentId: 'env-1', sessionIds: 's1' };
  const numericIds = { id: 'ws-num-ids', defaultEnvironmentId: 'env-1', sessionIds: 42 };
  assert.equal(workspaceOfSession([missingIds], 's1', 'D:\\legacy'), undefined);
  assert.equal(workspaceOfSession([missingIds], 's1', undefined), undefined);
  assert.equal(workspaceOfSession([nonArrayIds], 's1', 'D:\\legacy'), undefined);
  assert.equal(workspaceOfSession([numericIds], 's1', 'D:\\legacy'), undefined);
  assert.equal(workspaceOfSession([{ id: 'ws-ok', defaultEnvironmentId: 'env-1', sessionIds: ['s1'] }], 's1')?.id, 'ws-ok');
  const visibleRow = {
    sessionId: 's1',
    title: 'x',
    workspace: 'legacy',
    updatedAt: 0,
    running: false,
    blank: false,
    row: { sessionId: 's1', cwd: 'D:\\legacy', updatedAt: 0, running: false, blank: false, agentAvailable: true },
  };
  assert.deepEqual(
    deriveWorkspaces([visibleRow], [missingIds, nonArrayIds, numericIds], { environments: { mainDirectory: () => '/x' } }),
    [],
  );

  // Display name: never empty.
  assert.equal(workspaceDisplayName(undefined, {}, undefined, 'abcdefghijkl'), 'abcdefgh');
  assert.equal(workspaceDisplayName({ id: 'ws-1', sessionIds: [] }, {}), 'ws-1');
  assert.equal(workspaceDisplayName({ id: '   ', title: '  ', sessionIds: [] }, {}), UNNAMED_WORKSPACE);
  // N3: a blank ws.id falls back to the caller-provided id.
  assert.equal(workspaceDisplayName({ id: '   ', title: '  ', sessionIds: [] }, {}, undefined, 'abcdefghijkl'), 'abcdefgh');
  assert.equal(workspaceDisplayName({ id: '', sessionIds: [] }, {}, undefined, 'abcdefghijkl'), 'abcdefgh');
  assert.equal(workspaceDisplayName({ id: 'ws-1', title: '  Name  ', sessionIds: [] }, {}), 'Name');
  assert.equal(workspaceDisplayName({ id: 'ws-1', defaultEnvironmentId: 'e', sessionIds: [] }, unknownEnv, '/a/b'), 'b');
  assert.equal(workspaceDisplayName({ id: 'ws-1', defaultEnvironmentId: 'e', title: 'T', sessionIds: [] }, unknownEnv, '/a/b'), 'T');
  assert.equal(workspaceDisplayName({ id: 'ws-1', defaultEnvironmentId: 'e', sessionIds: [] }, { environments: { mainDirectory: () => '/a/dir' } }, '/a/b'), 'dir');
  assert.equal(pathBaseName('/'), '/');
});

/* -------------------------------------------------------------------------- */
/* v3 shape (DSH 0.4.0-alpha.1+): visibility / archive rules unchanged        */
/* -------------------------------------------------------------------------- */

test('v3 shape (DSH 0.4.0-alpha.1+): derived workspaces only cover visible owned sessions; archived ids still hide rows', async () => {
  // A registry whose `environments` member is missing entirely (mock-only
  // legacy registry, 0.3.x / pre-tag local tree shape) paired with v3 records:
  // the title must carry the display name. Real 0.4.0-alpha.1+ registries
  // always expose `environments`.
  const noEnvironments = createMockDsh({
    allowed: ['s1'],
    archivedSessionIds: [],
    sessions: [{ sessionId: 's1', title: '主会话', cwd: 'D:\\work\\rc', updatedAt: 1 }],
    workspaces: [{ id: 'ws-rc1', title: 'Only Title', defaultEnvironmentId: 'env-1', sessionIds: ['s1'] }],
  });
  assert.equal('environments' in noEnvironments.workspaceRegistry, false);
  const listedWithoutEnv = await noEnvironments.workspaceRegistry.list();
  const visibleWithoutEnv = await whitelist.computeVisibleSessions(ctxOf(noEnvironments));
  assert.equal(visibleRows(visibleWithoutEnv).s1.workspace, 'Only Title');
  const derivedWithoutEnv = deriveWorkspaces(visibleWithoutEnv.sessions, listedWithoutEnv, noEnvironments.workspaceRegistry);
  assert.equal(derivedWithoutEnv.length, 1);
  assert.equal(derivedWithoutEnv[0].base, 'Only Title');
  assert.equal(derivedWithoutEnv[0].path, undefined);
  // M5: real DSH 0.4.0-alpha.1+ create throws when the workspace's default
  // environment cannot be resolved, and the tool reports that failure instead
  // of claiming a created session or writing the whitelist.
  const noEnvCtx = ctxOf(noEnvironments);
  const created = await dsh_session_create.execute({ workspaceId: 'ws-rc1' }, noEnvCtx);
  assert.match(created, /^新建会话失败（工作区 Only Title）：/);
  assert.match(created, /no environment has the id 'env-1'/);
  assert.equal(created.includes('已新建会话并自动加入白名单'), false);
  assert.deepEqual(noEnvironments.calls.create, [{ workspaceId: 'ws-rc1' }]);
  assert.deepEqual([...noEnvironments.settings.getAllowedSessionIds()], ['s1']);
  const afterFailedCreate = await noEnvironments.sessions.list();
  assert.deepEqual(afterFailedCreate.items.map((row) => row.sessionId), ['s1']);

  // Hidden (non-whitelisted / archived) workspaces are never derived.
  const dsh = createMockDsh({
    allowed: ['s1', 's2'],
    archivedSessionIds: ['s2'],
    sessions: [
      { sessionId: 's1', title: '一', cwd: 'D:\\work\\rc', updatedAt: 1 },
      { sessionId: 's2', title: '二', cwd: 'D:\\work\\rc', updatedAt: 2 },
      { sessionId: 's3', title: '三', cwd: 'D:\\work\\hidden', updatedAt: 3 },
      { sessionId: 's4', title: '四', cwd: 'D:\\work\\arch', updatedAt: 4 },
    ],
    workspaces: [
      { id: 'ws-visible', title: 'Visible', defaultEnvironmentId: 'env-1', sessionIds: ['s1', 's2'] },
      { id: 'ws-hidden', title: 'Hidden', defaultEnvironmentId: 'env-2', sessionIds: ['s3'] },
      { id: 'ws-archived', title: 'Archived', defaultEnvironmentId: 'env-3', sessionIds: ['s4'] },
    ],
    workspaceEnvironments: { 'env-1': 'D:\\work\\rc', 'env-2': 'D:\\work\\hidden', 'env-3': 'D:\\work\\arch' },
  });
  // archivedSessionIds is still provided by the registry and still filters rows.
  assert.deepEqual([...dsh.workspaceRegistry.archivedSessionIds], ['s2']);
  const listed = await dsh.workspaceRegistry.list();
  const visible = await whitelist.computeVisibleSessions(ctxOf(dsh));
  assert.deepEqual(visible.sessions.map((row) => row.sessionId), ['s1']);
  const derived = deriveWorkspaces(visible.sessions, listed, dsh.workspaceRegistry);
  // s2 is archived, s3/s4 are not whitelisted → only ws-visible is derived.
  assert.deepEqual(derived.map((ws) => ws.id), ['ws-visible']);
  assert.equal(derived[0].base, 'rc');
  assert.equal(JSON.stringify(derived).includes('Hidden'), false);
  assert.equal(JSON.stringify(derived).includes('Archived'), false);
  // Listing hides the archived row and the un-derivable workspace names.
  const out = await dsh_sessions.execute({}, ctxOf(dsh));
  const parsed = JSON.parse(out);
  assert.deepEqual(parsed.sessions.map((row) => row.sessionId), ['s1']);
  assert.equal(out.includes('ws-hidden'), false);
  assert.equal(out.includes('ws-archived'), false);
});

/* -------------------------------------------------------------------------- */
/* v3 shape (DSH 0.4.0-alpha.1+): create by workspaceId + non-empty hints       */
/* -------------------------------------------------------------------------- */

test('v3 shape (DSH 0.4.0-alpha.1+): session_create passes only workspaceId and derives non-empty candidate names', async () => {
  const dsh = createMockDsh({
    allowed: ['s1', 's2'],
    archivedSessionIds: [],
    createdSessionId: 'sess-rc-new',
    sessions: [
      { sessionId: 's1', title: '一', cwd: 'D:\\work\\rc-dir', updatedAt: 1 },
      { sessionId: 's2', title: '二', cwd: 'D:\\work\\second', updatedAt: 2 },
    ],
    workspaces: [
      { id: 'ws-rc1', title: 'Rc One', defaultEnvironmentId: 'env-1', sessionIds: ['s1'] },
      { id: 'ws-rc2', title: '第二工作区', defaultEnvironmentId: 'env-missing', sessionIds: ['s2'] },
      { id: 'ws-secret', title: 'Secret', defaultEnvironmentId: 'env-1', sessionIds: ['secret1'] },
    ],
    workspaceEnvironments: { 'env-1': 'D:\\work\\rc-dir' },
  });
  const ctx = ctxOf(dsh);

  // Ambiguous call lists both derived workspaces with non-empty base names.
  const ambiguous = await dsh_session_create.execute({}, ctx);
  assert.match(ambiguous, /请指定 workspaceId/);
  assert.match(ambiguous, /rc-dir（workspaceId=ws-rc1）/);
  assert.match(ambiguous, /第二工作区（workspaceId=ws-rc2）/);
  assert.equal(ambiguous.includes('ws-secret'), false);
  assert.equal(/(^|、)（workspaceId=/.test(ambiguous), false, 'candidate base must never be empty');
  assert.equal(dsh.calls.create.length, 0);

  // v3 create: only { workspaceId } is passed; DSH resolves the directory.
  const created = await dsh_session_create.execute({ workspaceId: 'ws-rc1' }, ctx);
  assert.match(created, /已新建会话并自动加入白名单/);
  assert.match(created, /sess-rc-new/);
  assert.match(created, /rc-dir/);
  assert.equal(created.includes('（workspaceId='), false);
  assert.deepEqual(dsh.calls.create, [{ workspaceId: 'ws-rc1' }]);
  assert.equal(dsh.settings.getAllowedSessionIds().includes('sess-rc-new'), true);
  // The new blank session is attached to the workspace and still hidden from listings.
  const workspacesAfter = await dsh.workspaceRegistry.list();
  const wsAfter = workspacesAfter.find((ws) => ws.id === 'ws-rc1');
  assert.equal(wsAfter.sessionIds.includes('sess-rc-new'), true);
  const listed = await dsh_sessions.execute({}, ctx);
  assert.equal(listed.includes('sess-rc-new'), false);

  // Non-derived / made-up workspace ids still never reach DSH.
  assert.match(await dsh_session_create.execute({ workspaceId: 'D:\\work\\rc-dir' }, ctx), /不在允许的派生工作区/);
  assert.match(await dsh_session_create.execute({ workspaceId: 'ws-secret' }, ctx), /不在允许的派生工作区/);
  assert.equal(dsh.calls.create.length, 1);
});

/* -------------------------------------------------------------------------- */
/* v3 shape: display-name stability, title sanitation, mock fidelity          */
/* -------------------------------------------------------------------------- */

test('v3 shape: one workspace shows one display name for members with different cwds (unresolved directory, blank title)', async () => {
  const dsh = createMockDsh({
    allowed: ['s-one', 's-two'],
    archivedSessionIds: [],
    sessions: [
      { sessionId: 's-one', title: '一', cwd: 'D:\\first\\cwd-a', updatedAt: 1 },
      { sessionId: 's-two', title: '二', cwd: 'D:\\second\\cwd-b', updatedAt: 2 },
    ],
    // Synthetic defensive state: real DSH 0.4.0-alpha.1+ (rc.1) rejects a
    // workspace whose default environment is unknown at startup.
    workspaces: [
      { id: 'ws-stable', title: '   ', defaultEnvironmentId: 'env-missing', sessionIds: ['s-one', 's-two'] },
    ],
  });
  const listed = await dsh.workspaceRegistry.list();
  const visible = await whitelist.computeVisibleSessions(ctxOf(dsh));
  const rows = visibleRows(visible);
  // Both members share the workspace id prefix; neither leaks its own cwd.
  assert.equal(rows['s-one'].workspace, 'ws-stabl');
  assert.equal(rows['s-two'].workspace, 'ws-stabl');
  assert.equal(rows['s-one'].workspace, rows['s-two'].workspace);
  assert.equal(rows['s-one'].workspaceId, 'ws-stable');
  assert.equal(rows['s-two'].workspaceId, 'ws-stable');
  // The candidate name offered by session_create (deriveWorkspaces base) matches.
  const derived = deriveWorkspaces(visible.sessions, listed, dsh.workspaceRegistry);
  assert.deepEqual(derived.map((ws) => ws.id), ['ws-stable']);
  assert.equal(derived[0].base, rows['s-one'].workspace);
  // Direct display-name call without cwd (derived path) produces the same name.
  assert.equal(workspaceDisplayName(listed[0], dsh.workspaceRegistry), derived[0].base);
});

test('v3 shape: title display candidates are single-line, punctuation-safe and clamped to 80 code points', async () => {
  const longTitle = '标'.repeat(300);
  const noisyTitle = '项目\n\t（甲）、乙\u0007  收尾';
  const hintTitle = '前（workspaceId=ws-x）后';
  const dsh = createMockDsh({
    allowed: ['s1', 's2', 's3', 's4'],
    archivedSessionIds: [],
    sessions: [
      { sessionId: 's1', title: '一', updatedAt: 1 },
      { sessionId: 's2', title: '二', updatedAt: 2 },
      { sessionId: 's3', title: '三', updatedAt: 3 },
      { sessionId: 's4', title: '四', updatedAt: 4 },
    ],
    // Synthetic defensive state: real DSH 0.4.0-alpha.1+ (rc.1) rejects
    // unknown default environments at startup.
    workspaces: [
      { id: 'ws-long', title: longTitle, defaultEnvironmentId: 'env-missing', sessionIds: ['s1'] },
      { id: 'ws-noisy', title: noisyTitle, defaultEnvironmentId: 'env-missing', sessionIds: ['s2'] },
      { id: 'ws-hint', title: hintTitle, defaultEnvironmentId: 'env-missing', sessionIds: ['s3'] },
      { id: 'ws-dir-paren', title: 'ignored title', defaultEnvironmentId: 'env-paren', sessionIds: ['s4'] },
    ],
    workspaceEnvironments: { 'env-paren': '/repo/项目（甲）、乙' },
  });
  const listed = await dsh.workspaceRegistry.list();
  const visible = await whitelist.computeVisibleSessions(ctxOf(dsh));
  const rows = visibleRows(visible);

  const long = rows.s1.workspace;
  assert.equal(Array.from(long).length, 80);
  assert.equal(long.endsWith('…'), true);
  assert.equal(/[\r\n\t\u0000-\u001f\u007f]/.test(long), false);

  const noisy = rows.s2.workspace;
  assert.equal(noisy, '项目 甲 乙 收尾');
  assert.equal(noisy.includes('\n'), false);
  assert.equal(noisy.includes('\t'), false);
  assert.equal(noisy.includes('\u0007'), false);

  const hint = rows.s3.workspace;
  assert.equal(hint, '前 workspaceId=ws-x 后');

  // m3: directory basenames are sanitized like titles — （）、 are replaced,
  // whitespace folded, so the candidate syntax cannot be broken or forged.
  assert.equal(rows.s4.workspace, '项目 甲 乙');

  for (const name of [long, noisy, hint, rows.s4.workspace]) {
    assert.equal(Array.from(name).length <= 80, true, `display name must fit 80 code points: ${name}`);
    assert.equal(/[\r\n\t\u0000-\u001f\u007f]/.test(name), false, 'display name must be single-line');
    assert.equal(/[（）、]/.test(name), false, 'display name must not contain （ ） 、');
  }

  // DerivedWorkspace.title stays the original unsanitized value; its base is
  // the sanitized display name.
  const derived = deriveWorkspaces(visible.sessions, listed, dsh.workspaceRegistry);
  const byId = Object.fromEntries(derived.map((ws) => [ws.id, ws]));
  assert.equal(byId['ws-long'].title, longTitle);
  assert.equal(byId['ws-long'].base, long);
  assert.equal(byId['ws-noisy'].title, noisyTitle);
  assert.equal(byId['ws-noisy'].base, noisy);
  assert.equal(byId['ws-hint'].title, hintTitle);
  assert.equal(byId['ws-hint'].base, hint);
  assert.equal(byId['ws-dir-paren'].base, '项目 甲 乙');
});

test('m3: directory basename / cwd / id-prefix display names are sanitized like titles (punctuation, newlines, ≤80 code points)', async () => {
  const longDir = `/repo/${'目'.repeat(200)}`;
  const dsh = createMockDsh({
    allowed: ['s1', 's2', 's3', 's4'],
    archivedSessionIds: [],
    sessions: [
      { sessionId: 's1', title: '一', cwd: 'D:\\work\\noisy-cwd', updatedAt: 1 },
      { sessionId: 's2', title: '二', cwd: 'D:\\work\\long-cwd', updatedAt: 2 },
      { sessionId: 's3', title: '三', cwd: 'D:\\work\\丙（丁）、\n戊', updatedAt: 3 },
      { sessionId: 's4', title: '四', cwd: 'D:\\work\\unused', updatedAt: 4 },
    ],
    workspaces: [
      { id: 'ws-noisy-dir', title: 'ignored', defaultEnvironmentId: 'env-noisy', sessionIds: ['s1'] },
      { id: 'ws-long-dir', title: 'ignored', defaultEnvironmentId: 'env-long', sessionIds: ['s2'] },
    ],
    workspaceEnvironments: {
      'env-noisy': '/repo/项目\n（甲）、乙',
      'env-long': longDir,
    },
  });
  const visible = await whitelist.computeVisibleSessions(ctxOf(dsh));
  const rows = visibleRows(visible);

  // Directory basename: punctuation replaced with spaces, newline folded.
  assert.equal(rows.s1.workspace, '项目 甲 乙');
  // Directory basename: clamped to 80 code points with … inside the budget.
  assert.equal(rows.s2.workspace, `${'目'.repeat(79)}…`);
  assert.equal(Array.from(rows.s2.workspace).length, 80);
  // Unattributed session: its own cwd basename is sanitized the same way.
  assert.equal(rows.s3.workspace, '丙 丁 戊');
  assert.equal(rows.s4.workspace, 'unused');

  // id-prefix fallback is sanitized too.
  assert.equal(workspaceDisplayName({ id: 'ws（甲）、', sessionIds: [] }, {}), 'ws 甲');
  // A directory basename that sanitizes to empty falls through to the next candidate.
  assert.equal(
    workspaceDisplayName(
      { id: 'ws-x', defaultEnvironmentId: 'e', title: 'T', sessionIds: [] },
      { environments: { mainDirectory: () => '/repo/（）' } },
    ),
    'T',
  );

  for (const name of Object.values(rows).map((row) => row.workspace)) {
    assert.equal(Array.from(name).length <= 80, true, `display name must fit 80 code points: ${name}`);
    assert.equal(/[\r\n\t\u0000-\u001f\u007f]/.test(name), false, 'display name must be single-line');
    assert.equal(/[（）、]/.test(name), false, 'display name must not contain （ ） 、');
  }

  // The session_create candidate list uses the sanitized base: no forged
  // （workspaceId=…） fragment can come out of a directory name.
  const created = await dsh_session_create.execute({ workspaceId: 'ws-noisy-dir' }, ctxOf(dsh));
  assert.match(created, /工作区=项目 甲 乙/);
  assert.equal(created.includes('项目\n'), false);
});

test('mock fidelity: workspaceEnvironments accepts a Map instance as well as a plain object', async () => {
  const dsh = createMockDsh({
    allowed: ['s1'],
    archivedSessionIds: [],
    sessions: [{ sessionId: 's1', title: '一', cwd: 'D:\\elsewhere', updatedAt: 1 }],
    workspaces: [{ id: 'ws-map', title: 'Map 工作区', defaultEnvironmentId: 'env-map', sessionIds: ['s1'] }],
    workspaceEnvironments: new Map([['env-map', '/repo/from-map']]),
  });
  assert.equal(dsh.workspaceRegistry.environments.mainDirectory('env-map'), '/repo/from-map');
  assert.throws(
    () => dsh.workspaceRegistry.environments.mainDirectory('env-missing'),
    (error) => error && error.name === 'EnvironmentUnknownError',
  );
  const listed = await dsh.workspaceRegistry.list();
  const visible = await whitelist.computeVisibleSessions(ctxOf(dsh));
  assert.equal(visibleRows(visible).s1.workspace, 'from-map');
  assert.equal(deriveWorkspaces(visible.sessions, listed, dsh.workspaceRegistry)[0].base, 'from-map');
});

test('mock fidelity: create throws EnvironmentUnknownError when the workspace default environment cannot be resolved', async () => {
  const noEnvironments = createMockDsh({
    allowed: ['s1'],
    archivedSessionIds: [],
    sessions: [{ sessionId: 's1', title: '一', updatedAt: 1 }],
    workspaces: [{ id: 'ws-unknown', title: 'T', defaultEnvironmentId: 'env-1', sessionIds: ['s1'] }],
  });
  await assert.rejects(
    () => noEnvironments.sessions.create({ workspaceId: 'ws-unknown' }),
    (error) => error && error.name === 'EnvironmentUnknownError' && /env-1/.test(error.message),
  );

  const unknownId = createMockDsh({
    allowed: ['s1'],
    archivedSessionIds: [],
    sessions: [{ sessionId: 's1', title: '一', updatedAt: 1 }],
    workspaces: [{ id: 'ws-unknown', title: 'T', defaultEnvironmentId: 'env-missing', sessionIds: ['s1'] }],
    workspaceEnvironments: { 'env-ok': '/repo/ok' },
  });
  await assert.rejects(
    () => unknownId.sessions.create({ workspaceId: 'ws-unknown' }),
    (error) => error && error.name === 'EnvironmentUnknownError',
  );
  // No session record was fabricated for the failed create.
  const records = await unknownId.sessions.list();
  assert.deepEqual(records.items.map((row) => row.sessionId), ['s1']);

  // A resolvable workspace still creates a cwd-bearing session.
  const okDsh = createMockDsh({
    allowed: ['s1'],
    archivedSessionIds: [],
    createdSessionId: 'sess-created',
    sessions: [{ sessionId: 's1', title: '一', updatedAt: 1 }],
    workspaces: [{ id: 'ws-ok', title: 'T', defaultEnvironmentId: 'env-ok', sessionIds: ['s1'] }],
    workspaceEnvironments: new Map([['env-ok', '/repo/ok']]),
  });
  const created = await okDsh.sessions.create({ workspaceId: 'ws-ok' });
  assert.equal(created.sessionId, 'sess-created');
  const listed = await okDsh.sessions.list();
  assert.equal(listed.items.find((row) => row.sessionId === 'sess-created').cwd, '/repo/ok');
});
