// MOSS direct tools: pure catalog builder, builtin policy, settings
// validation/normalisation, manager merge, and the `directTools.catalog` RPC.
// The catalog is Host-side pure logic: no Agent, no tool execution, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
// Static import first: this helper registers the `.js` -> `.ts` resolve hook
// used to load the TypeScript sources directly under Node's type stripping.
import { createMockDsh } from './helpers/mock-dsh.mjs';

const {
  buildDirectToolCatalog,
  assignMossToolNames,
  selectEnabledDirectTools,
  isDirectToolSendable,
  findDirectToolByMossName,
  findDirectToolByName,
  notReadyDirectToolCatalog,
  DIRECT_TOOL_OVER_LIMIT_REASON,
  DIRECT_TOOL_MISSING_REASON,
  DIRECT_TOOL_UNAVAILABLE_REASON,
  DIRECT_TOOL_NO_NATIVE_PRESET_REASON,
} = await import('../src/direct-tools/catalog.ts');
const {
  DirectToolsAgent,
  DIRECT_TOOLS_AGENT_PRESET,
  DIRECT_TOOLS_NO_NATIVE_PRESET_CODE,
} = await import('../src/direct-tools/agent.ts');
const {
  BUILTIN_EXCLUSION_RULES,
  KNOWN_DSH_BUILTIN_TOOLS,
  evaluateBuiltinPolicy,
} = await import('../src/direct-tools/builtin-policy.ts');
const { normalizeDirectToolSettings } = await import('../src/direct-tools/settings.ts');
const {
  DEFAULT_DIRECT_TOOL_SETTINGS,
  DIRECT_TOOL_SETTINGS_LIMITS,
  MOSS_CONTROL_TOOL_NAMES,
  MOSS_RESERVED_TOOL_NAMES,
} = await import('../src/direct-tools/types.ts');
const { DEFAULT_PROFILE, DEFAULT_SETTINGS, MOSS_LIMITS } = await import('../src/types.ts');
const { JsonStore, validateSettings } = await import('../src/store.ts');
const { ControlPlane } = await import('../src/rpc.ts');
const { GlobalVoiceManager } = await import('../src/manager.ts');

const OWNER = Object.freeze({ principal: Object.freeze({ kind: 'owner' }) });
const MOSS_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const hash8 = (name) => sha256(name).slice(0, 8);

function entry(name, overrides = {}) {
  return {
    name,
    description: 'Read-only lookup helper.',
    parameters: { type: 'object', properties: {} },
    ...overrides,
  };
}

function onSettings(tools, overrides = {}) {
  return {
    enabled: true,
    tools: [...tools],
    reviewed: [],
    hideDedicatedAgent: true,
    timeoutMs: 2500,
    maxOutputCodePoints: 800,
    ...overrides,
  };
}

function offSettings(tools = [], overrides = {}) {
  return onSettings(tools, { enabled: false, ...overrides });
}

