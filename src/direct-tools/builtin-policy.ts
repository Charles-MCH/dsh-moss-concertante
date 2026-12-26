/**
 * Static built-in tool policy for MOSS direct tools.
 *
 * The table below targets the shipped tool surface of DSH `0.4.0-alpha.1`
 * (the `@deepseek-ai/dsh-tool-*` / `@deepseek-ai/dsh-*-tool-*` packages that
 * register on `ctx.tools`, as harvested by DSH's `gen-tool-catalog` test:
 * fs read/search, shell/terminal, fs write, subagent control, plugin manager,
 * computer-use, schedule, worktree, goal, MCP resources, session search,
 * todo, team task, document, web and IM tools, plus the config-driven
 * `subagent_fork` / `subagent_claude_code` aliases and `cua`).
 *
 * Two layers:
 *  1. BUILTIN_EXCLUSION_RULES — category rules keyed by exact name or name
 *     prefix. A hit is always excluded (`builtinExcluded: true`) with the
 *     category as the reason, regardless of the source kind. Excluded tools
 *     stay visible in the catalog as a review hint, but can never be enabled.
 *  2. KNOWN_DSH_BUILTIN_TOOLS — the inventory of DSH 0.4.0-alpha.1 built-ins.
 *     A `sourceKind: 'dsh'` entry that is NOT in this inventory is a new
 *     built-in introduced by a DSH upgrade; it is excluded by default with
 *     the fixed reason `DSH 新增内置工具，需评审` until this table is updated.
 *
 * Plugin and MCP tools are not subject to layer 2; they are only filtered by
 * layer 1 (plus user selection in settings).
 */
import type { DirectToolSourceKind } from './types.js';

export interface BuiltinExclusionRule {
  /** Human-readable category shown in `builtinExcludedReason`. */
  readonly category: string;
  /** Exact tool names excluded by this category. */
  readonly exact?: readonly string[];
  /** Tool-name prefixes excluded by this category. */
  readonly prefixes?: readonly string[];
}

/**
 * Order matters only for the reason shown when several rules match; the
 * first matching rule wins. Prefix entries must include their trailing `_`
 * (or other separator) so `read` never matches `read_image` by accident.
 */
export const BUILTIN_EXCLUSION_RULES: readonly BuiltinExclusionRule[] = Object.freeze([
  Object.freeze({
    // This plugin's own Host tools are registered globally on `ctx.tools`, so
    // the dedicated Agent sees them like any other inherited tool. They must
    // never be offered to the voice model: `concertante_backend_get_credential` can return
    // a credential in plaintext, `concertante_backend_report_progress` belongs to delegated
    // tasks, and `concertante_backend_announce` would let MOSS speak to the user through
    // itself. A test pins these names to the exported constants so a rename
    // cannot silently drop the exclusion.
    category: 'MOSS 插件自身工具',
    exact: Object.freeze([
      'concertante_backend_get_credential',
      'concertante_backend_request_credential',
      'concertante_backend_report_progress',
      'concertante_backend_announce',
    ]),
    // Forward-looking prefix rules: any future globally registered tool of
    // this plugin (`concertante_*`) is excluded without waiting for a
    // table update. MCP public names all start with `mcp__`, so they can
    // never be hit by these prefixes.
    prefixes: Object.freeze(['concertante_']),
  }),
  Object.freeze({
    category: '终端/命令执行',
    exact: Object.freeze(['bash', 'pwsh', 'run_code', 'shell', 'exec', 'command']),
    prefixes: Object.freeze(['terminal_', 'user_terminal_', 'shell_', 'exec_']),
  }),
  Object.freeze({
    category: '文件写入',
    exact: Object.freeze(['write', 'edit', 'apply_patch', 'str_replace_editor']),
    // document_convert / document_recalculate / document_render produce files.
    prefixes: Object.freeze(['document_']),
  }),
  Object.freeze({
    category: '子代理',
    exact: Object.freeze([
      'subagent',
      'send_message',
      'wait_agent',
      'interrupt_agent',
      'list_agents',
      'list_subagent_models',
    ]),
    prefixes: Object.freeze(['subagent_']),
  }),
  Object.freeze({
    category: '插件管理',
    exact: Object.freeze(['plugin_manager', 'plugin_market']),
    prefixes: Object.freeze(['plugin_']),
  }),
  Object.freeze({
    category: 'CUA/计算机使用',
    exact: Object.freeze(['cua', 'ghost']),
    prefixes: Object.freeze(['cua_', 'stagehand_', 'computer_']),
  }),
  Object.freeze({
    category: '定时任务创建/修改/删除',
    exact: Object.freeze(['schedule_create', 'schedule_edit', 'schedule_delete', 'schedule_remove']),
    prefixes: Object.freeze(['schedule_delete', 'schedule_remove']),
  }),
  Object.freeze({
    category: '工作树',
    exact: Object.freeze(['enter_worktree', 'exit_worktree']),
    prefixes: Object.freeze(['worktree_']),
  }),
  Object.freeze({
    category: '目标写入',
    exact: Object.freeze(['create_goal', 'update_goal']),
  }),
  Object.freeze({
    category: '时间线写入',
    prefixes: Object.freeze(['timeline_']),
  }),
  Object.freeze({
    category: '审批/权限/交互',
    exact: Object.freeze(['ask_user_question', 'exit_plan_mode', 'request_approval']),
    prefixes: Object.freeze(['approval_', 'permission_', 'access_']),
  }),
  Object.freeze({
    category: '凭据',
    prefixes: Object.freeze(['credential_', 'credentials_', 'secret_', 'secrets_']),
  }),
  Object.freeze({
    category: '邮件（一律后台委派）',
    prefixes: Object.freeze(['email_', 'mail_']),
  }),
  Object.freeze({
    category: '外部消息发送',
    exact: Object.freeze(['im_send', 'im_send_file', 'im_reply', 'session_send_message']),
    prefixes: Object.freeze(['im_send', 'im_reply']),
  }),
  Object.freeze({
    category: '会话/团队状态写入',
    exact: Object.freeze(['todo_write', 'change_host', 'team_task_create', 'team_task_update']),
    prefixes: Object.freeze(['team_task_']),
  }),
  Object.freeze({
    category: '后台作业控制',
    exact: Object.freeze(['job_kill']),
  }),
]);

