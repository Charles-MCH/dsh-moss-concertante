/**
 * Client contract tests for the "LLM review" settings card.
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
  'settings.llmReview.title',
  'settings.llmReview.desc',
  'settings.llmReview.model',
  'settings.llmReview.option.moss',
  'settings.llmReview.option.dshAuxiliary',
  'settings.llmReview.watchdog',
  'settings.llmReview.prevoice',
  'settings.llmReview.mode.off',
  'settings.llmReview.mode.shadow',
  'settings.llmReview.mode.on',
  'settings.llmReview.shadowHint',
  'settings.llmReview.save',
  'settings.llmReview.saved',
];

test('settings page renders the LLM review card with three dropdowns and saves via settings.set', () => {
  assert.ok(settingsSource.includes('function LlmReviewCard'), 'card component exists');
  assert.ok(
    settingsSource.includes('h(LlmReviewCard, { ...shared, settings: data.settings })'),
    'the card is mounted in the settings page',
  );

  // Three stable selects: review model / watchdog review / pre-voice filter.
  assert.ok(settingsSource.includes("id: 'mlg-llm-review-model'"), 'model select has a stable id');
  assert.ok(settingsSource.includes("id: 'mlg-llm-review-watchdog'"), 'watchdog select has a stable id');
  assert.ok(settingsSource.includes("id: 'mlg-llm-review-prevoice'"), 'prevoice select has a stable id');
  assert.ok(settingsSource.includes('value: draft.model'));
  assert.ok(settingsSource.includes('value: draft.watchdog'));
  assert.ok(settingsSource.includes('value: draft.prevoice'));

  // Model options: moss (default) / dsh-auxiliary.
  assert.ok(settingsSource.includes("h('option', { value: 'moss' }, t('settings.llmReview.option.moss'))"));
  assert.ok(
    settingsSource.includes("h('option', { value: 'dsh-auxiliary' }, t('settings.llmReview.option.dshAuxiliary'))"),
  );

  // Mode options: off / shadow / on, labelled through i18n keys.
  assert.ok(settingsSource.includes("h('option', { key: 'off', value: 'off' }, t('settings.llmReview.mode.off'))"));
  assert.ok(
    settingsSource.includes("h('option', { key: 'shadow', value: 'shadow' }, t('settings.llmReview.mode.shadow'))"),
  );
  assert.ok(settingsSource.includes("h('option', { key: 'on', value: 'on' }, t('settings.llmReview.mode.on'))"));

  // Shadow-mode explanation line sits in the card.
  assert.ok(settingsSource.includes("t('settings.llmReview.shadowHint')"));

  // Absent / illegal values read as the defaults.
  assert.ok(settingsSource.includes('settings?.settings.llmReview'));
  assert.ok(settingsSource.includes("model: raw?.model === 'dsh-auxiliary' ? 'dsh-auxiliary' : 'moss'"));
  assert.ok(settingsSource.includes("raw?.watchdog === 'shadow' || raw?.watchdog === 'on' ? raw.watchdog : 'off'"));
  assert.ok(settingsSource.includes("raw?.prevoice === 'shadow' || raw?.prevoice === 'on' ? raw.prevoice : 'off'"));

  // Saving goes through the existing settings.set RPC path with only this field.
  assert.ok(settingsSource.includes("store.run('settings.set', () => api.setSettings({ llmReview: draft }))"));
  assert.ok(settingsSource.includes("t('settings.llmReview.saved')"));
});

test('client PluginSettings declares llmReview as an optional settings block', () => {
  assert.ok(
    /export type LlmReviewModel = 'moss' \| 'dsh-auxiliary';/.test(typesSource),
    'review model union type exists',
  );
  assert.ok(/export type LlmReviewMode = 'off' \| 'shadow' \| 'on';/.test(typesSource), 'mode union type exists');
  assert.ok(
    /export interface LlmReviewSettings \{\s*model: LlmReviewModel;\s*watchdog: LlmReviewMode;\s*prevoice: LlmReviewMode;\s*\}/.test(
      typesSource,
    ),
    'llmReview settings shape exists',
  );
  assert.ok(typesSource.includes('llmReview?: LlmReviewSettings;'), 'setting is optional for older Hosts');
});

test('LLM review copy exists in both dictionaries with matching placeholders', () => {
  const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/gu)].map((match) => match[1]).sort();
  for (const key of KEYS) {
    assert.equal(typeof zh[key], 'string', `zh dictionary has ${key}`);
    assert.equal(typeof en[key], 'string', `en dictionary has ${key}`);
    assert.ok(zh[key].length > 0 && en[key].length > 0, key);
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), key);
  }
  assert.equal(zh['settings.llmReview.title'], 'LLM 审核');
  assert.equal(en['settings.llmReview.title'], 'LLM review');
  assert.equal(zh['settings.llmReview.watchdog'], '看门狗复核');
  assert.equal(zh['settings.llmReview.prevoice'], '播报前过滤');
  assert.equal(zh['settings.llmReview.shadowHint'], '试运行：模型照常判断，但只把判断记进日志，实际行为不变。');
  assert.ok(en['settings.llmReview.shadowHint'].includes('Dry run'));
  assert.ok(!zh['settings.llmReview.desc'].includes('武装'), 'desc avoids the armed jargon');
  assert.ok(!zh['settings.llmReview.mode.shadow'].includes('影子'), 'shadow label avoids the shadow jargon');
  assert.ok(zh['settings.llmReview.option.moss'].includes('MOSS'));
  assert.ok(en['settings.llmReview.option.dshAuxiliary'].includes('DSH'));
});