function byName(catalog) {
  return Object.fromEntries(catalog.entries.map((item) => [item.name, item]));
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'moss-direct-tools-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Minimal structural fake Cordis ctx for a real GlobalVoiceManager. */
function createFakeHost(dsh, logger = { debug() {}, info() {}, warn() {}, error() {} }) {
  return {
    sessionController: dsh.sessions,
    workspaceRegistry: dsh.workspaceRegistry,
    sessionQuery: dsh.titles,
    tools: dsh.tools,
    agents: dsh.agents,
    agentPresets: dsh.agentPresets,
    logger,
    on() {
      return () => {};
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

function createStubManager() {
  return {
    async ensureReady() {},
    onTranscript() {
      return () => {};
    },
    onStateChange() {
      return () => {};
    },
    async listTokens() {
      return { tokens: [] };
    },
    async createToken() {
      return {};
    },
  };
}

/* -------------------------------------------------------------------------- */
/* MOSS aliases                                                               */
/* -------------------------------------------------------------------------- */

test('catalog alias: hyphen / non-ASCII chars replaced, leading digit prefixed, result always MOSS-legal', () => {
  const long = 'a'.repeat(70);
  const catalog = buildDirectToolCatalog(
    [
      entry('mcp__Horizon-news__list-runs', { sourceKind: 'mcp', sourceName: 'Horizon-news' }),
      entry('123-start'),
      entry('正常的工具'),
      entry(long),
    ],
    offSettings(),
    1000,
  );
  const map = byName(catalog);

  const hyphen = map['mcp__Horizon-news__list-runs'];
  assert.equal(hyphen.mossName, 'mcp__Horizon_news__list_runs');
  assert.equal(hyphen.renamed, true);

  assert.equal(map['123-start'].mossName, '_123_start');
  assert.equal(map['123-start'].renamed, true);

  assert.equal(map['正常的工具'].mossName, '_____');
  assert.equal(map['正常的工具'].renamed, true);

  assert.equal(map[long].mossName, `${'a'.repeat(55)}_${hash8(long)}`);
  assert.equal(map[long].mossName.length, 64);
  assert.equal(map[long].renamed, true);

  for (const item of catalog.entries) {
    assert.match(item.mossName, MOSS_NAME_RE, `alias for ${item.name} must be MOSS-legal`);
  }
  const aliases = catalog.entries.map((item) => item.mossName);
  assert.equal(new Set(aliases).size, aliases.length, 'aliases must be unique');
});

test('catalog alias: control-tool and reserved-name conflicts get `_<sha256[0..8]>`', () => {
  const names = ['concertante_voice_sessions', 'run_code', 'concertante-voice-tasks', 'concertante_voice_session_select'];
  const catalog = buildDirectToolCatalog(names.map((name) => entry(name)), offSettings(), 1);
  const map = byName(catalog);

  assert.equal(map.concertante_voice_sessions.mossName, `concertante_voice_sessions_${hash8('concertante_voice_sessions')}`);
  assert.equal(map.concertante_voice_session_select.mossName, `concertante_voice_session_select_${hash8('concertante_voice_session_select')}`);
  assert.equal(map.run_code.mossName, `run_code_${hash8('run_code')}`);
  // `dsh-tasks` sanitises to the control name `dsh_tasks`, so it hashes too.
  assert.equal(map['concertante-voice-tasks'].mossName, `concertante_voice_tasks_${hash8('concertante-voice-tasks')}`);

  const forbidden = new Set([...MOSS_CONTROL_TOOL_NAMES, ...MOSS_RESERVED_TOOL_NAMES]);
  for (const item of catalog.entries) {
    assert.equal(forbidden.has(item.mossName), false, `${item.mossName} must not shadow a control/reserved name`);
    assert.equal(item.renamed, true);
    assert.match(item.mossName, MOSS_NAME_RE);
  }
});

test('catalog alias: two real names normalising to the same base never collide (natural name wins, others hash)', () => {
  const names = ['foo-bar', 'foo.bar', 'foo_bar'];
  const first = buildDirectToolCatalog(names.map((name) => entry(name)), offSettings(), 1);
  const map = byName(first);

  assert.equal(map.foo_bar.mossName, 'foo_bar');
  assert.equal(map.foo_bar.renamed, false);
  assert.equal(map['foo-bar'].mossName, `foo_bar_${hash8('foo-bar')}`);
  assert.equal(map['foo.bar'].mossName, `foo_bar_${hash8('foo.bar')}`);
  assert.equal(first.entries.filter((item) => item.mossName === map.foo_bar.mossName).length, 1);

  // Deterministic and independent of lister order.
  const reversed = buildDirectToolCatalog([...names].reverse().map((name) => entry(name)), offSettings(), 99);
  const reverseMap = byName(reversed);
  for (const name of names) assert.equal(reverseMap[name].mossName, map[name].mossName);

  // Two sanitised names with no natural keeper both hash (never silently merge).
  const two = assignMossToolNames(['dotted.name', 'dotted-name']);
  const aliases = [...two.values()];
  assert.equal(new Set(aliases).size, 2);
  assert.equal(two.get('dotted.name'), `dotted_name_${hash8('dotted.name')}`);
  assert.equal(two.get('dotted-name'), `dotted_name_${hash8('dotted-name')}`);
});

/* -------------------------------------------------------------------------- */
/* Risk hints                                                                 */
/* -------------------------------------------------------------------------- */

test('catalog risk hints: presentCallKind, write verbs, read verbs, both -> unknown, neither -> unknown', () => {
  const catalog = buildDirectToolCatalog(
    [
      entry('delete_item', { description: 'Delete one item.' }),
      entry('items_get', { description: 'Return one item.' }),
      entry('get_and_delete_items', { description: 'Fetch or delete items.' }),
      entry('concertante_backend_announce', { description: 'Speak a notification.' }),
      entry('read_status', { description: 'Return a status.', presentCallKind: 'edit' }),
      entry('moss_widget', { description: 'Create a new widget when asked.' }),
      entry('items_list', { presentCallKind: 'read' }),
      entry('move_item', { presentCallKind: 'move' }),
      entry('execute_job', { presentCallKind: 'execute' }),
    ],
    offSettings(),
    1000,
  );
  const map = byName(catalog);

  assert.equal(map.delete_item.riskHint, 'write');
  assert.ok(map.delete_item.riskReasons.some((reason) => reason.includes('delete')));

  assert.equal(map.items_get.riskHint, 'read');
  assert.ok(map.items_get.riskReasons.some((reason) => reason.includes('get')));

  assert.equal(map.get_and_delete_items.riskHint, 'unknown', 'both write and read verbs -> unknown');
  assert.ok(map.get_and_delete_items.riskReasons.some((reason) => reason.includes('delete')));
  assert.ok(map.get_and_delete_items.riskReasons.some((reason) => reason.includes('get')));

  assert.equal(map.concertante_backend_announce.riskHint, 'unknown', 'no known verb -> unknown');
  assert.ok(map.concertante_backend_announce.riskReasons.length > 0, 'unknown still explains itself');

  // presentCallKind write kinds win over read verbs.
  assert.equal(map.read_status.riskHint, 'write');
  assert.ok(map.read_status.riskReasons.includes('presentCallKind=edit'));
  assert.equal(map.move_item.riskHint, 'write');
  assert.equal(map.execute_job.riskHint, 'write');

  // A non-write presentCallKind is not evidence by itself.
  assert.equal(map.items_list.riskHint, 'read');
  assert.ok(map.items_list.riskReasons.every((reason) => !reason.includes('presentCallKind')));

  // Verb found only in the description still counts (advisory).
  assert.equal(map.moss_widget.riskHint, 'write');
  assert.ok(map.moss_widget.riskReasons.some((reason) => reason.includes('create')));

  for (const item of catalog.entries) {
    assert.ok(['read', 'write', 'unknown'].includes(item.riskHint));
    assert.ok(Array.isArray(item.riskReasons));
  }
});

/* -------------------------------------------------------------------------- */
/* Heavy-tool hints                                                           */
/* -------------------------------------------------------------------------- */

test('catalog heavy hints: known names, email_* / *_read / *_body / *_content / *_attachment / *_transcript / *_download, description keywords', () => {
  const catalog = buildDirectToolCatalog(
    [
      entry('read', { description: 'Read a file.' }),
      entry('glob', { description: 'Find files by pattern.' }),
      entry('grep', { description: 'Search file contents.' }),
      entry('web_fetch', { description: 'Fetch a web page.' }),
      entry('email_list', { description: 'List mail.' }),
      entry('notes_read', { description: 'Return notes.' }),
      entry('message_body', { description: 'Return a message.' }),
      entry('file_content', { description: 'Return a file.' }),
      entry('mail_attachment', { description: 'Return an attachment.' }),
      entry('call_transcript', { description: 'Return a call transcript.' }),
      entry('log_download', { description: 'Download logs.' }),
      entry('moss_notes', { description: '返回聊天记录和完整内容。' }),
      entry('items_list', { description: 'List item names.' }),
    ],
    offSettings(),
    1000,
  );
  const map = byName(catalog);

  for (const name of [
    'read', 'glob', 'grep', 'web_fetch', 'email_list', 'notes_read', 'message_body',
    'file_content', 'mail_attachment', 'call_transcript', 'log_download',
  ]) {
    assert.equal(map[name].heavy, true, `${name} should be heavy`);
    assert.ok(map[name].heavyReasons.length > 0, `${name} needs a heavy reason`);
  }
  assert.ok(map.email_list.heavyReasons.some((reason) => reason.includes('email_')));
  assert.ok(map.notes_read.heavyReasons.some((reason) => reason.includes('_read')));
  assert.ok(map.message_body.heavyReasons.some((reason) => reason.includes('_body')));
  assert.ok(map.call_transcript.heavyReasons.some((reason) => reason.includes('_transcript')));
  assert.ok(map.log_download.heavyReasons.some((reason) => reason.includes('_download')));

  assert.equal(map.moss_notes.heavy, true);
  assert.ok(map.moss_notes.heavyReasons.some((reason) => reason.includes('聊天记录')));
  assert.ok(map.moss_notes.heavyReasons.some((reason) => reason.includes('完整内容')));

  assert.equal(map.items_list.heavy, false);
  assert.deepEqual(map.items_list.heavyReasons, []);
});

test('catalog heavy is advisory only: a selected heavy read-only tool is still enabled', () => {
  const catalog = buildDirectToolCatalog(
    [entry('read', { sourceKind: 'dsh', sourceName: 'dsh', description: 'Read a file.' })],
    onSettings(['read']),
    1000,
  );
  const read = catalog.entries[0];
  assert.equal(read.heavy, true);
  assert.equal(read.riskHint, 'read');
  assert.equal(read.builtinExcluded, false);
  assert.equal(read.enabled, true);
  assert.equal(catalog.enabledCount, 1);
});

/* -------------------------------------------------------------------------- */
/* Built-in exclusion policy                                                  */
/* -------------------------------------------------------------------------- */

test('builtin policy: static category table covers terminal, file write, subagent, plugin, CUA, schedule, worktree, goal/timeline, approval, credentials, email, external messages', () => {
  const excludedByReason = [
    ['bash', '终端/命令执行'],
    ['pwsh', '终端/命令执行'],
    ['terminal_send', '终端/命令执行'],
    ['run_code', '终端/命令执行'],
    ['write', '文件写入'],
    ['edit', '文件写入'],
    ['apply_patch', '文件写入'],
    ['document_render', '文件写入'],
    ['subagent', '子代理'],
    ['subagent_fork', '子代理'],
    ['send_message', '子代理'],
    ['wait_agent', '子代理'],
    ['plugin_manager', '插件管理'],
    ['plugin_market', '插件管理'],
    ['cua', 'CUA/计算机使用'],
    ['stagehand_navigate', 'CUA/计算机使用'],
    ['schedule_create', '定时任务创建/修改/删除'],
    ['schedule_edit', '定时任务创建/修改/删除'],
    ['schedule_delete', '定时任务创建/修改/删除'],
    ['enter_worktree', '工作树'],
    ['exit_worktree', '工作树'],
    ['create_goal', '目标写入'],
    ['update_goal', '目标写入'],
    ['timeline_append', '时间线写入'],
    ['ask_user_question', '审批/权限/交互'],
    ['credential_store', '凭据'],
    ['email_send', '邮件'],
    ['email_read', '邮件'],
    ['im_send', '外部消息发送'],
    ['im_reply', '外部消息发送'],
    ['session_send_message', '外部消息发送'],
    ['todo_write', '会话/团队状态写入'],
    ['team_task_update', '会话/团队状态写入'],
    ['job_kill', '后台作业控制'],
  ];
  for (const [name, category] of excludedByReason) {
    const decision = evaluateBuiltinPolicy(name, 'dsh');
    assert.equal(decision.builtinExcluded, true, `${name} must be excluded`);
    assert.ok(decision.builtinExcludedReason.includes(category), `${name}: ${decision.builtinExcludedReason}`);
  }
  // Prefix/exact rules apply to every source kind, not only DSH built-ins.
  for (const kind of ['dsh', 'plugin', 'mcp', 'unknown']) {
    assert.equal(evaluateBuiltinPolicy('email_send', kind).builtinExcluded, true);
    assert.equal(evaluateBuiltinPolicy('write', kind).builtinExcluded, true);
  }
  assert.ok(BUILTIN_EXCLUSION_RULES.length >= 10);
  const categories = new Set(BUILTIN_EXCLUSION_RULES.map((rule) => rule.category));
  for (const category of [
    '终端/命令执行', '文件写入', '子代理', '插件管理', 'CUA/计算机使用', '定时任务创建/修改/删除',
    '工作树', '目标写入', '时间线写入', '审批/权限/交互', '凭据', '邮件（一律后台委派）', '外部消息发送',
  ]) {
    assert.ok(categories.has(category), `missing category ${category}`);
  }
});

test('builtin policy: known DSH 0.4.0-alpha.1 read-only tools are not excluded', () => {
  for (const name of [
    'read', 'glob', 'grep', 'web_search', 'web_fetch', 'present', 'schedule_list', 'schedule_view',
    'job_list', 'job_output', 'get_goal', 'session_search', 'cordis_inspect', 'list_mcp_resources',
    'read_mcp_resource', 'list_workspace', 'load_workspace_dependencies', 'lsp', 'list_session',
  ]) {
    const decision = evaluateBuiltinPolicy(name, 'dsh');
    assert.equal(decision.builtinExcluded, false, `${name} should stay selectable: ${decision.builtinExcludedReason}`);
    assert.equal(KNOWN_DSH_BUILTIN_TOOLS.includes(name), true);
  }
  assert.ok(KNOWN_DSH_BUILTIN_TOOLS.includes('cua'));
});

test('builtin policy: names outside the known DSH list are grouped as other/prefix-guessed and selectable; plugin/MCP names are unaffected; no automatic review gate remains', () => {
  const catalog = buildDirectToolCatalog(
    [
      // Mirrors agent.ts definitionToListerEntry: unknown names get sourceKind
      // 'unknown' with the name prefix as the display group.
      entry('future_bundled_tool', { sourceKind: 'unknown', sourceName: 'future', description: 'Something new.' }),
      entry('vendor_future_tool', { sourceKind: 'plugin', sourceName: 'third-party', description: 'Something new.' }),
      entry('mcp__srv__future_tool', { description: 'Something new.' }),
      entry('write', { description: 'Write a file.' }),
    ],
    offSettings(),
    1000,
  );
  const map = byName(catalog);

  assert.equal(map.future_bundled_tool.sourceKind, 'unknown');
  assert.equal(map.future_bundled_tool.sourceName, 'future');
  assert.equal(map.future_bundled_tool.builtinExcluded, false);
  assert.equal('builtinExcludedReason' in map.future_bundled_tool, false);

  assert.equal(map.vendor_future_tool.sourceKind, 'plugin');
  assert.equal(map.vendor_future_tool.builtinExcluded, false);
  assert.equal('builtinExcludedReason' in map.vendor_future_tool, false);

  assert.equal(map.mcp__srv__future_tool.sourceKind, 'mcp');
  assert.equal(map.mcp__srv__future_tool.sourceName, 'srv');
  assert.equal(map.mcp__srv__future_tool.builtinExcluded, false);

  // The static category rules still exclude dangerous names from every source kind.
  assert.equal(map.write.builtinExcluded, true);

  // Selecting a name outside the known DSH list enables it: the user decides.
  const selected = buildDirectToolCatalog(
    [entry('future_bundled_tool', { sourceKind: 'unknown', sourceName: 'future' })],
    onSettings(['future_bundled_tool']),
    1000,
  );
  assert.equal(selected.entries[0].sourceKind, 'unknown');
  assert.equal(selected.entries[0].sourceName, 'future');
  assert.equal(selected.entries[0].builtinExcluded, false);
  assert.equal(selected.entries[0].enabled, true);
  assert.equal(selected.enabledCount, 1);

  // evaluateBuiltinPolicy no longer depends on the source kind for an unknown name.
  for (const kind of ['dsh', 'plugin', 'mcp', 'unknown']) {
    assert.deepEqual(
      evaluateBuiltinPolicy('future_bundled_tool', kind),
      { builtinExcluded: false },
      `unknown name (${kind}) has no automatic review gate`,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* Grouping + enabled calculation                                             */
/* -------------------------------------------------------------------------- */

test('catalog grouping: explicit sourceKind/sourceName wins; missing source falls back to mcp__<server>__<tool> or unknown', () => {
  const catalog = buildDirectToolCatalog(
    [
      entry('mcp__Horizon-news__list_runs', { description: 'List runs.' }),
      entry('mcp__plain__get_summary', { description: 'Get a summary.' }),
      entry('read', { sourceKind: 'dsh', description: 'Read a file.' }),
      entry('calendar_list', { sourceKind: 'plugin', sourceName: 'dsh-calendar-pro', description: 'List events.' }),
      entry('mystery', { description: 'No source at all.' }),
      entry('mcp__srv__custom', { sourceKind: 'mcp', description: 'Server name inferred.' }),
      entry('tagged', { sourceKind: 'unknown', sourceName: 'kept-plugin-name', description: 'Kind stays unknown.' }),
    ],
    offSettings(),
    1000,
  );
  const map = byName(catalog);

  assert.equal(map['mcp__Horizon-news__list_runs'].sourceKind, 'mcp');
  assert.equal(map['mcp__Horizon-news__list_runs'].sourceName, 'Horizon-news');
  assert.equal(map['mcp__plain__get_summary'].sourceKind, 'mcp');
  assert.equal(map['mcp__plain__get_summary'].sourceName, 'plain');

  assert.equal(map.read.sourceKind, 'dsh');
  assert.equal(map.read.sourceName, 'dsh');
  assert.equal(map.calendar_list.sourceKind, 'plugin');
  assert.equal(map.calendar_list.sourceName, 'dsh-calendar-pro');

  assert.equal(map.mystery.sourceKind, 'unknown');
  assert.equal(map.mystery.sourceName, '');
  assert.equal(map['mcp__srv__custom'].sourceKind, 'mcp');
  assert.equal(map['mcp__srv__custom'].sourceName, 'srv');
  assert.equal(map.tagged.sourceKind, 'unknown');
  assert.equal(map.tagged.sourceName, 'kept-plugin-name');

  // Every entry carries the full contract shape with strict primitive types.
  for (const item of catalog.entries) {
    assert.equal(typeof item.name, 'string');
    assert.equal(typeof item.mossName, 'string');
    assert.equal(typeof item.renamed, 'boolean');
    assert.ok(['dsh', 'plugin', 'mcp', 'unknown'].includes(item.sourceKind));
    assert.equal(typeof item.sourceName, 'string');
    assert.equal(typeof item.description, 'string');
    assert.ok(['read', 'write', 'unknown'].includes(item.riskHint));
    assert.ok(Array.isArray(item.riskReasons));
    assert.equal(typeof item.heavy, 'boolean');
    assert.ok(Array.isArray(item.heavyReasons));
    assert.equal(typeof item.builtinExcluded, 'boolean');
    assert.equal('newTool' in item, true);
    assert.equal(typeof item.newTool, 'boolean');
    assert.equal(typeof item.available, 'boolean');
    assert.equal(typeof item.enabled, 'boolean');
    assert.equal(typeof item.descHash, 'string');
  }
});

test('catalog enabled: master switch + allowlist + not-excluded + available; enabledCount only counts really enabled rows', () => {
  const entries = [
    entry('read', { sourceKind: 'dsh', description: 'Read a file.' }),
    entry('web_search', { sourceKind: 'dsh', description: 'Search the web.' }),
    entry('bash', { sourceKind: 'dsh', description: 'Run a shell command.' }),
    entry('unready_tool', { sourceKind: 'plugin', sourceName: 'p', available: false, unavailableReason: 'not loaded yet', description: 'Get a value.' }),
    entry('no_reason_unavailable', { sourceKind: 'plugin', sourceName: 'p', available: false, description: 'Get a value.' }),
  ];
  const on = buildDirectToolCatalog(
    entries,
    onSettings(['read', 'bash', 'unready_tool', 'no_reason_unavailable']),
    1000,
  );
  const onMap = byName(on);
  assert.equal(onMap.read.enabled, true);
  assert.equal(onMap.bash.builtinExcluded, true);
  assert.equal(onMap.bash.enabled, false, 'excluded tool in a hand-edited allowlist stays off');
  assert.equal(onMap.web_search.enabled, false, 'not selected');
  assert.equal(onMap.unready_tool.available, false);
  assert.equal(onMap.unready_tool.unavailableReason, 'not loaded yet');
  assert.equal(onMap.unready_tool.enabled, false, 'available:false is never enabled');
  assert.equal(onMap.no_reason_unavailable.unavailableReason, DIRECT_TOOL_UNAVAILABLE_REASON);
  assert.equal(on.enabledCount, 1);
  assert.equal(on.totalCount, entries.length);
  assert.equal(on.enabledCount, on.entries.filter((item) => item.enabled === true).length);
  assert.equal(on.listerReady, true);
  assert.equal('listerError' in on, false);
  assert.equal(on.generatedAt, 1000);

  const off = buildDirectToolCatalog(entries, offSettings(['read', 'web_search']), 1000);
  assert.equal(off.entries.some((item) => item.enabled), false, 'master switch defaults off in effect');
  assert.equal(off.enabledCount, 0);

  // A missing master flag (or non-boolean) is off.
  const missingMaster = buildDirectToolCatalog(entries, { tools: ['read'] }, 1000);
  assert.equal(missingMaster.entries.find((item) => item.name === 'read').enabled, false);
});

test('catalog ghost rows: selected names missing from the lister stay listed, unavailable, enabled (master on) and uncheckable', () => {
  const catalog = buildDirectToolCatalog(
    [entry('read', { sourceKind: 'dsh', sourceName: 'dsh' })],
    onSettings(['read', 'ghost-tool', 'other_missing']),
    2000,
  );
  const map = byName(catalog);
  const ghost = map['ghost-tool'];
  assert.ok(ghost, 'missing selected name must have a row');
  assert.equal(ghost.available, false);
  assert.equal(ghost.enabled, true);
  assert.equal(ghost.unavailableReason, DIRECT_TOOL_MISSING_REASON);
  assert.equal(ghost.sourceKind, 'unknown');
  assert.equal(ghost.sourceName, '');
  assert.equal(ghost.renamed, true);
  assert.equal(ghost.mossName, 'ghost_tool');
  assert.equal(map.other_missing.enabled, true);
  assert.equal(map.other_missing.available, false);
  assert.equal(catalog.totalCount, 3);
  assert.equal(catalog.enabledCount, 3, 'enabledCount equals rows with enabled:true');
  assert.equal(catalog.enabledCount, catalog.entries.filter((item) => item.enabled).length);

  // Nothing is sendable except the truly available row.
  assert.deepEqual(selectEnabledDirectTools(catalog).map((item) => item.name), ['read']);
  assert.equal(isDirectToolSendable(ghost), false);

  // Even a missing name that hits a built-in exclusion category stays a
  // visible, enabled ghost row (per the settings-UI contract); it is still
  // marked builtinExcluded and can never be sendable.
  const excludedGhostCatalog = buildDirectToolCatalog([], onSettings(['email_send']), 2000);
  const excludedGhost = excludedGhostCatalog.entries[0];
  assert.equal(excludedGhost.name, 'email_send');
  assert.equal(excludedGhost.builtinExcluded, true);
  assert.equal(excludedGhost.available, false);
  assert.equal(excludedGhost.enabled, true);
  assert.equal(excludedGhost.unavailableReason, DIRECT_TOOL_MISSING_REASON);
  assert.equal(isDirectToolSendable(excludedGhost), false);
  assert.deepEqual(selectEnabledDirectTools(excludedGhostCatalog), []);

  // With the master switch off the ghost row is stored but not enabled.
  const off = buildDirectToolCatalog(
    [entry('read', { sourceKind: 'dsh', sourceName: 'dsh' })],
    offSettings(['read', 'ghost-tool']),
    2000,
  );
  assert.equal(byName(off)['ghost-tool'].enabled, false);
  assert.equal(byName(off)['ghost-tool'].available, false);
  assert.equal(off.enabledCount, 0);

  // Duplicate lister names keep the first occurrence only (no duplicate rows/aliases).
  const dup = buildDirectToolCatalog(
    [entry('read', { description: 'First description.' }), entry('read', { description: 'Second description.' })],
    offSettings(),
    1,
  );
  assert.equal(dup.entries.length, 1);
  assert.equal(dup.entries[0].description, 'First description.');
});

test('catalog ceiling: enabledCount + 8 <= 128; excess enabled rows are disabled with the fixed reason', () => {
  const names = Array.from({ length: 130 }, (_, index) => `tool_${String(index).padStart(3, '0')}`);
  const entries = names.map((name) => entry(name, { sourceKind: 'plugin', sourceName: 'bulk', description: 'Return a value.' }));
  const catalog = buildDirectToolCatalog(entries, onSettings(names), 5000);
  const maxDirect = MOSS_LIMITS.toolsMax - MOSS_CONTROL_TOOL_NAMES.length;

  assert.equal(MOSS_CONTROL_TOOL_NAMES.length, 8);
  assert.equal(maxDirect, 120);
  assert.equal(catalog.enabledCount, maxDirect);
  assert.equal(catalog.enabledCount + MOSS_CONTROL_TOOL_NAMES.length <= 128, true);
  assert.equal(catalog.totalCount, 130);
  assert.equal(catalog.entries.length, 130);

  const enabled = catalog.entries.filter((item) => item.enabled === true);
  const over = catalog.entries.filter((item) => item.enabled === false);
  assert.equal(enabled.length, 120);
  assert.equal(over.length, 10);
  for (const item of over) {
    assert.equal(item.unavailableReason, DIRECT_TOOL_OVER_LIMIT_REASON);
    assert.equal(item.unavailableReason, '超过 MOSS 工具上限 128');
  }
  // Priority follows the allowlist order: the first 120 selected tools stay on.
  assert.deepEqual(new Set(enabled.map((item) => item.name)), new Set(names.slice(0, 120)));
  assert.equal(selectEnabledDirectTools(catalog).length, 120);

  // selected-but-unavailable ghost rows also count toward the ceiling and the overflow is marked.
  const ghostNames = Array.from({ length: 125 }, (_, index) => `ghost_${String(index).padStart(3, '0')}`);
  const ghostCatalog = buildDirectToolCatalog([], onSettings(ghostNames), 6000);
  assert.equal(ghostCatalog.enabledCount, 120);
  assert.equal(ghostCatalog.entries.filter((item) => item.enabled).length, 120);
  const ghostOver = ghostCatalog.entries.filter((item) => !item.enabled);
  assert.equal(ghostOver.length, 5);
  assert.ok(ghostOver.every((item) => item.unavailableReason === DIRECT_TOOL_OVER_LIMIT_REASON));
  assert.ok(ghostOver.every((item) => item.available === false));
  assert.equal(selectEnabledDirectTools(ghostCatalog).length, 0);
});

/* -------------------------------------------------------------------------- */
/* descHash                                                                   */
/* -------------------------------------------------------------------------- */

test("catalog descHash: sha256(raw description + '\\u0000' + JSON.stringify(parameters))[0..16], stable across builds, changes with full description/schema", () => {
  const parameters = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] };
  const longDescription = `${'长'.repeat(305)}END`;
  const catalog = buildDirectToolCatalog(
    [entry('lookup_thing', { description: longDescription, parameters })],
    offSettings(),
    1000,
  );
  const item = catalog.entries[0];
  assert.equal(Array.from(item.description).length, 300, 'description capped at 300 code points');
  assert.equal(item.description.includes('END'), false);
  assert.equal(item.descHash, sha256(longDescription + '\u0000' + JSON.stringify(parameters)).slice(0, 16));
  assert.equal(item.descHash.length, 16);
  assert.match(item.descHash, /^[0-9a-f]{16}$/);

  const again = buildDirectToolCatalog(
    [entry('lookup_thing', { description: longDescription, parameters })],
    offSettings(),
    9999,
  );
  assert.equal(again.entries[0].descHash, item.descHash, 'hash is stable across calls with a different clock');

  // The hash is taken over the full original description; changes inside the
  // visible prefix and past the 300-code-point display cap both change it.
  const changedDescription = buildDirectToolCatalog(
    [entry('lookup_thing', { description: `改${longDescription.slice(1)}`, parameters })],
    offSettings(),
    1000,
  );
  assert.notEqual(changedDescription.entries[0].descHash, item.descHash);
  const tailOnly = buildDirectToolCatalog(
    [entry('lookup_thing', { description: `${longDescription} changed-tail`, parameters })],
    offSettings(),
    1000,
  );
  assert.equal(tailOnly.entries[0].description, item.description);
  assert.notEqual(tailOnly.entries[0].descHash, item.descHash, 'a change past the 300-code-point display cap must change descHash');

  const changedSchema = buildDirectToolCatalog(
    [entry('lookup_thing', { description: longDescription, parameters: { type: 'object', properties: { q: { type: 'number' } } } })],
    offSettings(),
    1000,
  );
  assert.notEqual(changedSchema.entries[0].descHash, item.descHash);

  // Emoji are code points, not UTF-16 units.
  const emoji = '😀'.repeat(305);
  const emojiEntry = buildDirectToolCatalog([entry('emoji_tool', { description: emoji })], offSettings(), 1).entries[0];
  assert.equal(Array.from(emojiEntry.description).length, 300);
  assert.equal(emojiEntry.description, '😀'.repeat(300));
});

/* -------------------------------------------------------------------------- */
/* Settings validation / normalisation                                        */
/* -------------------------------------------------------------------------- */

test('settings: defaults are off / [] / reviewed [] / hide true / 2500ms / 800 code points and frozen defaults are not mutated', () => {
  assert.deepEqual(DEFAULT_DIRECT_TOOL_SETTINGS, {
    enabled: false,
    tools: [],
    reviewed: [],
    hideDedicatedAgent: true,
    timeoutMs: 2500,
    maxOutputCodePoints: 800,
  });
  assert.deepEqual(DEFAULT_SETTINGS.directTools, DEFAULT_DIRECT_TOOL_SETTINGS);
  assert.equal(DIRECT_TOOL_SETTINGS_LIMITS.timeoutMs.min, 500);
  assert.equal(DIRECT_TOOL_SETTINGS_LIMITS.timeoutMs.max, 8000);
  assert.equal(DIRECT_TOOL_SETTINGS_LIMITS.maxOutputCodePoints.min, 200);
  assert.equal(DIRECT_TOOL_SETTINGS_LIMITS.maxOutputCodePoints.max, 4000);
  assert.equal(DIRECT_TOOL_SETTINGS_LIMITS.maxReviewed, 2000);
  assert.deepEqual(DEFAULT_DIRECT_TOOL_SETTINGS.reviewed, []);
  const before = structuredClone(DEFAULT_SETTINGS);
  normalizeDirectToolSettings({ enabled: true, tools: ['read'] });
  assert.deepEqual(DEFAULT_SETTINGS, before);
  assert.deepEqual(normalizeDirectToolSettings(undefined), DEFAULT_DIRECT_TOOL_SETTINGS);
  assert.deepEqual(normalizeDirectToolSettings('garbage'), DEFAULT_DIRECT_TOOL_SETTINGS);
});

test('settings: normalisation drops unknown fields, de-duplicates tools, truncates long names, clamps ranges and keeps default off', () => {
  const normalized = normalizeDirectToolSettings({
    enabled: 'true',
    tools: ['read', 'read', '', '   ', 42, 'calendar_list', 'read'],
    hideDedicatedAgent: 'no',
    timeoutMs: 1,
    maxOutputCodePoints: 999999,
    junk: 'drop me',
    __proto__: { polluted: true },
  });
  assert.deepEqual(normalized, {
    enabled: false,
    tools: ['read', 'calendar_list'],
    reviewed: [],
    hideDedicatedAgent: true,
    timeoutMs: 500,
    maxOutputCodePoints: 4000,
  });
  assert.deepEqual(Object.keys(normalized), ['enabled', 'tools', 'reviewed', 'hideDedicatedAgent', 'timeoutMs', 'maxOutputCodePoints']);
  assert.equal('junk' in normalized, false);
  assert.equal(Object.prototype.polluted, undefined);

  const high = normalizeDirectToolSettings({ enabled: true, tools: [], timeoutMs: 9000, maxOutputCodePoints: 5000 });
  assert.equal(high.enabled, true);
  assert.equal(high.timeoutMs, 8000);
  assert.equal(high.maxOutputCodePoints, 4000);

  const low = normalizeDirectToolSettings({ enabled: 1, tools: [], timeoutMs: 499, maxOutputCodePoints: 1, hideDedicatedAgent: false });
  assert.equal(low.enabled, false);
  assert.equal(low.timeoutMs, 500);
  assert.equal(low.maxOutputCodePoints, 200);
  assert.equal(low.hideDedicatedAgent, false);

  const nan = normalizeDirectToolSettings({ timeoutMs: Number.NaN, maxOutputCodePoints: '800', enabled: true });
  assert.equal(nan.timeoutMs, 2500);
  assert.equal(nan.maxOutputCodePoints, 800);
  assert.equal(normalizeDirectToolSettings({ timeoutMs: 3000.7 }).timeoutMs, 3001);

  const longName = 'x'.repeat(DIRECT_TOOL_SETTINGS_LIMITS.maxToolNameChars + 50);
  const truncated = normalizeDirectToolSettings({ tools: [longName, longName] });
  assert.equal(truncated.tools.length, 1);
  assert.equal(truncated.tools[0].length, DIRECT_TOOL_SETTINGS_LIMITS.maxToolNameChars);

  const many = normalizeDirectToolSettings({ tools: Array.from({ length: 600 }, (_, index) => `t${index}`) });
  assert.equal(many.tools.length, DIRECT_TOOL_SETTINGS_LIMITS.maxTools);
  assert.equal(many.tools[0], 't0');
  assert.equal(many.tools.at(-1), `t${DIRECT_TOOL_SETTINGS_LIMITS.maxTools - 1}`);
});

test('settings reviewed normalisation: default empty, de-duplicated in order, non-strings/empty dropped, 256-code-point cap, 2000 max, unknown fields dropped', () => {
  assert.deepEqual(DEFAULT_DIRECT_TOOL_SETTINGS.reviewed, []);
  assert.deepEqual(normalizeDirectToolSettings(undefined).reviewed, []);
  assert.deepEqual(normalizeDirectToolSettings({ enabled: true, tools: ['read'] }).reviewed, []);

  const dotted = normalizeDirectToolSettings({
    reviewed: ['read', 'read', '', '   ', 42, null, { name: 'x' }, 'calendar_list', 'read'],
    junk: 'drop me',
  });
  assert.deepEqual(dotted.reviewed, ['read', 'calendar_list']);
  assert.deepEqual(Object.keys(dotted), ['enabled', 'tools', 'reviewed', 'hideDedicatedAgent', 'timeoutMs', 'maxOutputCodePoints']);
  assert.equal('junk' in dotted, false);

  // reviewed and tools are independent lists with independent bounds.
  const both = normalizeDirectToolSettings({ tools: ['a', 'a', 'b'], reviewed: ['b', 'c', 'b'] });
  assert.deepEqual(both.tools, ['a', 'b']);
  assert.deepEqual(both.reviewed, ['b', 'c']);

  // Each item is truncated to 256 code points (Unicode code points, not UTF-16 units).
  const longAscii = 'r'.repeat(DIRECT_TOOL_SETTINGS_LIMITS.maxToolNameChars + 44);
  const longEmoji = '😀'.repeat(300);
  const truncated = normalizeDirectToolSettings({ reviewed: [longAscii, longAscii, longEmoji, longEmoji] });
  assert.equal(truncated.reviewed.length, 2);
  assert.equal(truncated.reviewed[0], 'r'.repeat(256));
  assert.equal(Array.from(truncated.reviewed[0]).length, 256);
  assert.equal(Array.from(truncated.reviewed[1]).length, 256);
  assert.equal(truncated.reviewed[1], '😀'.repeat(256));
  assert.equal(truncated.reviewed[1].length, 512, '256 emoji code points are 512 UTF-16 units');

  // At most 2000 reviewed names are stored, keeping the first occurrences.
  const many = normalizeDirectToolSettings({ reviewed: Array.from({ length: 2500 }, (_, index) => `r${index}`) });
  assert.equal(DIRECT_TOOL_SETTINGS_LIMITS.maxReviewed, 2000);
  assert.equal(many.reviewed.length, 2000);
  assert.equal(many.reviewed[0], 'r0');
  assert.equal(many.reviewed.at(-1), 'r1999');
});

test('settings: validateSettings normalises directTools in place, fills legacy-missing defaults and rejects a non-object container', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.directTools = {
    enabled: true,
    tools: ['read', 'read', '', 'calendar_list'],
    reviewed: ['read', 'read', '', 7, 'future_tool'],
    hideDedicatedAgent: false,
    timeoutMs: 99999,
    maxOutputCodePoints: 1,
    unknownField: 'dropped',
  };
  validateSettings(settings);
  assert.deepEqual(settings.directTools, {
    enabled: true,
    tools: ['read', 'calendar_list'],
    reviewed: ['read', 'future_tool'],
    hideDedicatedAgent: false,
    timeoutMs: 8000,
    maxOutputCodePoints: 200,
  });
  assert.equal('unknownField' in settings.directTools, false);

  // Wrong primitive types inside directTools are normalised, not fatal.
  const loose = structuredClone(DEFAULT_SETTINGS);
  loose.directTools = { enabled: 'yes', tools: 'not-an-array', timeoutMs: 'soon', hideDedicatedAgent: 0 };
  validateSettings(loose);
  assert.deepEqual(loose.directTools, DEFAULT_DIRECT_TOOL_SETTINGS);

  // Older settings documents without the new field get the safe defaults.
  const legacy = structuredClone(DEFAULT_SETTINGS);
  delete legacy.directTools;
  validateSettings(legacy);
  assert.deepEqual(legacy.directTools, DEFAULT_DIRECT_TOOL_SETTINGS);

  // A settings document whose directTools predates `reviewed` gets reviewed: [].
  const legacyReviewed = structuredClone(DEFAULT_SETTINGS);
  delete legacyReviewed.directTools.reviewed;
  legacyReviewed.directTools.enabled = true;
  legacyReviewed.directTools.tools = ['read'];
  validateSettings(legacyReviewed);
  assert.deepEqual(legacyReviewed.directTools.reviewed, []);
  assert.equal(legacyReviewed.directTools.enabled, true);
  assert.deepEqual(legacyReviewed.directTools.tools, ['read']);

  // A non-object container is a validation error (caller treats it as corrupt).
  const broken = { ...structuredClone(DEFAULT_SETTINGS), directTools: 'on' };
  assert.throws(() => validateSettings(broken), /Invalid settings: directTools must be an object/);
  const brokenArray = { ...structuredClone(DEFAULT_SETTINGS), directTools: [] };
  assert.throws(() => validateSettings(brokenArray), /Invalid settings: directTools must be an object/);
});

test('settings persistence: JsonStore saves the normalised directTools, reloads it, and fills defaults for an older settings.json', async () => {
  await withTempDir(async (dir) => {
    const store = new JsonStore({ dataDir: dir });
    const saved = await store.saveSettings({
      ...structuredClone(DEFAULT_SETTINGS),
      directTools: {
        enabled: true,
        tools: ['read', 'read', 'calendar_list'],
        reviewed: ['read', 'future_tool', 'read'],
        hideDedicatedAgent: false,
        timeoutMs: 99999,
        maxOutputCodePoints: 1,
        extra: 'not persisted',
      },
    });
    const expected = {
      enabled: true,
      tools: ['read', 'calendar_list'],
      reviewed: ['read', 'future_tool'],
      hideDedicatedAgent: false,
      timeoutMs: 8000,
      maxOutputCodePoints: 200,
    };
    assert.deepEqual(saved.directTools, expected);
    assert.deepEqual((await store.loadSettings()).directTools, expected);
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'settings.json'), 'utf8'));
    assert.deepEqual(onDisk.directTools, expected);

    // Simulate an older settings.json that predates directTools.
    const legacy = structuredClone(DEFAULT_SETTINGS);
    delete legacy.directTools;
    const legacyDir = path.join(dir, 'legacy');
    await fs.mkdir(legacyDir);
    await fs.writeFile(path.join(legacyDir, 'settings.json'), JSON.stringify(legacy), 'utf8');
    const legacyStore = new JsonStore({ dataDir: legacyDir });
    assert.deepEqual((await legacyStore.loadSettings()).directTools, DEFAULT_DIRECT_TOOL_SETTINGS);

    // An older settings.json with directTools but without `reviewed` backfills [].
    const legacyReviewed = structuredClone(DEFAULT_SETTINGS);
    delete legacyReviewed.directTools.reviewed;
    legacyReviewed.directTools.enabled = true;
    legacyReviewed.directTools.tools = ['read'];
    const legacyReviewedDir = path.join(dir, 'legacy-reviewed');
    await fs.mkdir(legacyReviewedDir);
    await fs.writeFile(path.join(legacyReviewedDir, 'settings.json'), JSON.stringify(legacyReviewed), 'utf8');
    const legacyReviewedStore = new JsonStore({ dataDir: legacyReviewedDir });
    const loadedLegacy = await legacyReviewedStore.loadSettings();
    assert.deepEqual(loadedLegacy.directTools.reviewed, []);
    assert.equal(loadedLegacy.directTools.enabled, true);
    assert.deepEqual(loadedLegacy.directTools.tools, ['read']);
  });
});

/* -------------------------------------------------------------------------- */
/* Manager updateSettings merge                                               */
/* -------------------------------------------------------------------------- */

test('manager.updateSettings: directTools merged (allowlist field), normalised, persisted, preserved by unrelated updates and visible in settings.get/set', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'moss-direct-tools-manager-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const ctx = createFakeHost(dsh);
  const store = new JsonStore({ dataDir: dir });
  const manager = new GlobalVoiceManager({ ctx, store, logger: ctx.logger, now: () => 1_800_000_000_000 });
  try {
    await manager.ensureReady();
    let view = await manager.getSettingsView();
    assert.deepEqual(view.settings.directTools, DEFAULT_DIRECT_TOOL_SETTINGS, 'fresh settings default off');
    assert.deepEqual(view.defaults.directTools, DEFAULT_DIRECT_TOOL_SETTINGS);

    await manager.updateSettings({
      directTools: {
        enabled: true,
        tools: ['read', 'read', 'calendar_list'],
        reviewed: ['read', 'future_tool', 'read'],
        timeoutMs: 99999,
        maxOutputCodePoints: 50,
        extra: 'dropped',
      },
    });
    view = await manager.getSettingsView();
    assert.deepEqual(view.settings.directTools, {
      enabled: true,
      tools: ['read', 'calendar_list'],
      reviewed: ['read', 'future_tool'],
      hideDedicatedAgent: true,
      timeoutMs: 8000,
      maxOutputCodePoints: 200,
    });
    assert.deepEqual(view.defaults.directTools, DEFAULT_DIRECT_TOOL_SETTINGS);

    // An unrelated settings update must keep directTools intact.
    await manager.updateSettings({ timelineReceipts: false });
    view = await manager.getSettingsView();
    assert.equal(view.settings.timelineReceipts, false);
    assert.equal(view.settings.directTools.enabled, true);
    assert.deepEqual(view.settings.directTools.tools, ['read', 'calendar_list']);
    assert.deepEqual(view.settings.directTools.reviewed, ['read', 'future_tool']);
    assert.equal(view.settings.directTools.timeoutMs, 8000);

    // A partial directTools update merges over the current directTools.
    await manager.updateSettings({ directTools: { tools: ['calendar_list'], hideDedicatedAgent: false } });
    view = await manager.getSettingsView();
    assert.equal(view.settings.directTools.enabled, true);
    assert.equal(view.settings.directTools.timeoutMs, 8000);
    assert.equal(view.settings.directTools.maxOutputCodePoints, 200);
    assert.equal(view.settings.directTools.hideDedicatedAgent, false);
    assert.deepEqual(view.settings.directTools.tools, ['calendar_list']);
    assert.deepEqual(view.settings.directTools.reviewed, ['read', 'future_tool'], 'partial directTools update preserves reviewed');

    // Read-your-writes: on disk and through the settings RPCs.
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'settings.json'), 'utf8'));
    assert.deepEqual(onDisk.directTools, view.settings.directTools);
    let rpc = await manager.handleRpc('settings.get', {}, undefined, OWNER);
    assert.equal(rpc.ok, true);
    assert.deepEqual(rpc.value.settings.directTools, view.settings.directTools);
    rpc = await manager.handleRpc(
      'settings.set',
      { settings: { directTools: { enabled: false, tools: ['calendar_list', 'calendar_list'] } } },
      undefined,
      OWNER,
    );
    assert.equal(rpc.ok, true);
    assert.equal(rpc.value.settings.directTools.enabled, false);
    assert.deepEqual(rpc.value.settings.directTools.tools, ['calendar_list']);
    assert.deepEqual(rpc.value.settings.directTools.reviewed, ['read', 'future_tool']);
    const after = await manager.getSettingsView();
    assert.equal(after.settings.directTools.enabled, false);
    assert.equal(after.settings.directTools.hideDedicatedAgent, false);
    assert.deepEqual(after.settings.directTools.reviewed, ['read', 'future_tool']);

    // `settings.set` rejects a non-object directTools through the standard envelope.
    rpc = await manager.handleRpc('settings.set', { settings: { directTools: 'on' } }, undefined, OWNER);
    assert.equal(rpc.ok, false);
    assert.equal(rpc.error.code, 'moss-concertante/invalid-settings');
  } finally {
    await manager.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* directTools.catalog RPC                                                    */
/* -------------------------------------------------------------------------- */

test('RPC directTools.catalog: returns the injected provider catalog to the owner only, without listing or calling tools itself', async () => {
  let providerCalls = 0;
  const catalog = buildDirectToolCatalog(
    [
      entry('read', { sourceKind: 'dsh', description: 'Read a file.' }),
      entry('mcp__Horizon-news__list_runs', { description: 'List runs.' }),
    ],
    onSettings(['read']),
    4242,
  );
  const plane = new ControlPlane(createStubManager(), {
    directToolsCatalog: async () => {
      providerCalls += 1;
      return catalog;
    },
  });
  try {
    const res = await plane.handle('directTools.catalog', {}, undefined, OWNER);
    assert.equal(res.ok, true);
    assert.equal(providerCalls, 1);
    assert.deepEqual(res.value, catalog);
    assert.equal(res.value.generatedAt, 4242);
    assert.equal(res.value.listerReady, true);
    assert.equal(res.value.enabledCount, 1);
    assert.equal(res.value.totalCount, 2);
    for (const item of res.value.entries) {
      assert.equal(typeof item.name, 'string');
      assert.equal(typeof item.mossName, 'string');
      assert.ok(['dsh', 'plugin', 'mcp', 'unknown'].includes(item.sourceKind));
      assert.equal(typeof item.sourceName, 'string');
      assert.ok(['read', 'write', 'unknown'].includes(item.riskHint));
      assert.equal(typeof item.available, 'boolean');
      assert.equal(typeof item.builtinExcluded, 'boolean');
      assert.ok(Array.isArray(item.riskReasons));
      assert.ok(Array.isArray(item.heavyReasons));
      assert.equal(typeof item.heavy, 'boolean');
      assert.equal(typeof item.enabled, 'boolean');
      assert.equal('newTool' in item, true);
      assert.equal(typeof item.newTool, 'boolean');
      assert.equal(typeof item.descHash, 'string');
    }

    const denied = await plane.handle('directTools.catalog', {}, undefined, { principal: { kind: 'remote' } });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'moss-concertante/forbidden');
    assert.equal(providerCalls, 1, 'a non-owner never reaches the provider');
  } finally {
    plane.dispose();
  }
});

