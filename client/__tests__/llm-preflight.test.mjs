/**
 * Unit tests for the text-model preflight client surface:
 * `createApi(...).mossLlmPreflight` / `mossLlmStatus` envelope handling and
 * the bilingual locale keys used by the settings-page result line.
 *
 * Run with: node --test client/__tests__/
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createApi, RPC_CHANNEL } from '../api.ts';

const here = dirname(fileURLToPath(import.meta.url));
const localeDir = join(here, '..', '..', 'locale');

test('mossLlmPreflight / mossLlmStatus call the owner-only endpoints and normalize envelopes', async () => {
  const calls = [];
  const preflightValue = {
    ok: true,
    baseUrl: 'https://api.moss.cn/v1',
    model: 'nex-n2.6',
    modelVisible: true,
    chatOk: true,
    latencyMs: { models: 12, chat: 820 },
    usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
    finishReason: 'stop',
    errorCode: null,
  };
  const api = createApi({
    async call(channel, endpoint, payload, signal) {
      calls.push({ channel, endpoint, payload, signal });
      if (endpoint === 'mossLlm.preflight') return { ok: true, value: preflightValue };
      if (endpoint === 'mossLlm.status') return { ok: true, value: { ok: false, errorCode: 'not-run' } };
      throw new Error(`unexpected endpoint ${endpoint}`);
    },
  });

  const controller = new AbortController();
  const preflight = await api.mossLlmPreflight(controller.signal);
  assert.deepEqual(preflight, { ok: true, value: preflightValue });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].channel, RPC_CHANNEL);
  assert.equal(calls[0].endpoint, 'mossLlm.preflight');
  assert.deepEqual(calls[0].payload, {});
  assert.equal(calls[0].signal, controller.signal);

  const status = await api.mossLlmStatus();
  assert.deepEqual(status, { ok: true, value: { ok: false, errorCode: 'not-run' } });
  assert.equal(calls[1].endpoint, 'mossLlm.status');
  assert.deepEqual(calls[1].payload, {});
  assert.equal(calls[1].signal, undefined);
});

test('mossLlmPreflight maps failure envelopes and transport errors to ApiResult failures', async () => {
  const api = createApi({
    async call(_channel, endpoint) {
      if (endpoint === 'mossLlm.preflight') {
        return { ok: false, error: { code: 'moss-concertante/forbidden', message: 'owner only', details: {} } };
      }
      throw new Error('transport down');
    },
  });
  const denied = await api.mossLlmPreflight();
  assert.deepEqual(denied, { ok: false, code: 'moss-concertante/forbidden', message: 'owner only' });
  const transport = await api.mossLlmStatus();
  assert.equal(transport.ok, false);
  assert.equal(transport.code, 'transport');
});

test('settings text-model test keys exist in both locales with matching placeholders', () => {
  const zh = JSON.parse(readFileSync(join(localeDir, 'zh.json'), 'utf8'));
  const en = JSON.parse(readFileSync(join(localeDir, 'en.json'), 'utf8'));
  const keys = ['settings.moss.testLlm', 'settings.moss.testOk', 'settings.moss.testFailed'];
  for (const key of keys) {
    assert.equal(typeof zh[key], 'string', `zh has ${key}`);
    assert.equal(typeof en[key], 'string', `en has ${key}`);
    assert.ok(zh[key].length > 0 && en[key].length > 0, `${key} is non-empty`);
  }
  assert.match(zh['settings.moss.testOk'], /\{model\}/u);
  assert.match(zh['settings.moss.testOk'], /\{latency\}/u);
  assert.match(en['settings.moss.testOk'], /\{model\}/u);
  assert.match(en['settings.moss.testOk'], /\{latency\}/u);
  assert.match(zh['settings.moss.testFailed'], /\{code\}/u);
  assert.match(en['settings.moss.testFailed'], /\{code\}/u);
  // Every UI key in zh must exist in en (the i18n.ts compile-time balance).
  const zhKeys = Object.keys(zh).filter((key) => key !== 'meta').sort();
  const enKeys = Object.keys(en).filter((key) => key !== 'meta').sort();
  assert.deepEqual(zhKeys, enKeys);
});

test('settings page test-Llm button runs mossLlm.preflight through store.run with an AbortSignal ~45s client timeout', () => {
  const source = readFileSync(join(here, '..', 'settings.ts'), 'utf8');
  assert.match(source, /const LLM_PREFLIGHT_CLIENT_TIMEOUT_MS = 45_000;/u);
  assert.match(source, /new AbortController\(\)/u);
  assert.match(
    source,
    /setTimeout\(\(\) => \{[\s\S]*?controller\.abort\(\);[\s\S]*?\}, LLM_PREFLIGHT_CLIENT_TIMEOUT_MS\);/u,
  );
  assert.match(source, /store\.run\('mossLlm\.preflight', \(\) => api\.mossLlmPreflight\(controller\?\.signal\)\)/u);
  assert.match(source, /clearTimeout\(timer\)/u);
});
