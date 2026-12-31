/**
 * Pure catalog builder for MOSS direct tools.
 *
 * `buildDirectToolCatalog(entries, settings, now)` never touches the network,
 * the filesystem, DSH or an Agent. The Host-side `DirectToolLister` produces
 * `DirectToolListerEntry[]`; this module only classifies/groups/aliases them
 * and computes the derived, advisory hints:
 *   - MOSS function-name alias (must match `[A-Za-z_][A-Za-z0-9_]{0,63}`),
 *     deterministic and collision-free;
 *   - risk hint (`read` / `write` / `unknown`) — advisory only;
 *   - heavy-tool hint — advisory only;
 *   - static built-in exclusion (`builtin-policy.ts`);
 *   - `enabled` from settings + exclusion/availability + the 128 ceiling.
 *
 * Nothing here executes a tool. The dedicated-agent/executor must still
 * re-check `selectEnabledDirectTools()` (and the MOSS ceiling) at call time.
 */
import { createHash } from 'node:crypto';

import { MOSS_LIMITS } from '../types.js';
import { evaluateBuiltinPolicy } from './builtin-policy.js';
import { normalizeDirectToolSettings } from './settings.js';
import {
  DIRECT_TOOL_SETTINGS_LIMITS,
  MOSS_CONTROL_TOOL_NAMES,
  MOSS_RESERVED_TOOL_NAMES,
} from './types.js';
import type {
  DirectToolCatalog,
  DirectToolCatalogEntry,
  DirectToolListerEntry,
  DirectToolRiskHint,
  DirectToolSourceKind,
  DirectToolSettings,
} from './types.js';

const SOURCE_KINDS: readonly DirectToolSourceKind[] = ['dsh', 'plugin', 'mcp', 'unknown'];
const SOURCE_KIND_SET: ReadonlySet<string> = new Set<string>(SOURCE_KINDS);
const SOURCE_KIND_ORDER: Readonly<Record<DirectToolSourceKind, number>> = {
  dsh: 0,
  plugin: 1,
  mcp: 2,
  unknown: 3,
};

/** MOSS function-name rule (official rule; MOSS itself only checks the count). */
const MOSS_TOOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_MOSS_NAMES: ReadonlySet<string> = new Set<string>([
  ...MOSS_CONTROL_TOOL_NAMES,
  ...MOSS_RESERVED_TOOL_NAMES,
]);
/** `mcp__<server>__<tool>` public MCP function name. */
const MCP_PUBLIC_NAME_RE = /^mcp__(.+?)__(.+)$/;
const MAX_MOSS_NAME_LENGTH = DIRECT_TOOL_SETTINGS_LIMITS.maxMossNameLength;
/** Hash lengths tried in order; 8 is the contract default, longer ones only on a residual collision. */
const ALIAS_HASH_LENGTHS: readonly number[] = [8, 12, 16, 24, 32, 48];

/** Fixed reason required by the contract for tools over the MOSS ceiling. */
export const DIRECT_TOOL_OVER_LIMIT_REASON = '超过 MOSS 工具上限 128';
/** Reason for a selected real tool name that the lister no longer reports. */
export const DIRECT_TOOL_MISSING_REASON = '工具当前不可见，可能已卸载或未加载';
/** Fallback reason when the lister reports a tool as unavailable without one. */
export const DIRECT_TOOL_UNAVAILABLE_REASON = '工具当前不可用';
/** Default listerError when the RPC has no injected provider yet. */
export const DIRECT_TOOL_NO_PROVIDER_REASON = '工具清单提供者尚未接入（directTools.catalog）';
/** Reason shown on every direct-tool row when no native session mode is available. */
export const DIRECT_TOOL_NO_NATIVE_PRESET_REASON = '直供不可用：当前 profile 没有可用的原生会话模式（standard）';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function truncateCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join('');
}

/* -------------------------------------------------------------------------- */
/* MOSS name alias                                                            */
/* -------------------------------------------------------------------------- */