test('RPC directTools.catalog: provider failure is wrapped in the standard error envelope; cancelled signal is reported as cancelled', async () => {
  const throwing = new ControlPlane(createStubManager(), {
    directToolsCatalog: async () => {
      throw new Error('lister exploded');
    },
  });
  try {
    const res = await throwing.handle('directTools.catalog', {}, undefined, OWNER);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'moss-concertante/internal');
    assert.equal(res.error.message, 'lister exploded');
    assert.deepEqual(res.error.details, {});

    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await throwing.handle('directTools.catalog', {}, aborted.signal, OWNER);
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, 'moss-concertante/cancelled');
  } finally {
    throwing.dispose();
  }
});

test('RPC directTools.catalog: without an injected provider it returns a listerReady:false catalog (not an error, never touches ctx.tools)', async () => {
  const plane = new ControlPlane(createStubManager());
  try {
    const res = await plane.handle('directTools.catalog', {}, undefined, OWNER);
    assert.equal(res.ok, true);
    assert.equal(res.value.listerReady, false);
    assert.equal(typeof res.value.listerError, 'string');
    assert.ok(res.value.listerError.length > 0);
    assert.deepEqual(res.value.entries, []);
    assert.equal(res.value.enabledCount, 0);
    assert.equal(res.value.totalCount, 0);
  } finally {
    plane.dispose();
  }
  const fallback = notReadyDirectToolCatalog('explicit reason', 777);
  assert.equal(fallback.generatedAt, 777);
  assert.equal(fallback.listerReady, false);
  assert.equal(fallback.listerError, 'explicit reason');
});

