/**
 * Pure, side-effect-free logic for the "voice direct tools" settings card.
 *
 * Nothing here touches React, the DOM or the dictionaries, so the module can
 * be unit-tested under plain Node (`client/__tests__/direct-tools.test.mjs`).
 * The Host stays authoritative: normalization is defensive (untrusted RPC
 * payloads), ranges mirror the Host contract, and every risk / heavy /
 * new-tool badge is a hint only, never a hard gate. A row that is already
 * checked can always be unchecked, even when it became unavailable, excluded
 * or is missing from the lister.
 */
import type { DictKey, Translate } from './i18n';
import type {
  DirectToolCatalog,
  DirectToolCatalogEntry,
  DirectToolRiskHint,
  DirectToolsSettings,
  DirectToolSourceKind,
} from './types';

export interface DirectToolNumberRange {
  min: number;
  max: number;
  default: number;
}

/** Inclusive ranges accepted by `settings.set` for the two numeric fields. */
export const DIRECT_TOOLS_TIMEOUT_RANGE: DirectToolNumberRange = { min: 500, max: 8000, default: 2500 };
export const DIRECT_TOOLS_MAX_OUTPUT_RANGE: DirectToolNumberRange = { min: 200, max: 4000, default: 800 };

/** MOSS accepts at most 128 local tools; 8 are always used by voice control tools. */
export const DIRECT_TOOL_MOSS_LIMIT = 128;
export const DIRECT_TOOL_CONTROL_TOOL_COUNT = 8;
export const DIRECT_TOOL_ENABLED_LIMIT = DIRECT_TOOL_MOSS_LIMIT - DIRECT_TOOL_CONTROL_TOOL_COUNT;

/** Upper bound on the tool list kept in client state. */
export const DIRECT_TOOLS_MAX_TOOLS = 512;
/** Upper bound on the reviewed-name list (mirrors the Host storage bound). */
export const DIRECT_TOOLS_MAX_REVIEWED = 2000;
/** Client bound on normalized catalog entries; extras are dropped with a notice. */
export const DIRECT_TOOLS_MAX_CATALOG_ENTRIES = 2000;
/** Tool names are capped in Unicode code points, never split mid-surrogate. */
export const DIRECT_TOOL_NAME_MAX_CODE_POINTS = 256;
/** Descriptions are truncated for display (full text stays in the hover title). */
export const DIRECT_TOOL_DESCRIPTION_MAX_CHARS = 160;
/** An expanded group previews at most this many rows before "show all". */
export const DIRECT_TOOL_GROUP_ROW_LIMIT = 10;
/** Host text for "no native session mode": localized through i18n by the card. */
export const DIRECT_TOOL_NO_NATIVE_PRESET_REASON = '直供不可用：当前 profile 没有可用的原生会话模式（standard）';

/**
 * Resolve a Host-provided unavailable reason for display. The known
 * `no-native-preset` reason is localized through `t`; every other reason is
 * passed through verbatim (Host/plugin text, existing contract).
 */
export function directToolUnavailableReason(
  reason: string | undefined,
  t?: Translate,
): string | null {
  if (typeof reason !== 'string' || reason.length === 0) return null;
  if (t !== undefined && reason === DIRECT_TOOL_NO_NATIVE_PRESET_REASON) {
    return t('settings.directTools.unavailable.noNativePreset');
  }
  return reason;
}

export const DIRECT_TOOLS_DEFAULT_SETTINGS: DirectToolsSettings = {
  enabled: false,
  tools: [],
  reviewed: [],
  hideDedicatedAgent: true,
  timeoutMs: DIRECT_TOOLS_TIMEOUT_RANGE.default,
  maxOutputCodePoints: DIRECT_TOOLS_MAX_OUTPUT_RANGE.default,
};

const MAX_SOURCE_NAME_CHARS = 512;
const MAX_DESCRIPTION_CHARS = 16000;
const MAX_REASON_ITEMS = 32;
const MAX_REASON_CHARS = 500;
const MAX_DETAIL_CHARS = 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

/** Truncate by Unicode code points so an astral character is never split. */
function truncateCodePoints(text: string, maxCodePoints: number): string {
  const points = Array.from(text);
  return points.length <= maxCodePoints ? text : points.slice(0, maxCodePoints).join('');
}

