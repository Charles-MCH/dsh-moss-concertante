/**
 * Unit tests for the pure "voice direct tools" settings logic
 * (`client/direct-tools.ts`).
 *
 * Run with: `node --test client/__tests__/direct-tools.test.mjs`
 * (Node's type stripping loads the TypeScript source directly; no build step.)
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createApi, DIRECT_TOOLS_CATALOG_TIMEOUT_MS } from '../api.ts';
import {
  areAllDirectToolGroupsExpanded,
  buildDirectToolsPatch,
  bulkSelectGroup,
  clearGroupSelection,
  createToolToggleHandler,
  DIRECT_TOOL_CONTROL_TOOL_COUNT,
  DIRECT_TOOL_DESCRIPTION_MAX_CHARS,
  DIRECT_TOOL_ENABLED_LIMIT,
  DIRECT_TOOL_GROUP_ROW_LIMIT,
  DIRECT_TOOL_MOSS_LIMIT,
  DIRECT_TOOL_NAME_MAX_CODE_POINTS,
  DIRECT_TOOL_NO_NATIVE_PRESET_REASON,
  DIRECT_TOOLS_MAX_CATALOG_ENTRIES,
  DIRECT_TOOLS_DEFAULT_SETTINGS,
  DIRECT_TOOLS_MAX_REVIEWED,
  DIRECT_TOOLS_MAX_OUTPUT_RANGE,
  DIRECT_TOOLS_MAX_TOOLS,
  DIRECT_TOOLS_TIMEOUT_RANGE,
  directToolBadges,
  directToolCounts,
  directToolGroupKey,
  directToolGroupTitle,
  directToolLimitExceeded,
  directToolUnavailableReason,
  groupDirectTools,
  isDirectToolBulkSelectable,
  isDirectToolGroupExpanded,
  isDirectToolToggleable,
  isDirectToolsCatalogUnsupportedCode,
  isDirectToolsFirstRun,
  mergeReviewedTools,
  normalizeDirectToolCatalog,
  normalizeDirectToolCatalogEntry,
  normalizeDirectToolsSettings,
  parseDirectToolInteger,
  readDirectToolsSettings,
  toggleAllDirectToolGroups,
  toggleDirectToolGroupExpanded,
  toggleToolEnabled,
  truncateDirectToolDescription,
  visibleDirectToolGroupEntries,
} from '../direct-tools.ts';

const ENTRY = (overrides = {}) => ({
  name: 'calendar_list',
  mossName: 'calendar_list',
  renamed: false,
  sourceKind: 'plugin',
  sourceName: 'dsh-calendar-pro',
  description: 'List calendar events.',
  riskHint: 'read',
  riskReasons: [],
  heavy: false,
  heavyReasons: [],
  builtinExcluded: false,
  available: true,
  enabled: false,
  newTool: false,
  descHash: 'hash-1',
  ...overrides,
});

const CATALOG = (entries, overrides = {}) => ({
  generatedAt: 1766700000000,
  listerReady: true,
  enabledCount: entries.filter((entry) => entry.enabled).length,
  totalCount: entries.length,
  entries,
  ...overrides,
});

const zh = JSON.parse(readFileSync(new URL('../../locale/zh.json', import.meta.url), 'utf8'));
const en = JSON.parse(readFileSync(new URL('../../locale/en.json', import.meta.url), 'utf8'));

function translator(dict) {
  return (key, params) =>
    String(dict[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) => (params && name in params ? String(params[name]) : match));
}

/* -------------------------------------------------------------------------- */
/* Settings normalization                                                      */
/* -------------------------------------------------------------------------- */

test('normalizeDirectToolsSettings falls back to the contract defaults', () => {
  assert.deepEqual(normalizeDirectToolsSettings(undefined), DIRECT_TOOLS_DEFAULT_SETTINGS);
  assert.deepEqual(normalizeDirectToolsSettings(null), DIRECT_TOOLS_DEFAULT_SETTINGS);
  assert.deepEqual(normalizeDirectToolsSettings('nope'), DIRECT_TOOLS_DEFAULT_SETTINGS);
  assert.deepEqual(normalizeDirectToolsSettings([]), DIRECT_TOOLS_DEFAULT_SETTINGS);
  assert.deepEqual(normalizeDirectToolsSettings({}), DIRECT_TOOLS_DEFAULT_SETTINGS);
  assert.deepEqual(DIRECT_TOOLS_DEFAULT_SETTINGS, {
    enabled: false,
    tools: [],
    reviewed: [],
    hideDedicatedAgent: true,
    timeoutMs: 2500,
    maxOutputCodePoints: 800,
  });
  // Booleans are strict: only a real `true` enables, only a real `false` unhides.
  const coerced = normalizeDirectToolsSettings({ enabled: 'true', hideDedicatedAgent: 'false', tools: 'not-an-array' });
  assert.equal(coerced.enabled, false);
  assert.equal(coerced.hideDedicatedAgent, true);
  assert.deepEqual(coerced.tools, []);
  assert.equal(normalizeDirectToolsSettings({ hideDedicatedAgent: false }).hideDedicatedAgent, false);
  assert.equal(normalizeDirectToolsSettings({ enabled: true }).enabled, true);
});

test('normalizeDirectToolsSettings dedupes tools and clamps both numeric ranges', () => {
  const kept = normalizeDirectToolsSettings({
    enabled: true,
    tools: ['b', 'a', 'b', '', '   ', 7, 'c'],
    hideDedicatedAgent: false,
    timeoutMs: 4000,
    maxOutputCodePoints: 1200,
  });
  assert.deepEqual(kept, {
    enabled: true,
    tools: ['b', 'a', 'c'],
    reviewed: [],
    hideDedicatedAgent: false,
    timeoutMs: 4000,
    maxOutputCodePoints: 1200,
  });
  const low = normalizeDirectToolsSettings({ timeoutMs: 1, maxOutputCodePoints: 1 });
  assert.equal(low.timeoutMs, DIRECT_TOOLS_TIMEOUT_RANGE.min);
  assert.equal(low.maxOutputCodePoints, DIRECT_TOOLS_MAX_OUTPUT_RANGE.min);
  const high = normalizeDirectToolsSettings({ timeoutMs: 999999, maxOutputCodePoints: 999999 });
  assert.equal(high.timeoutMs, DIRECT_TOOLS_TIMEOUT_RANGE.max);
  assert.equal(high.maxOutputCodePoints, DIRECT_TOOLS_MAX_OUTPUT_RANGE.max);
  const nonNumeric = normalizeDirectToolsSettings({ timeoutMs: 'fast', maxOutputCodePoints: Number.NaN });
  assert.equal(nonNumeric.timeoutMs, 2500);
  assert.equal(nonNumeric.maxOutputCodePoints, 800);
});