test('manager wiring: GlobalVoiceManagerOptions.directToolsCatalog is passed through to the RPC endpoint (real handleRpc)', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'moss-direct-tools-rpc-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const catalog = buildDirectToolCatalog(
    [entry('read', { sourceKind: 'dsh', description: 'Read a file.' })],
    onSettings(['read']),
    5150,
  );
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const ctx = createFakeHost(dsh);
  const manager = new GlobalVoiceManager({
    ctx,
    store: new JsonStore({ dataDir: dir }),
    logger: ctx.logger,
    directToolsCatalog: async () => catalog,
  });
  try {
    await manager.ensureReady();
    const res = await manager.handleRpc('directTools.catalog', {}, undefined, OWNER);
    assert.equal(res.ok, true);
    assert.deepEqual(res.value, catalog);
  } finally {
    await manager.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Executor-facing pure helpers                                               */
/* -------------------------------------------------------------------------- */

test('catalog executor helpers: only enabled+available+non-excluded rows are sendable; lookup by real or MOSS name', () => {
  const catalog = buildDirectToolCatalog(
    [
      entry('read', { sourceKind: 'dsh', sourceName: 'dsh', description: 'Read a file.' }),
      entry('web_search', { sourceKind: 'dsh', sourceName: 'dsh', description: 'Search the web.' }),
      entry('bash', { sourceKind: 'dsh', sourceName: 'dsh', description: 'Run a shell command.' }),
      entry('broken', { sourceKind: 'plugin', sourceName: 'p', available: false, unavailableReason: 'not loaded', description: 'Get a value.' }),
      entry('email_send', { sourceKind: 'plugin', sourceName: 'dsh-email', description: 'Send an email.' }),
      entry('mcp__Horizon-news__list-runs', { description: 'List runs.' }),
    ],
    onSettings(['read', 'bash', 'broken', 'email_send', 'mcp__Horizon-news__list-runs']),
    7,
  );
  const sendable = selectEnabledDirectTools(catalog);
  assert.deepEqual(sendable.map((item) => item.name).sort(), ['mcp__Horizon-news__list-runs', 'read']);

  assert.equal(isDirectToolSendable(findDirectToolByName(catalog, 'read')), true);
  assert.equal(isDirectToolSendable(findDirectToolByName(catalog, 'bash')), false);
  assert.equal(isDirectToolSendable(findDirectToolByName(catalog, 'broken')), false);
  assert.equal(isDirectToolSendable(findDirectToolByName(catalog, 'email_send')), false);
  assert.equal(isDirectToolSendable(findDirectToolByName(catalog, 'web_search')), false);

  const mcp = findDirectToolByMossName(catalog, 'mcp__Horizon_news__list_runs');
  assert.ok(mcp);
  assert.equal(mcp.name, 'mcp__Horizon-news__list-runs');
  assert.equal(mcp.mossName, 'mcp__Horizon_news__list_runs');
  assert.equal(mcp.renamed, true);
  assert.equal(findDirectToolByName(catalog, 'mcp__Horizon_news__list_runs'), undefined, 'MOSS alias is not a real name');
  assert.equal(findDirectToolByMossName(catalog, 'not-a-tool'), undefined);
});

test("the plugin's own Host tools are always excluded from direct supply", async () => {
  const { VOICE_GET_CREDENTIAL_TOOL_NAME, VOICE_REQUEST_CREDENTIAL_TOOL_NAME } = await import('../src/credentials/tools.ts');
  const { VOICE_PROGRESS_TOOL_NAME } = await import('../src/executor/task-executor.ts');
  const { MOSS_ANNOUNCE_TOOL_NAME } = await import('../src/announce/service.ts');
  const own = [
    VOICE_GET_CREDENTIAL_TOOL_NAME,
    VOICE_REQUEST_CREDENTIAL_TOOL_NAME,
    VOICE_PROGRESS_TOOL_NAME,
    MOSS_ANNOUNCE_TOOL_NAME,
  ];
  for (const name of own) {
    for (const sourceKind of ['dsh', 'plugin', 'mcp', 'unknown']) {
      const verdict = evaluateBuiltinPolicy(name, sourceKind);
      assert.equal(verdict.builtinExcluded, true, `${name} (${sourceKind}) must stay excluded`);
      assert.ok(
        String(verdict.builtinExcludedReason).includes('MOSS 插件自身工具'),
        `${name} (${sourceKind}) must carry the plugin-own-tool reason, got ${verdict.builtinExcludedReason}`,
      );
    }
  }
  // Even an explicit allowlist entry can never make them sendable.
  const catalog = buildDirectToolCatalog(
    own.map((name) => ({ name, description: 'own tool', parameters: { type: 'object', properties: {} } })),
    { ...DEFAULT_DIRECT_TOOL_SETTINGS, enabled: true, tools: [...own] },
    1_700_000_000_000,
  );
  assert.deepEqual(selectEnabledDirectTools(catalog), []);
  for (const name of own) assert.equal(isDirectToolSendable(findDirectToolByName(catalog, name)), false);
});

test('catalog newTool: explicit on every row; absent from reviewed -> true, present -> false for built-ins, plugins, MCP and ghost rows', () => {
  const catalog = buildDirectToolCatalog(
    [
      entry('read', { sourceKind: 'dsh', description: 'Read a file.' }),
      entry('write', { sourceKind: 'dsh', description: 'Write a file.' }),
      entry('bash', { sourceKind: 'dsh', description: 'Run a shell command.' }),
      entry('calendar_list', { sourceKind: 'plugin', sourceName: 'dsh-calendar-pro', description: 'List events.' }),
      entry('mcp__srv__known', { description: 'Get a value.' }),
      entry('mcp__srv__brand_new', { description: 'Get a value.' }),
    ],
    offSettings(['ghost-known', 'ghost-new'], {
      reviewed: ['write', 'calendar_list', 'mcp__srv__known', 'ghost-known'],
    }),
    1000,
  );
  const map = byName(catalog);

  for (const item of catalog.entries) {
    assert.equal('newTool' in item, true, `${item.name} must explicitly carry newTool`);
    assert.equal(typeof item.newTool, 'boolean', `${item.name}.newTool must be a boolean`);
  }

  // Built-in DSH tools (reviewed or not, excluded or not).
  assert.equal(map.read.newTool, true);
  assert.equal(map.write.newTool, false);
  assert.equal(map.write.builtinExcluded, true, 'write is excluded, yet still reports newTool');
  assert.equal(map.bash.newTool, true);
  assert.equal(map.bash.builtinExcluded, true, 'bash is excluded, yet still reports newTool');

  // Plugin tool.
  assert.equal(map.calendar_list.newTool, false);

  // MCP tools (both reviewed states).
  assert.equal(map['mcp__srv__known'].newTool, false);
  assert.equal(map['mcp__srv__brand_new'].newTool, true);

  // Ghost rows (selected names missing from the lister) are evaluated too.
  assert.equal(map['ghost-known'].available, false);
  assert.equal(map['ghost-known'].newTool, false);
  assert.equal(map['ghost-new'].available, false);
  assert.equal(map['ghost-new'].newTool, true);
});

test('catalog newTool is advisory only: unreviewed new tools stay enabled/sendable when manually selected; reviewing never changes enabled or sendability', () => {
  const entries = [
    entry('read', { sourceKind: 'dsh', sourceName: 'dsh', description: 'Read a file.' }),
    entry('calendar_list', { sourceKind: 'plugin', sourceName: 'dsh-calendar-pro', description: 'List events.' }),
    entry('mcp__srv__brand_new', { description: 'Get a value.' }),
  ];
  const tools = ['read', 'calendar_list', 'mcp__srv__brand_new'];
  const fresh = buildDirectToolCatalog(entries, onSettings(tools, { reviewed: [] }), 1);
  const reviewed = buildDirectToolCatalog(entries, onSettings(tools, { reviewed: [...tools] }), 1);
  const freshMap = byName(fresh);
  const reviewedMap = byName(reviewed);

  for (const name of tools) {
    assert.equal(freshMap[name].newTool, true, `${name} is new before review`);
    assert.equal(reviewedMap[name].newTool, false, `${name} is not new after review`);
    assert.equal(freshMap[name].enabled, true, `${name} can be enabled while new`);
    assert.equal(freshMap[name].enabled, reviewedMap[name].enabled);
    assert.equal(isDirectToolSendable(freshMap[name]), true, `${name} can be sent while new`);
    assert.equal(isDirectToolSendable(freshMap[name]), isDirectToolSendable(reviewedMap[name]));
  }
  assert.equal(fresh.enabledCount, tools.length);
  assert.equal(fresh.enabledCount, reviewed.enabledCount);
  assert.deepEqual(
    selectEnabledDirectTools(fresh).map((item) => item.name).sort(),
    selectEnabledDirectTools(reviewed).map((item) => item.name).sort(),
  );
  assert.deepEqual(selectEnabledDirectTools(fresh).map((item) => item.name).sort(), [...tools].sort());

  // newTool never overrides builtinExcluded: an unreviewed excluded tool stays off.
  const blocked = buildDirectToolCatalog([entry('bash', { sourceKind: 'dsh' })], onSettings(['bash'], { reviewed: [] }), 1);
  assert.equal(byName(blocked).bash.newTool, true);
  assert.equal(byName(blocked).bash.enabled, false);
  assert.equal(isDirectToolSendable(byName(blocked).bash), false);
});

test('builtin policy: MOSS plugin own-tool prefix concertante_* excludes all four source kinds; mcp__x__concertante_y is not caught', () => {
  for (const name of ['concertante_future_tool']) {
    for (const sourceKind of ['dsh', 'plugin', 'mcp', 'unknown']) {
      const verdict = evaluateBuiltinPolicy(name, sourceKind);
      assert.equal(verdict.builtinExcluded, true, `${name} (${sourceKind}) must be excluded`);
      assert.ok(
        String(verdict.builtinExcludedReason).includes('MOSS 插件自身工具'),
        `${name} (${sourceKind}) must carry the plugin-own-tool reason, got ${verdict.builtinExcludedReason}`,
      );
    }
    const viaCatalog = buildDirectToolCatalog(
      [entry(name, { sourceKind: 'plugin', sourceName: 'dsh-moss-concertante' })],
      onSettings([name]),
      1,
    );
    assert.equal(viaCatalog.entries[0].builtinExcluded, true);
    assert.equal(String(viaCatalog.entries[0].builtinExcludedReason).includes('MOSS 插件自身工具'), true);
    assert.equal(viaCatalog.entries[0].enabled, false);
    assert.deepEqual(selectEnabledDirectTools(viaCatalog), []);
  }

  // MCP public names start with `mcp__`, so the concertante_ prefix never hits them.
  for (const name of ['mcp__x__concertante_y']) {
    for (const sourceKind of ['mcp', 'plugin', 'unknown']) {
      const verdict = evaluateBuiltinPolicy(name, sourceKind);
      assert.equal(
        verdict.builtinExcluded,
        false,
        `${name} (${sourceKind}) must not be hit by the concertante_ prefix: ${verdict.builtinExcludedReason}`,
      );
    }
  }
  const mcpCatalog = buildDirectToolCatalog(
    [entry('mcp__x__concertante_y', { description: 'List values.' })],
    onSettings(['mcp__x__concertante_y']),
    1,
  );
  const row = mcpCatalog.entries[0];
  assert.equal(row.sourceKind, 'mcp');
  assert.equal(row.sourceName, 'x');
  assert.equal(row.builtinExcluded, false);
  assert.equal(row.enabled, true);
  assert.equal(isDirectToolSendable(row), true);
});

/* -------------------------------------------------------------------------- */
/* Native `standard` preset for direct tools (PTC default compatibility)      */
/* -------------------------------------------------------------------------- */

function registerMockTool(dsh, name) {
  dsh.tools.register({
    name,
    description: 'Demo direct tool.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return `${name}-ok`;
    },
  });
}