function stringArray(value: unknown, maxItems: number, maxChars: number): string[] {
  const out: string[] = [];
  if (!Array.isArray(value)) return out;
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) continue;
    out.push(item.slice(0, maxChars));
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Order-preserving de-duplication of tool names. Entries are truncated to
 * 256 Unicode code points (the same bound the Host enforces), empty entries
 * are dropped and the list is bounded; everything else is kept verbatim so a
 * real tool name is never rewritten by the UI.
 */
export function uniqueToolNames(values: readonly unknown[], maxItems: number = DIRECT_TOOLS_MAX_TOOLS): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value.trim().length === 0) continue;
    const name = truncateCodePoints(value, DIRECT_TOOL_NAME_MAX_CODE_POINTS);
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= maxItems) break;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Settings                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Defensive `DirectToolsSettings` with contract defaults: disabled, no tools,
 * no reviewed names, dedicated session hidden, timeout 2500 ms, output limit
 * 800 code points. Names are de-duplicated, cut to 256 code points and
 * bounded (tools 512, reviewed 2000); numeric values outside their ranges are
 * clamped. A missing `reviewed` block means `[]`.
 */
export function normalizeDirectToolsSettings(raw: unknown): DirectToolsSettings {
  if (!isRecord(raw)) return { ...DIRECT_TOOLS_DEFAULT_SETTINGS, tools: [], reviewed: [] };
  return {
    enabled: raw.enabled === true,
    tools: uniqueToolNames(Array.isArray(raw.tools) ? raw.tools : [], DIRECT_TOOLS_MAX_TOOLS),
    reviewed: uniqueToolNames(Array.isArray(raw.reviewed) ? raw.reviewed : [], DIRECT_TOOLS_MAX_REVIEWED),
    hideDedicatedAgent: raw.hideDedicatedAgent !== false,
    timeoutMs: clampInt(raw.timeoutMs, DIRECT_TOOLS_TIMEOUT_RANGE.default, DIRECT_TOOLS_TIMEOUT_RANGE.min, DIRECT_TOOLS_TIMEOUT_RANGE.max),
    maxOutputCodePoints: clampInt(
      raw.maxOutputCodePoints,
      DIRECT_TOOLS_MAX_OUTPUT_RANGE.default,
      DIRECT_TOOLS_MAX_OUTPUT_RANGE.min,
      DIRECT_TOOLS_MAX_OUTPUT_RANGE.max,
    ),
  };
}

/**
 * Read `directTools` from a `settings.get` view. The contract puts the block
 * in the settings patch; the view may carry it either inside `settings` or at
 * the top level, so both are accepted. Returns null when the Host does not
 * expose the block at all (older Host -> "not supported" card state).
 */
export function readDirectToolsSettings(view: unknown): DirectToolsSettings | null {
  if (!isRecord(view)) return null;
  const nested = isRecord(view.settings) && isRecord(view.settings.directTools) ? view.settings.directTools : null;
  const topLevel = isRecord(view.directTools) ? view.directTools : null;
  const raw = nested ?? topLevel;
  return raw === null ? null : normalizeDirectToolsSettings(raw);
}

/** Sanitized object sent as `{ directTools: <patch> }` to `settings.set`. */
export function buildDirectToolsPatch(settings: DirectToolsSettings): DirectToolsSettings {
  return normalizeDirectToolsSettings(settings);
}

/**
 * `reviewed = dedupe(existing reviewed ∪ names)` preserving order (existing
 * reviewed names first). Used by Save with the draft tools (manually checking
 * a tool counts as reviewing it) and by 「我已评审当前工具」 with every name in
 * the current catalog. Names are cut to 256 code points, at most 2000 kept.
 */
export function mergeReviewedTools(existingReviewed: readonly unknown[], names: readonly unknown[]): string[] {
  return uniqueToolNames([...existingReviewed, ...names], DIRECT_TOOLS_MAX_REVIEWED);
}

/**
 * Parse a number input for one of the two integer fields. Only plain
 * non-negative integers inside the inclusive range are accepted; anything
 * else returns null (the card shows the range error and blocks the save).
 */