/** Replace every character outside `[A-Za-z0-9_]`, prefix `_` if it starts with a digit. */
function sanitizeMossBase(name: string): string {
  let out = '';
  for (const ch of name) out += /^[A-Za-z0-9_]$/.test(ch) ? ch : '_';
  if (out.length === 0) out = '_';
  if (/^[0-9]/.test(out)) out = `_${out}`;
  return out;
}

function aliasWithHash(base: string, hashHex: string, hashLength: number): string {
  const hash = hashHex.slice(0, hashLength);
  const maxStem = MAX_MOSS_NAME_LENGTH - 1 - hash.length;
  const stem = base.length > maxStem ? base.slice(0, maxStem) : base;
  return `${stem}_${hash}`;
}

interface AliasState {
  readonly name: string;
  readonly base: string;
  /** True when the real name itself is already a legal MOSS name. */
  readonly natural: boolean;
  needsHash: boolean;
  alias: string | undefined;
}

/**
 * Assign one deterministic, collision-free MOSS alias per real tool name.
 * Input is sorted by real name first, so the result never depends on lister
 * order. A legal, unreserved, collision-free name is kept as-is; otherwise
 * the sanitised base is used, and when that is over-long, reserved or
 * colliding we append `_` + the first 8 hex chars of sha256(real name).
 * Residual collisions deterministically extend the hash (never silently).
 */
export function assignMossToolNames(names: readonly string[]): ReadonlyMap<string, string> {
  const states: AliasState[] = [...new Set(names)].sort(compareCodeUnits).map((name) => {
    const natural = MOSS_TOOL_NAME_RE.test(name);
    const base = natural ? name : sanitizeMossBase(name);
    return {
      name,
      base,
      natural,
      needsHash: base.length > MAX_MOSS_NAME_LENGTH || FORBIDDEN_MOSS_NAMES.has(base),
      alias: undefined,
    };
  });

  // First pass: candidates that do not need a hash. Group by candidate so a
  // sanitised name can never silently steal a real tool's own legal name.
  const groups = new Map<string, AliasState[]>();
  for (const state of states) {
    if (state.needsHash) continue;
    const list = groups.get(state.base);
    if (list === undefined) groups.set(state.base, [state]);
    else list.push(state);
  }

  const used = new Set<string>(FORBIDDEN_MOSS_NAMES);
  for (const [base, group] of groups) {
    const only = group[0];
    if (group.length === 1 && only !== undefined) {
      only.alias = base;
      used.add(base);
      continue;
    }
    // A real name equal to its candidate wins; every other member hashes.
    const naturalKeeper = group.find((state) => state.natural && state.name === base);
    if (naturalKeeper !== undefined) {
      naturalKeeper.alias = base;
      used.add(base);
      for (const state of group) {
        if (state !== naturalKeeper) state.needsHash = true;
      }
    } else {
      for (const state of group) state.needsHash = true;
    }
  }

  // Second pass: append the real name's hash. Iterate in sorted name order and
  // keep the used set updated so two hashed aliases cannot collide either.
  for (const state of states) {
    if (state.alias !== undefined) continue;
    const hashHex = sha256Hex(state.name);
    let alias: string | undefined;
    for (const length of ALIAS_HASH_LENGTHS) {
      const candidate = aliasWithHash(state.base, hashHex, length);
      if (!FORBIDDEN_MOSS_NAMES.has(candidate) && !used.has(candidate)) {
        alias = candidate;
        break;
      }
    }
    if (alias === undefined) {
      // Astronomically unlikely fallback: deterministic numeric suffix.
      for (let n = 1; n < 1_000_000; n += 1) {
        const suffix = `_${n}`;
        const stem = state.base.slice(0, MAX_MOSS_NAME_LENGTH - suffix.length);
        const candidate = `${stem}${suffix}`;
        if (!FORBIDDEN_MOSS_NAMES.has(candidate) && !used.has(candidate)) {
          alias = candidate;
          break;
        }
      }
    }
    if (alias === undefined) {
      throw new Error(`direct-tools: unable to assign a unique MOSS alias for "${state.name}"`);
    }
    state.alias = alias;
    used.add(alias);
  }

  const result = new Map<string, string>();
  for (const state of states) result.set(state.name, state.alias as string);
  return result;
}