function makeRecordingLogger() {
  const logs = { debug: [], info: [], warn: [], error: [] };
  const logger = {
    debug: (...args) => logs.debug.push(args),
    info: (...args) => logs.info.push(args),
    warn: (...args) => logs.warn.push(args),
    error: (...args) => logs.error.push(args),
  };
  return { logger, logs };
}

test('catalog no-native-preset override: every row becomes unavailable with the explicit reason and nothing is sendable', () => {
  const catalog = buildDirectToolCatalog(
    [
      entry('read', { sourceKind: 'dsh', sourceName: 'dsh' }),
      entry('demo_read', { sourceKind: 'plugin', sourceName: 'demo' }),
    ],
    onSettings(['read', 'demo_read', 'ghost_tool']),
    9000,
    { unavailableReason: DIRECT_TOOL_NO_NATIVE_PRESET_REASON },
  );
  assert.equal(catalog.listerReady, true);
  assert.equal(catalog.entries.length, 3);
  for (const item of catalog.entries) {
    assert.equal(item.available, false, item.name);
    assert.equal(item.unavailableReason, DIRECT_TOOL_NO_NATIVE_PRESET_REASON, item.name);
    assert.equal(item.enabled, item.name === 'ghost_tool', 'ghost rows keep the settings-UI enabled flag');
  }
  assert.equal(catalog.enabledCount, 1, 'only the selected ghost row keeps enabled:true');
  assert.deepEqual(selectEnabledDirectTools(catalog), []);
});