export function parseDirectToolInteger(text: string, range: DirectToolNumberRange): number | null {
  const trimmed = text.trim();
  if (!/^[0-9]+$/u.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < range.min || value > range.max) return null;
  return value;
}

/* -------------------------------------------------------------------------- */
/* Catalog normalization                                                       */
/* -------------------------------------------------------------------------- */

function isDirectToolSourceKind(value: unknown): value is DirectToolSourceKind {
  return value === 'dsh' || value === 'plugin' || value === 'mcp' || value === 'unknown';
}

function isDirectToolRiskHint(value: unknown): value is DirectToolRiskHint {
  return value === 'read' || value === 'write' || value === 'unknown';
}

/**
 * Validate one catalog entry. `name`, `sourceKind`, `sourceName`, `riskHint`,
 * `available` and `builtinExcluded` are required; descriptive fields fall
 * back to safe defaults. `newTool` is optional and conservatively defaults to
 * true when missing or not literally `false`. A malformed entry invalidates
 * the whole catalog.
 */
export function normalizeDirectToolCatalogEntry(raw: unknown): DirectToolCatalogEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return null;
  if (!isDirectToolSourceKind(raw.sourceKind)) return null;
  if (typeof raw.sourceName !== 'string') return null;
  if (!isDirectToolRiskHint(raw.riskHint)) return null;
  if (typeof raw.available !== 'boolean' || typeof raw.builtinExcluded !== 'boolean') return null;
  const name = truncateCodePoints(raw.name, DIRECT_TOOL_NAME_MAX_CODE_POINTS);
  const mossName = typeof raw.mossName === 'string' && raw.mossName.length > 0
    ? truncateCodePoints(raw.mossName, DIRECT_TOOL_NAME_MAX_CODE_POINTS)
    : name;
  const entry: DirectToolCatalogEntry = {
    name,
    mossName,
    renamed: raw.renamed === true || mossName !== name,
    sourceKind: raw.sourceKind,
    sourceName: raw.sourceName.slice(0, MAX_SOURCE_NAME_CHARS),
    description: typeof raw.description === 'string' ? raw.description.slice(0, MAX_DESCRIPTION_CHARS) : '',
    riskHint: raw.riskHint,
    riskReasons: stringArray(raw.riskReasons, MAX_REASON_ITEMS, MAX_REASON_CHARS),
    heavy: raw.heavy === true,
    heavyReasons: stringArray(raw.heavyReasons, MAX_REASON_ITEMS, MAX_REASON_CHARS),
    builtinExcluded: raw.builtinExcluded,
    available: raw.available,
    enabled: raw.enabled === true,
    newTool: raw.newTool !== false,
    descHash: typeof raw.descHash === 'string' ? raw.descHash.slice(0, 256) : '',
  };
  if (typeof raw.builtinExcludedReason === 'string' && raw.builtinExcludedReason.length > 0) {
    entry.builtinExcludedReason = raw.builtinExcludedReason.slice(0, MAX_DETAIL_CHARS);
  }
  if (typeof raw.unavailableReason === 'string' && raw.unavailableReason.length > 0) {
    entry.unavailableReason = raw.unavailableReason.slice(0, MAX_DETAIL_CHARS);
  }
  return entry;
}

/**
 * Validate the `directTools.catalog` payload. Returns null for an unknown
 * shape (not an object, no `entries` array, or an invalid entry) so the card
 * can show an error state instead of rendering a bogus checklist. At most
 * 2000 entries are kept; any extra raw entries are dropped unvalidated and
 * reported through `droppedEntries` so the card can show a notice.
 */
