/**
 * Client contract tests for the "voice-created session permission" setting.
 *
 * The settings page is a hand-written React component without a DOM test
 * harness, so this test pins the rendered pieces in the component source plus
 * the bilingual copy in locale/zh.json and locale/en.json.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const settingsSource = readFileSync(new URL('../settings.ts', import.meta.url), 'utf8');
const typesSource = readFileSync(new URL('../types.ts', import.meta.url), 'utf8');
const zh = JSON.parse(readFileSync(new URL('../../locale/zh.json', import.meta.url), 'utf8'));
const en = JSON.parse(readFileSync(new URL('../../locale/en.json', import.meta.url), 'utf8'));

const KEYS = [
  'settings.sessionPermission.title',
  'settings.sessionPermission.desc',
  'settings.sessionPermission.label',
  'settings.sessionPermission.option.auto',
  'settings.sessionPermission.option.workspaceWrite',
  'settings.sessionPermission.option.default',
  'settings.sessionPermission.autoHint',
  'settings.sessionPermission.save',
  'settings.sessionPermission.saved',
];

test('settings page renders the three-option permission dropdown below the whitelist and saves via settings.set', () => {
  assert.ok(settingsSource.includes('function SessionPermissionCard'), 'card component exists');
  assert.ok(
    settingsSource.includes('h(SessionPermissionCard, { ...shared, settings: data.settings })'),
    'the new card is mounted in the settings page',
  );

  // The dropdown is a Select whose value is the setting and whose options are
  // the three documented values, labelled through i18n keys.
  assert.ok(settingsSource.includes("id: 'mlg-session-permission'"), 'select has a stable id');
  assert.ok(settingsSource.includes('value: mode'), 'select is controlled by the setting state');
  assert.ok(settingsSource.includes("h('option', { value: 'auto' }, t('settings.sessionPermission.option.auto'))"));
  assert.ok(
    settingsSource.includes("h('option', { value: 'workspace-write' }, t('settings.sessionPermission.option.workspaceWrite'))"),
  );
  assert.ok(settingsSource.includes("h('option', { value: 'default' }, t('settings.sessionPermission.option.default'))"));

  // The auto-review explanation line sits directly under the options.
  assert.ok(settingsSource.includes("t('settings.sessionPermission.autoHint')"));
  assert.ok(settingsSource.includes('settings?.settings.sessionCreatePermission ?? \'auto\''), 'absent setting reads as auto');

  // Saving goes through the existing settings.set RPC path with only this field.
  assert.ok(settingsSource.includes("store.run('settings.set', () => api.setSettings({ sessionCreatePermission: mode }))"));
  assert.ok(settingsSource.includes("t('settings.sessionPermission.saved')"));
});

test('client PluginSettings declares sessionCreatePermission as an optional three-value union', () => {
  assert.ok(
    /export type SessionCreatePermissionMode = 'auto' \| 'workspace-write' \| 'default';/.test(typesSource),
    'three-value union type exists',
  );
  assert.ok(
    typesSource.includes('sessionCreatePermission?: SessionCreatePermissionMode;'),
    'setting is optional for older Hosts',
  );
});

test('session permission copy exists in both dictionaries with matching placeholders', () => {
  const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/gu)].map((match) => match[1]).sort();
  for (const key of KEYS) {
    assert.equal(typeof zh[key], 'string', `zh dictionary has ${key}`);
    assert.equal(typeof en[key], 'string', `en dictionary has ${key}`);
    assert.ok(zh[key].length > 0 && en[key].length > 0, key);
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), key);
  }
  assert.equal(zh['settings.sessionPermission.title'], '语音新建会话的权限');
  assert.equal(zh['settings.sessionPermission.label'], '语音新建会话的权限');
  assert.equal(zh['settings.sessionPermission.option.auto'], '自动审查');
  assert.equal(zh['settings.sessionPermission.option.workspaceWrite'], '工作区内修改');
  assert.equal(zh['settings.sessionPermission.option.default'], '沿用会话默认');
  // Auto review meaning: no file sandbox, per-call model review + full permissions, extra tokens, experimental.
  const autoHint = zh['settings.sessionPermission.autoHint'];
  assert.ok(autoHint.includes('不使用文件沙箱'));
  assert.ok(autoHint.includes('按整个响应审查'));
  assert.ok(autoHint.includes('整个响应都不执行') && autoHint.includes('仅审查失败时才询问用户') && autoHint.includes('工作区内修改'));
  assert.ok(autoHint.includes('token'));
  assert.ok(autoHint.includes('实验性'));
  assert.equal(en['settings.sessionPermission.option.auto'], 'Auto review');
  assert.equal(en['settings.sessionPermission.option.workspaceWrite'], 'Workspace-write');
  assert.equal(en['settings.sessionPermission.option.default'], 'Keep session default');
  assert.ok(en['settings.sessionPermission.autoHint'].includes('no file sandbox'));
  assert.ok(en['settings.sessionPermission.autoHint'].includes('experimental'));
});