test('mock agentPresets ptc mode: resolve() returns ptc, mount exposes only run_code as root, other tools are bindings (get undefined, execute UNKNOWN_TOOL)', async (t) => {
  const dsh = createMockDsh({ allowed: [], sessions: [], agentPresets: 'ptc' });
  registerMockTool(dsh, 'demo_read');
  assert.deepEqual(await dsh.agentPresets.resolve(), { id: 'ptc' });
  assert.deepEqual(await dsh.agentPresets.resolve('standard'), { id: 'standard' });
  const handle = await dsh.agents.create({
    sessionId: 'probe-ptc',
    meta: {},
    setup: async (agentCtx) => {
      await dsh.agentPresets.mount(agentCtx, 'standard');
    },
  });
  t.after(async () => {
    try {
      await handle.dispose?.();
    } catch {
      /* ignore */
    }
  });
  assert.deepEqual(dsh.tools.getAll(handle.agent).map((definition) => definition.name), ['run_code']);
  assert.equal(dsh.tools.get('demo_read', handle.agent), undefined);
  assert.equal(dsh.tools.get('run_code', handle.agent)?.name, 'run_code');
  const res = await dsh.tools.execute({
    calls: [{ id: 'call-1', name: 'demo_read', arguments: '{}' }],
    agent: handle.agent,
  });
  assert.equal(res.results[0].result.isError, true);
  assert.equal(res.results[0].result.error.info.code, 'UNKNOWN_TOOL');
});