export function normalizeDirectToolCatalog(raw: unknown): DirectToolCatalog | null {
  if (!isRecord(raw)) return null;
  if (!Array.isArray(raw.entries)) return null;
  const rawEntries: readonly unknown[] = raw.entries;
  const kept = rawEntries.slice(0, DIRECT_TOOLS_MAX_CATALOG_ENTRIES);
  const droppedEntries = rawEntries.length - kept.length;
  const entries: DirectToolCatalogEntry[] = [];
  for (const item of kept) {
    const entry = normalizeDirectToolCatalogEntry(item);
    if (entry === null) return null;
    entries.push(entry);
  }
  const enabledCount = nonNegativeInt(raw.enabledCount);
  const totalCount = nonNegativeInt(raw.totalCount);
  const catalog: DirectToolCatalog = {
    generatedAt: typeof raw.generatedAt === 'number' && Number.isFinite(raw.generatedAt) ? raw.generatedAt : 0,
    listerReady: raw.listerReady !== false,
    enabledCount: enabledCount ?? entries.filter((entry) => entry.enabled).length,
    totalCount: totalCount ?? rawEntries.length,
    entries,
  };
  if (droppedEntries > 0) catalog.droppedEntries = droppedEntries;
  if (typeof raw.listerError === 'string' && raw.listerError.length > 0) {
    catalog.listerError = raw.listerError.slice(0, MAX_DETAIL_CHARS);
  }
  return catalog;
}

/* -------------------------------------------------------------------------- */
/* Grouping / ordering                                                         */
/* -------------------------------------------------------------------------- */

export interface DirectToolGroup {
  /** Stable key (`<kind>\0<sourceName>`), safe for React keys and state maps. */
  key: string;
  kind: DirectToolSourceKind;
  sourceName: string;
  entries: DirectToolCatalogEntry[];
}

const SOURCE_ORDER: Readonly<Record<DirectToolSourceKind, number>> = {
  dsh: 0,
  plugin: 1,
  mcp: 2,
  unknown: 3,
};

function compareText(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la < lb) return -1;
  if (la > lb) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function directToolGroupKey(kind: DirectToolSourceKind, sourceName: string): string {
  return `${kind}\u0000${sourceName}`;
}

/**
 * Group catalog entries by `sourceKind` + `sourceName`. Groups are ordered
 * DSH built-ins, plugins, MCP servers, then unknown sources (by source name);
 * entries inside each group are sorted by real tool name.
 */
export function groupDirectTools(entries: readonly DirectToolCatalogEntry[]): DirectToolGroup[] {
  const groups = new Map<string, DirectToolGroup>();
  for (const entry of entries) {
    const key = directToolGroupKey(entry.sourceKind, entry.sourceName);
    let group = groups.get(key);
    if (group === undefined) {
      group = { key, kind: entry.sourceKind, sourceName: entry.sourceName, entries: [] };
      groups.set(key, group);
    }
    group.entries.push(entry);
  }
  const list = [...groups.values()];
  for (const group of list) group.entries.sort((a, b) => compareText(a.name, b.name));
  list.sort((a, b) => SOURCE_ORDER[a.kind] - SOURCE_ORDER[b.kind] || compareText(a.sourceName, b.sourceName));
  return list;
}

/** Localized group title: DSH built-in / Plugin: <name> / MCP: <server> / Other. */
export function directToolGroupTitle(group: Pick<DirectToolGroup, 'kind' | 'sourceName'>, t: Translate): string {
  switch (group.kind) {
    case 'dsh':
      return t('settings.directTools.source.dsh');
    case 'plugin':
      return t('settings.directTools.source.plugin', { name: group.sourceName.length > 0 ? group.sourceName : t('common.unknown') });
    case 'mcp':
      return t('settings.directTools.source.mcp', { server: group.sourceName.length > 0 ? group.sourceName : t('common.unknown') });
    default:
      return group.sourceName.length > 0
        ? t('settings.directTools.source.unknownNamed', { name: group.sourceName })
        : t('settings.directTools.source.unknown');
  }
}

/** Per-group fold state kept in the card: a key is present only when expanded. */
export type DirectToolGroupExpansion = Readonly<Record<string, boolean>>;

export function isDirectToolGroupExpanded(expansion: DirectToolGroupExpansion, key: string): boolean {
  return expansion[key] === true;
}

/** Flip one group; groups start collapsed (absent from the map) and folding keeps the map clean. */
export function toggleDirectToolGroupExpanded(expansion: DirectToolGroupExpansion, key: string): Record<string, boolean> {
  if (expansion[key] === true) {
    const next: Record<string, boolean> = { ...expansion };
    delete next[key];
    return next;
  }
  return { ...expansion, [key]: true };
}