/* -------------------------------------------------------------------------- */
/* Risk hint (advisory only)                                                  */
/* -------------------------------------------------------------------------- */

/** Write/state-changing verbs. Advisory only — never a gate. */
const WRITE_VERBS: readonly string[] = Object.freeze([
  'create', 'delete', 'send', 'update', 'cancel', 'remove', 'submit', 'pay', 'invite', 'kick',
  'write', 'edit', 'move', 'execute', 'run', 'upload', 'download', 'approve', 'revoke', 'grant',
  'rename', 'install', 'uninstall', 'purge', 'drop', 'reset', 'set', 'put', 'post', 'patch',
  'clear', 'mark', 'archive', 'star', 'reply', 'forward', 'schedule', 'book', 'reserve', 'order',
  'buy', 'refund', 'transfer', 'add', 'insert', 'append', 'modify', 'change', 'replace', 'save',
  'store', 'push', 'publish', 'comment', 'react', 'like', 'follow', 'unfollow', 'block', 'mute',
  'unmute', 'start', 'stop', 'restart', 'enable', 'disable', 'assign', 'unassign', 'tag', 'label',
  'pin', 'unpin', 'lock', 'unlock', 'share', 'unshare', 'accept', 'decline', 'reject', 'join',
  'leave', 'exit', 'close', 'open', 'launch', 'trigger', 'sync', 'refresh', 'reload', 'apply',
  'deploy', 'connect', 'disconnect', 'login', 'logout', 'register', 'subscribe', 'unsubscribe',
  'authorize', 'toggle', 'switch', 'select',
]);
/** Read-only verbs. Advisory only — never a gate. */
const READ_VERBS: readonly string[] = Object.freeze([
  'list', 'get', 'read', 'search', 'query', 'find', 'view', 'show', 'describe', 'inspect', 'check',
  'health', 'status', 'count', 'summary', 'resolve', 'verify', 'preview', 'fetch', 'browse',
  'lookup', 'info', 'details', 'stat', 'history',
]);
const WRITE_VERB_SET: ReadonlySet<string> = new Set(WRITE_VERBS);
const READ_VERB_SET: ReadonlySet<string> = new Set(READ_VERBS);
const WRITE_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move', 'execute']);

function tokensOf(text: string): string[] {
  return text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z]+/g) ?? [];
}

interface RiskAssessment {
  riskHint: DirectToolRiskHint;
  riskReasons: string[];
}

function assessRisk(name: string, description: string, presentCallKind: string | undefined): RiskAssessment {
  const kind = typeof presentCallKind === 'string' ? presentCallKind.trim() : '';
  const kindIsWrite = kind.length > 0 && WRITE_KINDS.has(kind.toLowerCase());
  const tokens = new Set([...tokensOf(name), ...tokensOf(description)]);
  const writeHits = [...tokens].filter((token) => WRITE_VERB_SET.has(token)).sort(compareCodeUnits);
  const readHits = [...tokens].filter((token) => READ_VERB_SET.has(token)).sort(compareCodeUnits);
  const reasons: string[] = [];
  if (kindIsWrite) reasons.push(`presentCallKind=${kind}`);
  if (writeHits.length > 0) reasons.push(`命中写动词: ${writeHits.join(', ')}`);
  if (readHits.length > 0) reasons.push(`命中只读动词: ${readHits.join(', ')}`);
  let riskHint: DirectToolRiskHint;
  if (kindIsWrite) {
    riskHint = 'write';
  } else if (writeHits.length > 0 && readHits.length > 0) {
    riskHint = 'unknown';
    reasons.push('同时命中写动词与只读动词，按保守口径记为 unknown');
  } else if (writeHits.length > 0) {
    riskHint = 'write';
  } else if (readHits.length > 0) {
    riskHint = 'read';
  } else {
    riskHint = 'unknown';
    reasons.push('名称与描述未命中已知写/只读动词');
  }
  return { riskHint, riskReasons: reasons };
}