/**
 * Known DSH 0.4.0-alpha.1 built-in tool names (the whitelist used only to
 * detect *new* bundled tools after a DSH upgrade). Includes the shipped
 * aliases from the subagent tool config, `cua` (computer-use) and `ghost`.
 * Tools that already hit a category rule above are listed here as well, so
 * their exclusion reason stays the specific category rather than "new".
 */
export const KNOWN_DSH_BUILTIN_TOOLS: readonly string[] = Object.freeze([
  'apply_patch',
  'ask_user_question',
  'bash',
  'change_host',
  'cordis_inspect',
  'create_goal',
  'cua',
  'document_convert',
  'document_recalculate',
  'document_render',
  'edit',
  'enter_worktree',
  'exit_plan_mode',
  'exit_worktree',
  'get_goal',
  'ghost',
  'glob',
  'grep',
  'im_history',
  'im_members',
  'im_read',
  'im_read_file',
  'im_read_image',
  'im_reply',
  'im_send',
  'im_send_file',
  'interrupt_agent',
  'job_kill',
  'job_list',
  'job_output',
  'list_agents',
  'list_host',
  'list_mcp_resource_templates',
  'list_mcp_resources',
  'list_session',
  'list_subagent_models',
  'list_workspace',
  'load_workspace_dependencies',
  'lsp',
  'plugin_manager',
  'plugin_market',
  'present',
  'pwsh',
  'read',
  'read_image',
  'read_mcp_resource',
  'run_code',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'send_message',
  'session_event_read',
  'session_event_search',
  'session_event_trace',
  'session_search',
  'session_send_message',
  'session_trace',
  'skill',
  'stagehand_act',
  'stagehand_extract',
  'stagehand_navigate',
  'stagehand_observe',
  'stagehand_screenshot',
  'stagehand_tabs',
  'str_replace_editor',
  'subagent',
  'subagent_claude_code',
  'subagent_fork',
  'subagent_oar',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'terminal_close',
  'terminal_list',
  'terminal_open',
  'terminal_read',
  'terminal_send',
  'terminal_signal',
  'todo_write',
  'update_goal',
  'user_terminal_list',
  'user_terminal_read',
  'wait_agent',
  'web_fetch',
  'web_search',
  'write',
]);

const KNOWN_DSH_BUILTIN_SET: ReadonlySet<string> = new Set(KNOWN_DSH_BUILTIN_TOOLS);

/** Fixed reason for a `dsh` tool that is not in the known inventory. */
export const NEW_DSH_BUILTIN_REASON = 'DSH 新增内置工具，需评审';

export interface BuiltinExclusionDecision {
  builtinExcluded: boolean;
  builtinExcludedReason?: string;
}

/** Whether `name` is a known DSH 0.4.0-alpha.1 built-in tool. */
export function isKnownDshBuiltin(name: string): boolean {
  return KNOWN_DSH_BUILTIN_SET.has(name);
}

/** The category reason when a name hits the static exclusion table, else undefined. */
export function builtinExclusionCategory(name: string): string | undefined {
  for (const rule of BUILTIN_EXCLUSION_RULES) {
    if (rule.exact !== undefined && rule.exact.includes(name)) {
      return `内置排除（${rule.category}）：精确命中 ${name}`;
    }
    if (rule.prefixes !== undefined) {
      for (const prefix of rule.prefixes) {
        if (name.startsWith(prefix)) {
          return `内置排除（${rule.category}）：名称前缀 ${prefix}`;
        }
      }
    }
  }
  return undefined;
}

/**
 * Evaluate the complete built-in policy for one tool. Category rules apply to
 * every source kind; the "new DSH built-in" rule applies only when the
 * resolved source kind is `'dsh'` and the name is outside the known inventory.
 */
export function evaluateBuiltinPolicy(
  name: string,
  sourceKind: DirectToolSourceKind,
): BuiltinExclusionDecision {
  const category = builtinExclusionCategory(name);
  if (category !== undefined) return { builtinExcluded: true, builtinExcludedReason: category };
  if (sourceKind === 'dsh' && !isKnownDshBuiltin(name)) {
    return { builtinExcluded: true, builtinExcludedReason: NEW_DSH_BUILTIN_REASON };
  }
  return { builtinExcluded: false };
}