/** True only when there is at least one group and every current group is expanded. */
export function areAllDirectToolGroupsExpanded(keys: readonly string[], expansion: DirectToolGroupExpansion): boolean {
  return keys.length > 0 && keys.every((key) => expansion[key] === true);
}

/**
 * The summary-row switch: if every current group is expanded, collapse them
 * all (empty map); otherwise expand every current group. Unknown/stale keys
 * are dropped so only current groups remain in the state map.
 */
export function toggleAllDirectToolGroups(keys: readonly string[], expansion: DirectToolGroupExpansion): Record<string, boolean> {
  if (areAllDirectToolGroupsExpanded(keys, expansion)) return {};
  const next: Record<string, boolean> = {};
  for (const key of keys) next[key] = true;
  return next;
}

/** Rows rendered for one expanded group: first 10 until "show all" is on. */
export function visibleDirectToolGroupEntries<T>(entries: readonly T[], showAll: boolean): T[] {
  return showAll ? [...entries] : entries.slice(0, DIRECT_TOOL_GROUP_ROW_LIMIT);
}

/* -------------------------------------------------------------------------- */
/* Selection                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * A checked row can ALWAYS be unchecked — including ghost / unavailable,
 * built-in-excluded and new rows — so stale allowlist entries can be removed
 * one by one without touching the rest of the group. An unchecked row may
 * only be checked when it is available and not built-in excluded.
 */
export function isDirectToolToggleable(
  entry: Pick<DirectToolCatalogEntry, 'available' | 'builtinExcluded'>,
  checked: boolean = false,
): boolean {
  return checked || (entry.available && !entry.builtinExcluded);
}

/**
 * "Select all safe" predicate from the contract:
 * `!builtinExcluded && available && riskHint !== 'write' && riskHint !== 'unknown' && !heavy && !newTool`.
 * Suspected writes, tools whose read/write risk is unknown and new/unreviewed
 * tools are skipped: none of them is opened in bulk, but the owner can still
 * check any of them by hand.
 */
export function isDirectToolBulkSelectable(
  entry: Pick<DirectToolCatalogEntry, 'available' | 'builtinExcluded' | 'riskHint' | 'heavy' | 'newTool'>,
): boolean {
  return !entry.builtinExcluded
    && entry.available
    && entry.riskHint !== 'write'
    && entry.riskHint !== 'unknown'
    && !entry.heavy
    && !entry.newTool;
}

export interface DirectToolBulkResult {
  tools: string[];
  /** Ineligible entries in this group that were not already enabled. */
  skipped: number;
}

/**
 * One-click "select all safe" for one group: adds only bulk-selectable tools,
 * keeps unrelated enabled tools and reports how many group entries had to be
 * skipped (suspected write / unknown risk / delegation recommended / new /
 * unavailable / built-in excluded). A skipped tool the owner already enabled
 * by hand stays enabled and is not counted as skipped.
 */
export function bulkSelectGroup(entries: readonly DirectToolCatalogEntry[], tools: readonly string[]): DirectToolBulkResult {
  const next = uniqueToolNames(tools);
  const present = new Set(next);
  let skipped = 0;
  const ordered = [...entries].sort((a, b) => compareText(a.name, b.name));
  for (const entry of ordered) {
    if (isDirectToolBulkSelectable(entry)) {
      if (!present.has(entry.name)) {
        present.add(entry.name);
        next.push(entry.name);
      }
    } else if (!present.has(entry.name)) {
      skipped += 1;
    }
  }
  return { tools: next, skipped };
}

/** Remove every entry of one group from the enabled list; other groups stay. */
export function clearGroupSelection(entries: readonly Pick<DirectToolCatalogEntry, 'name'>[], tools: readonly string[]): string[] {
  const names = new Set(entries.map((entry) => entry.name));
  return uniqueToolNames(tools).filter((name) => !names.has(name));
}

/** Add or remove one tool name; order is preserved and duplicates are dropped. */
export function toggleToolEnabled(tools: readonly string[], name: string, enabled: boolean): string[] {
  const next = uniqueToolNames(tools);
  if (name.trim().length === 0) return next;
  const toolName = truncateCodePoints(name, DIRECT_TOOL_NAME_MAX_CODE_POINTS);
  if (enabled) {
    if (!next.includes(toolName)) next.push(toolName);
    return next;
  }
  return next.filter((tool) => tool !== toolName);
}