test('normalizeDirectToolsSettings normalizes reviewed names by code point and bounds them', () => {
  const long = `${'a'.repeat(255)}😀tail`;
  const keptName = `${'a'.repeat(255)}😀`;
  const normalized = normalizeDirectToolsSettings({
    tools: [long],
    reviewed: [long, `${'a'.repeat(255)}😀other`, '', '   ', 7, 'ok', 'ok'],
  });
  assert.equal(Array.from(normalized.tools[0]).length, DIRECT_TOOL_NAME_MAX_CODE_POINTS);
  assert.equal(normalized.tools[0], keptName, 'truncation keeps the astral character whole');
  assert.deepEqual(normalized.reviewed, [keptName, 'ok'], 'reviewed entries dedupe after the code-point cut');
  assert.deepEqual(normalizeDirectToolsSettings({}).reviewed, []);
  assert.deepEqual(normalizeDirectToolsSettings({ reviewed: 'not-an-array' }).reviewed, []);
  const many = Array.from({ length: DIRECT_TOOLS_MAX_REVIEWED + 5 }, (_, index) => `tool_${index}`);
  assert.equal(normalizeDirectToolsSettings({ reviewed: many }).reviewed.length, DIRECT_TOOLS_MAX_REVIEWED);
});

test('mergeReviewedTools unions reviewed names with draft tools or catalog names', () => {
  assert.deepEqual(mergeReviewedTools(['a', 'b'], ['b', 'c', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(mergeReviewedTools([], ['x', 'x']), ['x']);
  assert.deepEqual(mergeReviewedTools(['a'], []), ['a']);
  assert.deepEqual(mergeReviewedTools(['a', 'a', ''], ['b']), ['a', 'b'], 'existing entries are deduped too');
  const long = 'z'.repeat(300);
  assert.equal(mergeReviewedTools([], [long])[0], 'z'.repeat(256));
  assert.equal(mergeReviewedTools([], ['😀'.repeat(257)])[0], '😀'.repeat(256), 'the cut is by code point');
  const existing = Array.from({ length: DIRECT_TOOLS_MAX_REVIEWED }, (_, index) => `old_${index}`);
  assert.equal(mergeReviewedTools(existing, ['new_tool']).length, DIRECT_TOOLS_MAX_REVIEWED);
  assert.equal(mergeReviewedTools(existing, ['new_tool'])[0], 'old_0', 'existing reviewed names come first');
});

test('parseDirectToolInteger accepts only in-range plain integers', () => {
  assert.equal(parseDirectToolInteger('500', DIRECT_TOOLS_TIMEOUT_RANGE), 500);
  assert.equal(parseDirectToolInteger(' 2500 ', DIRECT_TOOLS_TIMEOUT_RANGE), 2500);
  assert.equal(parseDirectToolInteger('8000', DIRECT_TOOLS_TIMEOUT_RANGE), 8000);
  for (const bad of ['', '   ', '499', '8001', '2500.5', '-1', '+500', 'abc', '2.5e3', '0x10', 'Infinity']) {
    assert.equal(parseDirectToolInteger(bad, DIRECT_TOOLS_TIMEOUT_RANGE), null, JSON.stringify(bad));
  }
  assert.equal(parseDirectToolInteger('200', DIRECT_TOOLS_MAX_OUTPUT_RANGE), 200);
  assert.equal(parseDirectToolInteger('4000', DIRECT_TOOLS_MAX_OUTPUT_RANGE), 4000);
  assert.equal(parseDirectToolInteger('199', DIRECT_TOOLS_MAX_OUTPUT_RANGE), null);
  assert.equal(parseDirectToolInteger('4001', DIRECT_TOOLS_MAX_OUTPUT_RANGE), null);
});

test('buildDirectToolsPatch sanitizes the draft before settings.set', () => {
  assert.deepEqual(
    buildDirectToolsPatch({
      enabled: true,
      tools: ['zeta', 'alpha', 'zeta', ''],
      reviewed: ['alpha', 'alpha', 'reviewed'],
      hideDedicatedAgent: false,
      timeoutMs: 999999,
      maxOutputCodePoints: 1,
    }),
    {
      enabled: true,
      tools: ['zeta', 'alpha'],
      reviewed: ['alpha', 'reviewed'],
      hideDedicatedAgent: false,
      timeoutMs: 8000,
      maxOutputCodePoints: 200,
    },
  );
});

test('readDirectToolsSettings accepts the block inside settings or at the top level', () => {
  const payload = { enabled: true, tools: ['x'], reviewed: ['r1'], hideDedicatedAgent: false, timeoutMs: 1000, maxOutputCodePoints: 300 };
  const nested = readDirectToolsSettings({ settings: { directTools: payload }, summarizerCloudConsent: false });
  assert.deepEqual(nested, payload);
  const topLevel = readDirectToolsSettings({ settings: {}, directTools: payload });
  assert.deepEqual(topLevel, payload);
  const both = readDirectToolsSettings({
    settings: { directTools: { ...payload, tools: ['nested'] } },
    directTools: { ...payload, tools: ['top'] },
  });
  assert.deepEqual(both.tools, ['nested'], 'the settings-scoped block wins when both exist');
  // Absence / malformed blocks mean "older Host": the card degrades, no throw.
  assert.equal(readDirectToolsSettings(undefined), null);
  assert.equal(readDirectToolsSettings(null), null);
  assert.equal(readDirectToolsSettings({}), null);
  assert.equal(readDirectToolsSettings({ settings: {} }), null);
  assert.equal(readDirectToolsSettings({ settings: { directTools: 'yes' } }), null);
  assert.equal(readDirectToolsSettings({ directTools: 42 }), null);
});

/* -------------------------------------------------------------------------- */
/* Catalog normalization                                                       */
/* -------------------------------------------------------------------------- */

test('normalizeDirectToolCatalogEntry fills optional fields and derives alias flags', () => {
  const minimal = { name: 'x', sourceKind: 'dsh', sourceName: 'dsh', riskHint: 'read', available: true, builtinExcluded: false };
  assert.deepEqual(normalizeDirectToolCatalogEntry(minimal), {
    name: 'x',
    mossName: 'x',
    renamed: false,
    sourceKind: 'dsh',
    sourceName: 'dsh',
    description: '',
    riskHint: 'read',
    riskReasons: [],
    heavy: false,
    heavyReasons: [],
    builtinExcluded: false,
    available: true,
    enabled: false,
    newTool: true,
    descHash: '',
  });
  const aliased = normalizeDirectToolCatalogEntry(
    ENTRY({ name: 'calendar-list', mossName: 'calendar_list', renamed: false, enabled: true, heavy: true, unavailableReason: 'gone' }),
  );
  assert.equal(aliased.renamed, true, 'a different mossName implies renamed even if the flag is stale');
  assert.equal(aliased.mossName, 'calendar_list');
  assert.equal(aliased.enabled, true);
  assert.equal(aliased.heavy, true);
  assert.equal(aliased.unavailableReason, 'gone');
  assert.equal(aliased.newTool, false);
  assert.equal(normalizeDirectToolCatalogEntry(ENTRY({ name: 'same', mossName: 'same', renamed: false })).renamed, false);
  assert.equal(normalizeDirectToolCatalogEntry(ENTRY({ name: 'same', mossName: 'same', renamed: true })).renamed, true);
  // newTool is optional and conservative: only a literal false means reviewed.
  assert.equal(normalizeDirectToolCatalogEntry(minimal).newTool, true, 'missing newTool means new');
  assert.equal(normalizeDirectToolCatalogEntry({ ...minimal, newTool: false }).newTool, false);
  assert.equal(normalizeDirectToolCatalogEntry({ ...minimal, newTool: true }).newTool, true);
  assert.equal(normalizeDirectToolCatalogEntry({ ...minimal, newTool: 'false' }).newTool, true);
  assert.equal(normalizeDirectToolCatalogEntry({ ...minimal, newTool: 0 }).newTool, true);
  // Tool names are cut to 256 code points, not 256 UTF-16 units.
  const longName = `${'a'.repeat(255)}😀tail`;
  const longEntry = normalizeDirectToolCatalogEntry({ ...minimal, name: longName, mossName: longName });
  assert.equal(longEntry.name, `${'a'.repeat(255)}😀`);
  assert.equal(Array.from(longEntry.name).length, DIRECT_TOOL_NAME_MAX_CODE_POINTS);
  assert.equal(longEntry.mossName, longEntry.name);
  assert.equal(longEntry.renamed, false);
});

test('normalizeDirectToolCatalog rejects unknown shapes instead of guessing', () => {
  for (const bad of [null, undefined, 'nope', 42, [], {}, { entries: 'nope' }, { entries: { length: 0 } }, { entries: [null] }, { entries: [{}] }]) {
    assert.equal(normalizeDirectToolCatalog(bad), null, JSON.stringify(bad));
  }
  const valid = { name: 'x', sourceKind: 'dsh', sourceName: 'dsh', riskHint: 'read', available: true, builtinExcluded: false };
  for (const invalidEntry of [
    { ...valid, name: '' },
    { ...valid, sourceKind: 'other' },
    { ...valid, sourceName: 5 },
    { ...valid, riskHint: 'maybe' },
    { ...valid, available: 'yes' },
    { ...valid, builtinExcluded: 1 },
  ]) {
    assert.equal(normalizeDirectToolCatalog({ entries: [invalidEntry] }), null);
  }
});

test('normalizeDirectToolCatalog keeps a full contract payload intact and derives missing counts', () => {
  const fullEntry = ENTRY({
    name: 'calendar-list',
    mossName: 'calendar_list',
    renamed: true,
    riskHint: 'unknown',
    riskReasons: ['name contains list'],
    heavy: true,
    heavyReasons: ['returns long text'],
    builtinExcludedReason: 'builtin',
    unavailableReason: 'lister offline',
    enabled: true,
    newTool: true,
    descHash: 'abc123',
  });
  const payload = {
    generatedAt: 1766700000000,
    listerReady: false,
    listerError: 'tool lister offline',
    enabledCount: 3,
    totalCount: 7,
    entries: [fullEntry],
  };
  assert.deepEqual(normalizeDirectToolCatalog(payload), payload);
  const minimal = normalizeDirectToolCatalog({ entries: [ENTRY({ name: 'only', mossName: 'only', enabled: true })] });
  assert.deepEqual(minimal, {
    generatedAt: 0,
    listerReady: true,
    enabledCount: 1,
    totalCount: 1,
    entries: [ENTRY({ name: 'only', mossName: 'only', enabled: true })],
  });
  const empty = normalizeDirectToolCatalog({ entries: [] });
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.totalCount, 0);
  assert.equal(empty.enabledCount, 0);
});

test('normalizeDirectToolCatalog keeps at most 2000 entries and reports dropped ones', () => {
  const makeEntry = (index) => ({
    name: `tool_${index}`,
    sourceKind: 'dsh',
    sourceName: 'dsh',
    riskHint: 'read',
    available: true,
    builtinExcluded: false,
    newTool: false,
  });
  const rawEntries = Array.from({ length: DIRECT_TOOLS_MAX_CATALOG_ENTRIES + 3 }, (_, index) => makeEntry(index));
  rawEntries.push(null); // beyond the bound: dropped without being validated
  const catalog = normalizeDirectToolCatalog({ entries: rawEntries });
  assert.equal(catalog.entries.length, DIRECT_TOOLS_MAX_CATALOG_ENTRIES);
  assert.equal(catalog.entries[0].name, 'tool_0');
  assert.equal(catalog.entries[DIRECT_TOOLS_MAX_CATALOG_ENTRIES - 1].name, `tool_${DIRECT_TOOLS_MAX_CATALOG_ENTRIES - 1}`);
  assert.equal(catalog.droppedEntries, 4);
  assert.equal(catalog.totalCount, rawEntries.length, 'derived totalCount still reflects the raw list length');
  assert.equal(catalog.enabledCount, 0);

  const exact = normalizeDirectToolCatalog({ entries: rawEntries.slice(0, DIRECT_TOOLS_MAX_CATALOG_ENTRIES) });
  assert.equal(exact.entries.length, 2000);
  assert.equal('droppedEntries' in exact, false, 'no notice slot when nothing was dropped');

  const withCounts = normalizeDirectToolCatalog({ entries: rawEntries, enabledCount: 7, totalCount: 5000 });
  assert.equal(withCounts.enabledCount, 7);
  assert.equal(withCounts.totalCount, 5000);
  assert.equal(withCounts.droppedEntries, 4);

  const invalidInsideBound = normalizeDirectToolCatalog({
    entries: [...Array.from({ length: DIRECT_TOOLS_MAX_CATALOG_ENTRIES - 1 }, (_, index) => makeEntry(index)), {}],
  });
  assert.equal(invalidInsideBound, null, 'entries inside the bound are still strictly validated');
});

/* -------------------------------------------------------------------------- */
/* Grouping / titles                                                           */
/* -------------------------------------------------------------------------- */

test('groupDirectTools groups by source kind + name and sorts groups and entries', () => {
  const entries = [
    ENTRY({ name: 'z_read', sourceKind: 'dsh', sourceName: 'dsh' }),
    ENTRY({ name: 'b_tool', sourceKind: 'plugin', sourceName: 'dsh-beta' }),
    ENTRY({ name: 'c_tool', sourceKind: 'plugin', sourceName: 'dsh-alpha' }),
    ENTRY({ name: 'a_tool', sourceKind: 'plugin', sourceName: 'dsh-alpha' }),
    ENTRY({ name: 'get_run_summary', sourceKind: 'mcp', sourceName: 'Horizon-news' }),
    ENTRY({ name: 'misc', sourceKind: 'unknown', sourceName: '' }),
    ENTRY({ name: 'other', sourceKind: 'unknown', sourceName: 'custom' }),
    ENTRY({ name: 'b_tool', sourceKind: 'plugin', sourceName: 'dsh-alpha' }),
  ];
  const groups = groupDirectTools(entries);
  assert.deepEqual(
    groups.map((group) => [group.kind, group.sourceName]),
    [
      ['dsh', 'dsh'],
      ['plugin', 'dsh-alpha'],
      ['plugin', 'dsh-beta'],
      ['mcp', 'Horizon-news'],
      ['unknown', ''],
      ['unknown', 'custom'],
    ],
  );
  assert.deepEqual(groups[1].entries.map((entry) => entry.name), ['a_tool', 'b_tool', 'c_tool']);
  assert.equal(groups[1].key, directToolGroupKey('plugin', 'dsh-alpha'));
  assert.equal(new Set(groups.map((group) => group.key)).size, groups.length, 'group keys are unique');
  assert.equal(groups.reduce((sum, group) => sum + group.entries.length, 0), entries.length, 'every entry is kept');
  assert.deepEqual(groupDirectTools([]), []);
});

test('directToolGroupTitle renders the contracted Chinese and English titles', () => {
  const tz = translator(zh);
  const te = translator(en);
  assert.equal(directToolGroupTitle({ kind: 'dsh', sourceName: 'dsh' }, tz), 'DSH 自带');
  assert.equal(directToolGroupTitle({ kind: 'plugin', sourceName: 'dsh-calendar-pro' }, tz), '插件：dsh-calendar-pro');
  assert.equal(directToolGroupTitle({ kind: 'mcp', sourceName: 'Horizon-news' }, tz), 'MCP：Horizon-news');
  assert.equal(directToolGroupTitle({ kind: 'unknown', sourceName: '' }, tz), '其它');
  assert.equal(directToolGroupTitle({ kind: 'unknown', sourceName: 'custom' }, tz), '插件（按名称前缀推测）：custom');
  assert.equal(directToolGroupTitle({ kind: 'unknown', sourceName: 'custom' }, te), 'Plugin (guessed by name prefix): custom');
  assert.equal(directToolGroupTitle({ kind: 'plugin', sourceName: '' }, tz), '插件：未知');
  assert.equal(directToolGroupTitle({ kind: 'mcp', sourceName: '' }, tz), 'MCP：未知');
  assert.equal(directToolGroupTitle({ kind: 'dsh', sourceName: 'dsh' }, te), 'DSH built-in');
  assert.equal(directToolGroupTitle({ kind: 'plugin', sourceName: 'dsh-calendar-pro' }, te), 'Plugin: dsh-calendar-pro');
  assert.equal(directToolGroupTitle({ kind: 'mcp', sourceName: 'Horizon-news' }, te), 'MCP: Horizon-news');
  assert.equal(directToolGroupTitle({ kind: 'unknown', sourceName: '' }, te), 'Other');
});

test('direct tool group fold helpers default to collapsed and toggle one or all', () => {
  const keys = ['plugin\u0000a', 'mcp\u0000b'];
  assert.equal(isDirectToolGroupExpanded({}, keys[0]), false);
  assert.equal(areAllDirectToolGroupsExpanded(keys, {}), false);
  assert.equal(areAllDirectToolGroupsExpanded([], {}), false, 'no groups means not all expanded');

  let expansion = toggleDirectToolGroupExpanded({}, keys[0]);
  assert.deepEqual(expansion, { [keys[0]]: true });
  assert.equal(isDirectToolGroupExpanded(expansion, keys[0]), true);
  assert.equal(isDirectToolGroupExpanded(expansion, keys[1]), false);
  assert.equal(areAllDirectToolGroupsExpanded(keys, expansion), false);

  // "Expand all" while only one group is open opens every current group and drops stale keys.
  expansion = toggleAllDirectToolGroups(keys, { ...expansion, stale: true });
  assert.deepEqual(expansion, { [keys[0]]: true, [keys[1]]: true });
  assert.equal(areAllDirectToolGroupsExpanded(keys, expansion), true);
  // "Collapse all" once everything is open.
  expansion = toggleAllDirectToolGroups(keys, expansion);
  assert.deepEqual(expansion, {});
  assert.equal(areAllDirectToolGroupsExpanded(keys, expansion), false);

  // Toggling one group closed keeps the other open.
  expansion = toggleDirectToolGroupExpanded(toggleAllDirectToolGroups(keys, {}), keys[0]);
  assert.equal(isDirectToolGroupExpanded(expansion, keys[0]), false);
  assert.equal(isDirectToolGroupExpanded(expansion, keys[1]), true);
  assert.equal(areAllDirectToolGroupsExpanded(keys, expansion), false);

  // An all-expanded stale map collapses to an empty map.
  assert.deepEqual(toggleAllDirectToolGroups(keys, { stale: true, [keys[0]]: true, [keys[1]]: true }), {});
});

test('visibleDirectToolGroupEntries previews 10 rows until show-all is on', () => {
  assert.equal(DIRECT_TOOL_GROUP_ROW_LIMIT, 10);
  const rows = Array.from({ length: 12 }, (_, index) => `row_${index}`);
  const preview = visibleDirectToolGroupEntries(rows, false);
  assert.deepEqual(preview, rows.slice(0, 10));
  assert.notEqual(preview, rows, 'the preview is a new array');
  assert.deepEqual(visibleDirectToolGroupEntries(rows, true), rows);
  assert.deepEqual(visibleDirectToolGroupEntries(rows.slice(0, 10), false), rows.slice(0, 10));
  assert.deepEqual(visibleDirectToolGroupEntries([], false), []);
  assert.equal(rows.length, 12, 'the input is not mutated');
});

/* -------------------------------------------------------------------------- */
/* Selection                                                                   */
/* -------------------------------------------------------------------------- */

test('toggleability and bulk-selectability follow the contract predicates', () => {
  assert.equal(isDirectToolToggleable(ENTRY({ riskHint: 'read' })), true);
  assert.equal(isDirectToolToggleable(ENTRY({ riskHint: 'write' })), true, 'a write hint is not a lock');
  assert.equal(isDirectToolToggleable(ENTRY({ riskHint: 'unknown' })), true);
  assert.equal(isDirectToolToggleable(ENTRY({ heavy: true })), true, 'a heavy hint is not a lock');
  assert.equal(isDirectToolToggleable(ENTRY({ available: false })), false);
  assert.equal(isDirectToolToggleable(ENTRY({ builtinExcluded: true })), false);
  assert.equal(isDirectToolToggleable(ENTRY({ builtinExcluded: true, available: true })), false);
  // High-1: a checked row can always be unchecked, even if it became unusable.
  assert.equal(isDirectToolToggleable(ENTRY({ available: false }), true), true, 'checked ghost/unavailable row can be unchecked');
  assert.equal(isDirectToolToggleable(ENTRY({ builtinExcluded: true }), true), true, 'checked excluded row can be unchecked');
  assert.equal(isDirectToolToggleable(ENTRY({ builtinExcluded: true, available: false }), true), true);
  assert.equal(isDirectToolToggleable(ENTRY({ available: false, builtinExcluded: true, newTool: true }), true), true);
  assert.equal(isDirectToolToggleable(ENTRY({ newTool: true }), false), true, 'a new tool can still be checked by hand');
  assert.equal(isDirectToolToggleable(ENTRY({ available: false, newTool: true }), false), false, 'an unchecked new ghost stays locked');

  assert.equal(isDirectToolBulkSelectable(ENTRY({ riskHint: 'read' })), true);
  assert.equal(isDirectToolBulkSelectable(ENTRY({ riskHint: 'unknown' })), false, 'unknown risk is skipped like a write hint');
  assert.equal(isDirectToolBulkSelectable(ENTRY({ riskHint: 'write' })), false);
  assert.equal(isDirectToolBulkSelectable(ENTRY({ heavy: true, riskHint: 'read' })), false);
  assert.equal(isDirectToolBulkSelectable(ENTRY({ available: false })), false);
  assert.equal(isDirectToolBulkSelectable(ENTRY({ builtinExcluded: true })), false);
  assert.equal(isDirectToolBulkSelectable(ENTRY({ newTool: true })), false, 'new tools are skipped by select-all');
});

test('bulkSelectGroup adds only safe tools, keeps unrelated tools and reports skipped entries', () => {
  const group = [
    ENTRY({ name: 'f_unknown', riskHint: 'unknown' }),
    ENTRY({ name: 'a_read', riskHint: 'read' }),
    ENTRY({ name: 'b_write', riskHint: 'write' }),
    ENTRY({ name: 'c_heavy', riskHint: 'read', heavy: true }),
    ENTRY({ name: 'd_unavailable', riskHint: 'read', available: false }),
    ENTRY({ name: 'e_excluded', riskHint: 'read', builtinExcluded: true }),
    ENTRY({ name: 'g_new', riskHint: 'read', newTool: true }),
  ];
  const first = bulkSelectGroup(group, ['z_other', 'a_read', 'a_read']);
  assert.deepEqual(first.tools, ['z_other', 'a_read']);
  assert.equal(first.skipped, 6, 'unknown risk, write, heavy, new, unavailable and builtin-excluded are skipped');
  const second = bulkSelectGroup(group, first.tools);
  assert.deepEqual(second.tools, first.tools, 'select-all is idempotent');
  assert.equal(second.skipped, 6);

  // A write tool the owner enabled by hand is kept, and not counted as skipped.
  const withWrite = bulkSelectGroup(group, ['b_write']);
  assert.deepEqual(withWrite.tools, ['b_write', 'a_read']);
  assert.equal(withWrite.skipped, 5);
  // Unknown-risk and heavy tools enabled by hand are likewise kept and not skipped.
  const withUnknown = bulkSelectGroup(group, ['f_unknown', 'c_heavy']);
  assert.deepEqual(withUnknown.tools, ['f_unknown', 'c_heavy', 'a_read']);
  assert.equal(withUnknown.skipped, 4);
  // A new tool checked by hand is kept and no longer counted as skipped either.
  const withNew = bulkSelectGroup(group, ['g_new']);
  assert.deepEqual(withNew.tools, ['g_new', 'a_read']);
  assert.equal(withNew.skipped, 5);
  assert.deepEqual(bulkSelectGroup([], ['keep']), { tools: ['keep'], skipped: 0 });
});

test('clearGroupSelection removes only the group’s tools', () => {
  const group = [ENTRY({ name: 'a_read' }), ENTRY({ name: 'e_excluded', builtinExcluded: true })];
  assert.deepEqual(clearGroupSelection(group, ['z_other', 'a_read', 'e_excluded']), ['z_other']);
  assert.deepEqual(clearGroupSelection(group, []), []);
});

test('toggleToolEnabled adds and removes without duplicates', () => {
  assert.deepEqual(toggleToolEnabled(['a'], 'b', true), ['a', 'b']);
  assert.deepEqual(toggleToolEnabled(['a', 'b'], 'a', true), ['a', 'b']);
  assert.deepEqual(toggleToolEnabled(['a', 'b'], 'a', false), ['b']);
  assert.deepEqual(toggleToolEnabled(['a'], 'missing', false), ['a']);
  assert.deepEqual(toggleToolEnabled(['a'], '', true), ['a']);
  assert.deepEqual(toggleToolEnabled(['a', 'a'], 'b', true), ['a', 'b']);
  const longName = `${'a'.repeat(255)}😀tail`;
  assert.deepEqual(toggleToolEnabled([], longName, true), [`${'a'.repeat(255)}😀`], 'tool names are capped by code point');
  assert.deepEqual(toggleToolEnabled([`${'a'.repeat(255)}😀`], longName, false), []);
});

test('createToolToggleHandler reads checked synchronously so a nulled currentTarget cannot crash the updater', () => {
  const patches = [];
  const handler = createToolToggleHandler({ name: 'calendar_list' }, true, (transform) => patches.push(transform));
  const checkEvent = { currentTarget: { checked: true } };
  handler(checkEvent);
  checkEvent.currentTarget = null; // React nulls the event's currentTarget after dispatch
  assert.equal(patches.length, 1);
  let next;
  assert.doesNotThrow(() => {
    next = patches[0](['existing']);
  });
  assert.deepEqual(next, ['existing', 'calendar_list']);
  assert.deepEqual(patches[0](['existing']), ['existing', 'calendar_list'], 'the updater stays safe when run again later');

  // Unchecking captures false as well, even though the target is nulled before the updater runs.
  const uncheckEvent = { currentTarget: { checked: false } };
  handler(uncheckEvent);
  uncheckEvent.currentTarget = null;
  assert.equal(patches.length, 2);
  assert.deepEqual(patches[1](['existing', 'calendar_list']), ['existing']);
});

test('createToolToggleHandler never patches a non-toggleable row or a null target', () => {
  let calls = 0;
  const frozen = createToolToggleHandler({ name: 'excluded_tool' }, false, () => {
    calls += 1;
  });
  const event = { currentTarget: { checked: true } };
  assert.doesNotThrow(() => frozen(event));
  event.currentTarget = null;
  assert.equal(calls, 0, 'a non-toggleable row never calls patchTools');

  const noTarget = createToolToggleHandler({ name: 'x' }, true, () => {
    calls += 1;
  });
  assert.doesNotThrow(() => noTarget({ currentTarget: null }));
  assert.equal(calls, 0, 'a null target is a safe no-op');
});

/* -------------------------------------------------------------------------- */
/* Counts / MOSS limit                                                         */
/* -------------------------------------------------------------------------- */

test('directToolLimitExceeded applies the 128-tool ceiling with the 8 control tools', () => {
  assert.equal(DIRECT_TOOL_MOSS_LIMIT, 128);
  assert.equal(DIRECT_TOOL_CONTROL_TOOL_COUNT, 8);
  assert.equal(DIRECT_TOOL_ENABLED_LIMIT, 120);
  assert.equal(directToolLimitExceeded(0), false);
  assert.equal(directToolLimitExceeded(120), false, '120 + 8 === 128 is still allowed');
  assert.equal(directToolLimitExceeded(121), true);
  assert.equal(directToolLimitExceeded(128), true);
  assert.equal(directToolLimitExceeded(Number.NaN), false);
});

test('directToolCounts reports the draft enabled count, catalog total and limit flag', () => {
  const catalog = CATALOG([ENTRY({ name: 'a' }), ENTRY({ name: 'b' })], { totalCount: 130 });
  const counts = directToolCounts(catalog, ['a', 'b', 'stale']);
  assert.deepEqual(counts, { enabled: 3, total: 130, limitExceeded: false });
  const over = directToolCounts(catalog, Array.from({ length: 123 }, (_, index) => `tool_${index}`));
  assert.equal(over.enabled, 123);
  assert.equal(over.total, 130);
  assert.equal(over.limitExceeded, true);
  // A Host total smaller than the listed entries falls back to the listed count.
  const tiny = directToolCounts(CATALOG([ENTRY({ name: 'a' }), ENTRY({ name: 'b' })], { totalCount: 1 }), []);
  assert.equal(tiny.total, 2);
  assert.equal(directToolCounts(catalog, ['a', 'a']).enabled, 1, 'duplicates are counted once');
});

test('isDirectToolsFirstRun shows the first-use hint only for a non-empty all-new or empty-reviewed catalog', () => {
  const fresh = CATALOG([ENTRY({ name: 'a', newTool: true }), ENTRY({ name: 'b', newTool: true })]);
  assert.equal(isDirectToolsFirstRun(fresh, []), true);
  assert.equal(isDirectToolsFirstRun(fresh, ['a']), true, 'all entries are still new');
  assert.equal(isDirectToolsFirstRun(CATALOG([ENTRY({ newTool: false })]), []), true, 'reviewed empty still counts as first run');
  assert.equal(isDirectToolsFirstRun(CATALOG([]), []), false, 'an empty catalog does not show the hint');
  const mixed = CATALOG([ENTRY({ name: 'a', newTool: false }), ENTRY({ name: 'b', newTool: true })]);
  assert.equal(isDirectToolsFirstRun(mixed, ['a']), false, 'one reviewed tool is enough to leave first-use mode');
  const allReviewed = CATALOG([ENTRY({ name: 'a', newTool: false }), ENTRY({ name: 'b', newTool: false })]);
  assert.equal(isDirectToolsFirstRun(allReviewed, ['a', 'b']), false);
});

test('isDirectToolsCatalogUnsupportedCode treats only unknown-endpoint/not-found as unsupported', () => {
  for (const code of [
    'unknown-endpoint',
    'moss-concertante/unknown-endpoint',
    'not-found',
    'moss-concertante/not-found',
    'UNKNOWN-ENDPOINT',
  ]) {
    assert.equal(isDirectToolsCatalogUnsupportedCode(code), true, code);
  }
  for (const code of [
    'transport',
    'cancelled',
    'timeout',
    'internal',
    'bad-request',
    'moss-concertante/internal',
    'moss-concertante/cancelled',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(isDirectToolsCatalogUnsupportedCode(code), false, String(code));
  }
});

/* -------------------------------------------------------------------------- */
/* Badges / descriptions                                                       */
/* -------------------------------------------------------------------------- */

test('directToolBadges lists hint badges in display order with their reasons', () => {
  const full = ENTRY({
    riskHint: 'write',
    riskReasons: ['name contains delete', 'description mentions overwrite'],
    heavy: true,
    heavyReasons: ['may return long output'],
    available: false,
    unavailableReason: 'tool lister offline',
    builtinExcluded: true,
    builtinExcludedReason: 'built-in write tool',
    renamed: true,
    mossName: 'calendar_list_alias',
  });
  assert.deepEqual(directToolBadges(full), [
    { kind: 'write', labelKey: 'settings.directTools.badge.write', detail: 'name contains delete; description mentions overwrite' },
    { kind: 'heavy', labelKey: 'settings.directTools.badge.heavy', detail: 'may return long output' },
    { kind: 'unavailable', labelKey: 'settings.directTools.badge.unavailable', detail: 'tool lister offline' },
    { kind: 'builtinExcluded', labelKey: 'settings.directTools.badge.builtinExcluded', detail: 'built-in write tool' },
    { kind: 'renamed', labelKey: 'settings.directTools.badge.renamed', detail: null },
  ]);
  assert.deepEqual(directToolBadges(ENTRY({ riskHint: 'unknown', riskReasons: ['no classifier'] })), [
    { kind: 'riskUnknown', labelKey: 'settings.directTools.badge.riskUnknown', detail: 'no classifier' },
  ]);
  assert.deepEqual(directToolBadges(ENTRY()), [], 'a clean read-only tool has no badges');
  assert.deepEqual(
    directToolBadges(ENTRY({ available: false, builtinExcluded: true })),
    [
      { kind: 'unavailable', labelKey: 'settings.directTools.badge.unavailable', detail: null },
      { kind: 'builtinExcluded', labelKey: 'settings.directTools.badge.builtinExcluded', detail: null },
    ],
  );
});

test('directToolBadges adds the new-tool review hint and the not-effective status badge', () => {
  const tz = translator(zh);
  const fresh = directToolBadges(ENTRY({ newTool: true }));
  assert.deepEqual(fresh, [
    {
      kind: 'newTool',
      labelKey: 'settings.directTools.badge.newTool',
      detail: null,
      detailKey: 'settings.directTools.badge.newToolDetail',
    },
  ]);
  assert.equal(tz(fresh[0].labelKey), '新出现');
  assert.equal(tz(fresh[0].detailKey), '尚未评审；一键全选不会包含它，可手动勾选或点「我已评审」。');
  assert.deepEqual(directToolBadges(ENTRY({ heavy: true, newTool: true })).map((badge) => badge.kind), ['heavy', 'newTool']);

  const ghost = ENTRY({ available: false, unavailableReason: 'tool missing', enabled: false });
  assert.deepEqual(directToolBadges(ghost, { checked: true, masterEnabled: true }), [
    { kind: 'unavailable', labelKey: 'settings.directTools.badge.unavailable', detail: 'tool missing' },
    { kind: 'notEffective', labelKey: 'settings.directTools.badge.notEffective', detail: 'tool missing' },
  ]);
  // 未生效 only appears when the master switch is on and the draft row is checked.
  assert.deepEqual(directToolBadges(ghost, { checked: false, masterEnabled: true }).map((badge) => badge.kind), ['unavailable']);
  assert.deepEqual(directToolBadges(ghost, { checked: true, masterEnabled: false }).map((badge) => badge.kind), ['unavailable']);
  assert.deepEqual(directToolBadges(ENTRY({ enabled: true }), { checked: true, masterEnabled: true }), []);

  const excluded = directToolBadges(
    ENTRY({ builtinExcluded: true, builtinExcludedReason: 'built-in write', enabled: false }),
    { checked: true, masterEnabled: true },
  );
  assert.deepEqual(excluded.map((badge) => badge.kind), ['builtinExcluded', 'notEffective']);
  assert.equal(excluded[1].detail, 'built-in write');
  const overLimit = directToolBadges(
    ENTRY({ enabled: false, unavailableReason: '超过 MOSS 工具上限 128' }),
    { checked: true, masterEnabled: true },
  );
  assert.equal(overLimit.find((badge) => badge.kind === 'notEffective').detail, '超过 MOSS 工具上限 128');
  const bare = directToolBadges(ENTRY({ enabled: false }), { checked: true, masterEnabled: true });
  assert.deepEqual(bare, [
    {
      kind: 'notEffective',
      labelKey: 'settings.directTools.badge.notEffective',
      detail: null,
      detailKey: 'settings.directTools.badge.notEffectiveDetail',
    },
  ]);
  assert.equal(tz(bare[0].detailKey), '未生效');
});

test('truncateDirectToolDescription collapses whitespace and truncates by code point', () => {
  assert.deepEqual(truncateDirectToolDescription('  hello\n\t world  ', 50), { text: 'hello world', truncated: false });
  assert.deepEqual(truncateDirectToolDescription('', 50), { text: '', truncated: false });
  assert.deepEqual(truncateDirectToolDescription('abcde', 5), { text: 'abcde', truncated: false });
  assert.deepEqual(truncateDirectToolDescription('abcdef', 5), { text: 'abcde…', truncated: true });
  assert.deepEqual(truncateDirectToolDescription('😀😀😀', 2), { text: '😀😀…', truncated: true }, 'never splits a surrogate pair');
  assert.equal(Array.from(truncateDirectToolDescription('😀😀😀', 2).text).length, 3);
  const exact = 'x'.repeat(DIRECT_TOOL_DESCRIPTION_MAX_CHARS);
  assert.deepEqual(truncateDirectToolDescription(exact), { text: exact, truncated: false });
  const long = truncateDirectToolDescription(`${exact}y`);
  assert.equal(long.truncated, true);
  assert.equal(long.text, `${exact}…`);
  assert.deepEqual(truncateDirectToolDescription('abcdef', 0), { text: 'abcdef', truncated: false }, 'invalid limits fall back to the default');
});

/* -------------------------------------------------------------------------- */
/* Catalog RPC timeout / error pass-through (client/api.ts)                    */
/* -------------------------------------------------------------------------- */

test('directToolsCatalog aborts after the timeout and reports a timeout error, not unsupported', async () => {
  assert.equal(DIRECT_TOOLS_CATALOG_TIMEOUT_MS, 10_000);
  let capturedSignal;
  const rpc = {
    call(_channel, _endpoint, _payload, signal) {
      capturedSignal = signal;
      return new Promise(() => {});
    },
  };
  const api = createApi(rpc, { directToolsCatalogTimeoutMs: 25 });
  const started = Date.now();
  const result = await api.directToolsCatalog();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'timeout');
  assert.ok(Date.now() - started >= 15, 'the request waited for the configured timeout');
  assert.equal(capturedSignal?.aborted, true, 'the in-flight RPC is aborted when the timeout fires');
  assert.equal(isDirectToolsCatalogUnsupportedCode(result.code), false, 'a timeout is a retryable error');
});

test('directToolsCatalog passes RPC error codes through unchanged for the card to classify', async () => {
  const api = createApi({
    call: async () => ({
      ok: false,
      error: { code: 'moss-concertante/unknown-endpoint', message: '未知控制端点。', details: {} },
    }),
  });
  const result = await api.directToolsCatalog();
  assert.deepEqual(result, { ok: false, code: 'moss-concertante/unknown-endpoint', message: '未知控制端点。' });
  assert.equal(isDirectToolsCatalogUnsupportedCode(result.code), true);
});

/* -------------------------------------------------------------------------- */
/* Copy                                                                        */
/* -------------------------------------------------------------------------- */

test('direct tools copy exists in both dictionaries with matching placeholders', () => {
  const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/gu)].map((match) => match[1]).sort();
  const keys = [
    'settings.directTools.title',
    'settings.directTools.desc',
    'settings.directTools.enable',
    'settings.directTools.enableHint',
    'settings.directTools.disabledNotice',
    'settings.directTools.count',
    'settings.directTools.countDisabled',
    'settings.directTools.limitExceeded',
    'settings.directTools.listerNotReady',
    'settings.directTools.listerNotReadyDetail',
    'settings.directTools.catalogError',
    'settings.directTools.catalogInvalid',
    'settings.directTools.catalogTimeout',
    'settings.directTools.unsupported',
    'settings.directTools.unsupportedDetail',
    'settings.directTools.empty',
    'settings.directTools.source.dsh',
    'settings.directTools.source.plugin',
    'settings.directTools.source.mcp',
    'settings.directTools.source.unknown',
    'settings.directTools.source.unknownNamed',
    'settings.directTools.bulk.select',
    'settings.directTools.bulk.clear',
    'settings.directTools.groupCount',
    'settings.directTools.expandAll',
    'settings.directTools.collapseAll',
    'settings.directTools.expandGroup',
    'settings.directTools.collapseGroup',
    'settings.directTools.showAll',
    'settings.directTools.showLess',
    'settings.directTools.bulk.skipped',
    'settings.directTools.firstRunHint',
    'settings.directTools.markReviewed',
    'settings.directTools.reviewedSaved',
    'settings.directTools.entriesTruncated',
    'settings.directTools.originalName',
    'settings.directTools.noDescription',
    'settings.directTools.badge.write',
    'settings.directTools.badge.riskUnknown',
    'settings.directTools.badge.heavy',
    'settings.directTools.badge.newTool',
    'settings.directTools.badge.newToolDetail',
    'settings.directTools.badge.unavailable',
    'settings.directTools.badge.builtinExcluded',
    'settings.directTools.badge.notEffective',
    'settings.directTools.badge.notEffectiveDetail',
    'settings.directTools.badge.renamed',
    'settings.directTools.reasonLine',
    'settings.directTools.timeout',
    'settings.directTools.timeoutHint',
    'settings.directTools.timeoutInvalid',
    'settings.directTools.maxOutput',
    'settings.directTools.maxOutputHint',
    'settings.directTools.maxOutputInvalid',
    'settings.directTools.hideDedicatedAgent',
    'settings.directTools.hideDedicatedAgentHint',
    'settings.directTools.save',
    'settings.directTools.saved',
  ];
  for (const key of keys) {
    assert.equal(typeof zh[key], 'string', `zh dictionary has ${key}`);
    assert.equal(typeof en[key], 'string', `en dictionary has ${key}`);
    assert.ok(zh[key].length > 0 && en[key].length > 0, key);
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), key);
  }
  assert.equal(zh['settings.directTools.title'], '语音直供工具');
  assert.equal(zh['settings.directTools.disabledNotice'], '未向 MOSS 开放任何直供工具');
  assert.equal(zh['settings.directTools.count'], '已勾选 {checked} 个 / 目录共 {total} 个');
  assert.equal(zh['settings.directTools.countDisabled'], '已勾选 {checked} 个（总开关关闭，未生效）');
  assert.ok(zh['settings.directTools.limitExceeded'].startsWith('已勾选 {enabled} 个：'));
  assert.equal(zh['settings.directTools.unsupported'], 'MOSS 版本不支持直供工具目录');
  assert.equal(zh['settings.directTools.source.dsh'], 'DSH 自带');
  assert.equal(zh['settings.directTools.source.plugin'], '插件：{name}');
  assert.equal(zh['settings.directTools.source.mcp'], 'MCP：{server}');
  assert.equal(zh['settings.directTools.source.unknown'], '其它');
  assert.equal(zh['settings.directTools.badge.write'], '疑似写入');
  assert.equal(zh['settings.directTools.badge.riskUnknown'], '风险未知');
  assert.equal(zh['settings.directTools.badge.heavy'], '建议委派');
  assert.equal(zh['settings.directTools.badge.newTool'], '新出现');
  assert.equal(zh['settings.directTools.badge.newToolDetail'], '尚未评审；一键全选不会包含它，可手动勾选或点「我已评审」。');
  assert.equal(zh['settings.directTools.badge.unavailable'], '不可用');
  assert.equal(zh['settings.directTools.badge.builtinExcluded'], '内置排除');
  assert.equal(zh['settings.directTools.badge.notEffective'], '未生效');
  assert.equal(zh['settings.directTools.badge.notEffectiveDetail'], '未生效');
  assert.equal(zh['settings.directTools.badge.renamed'], '已改名');
  assert.equal(zh['settings.directTools.markReviewed'], '我已评审当前工具');
  assert.equal(zh['settings.directTools.groupCount'], '已勾选 {checked} / 共 {total}');
  assert.equal(zh['settings.directTools.expandAll'], '展开全部');
  assert.equal(zh['settings.directTools.collapseAll'], '全部折叠');
  assert.equal(zh['settings.directTools.showAll'], '显示全部 {count} 个');
  assert.equal(zh['settings.directTools.showLess'], '收起');
  assert.equal(
    zh['settings.directTools.firstRunHint'],
    '首次使用：所有工具都标为「新出现」。逐个勾选，或点「我已评审当前工具」后再用一键全选。',
  );
  assert.equal(
    zh['settings.directTools.bulk.skipped'],
    '已跳过 {count} 个（疑似写入 / 风险未知 / 建议委派 / 新出现 / 不可用 / 内置排除）',
  );
  assert.equal(
    en['settings.directTools.bulk.skipped'],
    'Skipped {count} (suspected write / unknown risk / delegation recommended / new / unavailable / built-in exclusion)',
  );
  assert.ok(zh['settings.directTools.timeoutHint'].includes('500') && zh['settings.directTools.timeoutHint'].includes('8000'));
  assert.ok(zh['settings.directTools.maxOutputHint'].includes('200') && zh['settings.directTools.maxOutputHint'].includes('4000'));
  assert.ok(zh['settings.directTools.maxOutputHint'].includes('码点'));
  assert.ok(zh['settings.directTools.hideDedicatedAgentHint'].includes('不是权限边界'));
  assert.ok(en['settings.directTools.hideDedicatedAgentHint'].includes('not a permission boundary'));
});