/* -------------------------------------------------------------------------- */
/* Heavy-tool hint (advisory only)                                            */
/* -------------------------------------------------------------------------- */

const HEAVY_EXACT: ReadonlySet<string> = new Set([
  'read', 'read_image', 'read_mcp_resource', 'glob', 'grep', 'web_fetch', 'job_output', 'skill',
  'im_history', 'session_search', 'session_trace', 'session_event_read', 'session_event_search',
  'session_event_trace',
]);
const HEAVY_PREFIXES: readonly string[] = Object.freeze(['email_', 'im_read']);
const HEAVY_SUFFIXES: readonly string[] = Object.freeze([
  '_read', '_body', '_content', '_contents', '_attachment', '_attachments', '_transcript',
  '_transcripts', '_download', '_history',
]);
const HEAVY_DESCRIPTION_WORDS: readonly string[] = Object.freeze([
  '正文', '全文', '附件', '完整内容', '邮件', '聊天记录', '历史记录', '转写', '录音', '文件内容',
]);

interface HeavyAssessment {
  heavy: boolean;
  heavyReasons: string[];
}

function assessHeavy(name: string, description: string): HeavyAssessment {
  const reasons: string[] = [];
  if (HEAVY_EXACT.has(name)) {
    reasons.push(`名称命中重/敏感工具: ${name}`);
  } else {
    for (const prefix of HEAVY_PREFIXES) {
      if (name.startsWith(prefix)) {
        reasons.push(`名称前缀命中重/敏感集合: ${prefix}`);
        break;
      }
    }
    for (const suffix of HEAVY_SUFFIXES) {
      if (name.endsWith(suffix)) {
        reasons.push(`名称后缀命中重/敏感集合: ${suffix}`);
        break;
      }
    }
  }
  const descriptionHits = HEAVY_DESCRIPTION_WORDS.filter((word) => description.includes(word));
  if (descriptionHits.length > 0) {
    reasons.push(`描述命中长文本/敏感关键词: ${descriptionHits.join('、')}`);
  }
  return { heavy: reasons.length > 0, heavyReasons: reasons };
}

/* -------------------------------------------------------------------------- */
/* Source grouping                                                            */
/* -------------------------------------------------------------------------- */

interface SourceResolution {
  sourceKind: DirectToolSourceKind;
  sourceName: string;
}

function resolveSource(
  name: string,
  rawKind: unknown,
  rawSourceName: unknown,
): SourceResolution {
  const validKind = typeof rawKind === 'string' && SOURCE_KIND_SET.has(rawKind)
    ? (rawKind as DirectToolSourceKind)
    : undefined;
  const mcpMatch = MCP_PUBLIC_NAME_RE.exec(name);
  const sourceKind: DirectToolSourceKind = validKind ?? (mcpMatch !== null ? 'mcp' : 'unknown');
  let sourceName = '';
  if (typeof rawSourceName === 'string' && rawSourceName.length > 0) {
    sourceName = rawSourceName;
  } else if (sourceKind === 'mcp' && mcpMatch !== null) {
    sourceName = mcpMatch[1] ?? '';
  } else if (sourceKind === 'dsh') {
    sourceName = 'dsh';
  }
  return { sourceKind, sourceName };
}

/* -------------------------------------------------------------------------- */
/* Catalog builder                                                            */
/* -------------------------------------------------------------------------- */

/** Optional overrides for one catalog build. */
export interface DirectToolCatalogBuildOptions {
  /**
   * When set to a non-empty string, EVERY row becomes `available:false` with
   * this reason (used when the dedicated Agent cannot mount a native preset).
   */
  readonly unavailableReason?: string;
}

interface Seed {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
  readonly presentCallKind: string | undefined;
  readonly sourceKindRaw: unknown;
  readonly sourceNameRaw: unknown;
  readonly available: boolean;
  readonly unavailableReason: string | undefined;
  readonly ghost: boolean;
}