export interface DirectToolToggleEvent {
  /** React nulls this after the event handler returns; read it synchronously. */
  readonly currentTarget: { readonly checked: boolean } | null;
}

export type DirectToolToolsPatcher = (transform: (tools: string[]) => string[]) => void;

/**
 * Build the checkbox onChange handler for one direct-tool row. The checked
 * value is read synchronously inside the event callback: React sets
 * `event.currentTarget` to null after dispatch, while `patchTools` may run its
 * updater later (during a render), so the updater must only close over the
 * captured primitive. A non-toggleable row never calls `patchTools`.
 */
export function createToolToggleHandler(
  entry: Pick<DirectToolCatalogEntry, 'name'>,
  toggleable: boolean,
  patchTools: DirectToolToolsPatcher,
): (event: DirectToolToggleEvent) => void {
  return (event) => {
    const target = event.currentTarget;
    const next = target === null ? null : target.checked;
    if (!toggleable || next === null) return;
    patchTools((tools) => toggleToolEnabled(tools, entry.name, next));
  };
}

/* -------------------------------------------------------------------------- */
/* Counts / MOSS limit                                                         */
/* -------------------------------------------------------------------------- */

/** MOSS accepts only 128 local tools, 8 of which are the voice control tools. */
export function directToolLimitExceeded(enabledCount: number): boolean {
  return Number.isFinite(enabledCount) && enabledCount + DIRECT_TOOL_CONTROL_TOOL_COUNT > DIRECT_TOOL_MOSS_LIMIT;
}

export interface DirectToolsCounts {
  enabled: number;
  total: number;
  limitExceeded: boolean;
}

/**
 * "N checked / M in catalog" for the current draft (field names kept for
 * compatibility: `enabled` is the checked count). N counts every checked name
 * (stale names included, because they still count against the MOSS limit);
 * M comes from the catalog and falls back to the listed entry count.
 */
export function directToolCounts(catalog: DirectToolCatalog, tools: readonly string[]): DirectToolsCounts {
  const enabled = uniqueToolNames(tools).length;
  const total = Math.max(catalog.totalCount, catalog.entries.length);
  return { enabled, total, limitExceeded: directToolLimitExceeded(enabled) };
}

/**
 * Whether the "first use" info hint should be shown: the directory is not
 * empty and either every entry is still marked `newTool` or the reviewed list
 * is empty. Once the owner reviews tools (or saves a checked tool) it goes
 * away; individual untouched new tools keep their 「新出现」 badge.
 */
export function isDirectToolsFirstRun(
  catalog: Pick<DirectToolCatalog, 'entries'>,
  reviewed: readonly string[],
): boolean {
  if (catalog.entries.length === 0) return false;
  if (uniqueToolNames(reviewed, DIRECT_TOOLS_MAX_REVIEWED).length === 0) return true;
  return catalog.entries.every((entry) => entry.newTool);
}

/**
 * Only an explicit "unknown endpoint / not found" RPC answer means the Host
 * version does not support the catalog. The Host prefixes error codes with
 * `moss-concertante/` (`moss-concertante/unknown-endpoint`), and a bridge may
 * surface the bare code or `not-found`; all of those count. Transport,
 * cancellation, timeout and internal errors do NOT.
 */
export function isDirectToolsCatalogUnsupportedCode(code: unknown): boolean {
  if (typeof code !== 'string') return false;
  const normalized = code.toLowerCase();
  return normalized === 'unknown-endpoint'
    || normalized.endsWith('/unknown-endpoint')
    || normalized === 'not-found'
    || normalized.endsWith('/not-found');
}

/* -------------------------------------------------------------------------- */
/* Badges / presentation                                                       */
/* -------------------------------------------------------------------------- */

export type DirectToolBadgeKind =
  | 'write'
  | 'riskUnknown'
  | 'heavy'
  | 'newTool'
  | 'unavailable'
  | 'builtinExcluded'
  | 'notEffective'
  | 'renamed';