test('no-native-preset unavailable reason is localized through the new locale key; other reasons pass through', () => {
  const translate = (key) => (key === 'settings.directTools.unavailable.noNativePreset' ? '本地化原因' : key);
  assert.equal(directToolUnavailableReason(DIRECT_TOOL_NO_NATIVE_PRESET_REASON, translate), '本地化原因');
  assert.equal(directToolUnavailableReason(DIRECT_TOOL_NO_NATIVE_PRESET_REASON), DIRECT_TOOL_NO_NATIVE_PRESET_REASON);
  assert.equal(directToolUnavailableReason('custom reason', translate), 'custom reason');
  assert.equal(directToolUnavailableReason(undefined, translate), null);
  const entry = {
    name: 'd_demo',
    mossName: 'd_demo',
    renamed: false,
    sourceKind: 'plugin',
    sourceName: 'p',
    description: '',
    riskHint: 'read',
    riskReasons: [],
    heavy: false,
    heavyReasons: [],
    builtinExcluded: false,
    available: false,
    unavailableReason: DIRECT_TOOL_NO_NATIVE_PRESET_REASON,
    enabled: false,
    newTool: false,
    descHash: '',
  };
  const badges = directToolBadges(entry, { checked: true, masterEnabled: true, translate });
  assert.equal(badges.find((badge) => badge.kind === 'unavailable').detail, '本地化原因');
  assert.equal(badges.find((badge) => badge.kind === 'notEffective').detail, '本地化原因');
});