test('direct-tools agent explicitly resolves standard: standard mounts natively; ptc root, not-found, and broken mark it unavailable with code no-native-preset and a machine-code-only warn log', async (t) => {
  // Explicit standard: resolve('standard') -> native, all tools visible.
  {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'moss-direct-preset-standard-'));
    t.after(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });
    const dsh = createMockDsh({ allowed: [], sessions: [], agentPresets: 'standard' });
    registerMockTool(dsh, 'demo_read');
    const { logger, logs } = makeRecordingLogger();
    const host = createFakeHost(dsh, logger);
    const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => onSettings(['demo_read']), logger });
    t.after(async () => {
      try {
        await agent.dispose();
      } catch {
        /* ignore */
      }
    });
    const status = await agent.ensure();
    assert.equal(status.ready, true, JSON.stringify(status));
    assert.equal(dsh.presetResolveCalls.includes(DIRECT_TOOLS_AGENT_PRESET), true, 'explicit standard preset requested');
    assert.equal(dsh.presetMountCalls.at(-1).id, 'standard');
    const record = dsh.createdAgents.at(-1);
    assert.equal(record.options.meta.agentPreset, 'standard');
    assert.equal(dsh.tools.get('demo_read', record.agent)?.name, 'demo_read', 'native root exposes the tool');
    const visible = await agent.listVisible();
    assert.deepEqual(visible.map((item) => item.name), ['demo_read']);
    assert.equal(logs.warn.length, 0);
  }

  for (const mode of ['ptc', 'not-found', 'broken']) {
    const dir = await fs.mkdtemp(path.join(tmpdir(), `moss-direct-preset-${mode}-`));
    t.after(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });
    const dsh = createMockDsh({ allowed: [], sessions: [], agentPresets: mode });
    registerMockTool(dsh, 'demo_read');
    const { logger, logs } = makeRecordingLogger();
    const host = createFakeHost(dsh, logger);
    const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => onSettings(['demo_read']), logger });
    t.after(async () => {
      try {
        await agent.dispose();
      } catch {
        /* ignore */
      }
    });
    const status = await agent.ensure();
    assert.equal(status.ready, false, mode);
    assert.equal(status.code, DIRECT_TOOLS_NO_NATIVE_PRESET_CODE, mode);
    assert.equal(status.error, DIRECT_TOOL_NO_NATIVE_PRESET_REASON, mode);
    assert.equal(agent.isReady(), false, mode);
    assert.equal(agent.getAgent(), undefined, mode);
    assert.equal(dsh.presetResolveCalls.includes(DIRECT_TOOLS_AGENT_PRESET), true, `${mode}: explicitly asks for standard`);
    const warn = logs.warn.find((args) => args[1]?.code === DIRECT_TOOLS_NO_NATIVE_PRESET_CODE);
    assert.ok(warn, `${mode}: warn log with the machine code exists`);
    assert.equal(warn[0], 'dsh-moss-concertante: direct tools unavailable');
    assert.equal(JSON.stringify(warn).includes('demo_read'), false, `${mode}: warn log contains no tool names`);
    assert.equal(JSON.stringify(warn).includes('Unknown agent preset'), false, `${mode}: warn log contains no raw error text`);
    if (mode === 'ptc') {
      assert.equal(dsh.presetMountCalls.length >= 1, true, `${mode}: mount was attempted`);
      assert.equal(dsh.presetMountCalls.at(-1).id, 'standard');
    } else {
      assert.equal(dsh.presetMountCalls.length, 0, `${mode}: fails before mounting`);
    }
  }
});