export interface DirectToolBadge {
  kind: DirectToolBadgeKind;
  labelKey: DictKey;
  /** Reason text shown underneath the row, or null when there is none. */
  detail: string | null;
  /** Static localized detail used when `detail` is null (e.g. 新出现 / 未生效). */
  detailKey?: DictKey;
}

export interface DirectToolBadgeContext {
  /** Whether the draft currently has this entry checked. */
  checked?: boolean;
  /** Whether the master switch is currently on in the draft. */
  masterEnabled?: boolean;
  /** Optional translator for known Host unavailable reasons. */
  translate?: Translate;
}

function joinReasons(reasons: readonly string[]): string | null {
  return reasons.length === 0 ? null : reasons.join('; ');
}

/**
 * Hint badges for one entry, in display order: suspected write, unknown risk,
 * delegation recommended, new/unreviewed, unavailable, built-in exclusion,
 * not in effect (master on + checked + Host `enabled === false`), renamed.
 * Badges never disable a checkbox (a checked row can always be unchecked);
 * 「未生效」 reflects the Host's computed `enabled` flag for a checked row,
 * e.g. an entry beyond the 128-tool ceiling with the Host's reason.
 */
export function directToolBadges(
  entry: DirectToolCatalogEntry,
  context: DirectToolBadgeContext = {},
): DirectToolBadge[] {
  const badges: DirectToolBadge[] = [];
  if (entry.riskHint === 'write') {
    badges.push({ kind: 'write', labelKey: 'settings.directTools.badge.write', detail: joinReasons(entry.riskReasons) });
  }
  if (entry.riskHint === 'unknown') {
    badges.push({ kind: 'riskUnknown', labelKey: 'settings.directTools.badge.riskUnknown', detail: joinReasons(entry.riskReasons) });
  }
  if (entry.heavy) {
    badges.push({ kind: 'heavy', labelKey: 'settings.directTools.badge.heavy', detail: joinReasons(entry.heavyReasons) });
  }
  if (entry.newTool) {
    badges.push({
      kind: 'newTool',
      labelKey: 'settings.directTools.badge.newTool',
      detail: null,
      detailKey: 'settings.directTools.badge.newToolDetail',
    });
  }
  if (!entry.available) {
    badges.push({
      kind: 'unavailable',
      labelKey: 'settings.directTools.badge.unavailable',
      detail: directToolUnavailableReason(entry.unavailableReason, context.translate),
    });
  }
  if (entry.builtinExcluded) {
    badges.push({ kind: 'builtinExcluded', labelKey: 'settings.directTools.badge.builtinExcluded', detail: entry.builtinExcludedReason ?? null });
  }
  if (context.masterEnabled === true && context.checked === true && entry.enabled === false) {
    const reason = directToolUnavailableReason(entry.unavailableReason, context.translate)
      ?? entry.builtinExcludedReason
      ?? null;
    badges.push(reason === null
      ? {
        kind: 'notEffective',
        labelKey: 'settings.directTools.badge.notEffective',
        detail: null,
        detailKey: 'settings.directTools.badge.notEffectiveDetail',
      }
      : { kind: 'notEffective', labelKey: 'settings.directTools.badge.notEffective', detail: reason });
  }
  if (entry.renamed) {
    badges.push({ kind: 'renamed', labelKey: 'settings.directTools.badge.renamed', detail: null });
  }
  return badges;
}

export interface TruncatedDescription {
  text: string;
  truncated: boolean;
}

/**
 * Collapse whitespace and truncate to `max` Unicode code points (never splits
 * a surrogate pair); the full original text stays available as the hover title.
 */
export function truncateDirectToolDescription(raw: string, max: number = DIRECT_TOOL_DESCRIPTION_MAX_CHARS): TruncatedDescription {
  const normalized = raw.replace(/\s+/gu, ' ').trim();
  const points = Array.from(normalized);
  const limit = Number.isFinite(max) && max >= 1 ? Math.floor(max) : DIRECT_TOOL_DESCRIPTION_MAX_CHARS;
  if (points.length <= limit) return { text: normalized, truncated: false };
  return { text: `${points.slice(0, limit).join('')}…`, truncated: true };
}