/**
 * Build the catalog from raw lister entries.
 *
 * Defensive behaviour (documented deviations/choices):
 *  - malformed lister entries (non-object, empty/non-string name) are skipped;
 *  - duplicate real names keep the first lister occurrence;
 *  - selected real names absent from the lister become unavailable "ghost"
 *    rows (`available:false`, `enabled:true` while the master switch is on)
 *    so the settings UI always has a row the user can uncheck;
 *  - `descHash = sha256(raw description + '\u0000' + JSON.stringify(parameters)).slice(0,16)`
 *    over the full original lister description (never truncated), so a change
 *    past the 300-code-point display cap still changes the hash;
 *  - over-cap enabled rows are disabled with the fixed reason
 *    `超过 MOSS 工具上限 128`; `enabledCount + 6 <= 128` always holds.
 */
export function buildDirectToolCatalog(
  listerEntries: readonly DirectToolListerEntry[],
  settings: DirectToolSettings,
  now: number,
  options: DirectToolCatalogBuildOptions = {},
): DirectToolCatalog {
  const normalized = normalizeDirectToolSettings(settings);
  const forcedUnavailable = typeof options.unavailableReason === 'string' && options.unavailableReason.trim().length > 0
    ? options.unavailableReason
    : undefined;
  const selectedIndex = new Map<string, number>();
  normalized.tools.forEach((name, index) => {
    if (!selectedIndex.has(name)) selectedIndex.set(name, index);
  });
  const reviewedNames = new Set(normalized.reviewed);

  const seeds: Seed[] = [];
  const seen = new Set<string>();
  const rawEntries: readonly unknown[] = Array.isArray(listerEntries) ? listerEntries : [];
  for (const raw of rawEntries) {
    if (raw === null || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    const available = forcedUnavailable === undefined && record.available !== false;
    const givenReason = typeof record.unavailableReason === 'string' && record.unavailableReason.trim().length > 0
      ? record.unavailableReason
      : undefined;
    seeds.push({
      name,
      description: typeof record.description === 'string' ? record.description : '',
      parameters: record.parameters,
      presentCallKind: typeof record.presentCallKind === 'string' ? record.presentCallKind : undefined,
      sourceKindRaw: record.sourceKind,
      sourceNameRaw: record.sourceName,
      available,
      unavailableReason: available
        ? undefined
        : (forcedUnavailable ?? givenReason ?? DIRECT_TOOL_UNAVAILABLE_REASON),
      ghost: false,
    });
  }
  // Keep selected-but-invisible names visible & uncheckable (settings UI).
  for (const name of normalized.tools) {
    if (seen.has(name)) continue;
    seen.add(name);
    seeds.push({
      name,
      description: '',
      parameters: undefined,
      presentCallKind: undefined,
      sourceKindRaw: 'unknown',
      sourceNameRaw: '',
      available: false,
      unavailableReason: forcedUnavailable ?? DIRECT_TOOL_MISSING_REASON,
      ghost: true,
    });
  }

  const aliasByName = assignMossToolNames(seeds.map((seed) => seed.name));

  const entries: DirectToolCatalogEntry[] = seeds.map((seed) => {
    const source = resolveSource(seed.name, seed.sourceKindRaw, seed.sourceNameRaw);
    const description = truncateCodePoints(
      seed.description,
      DIRECT_TOOL_SETTINGS_LIMITS.maxDescriptionCodePoints,
    );
    const descHash = sha256Hex(seed.description + '\u0000' + JSON.stringify(seed.parameters)).slice(0, 16);
    const mossName = aliasByName.get(seed.name) as string;
    const risk = assessRisk(seed.name, description, seed.presentCallKind);
    const heavy = assessHeavy(seed.name, description);
    const exclusion = evaluateBuiltinPolicy(seed.name, source.sourceKind);
    const selected = selectedIndex.has(seed.name);
    // Contract: enabled = master && selected && !excluded && available.
    // Lead override for ghost rows (a selected real name missing from the
    // lister): keep `enabled: true` (while the master switch is on) so the
    // settings UI shows them as enabled-but-missing and offers an uncheck
    // action; the executor must reject unavailable rows (see
    // isDirectToolSendable / selectEnabledDirectTools below).
    const enabled = normalized.enabled && selected && (seed.ghost || (seed.available && !exclusion.builtinExcluded));
    const entry: DirectToolCatalogEntry = {
      name: seed.name,
      mossName,
      renamed: mossName !== seed.name,
      sourceKind: source.sourceKind,
      sourceName: source.sourceName,
      description,
      riskHint: risk.riskHint,
      riskReasons: risk.riskReasons,
      heavy: heavy.heavy,
      heavyReasons: heavy.heavyReasons,
      builtinExcluded: exclusion.builtinExcluded,
      available: seed.available,
      enabled,
      // Review hint only (all sources + ghost rows): absent from the
      // user-reviewed list. Never influences `enabled` / sendability.
      newTool: !reviewedNames.has(seed.name),
      descHash,
    };
    if (exclusion.builtinExcludedReason !== undefined) {
      entry.builtinExcludedReason = exclusion.builtinExcludedReason;
    }
    if (seed.unavailableReason !== undefined) entry.unavailableReason = seed.unavailableReason;
    return entry;
  });

  // MOSS ceiling: eight control tools are always present, so at most 120 direct
  // tools may be enabled. Priority follows the user's allowlist order.
  const maxEnabledDirect = MOSS_LIMITS.toolsMax - MOSS_CONTROL_TOOL_NAMES.length;
  const enabledInOrder = entries
    .filter((entry) => entry.enabled)
    .sort((a, b) => (selectedIndex.get(a.name) ?? 0) - (selectedIndex.get(b.name) ?? 0));
  for (let index = maxEnabledDirect; index < enabledInOrder.length; index += 1) {
    const entry = enabledInOrder[index];
    if (entry === undefined) continue;
    entry.enabled = false;
    entry.unavailableReason = DIRECT_TOOL_OVER_LIMIT_REASON;
  }

  entries.sort((a, b) => (
    (SOURCE_KIND_ORDER[a.sourceKind] - SOURCE_KIND_ORDER[b.sourceKind])
    || compareCodeUnits(a.sourceName, b.sourceName)
    || compareCodeUnits(a.name, b.name)
  ));

  return {
    generatedAt: typeof now === 'number' && Number.isFinite(now) ? now : Date.now(),
    listerReady: true,
    enabledCount: entries.filter((entry) => entry.enabled).length,
    totalCount: entries.length,
    entries,
  };
}

/** Catalog value for "the lister could not run" (`listerReady:false`). */
export function notReadyDirectToolCatalog(
  reason: string = DIRECT_TOOL_NO_PROVIDER_REASON,
  now: number = Date.now(),
): DirectToolCatalog {
  return {
    generatedAt: now,
    listerReady: false,
    listerError: reason,
    enabledCount: 0,
    totalCount: 0,
    entries: [],
  };
}

/* -------------------------------------------------------------------------- */
/* Host-side enforcement helpers for the executor                             */
/* -------------------------------------------------------------------------- */

/**
 * True only when an entry may actually be exposed/called right now:
 * enabled by the user, available, and not built-in-excluded. `enabled` alone
 * is not sufficient (a ghost row can be enabled while unavailable; an
 * excluded tool can appear in a hand-edited allowlist).
 */
export function isDirectToolSendable(entry: DirectToolCatalogEntry): boolean {
  return entry.enabled === true && entry.available === true && entry.builtinExcluded !== true;
}

/** The exact entries an executor may expose to MOSS (never exceeds 120). */
export function selectEnabledDirectTools(catalog: DirectToolCatalog): DirectToolCatalogEntry[] {
  return catalog.entries.filter((entry) => isDirectToolSendable(entry));
}

/** Look up by MOSS function name (the alias sent over the wire). */
export function findDirectToolByMossName(
  catalog: DirectToolCatalog,
  mossName: string,
): DirectToolCatalogEntry | undefined {
  return catalog.entries.find((entry) => entry.mossName === mossName);
}

/** Look up by real DSH tool name. */
export function findDirectToolByName(
  catalog: DirectToolCatalog,
  name: string,
): DirectToolCatalogEntry | undefined {
  return catalog.entries.find((entry) => entry.name === name);
}