test('manager canCreateWithStandardPreset probes agentPresets.resolve(standard) optionally: true for a healthy standard, false for not-found/broken, undefined without the service', async (t) => {
  for (const [mode, expected] of [['standard', true], ['not-found', false], ['broken', false]]) {
    const dir = await fs.mkdtemp(path.join(tmpdir(), `moss-direct-probe-${mode}-`));
    t.after(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });
    const dsh = createMockDsh({ allowed: [], sessions: [], agentPresets: mode });
    const ctx = createFakeHost(dsh);
    const manager = new GlobalVoiceManager({ ctx, store: new JsonStore({ dataDir: dir }), logger: ctx.logger });
    t.after(async () => {
      try {
        await manager.dispose();
      } catch {
        /* ignore */
      }
    });
    await manager.ensureReady();
    assert.equal(await manager.canCreateWithStandardPreset(), expected, mode);
  }

  const dir = await fs.mkdtemp(path.join(tmpdir(), 'moss-direct-probe-missing-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const ctx = createFakeHost(dsh);
  delete ctx.agentPresets;
  const manager = new GlobalVoiceManager({ ctx, store: new JsonStore({ dataDir: dir }), logger: ctx.logger });
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
  });
  await manager.ensureReady();
  assert.equal(await manager.canCreateWithStandardPreset(), undefined);
});

test('direct-tools agent warns once per instance for repeated no-native-preset failures and warns again after recovery then another failure', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'moss-direct-warn-once-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const dsh = createMockDsh({ allowed: [], sessions: [], agentPresets: 'not-found' });
  registerMockTool(dsh, 'demo_read');
  const { logger, logs } = makeRecordingLogger();
  const host = createFakeHost(dsh, logger);
  const agent = new DirectToolsAgent({ ctx: host, dataDir: dir, getSettings: () => onSettings(['demo_read']), logger });
  t.after(async () => {
    try {
      await agent.dispose();
    } catch {
      /* ignore */
    }
  });
  const warnCount = () => logs.warn.filter((args) => args[1]?.code === DIRECT_TOOLS_NO_NATIVE_PRESET_CODE).length;

  const first = await agent.ensure();
  const second = await agent.ensure();
  assert.equal(first.ready, false);
  assert.equal(second.ready, false);
  assert.equal(first.code, DIRECT_TOOLS_NO_NATIVE_PRESET_CODE);
  assert.equal(second.code, DIRECT_TOOLS_NO_NATIVE_PRESET_CODE);
  assert.equal(dsh.presetResolveCalls.length, 2, 'each ensure re-resolves so recovery stays automatic');
  assert.equal(warnCount(), 1, 'repeated ensures warn only once per instance');

  // Recovery: standard becomes available → ready resets the warn latch.
  dsh.agentPresets.resolve = async (id) => ({ id: typeof id === 'string' && id.length > 0 ? id : 'ptc' });
  dsh.agentPresets.mount = async (agentCtx) => {
    if (agentCtx?.agent) dsh.tools.mountAgent(agentCtx.agent, 'native');
  };
  const recovered = await agent.ensure();
  assert.equal(recovered.ready, true, JSON.stringify(recovered));

  // Fail again on the same instance: the warn fires again.
  agent.poisonIfCurrent(agent.getAgent());
  dsh.agentPresets.resolve = async () => {
    const error = new Error('Unknown agent preset: standard');
    error.code = 'agent-preset/not-found';
    throw error;
  };
  const failedAgain = await agent.ensure();
  assert.equal(failedAgain.ready, false);
  assert.equal(failedAgain.code, DIRECT_TOOLS_NO_NATIVE_PRESET_CODE);
  assert.equal(warnCount(), 2, 'warn fires again after recovery');
});

test('manager direct tools: explicit standard offers the selected tool; ptc-root and not-found leave every catalog row with the new reason, warn, and offer no direct tools', async (t) => {
  for (const mode of ['standard', 'ptc', 'not-found']) {
    const dir = await fs.mkdtemp(path.join(tmpdir(), `moss-direct-manager-${mode}-`));
    t.after(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });
    const dsh = createMockDsh({ allowed: [], sessions: [], agentPresets: mode });
    registerMockTool(dsh, 'demo_read');
    const { logger, logs } = makeRecordingLogger();
    const host = createFakeHost(dsh, logger);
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
      directTools: { enabled: true, tools: ['demo_read'], hideDedicatedAgent: true, timeoutMs: 1000, maxOutputCodePoints: 800 },
    });
    const catalog = await manager.directToolsCatalog();
    assert.equal(catalog.listerReady, true, mode);
    const demo = catalog.entries.find((item) => item.name === 'demo_read');
    assert.ok(demo, `${mode}: selected tool has a catalog row`);
    await manager.prepareDirectTools();
    const offered = manager.buildConfigureOptions(DEFAULT_PROFILE).tools.map((tool) => tool.name);
    if (mode === 'standard') {
      assert.equal(demo.available, true, mode);
      assert.equal(demo.enabled, true, mode);
      assert.equal(catalog.enabledCount, 1, mode);
      assert.equal(offered.includes('demo_read'), true, `${mode}: selected tool is offered to MOSS`);
      assert.equal(logs.warn.some((args) => args[1]?.code === DIRECT_TOOLS_NO_NATIVE_PRESET_CODE), false, mode);
    } else {
      assert.equal(demo.available, false, mode);
      assert.equal(demo.enabled, false, mode);
      assert.equal(catalog.enabledCount, 0, mode);
      for (const item of catalog.entries) {
        assert.equal(item.available, false, `${mode}: ${item.name} unavailable`);
        assert.equal(item.unavailableReason, DIRECT_TOOL_NO_NATIVE_PRESET_REASON, `${mode}: ${item.name} reason`);
      }
      assert.equal(offered.includes('demo_read'), false, `${mode}: no direct tool offered to MOSS`);
      assert.equal(
        logs.warn.some((args) => args[1]?.code === DIRECT_TOOLS_NO_NATIVE_PRESET_CODE),
        true,
        `${mode}: warn log emitted`,
      );
    }
  }
});
