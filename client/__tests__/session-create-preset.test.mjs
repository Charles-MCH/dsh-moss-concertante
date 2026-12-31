/**
 * Client contract tests for the "session mode for voice-created sessions"
 * setting (`sessionCreatePreset`).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const settingsSource = readFileSync(new URL('../settings.ts', import.meta.url), 'utf8');
const typesSource = readFileSync(new URL('../types.ts', import.meta.url), 'utf8');
const zh = JSON.parse(readFileSync(new URL('../../locale/zh.json', import.meta.url), 'utf8'));
const en = JSON.parse(readFileSync(new URL('../../locale/en.json', import.meta.url), 'utf8'));

test('settings page adds a two-option session-mode dropdown inside the permission card and saves via settings.set', () => {
  assert.ok(settingsSource.includes('function SessionPermissionCard'), 'card component exists');
  assert.ok(settingsSource.includes("id: 'mlg-session-create-preset'"), 'select has a stable id');
  assert.ok(settingsSource.includes('value: preset'), 'select is controlled by the preset state');
  assert.ok(
    settingsSource.includes("h('option', { value: 'standard' }, t('settings.sessionCreatePreset.option.standard'))"),
  );
  assert.ok(
    settingsSource.includes("h('option', { value: 'default' }, t('settings.sessionCreatePreset.option.default'))"),
  );
  assert.ok(
    settingsSource.includes("store.run('settings.set', () => api.setSettings({ sessionCreatePreset: preset }))"),
    'preset save uses the existing settings.set path with only this field',
  );
  assert.ok(
    settingsSource.includes("settings?.settings.sessionCreatePreset === 'default' ? 'default' : 'standard'"),
    'absent setting reads as the standard default',
  );
  assert.ok(settingsSource.includes("t('settings.sessionCreatePreset.desc')"));
  assert.ok(settingsSource.includes("t('settings.sessionCreatePreset.hint')"));
  assert.ok(settingsSource.includes("t('settings.sessionCreatePreset.save')"));
  assert.ok(settingsSource.includes("t('settings.sessionCreatePreset.saved')"));
  // The existing permission save path stays untouched.
  assert.ok(settingsSource.includes("store.run('settings.set', () => api.setSettings({ sessionCreatePermission: mode }))"));
});

test('client PluginSettings declares sessionCreatePreset as an optional two-value union', () => {
  assert.ok(
    /export type SessionCreatePreset = 'standard' \| 'default';/.test(typesSource),
    'two-value union type exists',
  );
  assert.ok(
    typesSource.includes('sessionCreatePreset?: SessionCreatePreset;'),
    'setting is optional for older Hosts',
  );
});

test('session mode copy exists in both dictionaries and explains standard native tools vs following the DSH default', () => {
  const keys = ['title', 'desc', 'label', 'option.standard', 'option.default', 'hint', 'save', 'saved'];
  for (const key of keys) {
    const full = `settings.sessionCreatePreset.${key}`;
    assert.equal(typeof zh[full], 'string', `zh dictionary has ${full}`);
    assert.equal(typeof en[full], 'string', `en dictionary has ${full}`);
    assert.ok(zh[full].length > 0 && en[full].length > 0, full);
  }
  const zhDesc = zh['settings.sessionCreatePreset.desc'];
  assert.ok(zhDesc.includes('标准模式'));
  assert.ok(zhDesc.includes('传统模式'));
  assert.ok(zhDesc.includes('原生工具'));
  assert.ok(zhDesc.includes('后台进度上报'));
  assert.ok(zhDesc.includes('PTC'));
  assert.ok(zhDesc.includes('DSH 当前默认'));
  const enDesc = en['settings.sessionCreatePreset.desc'];
  assert.ok(enDesc.includes('Standard mode'));
  assert.ok(enDesc.includes('native tools'));
  assert.ok(enDesc.includes('PTC'));
  assert.ok(enDesc.includes('DSH'));
  assert.equal(
    zh['settings.directTools.unavailable.noNativePreset'],
    '直供不可用：当前 profile 没有可用的原生会话模式（standard）',
  );
  assert.ok(en['settings.directTools.unavailable.noNativePreset'].includes('native session mode'));
});
