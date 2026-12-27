// MOSS text-model preflight: tiny OpenAI-compatible client + owner-only RPC
// (`mossLlm.preflight` / `mossLlm.status`) + on-demand preflight glue (no
// automatic startup request).
//
// Everything here is mock-fetch only: NO real MOSS request is made and no
// billing account is touched. No real key appears in this file.
//
// Run with: node --test test/moss-chat.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerTsSourceImports } from './helpers/mock-dsh.mjs';

registerTsSourceImports();

const {
  MOSS_LLM_BASE_URL,
  MOSS_LLM_MODEL,
  MOSS_LLM_MAX_RESPONSE_BYTES,
  MOSS_LLM_DEFAULT_MAX_TOKENS,
  listModels,
  complete,
} = await import('../src/moss/chat.ts');
const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');

const API_KEY = 'sk-test-llm-preflight-secret-0123456789';
const BASE_URL = 'https://llm.invalid/v1';
const OWNER = { principal: { kind: 'owner' } };
const PHONE_PEER = { principal: { kind: 'phone' } };
const PROMPT_SECRET = 'PROMPT-BODY-MUST-NOT-LEAK';
const RESPONSE_SECRET = 'RESPONSE-BODY-MUST-NOT-LEAK';
const MODEL_OUTPUT_MARKER = 'MODEL-OUTPUT-MUST-NOT-LEAK';

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function chatOkResponse(content = '{"ok":true}', usage = { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) {
  return jsonResponse(200, {
    model: 'nex-n2.6',
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage,
  });
}

/**
 * Recording fetch mock. `handler(entry, index)` returns a Response or a
 * promise of one (or throws / never resolves, for the failure tests).
 */
function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const entry = {
      url: String(url),
      method: init?.method,
      headers: init?.headers ?? {},
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      rawBody: typeof init?.body === 'string' ? init.body : undefined,
      signal: init?.signal,
    };
    calls.push(entry);
    return handler(entry, calls.length - 1);
  };
  return { fetchImpl, calls };
}

/** Minimal structural fake Host ctx for a real GlobalVoiceManager. */
function createFakeHost(options = {}) {
  const credentials = new Map(Object.entries(options.credentials ?? { MOSS_LIVE_API_KEY: API_KEY }));
  const logs = [];
  const makeLogger = (level) => (...args) => logs.push({ level, args });
  const ctx = {
    credentials: {
      async resolve(ref) {
        const value = credentials.get(String(ref));
        return value === undefined ? undefined : { value, source: 'file' };
      },
      async set(ref, value) {
        credentials.set(String(ref), value);
      },
      async unset(ref) {
        credentials.delete(String(ref));
      },
      async describe(ref) {
        return credentials.has(String(ref))
          ? { configured: true, source: 'file', writable: true, masked: '****' }
          : { configured: false, writable: true };
      },
    },
    logger: {
      debug: makeLogger('debug'),
      info: makeLogger('info'),
      warn: makeLogger('warn'),
      error: makeLogger('error'),
    },
    on() {
      return () => {};
    },
    get() {
      return undefined;
    },
    effect(fn) {
      return fn();
    },
  };
  return { ctx, credentials, logs };
}

async function setup(options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-llm-'));
  const fake = createFakeHost({ credentials: options.credentials });
  const store = new JsonStore({ dataDir: dir });
  const manager = new GlobalVoiceManager({
    ctx: fake.ctx,
    logger: fake.ctx.logger,
    store,
    ...(typeof options.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {}),
    mossLlm: options.mossLlm ?? { baseUrl: BASE_URL },
    createToolRegistry: () => null,
  });
  await manager.ensureReady();
  const call = (endpoint, payload, signal, peer = OWNER) =>
    manager.handleRpc(endpoint, payload, signal ?? new AbortController().signal, peer);
  return {
    dir,
    fake,
    manager,
    call,
    async cleanup() {
      await manager.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await tick(5);
  }
}

const leakFree = (value, ...secrets) => {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(serialized.includes(secret), false, `result must not include ${secret}`);
  }
};

/* -------------------------------------------------------------------------- */
/* listModels (GET /models)                                                    */
/* -------------------------------------------------------------------------- */

test('listModels: GET /models with bearer key only in the Authorization header; returns model ids + latency', async () => {
  assert.equal(MOSS_LLM_BASE_URL, 'https://api.moss.cn/v1');
  assert.equal(MOSS_LLM_MODEL, 'nex-n2.6');
  const { fetchImpl, calls } = makeFetch(() =>
    jsonResponse(200, {
      object: 'list',
      data: [{ id: 'nex-n2.6' }, { id: 'moss-other' }, 'plain-id', { id: '' }, { nope: true }],
    }));
  const result = await listModels({ apiKey: API_KEY, baseUrl: BASE_URL, fetchImpl });
  assert.equal(result.ok, true);
  assert.deepEqual(result.modelIds, ['nex-n2.6', 'moss-other', 'plain-id']);
  assert.equal(result.errorCode, undefined);
  assert.equal(typeof result.latencyMs, 'number');
  assert.ok(result.latencyMs >= 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE_URL}/models`);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].headers.Authorization, `Bearer ${API_KEY}`);
  assert.equal(calls[0].headers.Accept, 'application/json');
  assert.equal(calls[0].body, undefined);
  assert.equal(calls[0].url.includes(API_KEY), false);
  leakFree(result, API_KEY);
});

test('listModels: defaults to https://api.moss.cn/v1 and accepts models/items/array shapes', async () => {
  const urls = [];
  const shapes = [
    [{ models: [{ id: 'a-model' }] }, ['a-model']],
    [{ items: [{ model: 'b-model' }] }, ['b-model']],
    [[{ id: 'c-model' }, { name: 'd-model' }], ['c-model', 'd-model']],
  ];
  for (const [shape, expectedIds] of shapes) {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, shape));
    const result = await listModels({ apiKey: API_KEY, fetchImpl });
    urls.push(calls[0].url);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.modelIds, expectedIds);
  }
  assert.deepEqual(urls, Array(3).fill('https://api.moss.cn/v1/models'));
});

test('listModels: HTTP 4xx/5xx map to http-<status> and never leak the error body or key', async () => {
  for (const status of [400, 401, 403, 429, 500, 503]) {
    const { fetchImpl } = makeFetch(() =>
      new Response(JSON.stringify({ error: { message: `${RESPONSE_SECRET} ${API_KEY}` } }), {
        status,
        headers: { 'content-type': 'application/json' },
      }));
    const result = await listModels({ apiKey: API_KEY, baseUrl: BASE_URL, fetchImpl });
    assert.equal(result.ok, false);
    assert.deepEqual(result.modelIds, []);
    assert.equal(result.errorCode, `http-${status}`);
    assert.ok(result.latencyMs >= 0);
    leakFree(result, API_KEY, RESPONSE_SECRET);
  }
});

test('listModels: timeout wins even when fetch ignores the abort signal', async () => {
  const { fetchImpl } = makeFetch(() => new Promise(() => {}));
  const started = Date.now();
  const result = await listModels({ apiKey: API_KEY, baseUrl: BASE_URL, fetchImpl, timeoutMs: 25 });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'timeout');
  assert.ok(Date.now() - started < 1500, 'timeout resolves promptly');
});

test('listModels: network failure and synchronous fetch throw become network without leaking details', async () => {
  const throwing = async () => {
    throw new Error(`socket failed for ${API_KEY} ${RESPONSE_SECRET}`);
  };
  const result = await listModels({ apiKey: API_KEY, baseUrl: BASE_URL, fetchImpl: throwing });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'network');
  leakFree(result, API_KEY, RESPONSE_SECRET);

  const syncThrow = () => {
    throw new Error(`sync ${API_KEY}`);
  };
  const syncResult = await listModels({ apiKey: API_KEY, baseUrl: BASE_URL, fetchImpl: syncThrow });
  assert.equal(syncResult.ok, false);
  assert.equal(syncResult.errorCode, 'network');
  leakFree(syncResult, API_KEY);
});

test('listModels: malformed JSON and unexpected shapes become bad-json', async () => {
  for (const response of [
    new Response('not-json {', { status: 200, headers: { 'content-type': 'application/json' } }),
    new Response('', { status: 200, headers: { 'content-type': 'application/json' } }),
    jsonResponse(200, { data: 'nope' }),
    jsonResponse(200, { unexpected: [] }),
    jsonResponse(200, 42),
  ]) {
    const { fetchImpl } = makeFetch(() => response);
    const result = await listModels({ apiKey: API_KEY, baseUrl: BASE_URL, fetchImpl });
    assert.equal(result.ok, false);
    assert.deepEqual(result.modelIds, []);
    assert.equal(result.errorCode, 'bad-json');
  }
});

test('listModels: responses over the 1 MiB cap become bad-json (stream and text fallback)', async () => {
  assert.equal(MOSS_LLM_MAX_RESPONSE_BYTES, 1024 * 1024);
  const huge = 'x'.repeat(MOSS_LLM_MAX_RESPONSE_BYTES + 64);
  const streamed = makeFetch(() => new Response(JSON.stringify({ data: [{ id: huge }] }), { status: 200 }));
  const streamedResult = await listModels({ apiKey: API_KEY, baseUrl: BASE_URL, fetchImpl: streamed.fetchImpl });
  assert.equal(streamedResult.ok, false);
  assert.equal(streamedResult.errorCode, 'bad-json');
  // Text-only response fake (no stream reader): the cap is still enforced.
  const textOnly = makeFetch(() => ({ ok: true, status: 200, text: async () => huge }));
  const textResult = await listModels({ apiKey: API_KEY, baseUrl: BASE_URL, fetchImpl: textOnly.fetchImpl });
  assert.equal(textResult.ok, false);
  assert.equal(textResult.errorCode, 'bad-json');
});

test('listModels/complete: missing key returns missing-key without calling fetch', async () => {
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return jsonResponse(200, {});
  };
  const listed = await listModels({ apiKey: '   ', baseUrl: BASE_URL, fetchImpl });
  assert.deepEqual(listed.errorCode, 'missing-key');
  assert.equal(listed.ok, false);
  assert.deepEqual(listed.modelIds, []);
  const completed = await complete({ apiKey: '', baseUrl: BASE_URL, messages: [], fetchImpl });
  assert.equal(completed.ok, false);
  assert.equal(completed.errorCode, 'missing-key');
  assert.equal(completed.content, '');
  assert.equal(completed.usage, null);
  assert.equal(completed.finishReason, null);
  assert.equal(called, 0);
});

/* -------------------------------------------------------------------------- */
/* complete (POST /chat/completions)                                           */
/* -------------------------------------------------------------------------- */

test('complete: request body carries fixed thinking/stream and default model, effort, temperature, max_tokens', async () => {
  const { fetchImpl, calls } = makeFetch(() => chatOkResponse('{"ok":true}'));
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: PROMPT_SECRET },
  ];
  const result = await complete({ apiKey: API_KEY, baseUrl: BASE_URL, messages, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.content, '{"ok":true}');
  assert.equal(result.finishReason, 'stop');
  assert.deepEqual(result.usage, { promptTokens: 12, completionTokens: 4, totalTokens: 16 });
  assert.equal(result.model, 'nex-n2.6');
  assert.equal(result.errorCode, undefined);
  assert.ok(result.latencyMs >= 0);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE_URL}/chat/completions`);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.Authorization, `Bearer ${API_KEY}`);
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  const body = calls[0].body;
  assert.equal(MOSS_LLM_DEFAULT_MAX_TOKENS, 1024);
  assert.equal(body.model, 'nex-n2.6');
  assert.deepEqual(body.messages, messages);
  assert.equal(body.stream, false);
  assert.deepEqual(body.thinking, { type: 'enabled' });
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.temperature, 0);
  assert.equal(body.max_tokens, 1024);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'response_format'), false);
  assert.equal(calls[0].rawBody.includes(API_KEY), false);
  leakFree(result, API_KEY);
});

test('complete: json:true adds response_format json_object; overrides for model/effort/budget/temperature', async () => {
  const { fetchImpl, calls } = makeFetch(() => chatOkResponse('{"ok":true}'));
  const result = await complete({
    apiKey: API_KEY,
    baseUrl: BASE_URL,
    model: 'custom-model',
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 512,
    reasoningEffort: 'high',
    temperature: 0.7,
    json: true,
    fetchImpl,
  });
  assert.equal(result.ok, true);
  const body = calls[0].body;
  assert.equal(body.model, 'custom-model');
  assert.equal(body.max_tokens, 512);
  assert.equal(body.reasoning_effort, 'high');
  assert.equal(body.temperature, 0.7);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.deepEqual(body.thinking, { type: 'enabled' });
  assert.equal(body.stream, false);
  // The response model wins when present; otherwise the requested model is echoed.
  assert.equal(result.model, 'nex-n2.6');
  const noModel = makeFetch(() => jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }));
  const echoed = await complete({ apiKey: API_KEY, baseUrl: BASE_URL, model: 'custom-model', messages: [], fetchImpl: noModel.fetchImpl });
  assert.equal(echoed.ok, true);
  assert.equal(echoed.model, 'custom-model');
  assert.equal(echoed.finishReason, null);
  assert.equal(echoed.usage, null);
});

test('complete: empty or non-string content becomes empty-content (metadata preserved, content empty)', async () => {
  const variants = ['', '   ', null, undefined, 7, ['x'], { type: 'text', text: 'x' }];
  for (const content of variants) {
    const { fetchImpl } = makeFetch(() =>
      jsonResponse(200, {
        model: 'nex-n2.6',
        choices: [{ message: content === undefined ? {} : { role: 'assistant', content }, finish_reason: 'length' }],
        usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
      }));
    const result = await complete({ apiKey: API_KEY, baseUrl: BASE_URL, messages: [], fetchImpl });
    assert.equal(result.ok, false, `content variant ${JSON.stringify(content)}`);
    assert.equal(result.errorCode, 'empty-content');
    assert.equal(result.content, '');
    assert.equal(result.finishReason, 'length');
    assert.deepEqual(result.usage, { promptTokens: 1, completionTokens: 0, totalTokens: 1 });
    assert.equal(result.model, 'nex-n2.6');
  }
});

test('complete: missing/non-object choices and malformed JSON become bad-json', async () => {
  for (const response of [
    new Response('not-json', { status: 200 }),
    jsonResponse(200, {}),
    jsonResponse(200, { choices: [] }),
    jsonResponse(200, { choices: 'nope' }),
    jsonResponse(200, { choices: [null] }),
    jsonResponse(200, 'text'),
  ]) {
    const { fetchImpl } = makeFetch(() => response);
    const result = await complete({ apiKey: API_KEY, baseUrl: BASE_URL, messages: [], fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.content, '');
    assert.equal(result.errorCode, 'bad-json');
  }
});

test('complete: HTTP 4xx/5xx, timeout, network, and oversize map to machine codes without leaking key/body', async () => {
  for (const status of [400, 401, 429, 500]) {
    const { fetchImpl } = makeFetch(() =>
      new Response(JSON.stringify({ error: { message: `${RESPONSE_SECRET} ${API_KEY}` } }), {
        status,
        headers: { 'content-type': 'application/json' },
      }));
    const result = await complete({ apiKey: API_KEY, baseUrl: BASE_URL, messages: [{ role: 'user', content: PROMPT_SECRET }], fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.content, '');
    assert.equal(result.errorCode, `http-${status}`);
    leakFree(result, API_KEY, RESPONSE_SECRET, PROMPT_SECRET);
  }

  const hanging = makeFetch(() => new Promise(() => {}));
  const timedOut = await complete({ apiKey: API_KEY, baseUrl: BASE_URL, messages: [], fetchImpl: hanging.fetchImpl, timeoutMs: 25 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.errorCode, 'timeout');

  const throwing = async () => {
    throw new Error(`network ${API_KEY} ${RESPONSE_SECRET} ${PROMPT_SECRET}`);
  };
  const network = await complete({ apiKey: API_KEY, baseUrl: BASE_URL, messages: [], fetchImpl: throwing });
  assert.equal(network.ok, false);
  assert.equal(network.errorCode, 'network');
  leakFree(network, API_KEY, RESPONSE_SECRET, PROMPT_SECRET);

  const huge = 'y'.repeat(MOSS_LLM_MAX_RESPONSE_BYTES + 64);
  const oversized = makeFetch(() => new Response(JSON.stringify({ choices: [{ message: { content: huge } }] }), { status: 200 }));
  const tooBig = await complete({ apiKey: API_KEY, baseUrl: BASE_URL, messages: [], fetchImpl: oversized.fetchImpl });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.errorCode, 'bad-json');
  assert.equal(tooBig.content, '');
});

test('listModels/complete: base URL policy rejects non-URL, non-https (except loopback http) and userinfo as bad-config without calling fetch', async () => {
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return chatOkResponse();
  };
  const rejected = [
    'not a url',
    'ftp://example.invalid/v1',
    'http://example.invalid/v1', // plain http on a non-loopback host
    'https://user:pass@llm.invalid/v1', // userinfo is always rejected
    'https://user@llm.invalid/v1',
    'https://:pass@llm.invalid/v1',
    'http://user:pass@127.0.0.1:4321/v1',
  ];
  for (const baseUrl of rejected) {
    const completed = await complete({ apiKey: API_KEY, baseUrl, messages: [], fetchImpl });
    assert.equal(completed.ok, false, baseUrl);
    assert.equal(completed.errorCode, 'bad-config', `complete ${baseUrl}`);
    assert.equal(completed.content, '');
    const listed = await listModels({ apiKey: API_KEY, baseUrl, fetchImpl });
    assert.equal(listed.ok, false, baseUrl);
    assert.equal(listed.errorCode, 'bad-config', `listModels ${baseUrl}`);
    assert.deepEqual(listed.modelIds, []);
  }
  assert.equal(called, 0, 'a bad base URL never reaches the network');
});

test('listModels/complete: https anywhere and plain http on loopback test hosts (127.0.0.1 / localhost / ::1) are accepted', async () => {
  const accepted = [
    'https://llm.invalid/v1',
    'http://127.0.0.1:4321/v1',
    'http://localhost:4321/v1',
    'http://[::1]:4321/v1',
  ];
  for (const baseUrl of accepted) {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, { data: [{ id: 'nex-n2.6' }] }));
    const listed = await listModels({ apiKey: API_KEY, baseUrl: `${baseUrl}/`, fetchImpl });
    assert.equal(listed.ok, true, `${baseUrl}: ${JSON.stringify(listed)}`);
    assert.equal(calls[0].url, `${baseUrl}/models`, 'trailing slash is normalized away');
    assert.equal(calls[0].headers.Authorization, `Bearer ${API_KEY}`);
    const completeFetch = makeFetch(() => chatOkResponse());
    const chat = await complete({
      apiKey: API_KEY,
      baseUrl,
      messages: [{ role: 'user', content: 'hi' }],
      fetchImpl: completeFetch.fetchImpl,
    });
    assert.equal(chat.ok, true, `${baseUrl}: ${JSON.stringify(chat)}`);
    assert.equal(completeFetch.calls[0].url, `${baseUrl}/chat/completions`);
  }
});

/* -------------------------------------------------------------------------- */
/* Owner-only RPC: mossLlm.preflight / mossLlm.status                          */
/* -------------------------------------------------------------------------- */

test('RPC mossLlm.status is { ok:false, errorCode:"not-run" } before any preflight and is owner-only', async () => {
  let called = 0;
  const { fetchImpl } = makeFetch(() => {
    called += 1;
    return jsonResponse(200, {});
  });
  const ctx = await setup({ fetchImpl });
  try {
    let res = await ctx.call('mossLlm.status', {});
    assert.equal(res.ok, true);
    assert.deepEqual(res.value, { ok: false, errorCode: 'not-run' });

    for (const peer of [PHONE_PEER, null, {}]) {
      res = await ctx.call('mossLlm.status', {}, undefined, peer);
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'moss-concertante/forbidden');
      res = await ctx.call('mossLlm.preflight', {}, undefined, peer);
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'moss-concertante/forbidden');
    }
    assert.equal(called, 0, 'non-owner calls never reach the text model');
  } finally {
    await ctx.cleanup();
  }
});

test('RPC mossLlm.preflight runs GET /models then one minimal JSON chat and returns metadata only', async () => {
  const { fetchImpl, calls } = makeFetch((entry) => {
    if (entry.url === `${BASE_URL}/models` && entry.method === 'GET') {
      return jsonResponse(200, { data: [{ id: 'nex-n2.6' }, { id: 'other' }] });
    }
    if (entry.url === `${BASE_URL}/chat/completions` && entry.method === 'POST') {
      return chatOkResponse(`{"ok":true,"marker":"${MODEL_OUTPUT_MARKER}"}`);
    }
    throw new Error(`unexpected request ${entry.method} ${entry.url}`);
  });
  const ctx = await setup({ fetchImpl });
  try {
    const res = await ctx.call('mossLlm.preflight', {});
    assert.equal(res.ok, true);
    const value = res.value;
    assert.equal(value.ok, true);
    assert.equal(value.baseUrl, BASE_URL);
    assert.equal(value.model, 'nex-n2.6');
    assert.equal(value.modelVisible, true);
    assert.equal(value.chatOk, true);
    assert.equal(value.finishReason, 'stop');
    assert.deepEqual(value.usage, { promptTokens: 12, completionTokens: 4, totalTokens: 16 });
    assert.equal(value.errorCode, null);
    assert.equal(typeof value.latencyMs.models, 'number');
    assert.equal(typeof value.latencyMs.chat, 'number');
    assert.ok(value.latencyMs.models >= 0 && value.latencyMs.chat >= 0);

    // Pure metadata: no key, no probe prompts, no model output.
    leakFree(value, API_KEY, MODEL_OUTPUT_MARKER, PROMPT_SECRET);
    assert.equal(JSON.stringify(value).includes('只输出 JSON'), false);
    assert.equal(JSON.stringify(value).includes('返回'), false);
    assert.equal('content' in value, false);

    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, `${BASE_URL}/models`);
    assert.equal(calls[0].headers.Authorization, `Bearer ${API_KEY}`);
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[1].url, `${BASE_URL}/chat/completions`);
    assert.equal(calls[1].headers.Authorization, `Bearer ${API_KEY}`);
    const chatBody = calls[1].body;
    assert.deepEqual(chatBody.messages, [
      { role: 'system', content: '只输出 JSON。' },
      { role: 'user', content: '返回 {"ok":true}' },
    ]);
    assert.equal(chatBody.model, 'nex-n2.6');
    assert.equal('json' in chatBody, false);
    assert.deepEqual(chatBody.response_format, { type: 'json_object' });
    assert.equal(chatBody.max_tokens, 512);
    assert.deepEqual(chatBody.thinking, { type: 'enabled' });
    assert.equal(chatBody.stream, false);
    assert.equal(calls[1].rawBody.includes(API_KEY), false);

    // status mirrors the last completed preflight.
    const status = await ctx.call('mossLlm.status', {});
    assert.equal(status.ok, true);
    assert.deepEqual(status.value, value);
  } finally {
    await ctx.cleanup();
  }
});

test('RPC mossLlm.preflight: missing key records missing-key with no network request', async () => {
  const { fetchImpl, calls } = makeFetch(() => {
    throw new Error('fetch must not be called');
  });
  const ctx = await setup({ credentials: {}, fetchImpl });
  try {
    const res = await ctx.call('mossLlm.preflight', {});
    assert.equal(res.ok, true);
    const value = res.value;
    assert.equal(value.ok, false);
    assert.equal(value.errorCode, 'missing-key');
    assert.equal(value.modelVisible, false);
    assert.equal(value.chatOk, false);
    assert.deepEqual(value.latencyMs, { models: 0, chat: 0 });
    assert.equal(value.usage, null);
    assert.equal(value.finishReason, null);
    assert.equal(calls.length, 0);
    const status = await ctx.call('mossLlm.status', {});
    assert.deepEqual(status.value, value);
  } finally {
    await ctx.cleanup();
  }
});

test('RPC mossLlm.preflight: model not visible stops before chat; HTTP and empty-content failures map to codes', async () => {
  // Model not listed -> no chat request.
  {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, { data: [{ id: 'other-model' }] }));
    const ctx = await setup({ fetchImpl });
    try {
      const res = await ctx.call('mossLlm.preflight', {});
      assert.equal(res.ok, true);
      assert.equal(res.value.ok, false);
      assert.equal(res.value.modelVisible, false);
      assert.equal(res.value.chatOk, false);
      assert.equal(res.value.errorCode, 'model-not-visible');
      assert.equal(calls.length, 1);
    } finally {
      await ctx.cleanup();
    }
  }
  // GET /models 401 -> http-401, chat never runs, upstream body absent.
  {
    const { fetchImpl, calls } = makeFetch(() =>
      new Response(JSON.stringify({ error: { message: `${RESPONSE_SECRET} ${API_KEY}` } }), { status: 401 }));
    const ctx = await setup({ fetchImpl });
    try {
      const res = await ctx.call('mossLlm.preflight', {});
      assert.equal(res.value.ok, false);
      assert.equal(res.value.modelVisible, false);
      assert.equal(res.value.chatOk, false);
      assert.equal(res.value.errorCode, 'http-401');
      assert.equal(calls.length, 1);
      leakFree(res.value, API_KEY, RESPONSE_SECRET);
    } finally {
      await ctx.cleanup();
    }
  }
  // Chat 500 -> model visible, chatOk false, http-500.
  {
    const { fetchImpl } = makeFetch((entry) => {
      if (entry.url.endsWith('/models')) return jsonResponse(200, { data: [{ id: 'nex-n2.6' }] });
      return new Response(JSON.stringify({ error: { message: RESPONSE_SECRET } }), { status: 500 });
    });
    const ctx = await setup({ fetchImpl });
    try {
      const res = await ctx.call('mossLlm.preflight', {});
      assert.equal(res.value.ok, false);
      assert.equal(res.value.modelVisible, true);
      assert.equal(res.value.chatOk, false);
      assert.equal(res.value.errorCode, 'http-500');
      assert.equal(res.value.usage, null);
      leakFree(res.value, API_KEY, RESPONSE_SECRET);
    } finally {
      await ctx.cleanup();
    }
  }
  // Empty chat content -> empty-content with usage/finishReason preserved.
  {
    const { fetchImpl } = makeFetch((entry) => {
      if (entry.url.endsWith('/models')) return jsonResponse(200, { data: [{ id: 'nex-n2.6' }] });
      return jsonResponse(200, {
        choices: [{ message: { content: '  ' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 8, completion_tokens: 0, total_tokens: 8 },
      });
    });
    const ctx = await setup({ fetchImpl });
    try {
      const res = await ctx.call('mossLlm.preflight', {});
      assert.equal(res.value.ok, false);
      assert.equal(res.value.modelVisible, true);
      assert.equal(res.value.chatOk, false);
      assert.equal(res.value.errorCode, 'empty-content');
      assert.equal(res.value.finishReason, 'length');
      assert.deepEqual(res.value.usage, { promptTokens: 8, completionTokens: 0, totalTokens: 8 });
    } finally {
      await ctx.cleanup();
    }
  }
});

test('RPC mossLlm.preflight: concurrent calls share one in-flight check', async () => {
  const { fetchImpl, calls } = makeFetch((entry) => {
    if (entry.url.endsWith('/models')) return jsonResponse(200, { data: [{ id: 'nex-n2.6' }] });
    return chatOkResponse();
  });
  const ctx = await setup({ fetchImpl });
  try {
    const [a, b] = await Promise.all([
      ctx.call('mossLlm.preflight', {}),
      ctx.call('mossLlm.preflight', {}),
    ]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(a.value.ok, true);
    assert.equal(b.value.ok, true);
    assert.equal(calls.length, 2, 'one models + one chat for both concurrent calls');
  } finally {
    await ctx.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* On-demand preflight glue in the manager (no automatic startup request)      */
/* -------------------------------------------------------------------------- */

test('manual preflight rejects userinfo / plain-http base URLs as bad-config without any request; result, status and logs never echo userinfo', async () => {
  const SECRET_USER = 'alice-userinfo-marker';
  const SECRET_PASS = 'super-secret-password-marker';
  {
    let called = 0;
    const fetchImpl = async () => {
      called += 1;
      return jsonResponse(200, {});
    };
    const ctx = await setup({
      fetchImpl,
      mossLlm: { baseUrl: `https://${SECRET_USER}:${SECRET_PASS}@llm.invalid/v1` },
    });
    try {
      const res = await ctx.call('mossLlm.preflight', {});
      assert.equal(res.ok, true);
      assert.equal(res.value.ok, false);
      assert.equal(res.value.errorCode, 'bad-config');
      assert.equal(res.value.modelVisible, false);
      assert.equal(res.value.chatOk, false);
      assert.equal(res.value.baseUrl, 'https://llm.invalid/v1');
      assert.equal(called, 0, 'bad-config never reaches the network');
      leakFree(res.value, SECRET_USER, SECRET_PASS, API_KEY);
      const status = await ctx.call('mossLlm.status', {});
      assert.equal(status.value.errorCode, 'bad-config');
      assert.equal(status.value.baseUrl, 'https://llm.invalid/v1');
      leakFree(status.value, SECRET_USER, SECRET_PASS, API_KEY);
      leakFree(ctx.fake.logs, SECRET_USER, SECRET_PASS, API_KEY);
      const debugLogs = ctx.fake.logs
        .filter((entry) => entry.level === 'debug')
        .map((entry) => JSON.stringify(entry.args));
      assert.equal(debugLogs.some((line) => line.includes('text-model preflight failed')), true);
    } finally {
      await ctx.cleanup();
    }
  }
  {
    let called = 0;
    const fetchImpl = async () => {
      called += 1;
      return jsonResponse(200, {});
    };
    const ctx = await setup({ fetchImpl, mossLlm: { baseUrl: 'http://llm.invalid/v1' } });
    try {
      const res = await ctx.call('mossLlm.preflight', {});
      assert.equal(res.value.ok, false);
      assert.equal(res.value.errorCode, 'bad-config');
      assert.equal(res.value.baseUrl, 'http://llm.invalid/v1');
      assert.equal(called, 0);
    } finally {
      await ctx.cleanup();
    }
  }
});

test('manual preflight accepts injected mossLlm.fetch / timeoutMs (no automatic startup run)', async () => {
  const { fetchImpl, calls } = makeFetch((entry) => {
    if (entry.url.endsWith('/models')) return jsonResponse(200, { data: [{ id: 'nex-n2.6' }] });
    return chatOkResponse();
  });
  const ctx = await setup({ mossLlm: { baseUrl: BASE_URL, timeoutMs: 5000, fetch: fetchImpl } });
  try {
    await tick(60);
    assert.equal(calls.length, 0, 'constructing the manager never sends a text-model request');
    assert.deepEqual(ctx.manager.getMossLlmStatus(), { ok: false, errorCode: 'not-run' });
    const res = await ctx.call('mossLlm.preflight', {});
    assert.equal(res.ok, true);
    assert.equal(res.value.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(res.value.baseUrl, BASE_URL);
  } finally {
    await ctx.cleanup();
  }
});

test('manual preflight without a key records missing-key with no network; failures only debug-log metadata', async () => {
  {
    let called = 0;
    const fetchImpl = async () => {
      called += 1;
      return jsonResponse(200, {});
    };
    const ctx = await setup({ credentials: {}, fetchImpl });
    try {
      const res = await ctx.call('mossLlm.preflight', {});
      assert.equal(res.ok, true);
      const value = res.value;
      assert.equal(value.ok, false);
      assert.equal(value.errorCode, 'missing-key');
      assert.equal(value.modelVisible, false);
      assert.equal(value.chatOk, false);
      assert.deepEqual(value.latencyMs, { models: 0, chat: 0 });
      assert.equal(value.usage, null);
      assert.equal(value.finishReason, null);
      assert.equal(called, 0);
      const debugLogs = ctx.fake.logs
        .filter((entry) => entry.level === 'debug')
        .map((entry) => JSON.stringify(entry.args));
      assert.equal(debugLogs.some((line) => line.includes('text-model preflight failed')), true);
      const preflightWarnOrError = ctx.fake.logs
        .filter((entry) => entry.level === 'warn' || entry.level === 'error')
        .filter((entry) => JSON.stringify(entry.args).includes('preflight'));
      assert.equal(preflightWarnOrError.length, 0, 'a preflight failure must not warn/error about the preflight');
      const status = await ctx.call('mossLlm.status', {});
      assert.deepEqual(status.value, value);
    } finally {
      await ctx.cleanup();
    }
  }
  {
    const fetchImpl = async () => {
      throw new Error(`network ${API_KEY} ${RESPONSE_SECRET}`);
    };
    const ctx = await setup({ fetchImpl });
    try {
      const res = await ctx.call('mossLlm.preflight', {});
      assert.equal(res.value.ok, false);
      assert.equal(res.value.errorCode, 'network');
      assert.equal(res.value.modelVisible, false);
      assert.equal(res.value.chatOk, false);
      leakFree(res.value, API_KEY, RESPONSE_SECRET);
      leakFree(ctx.fake.logs, API_KEY, RESPONSE_SECRET);
      const preflightWarnOrError = ctx.fake.logs
        .filter((entry) => entry.level === 'warn' || entry.level === 'error')
        .filter((entry) => JSON.stringify(entry.args).includes('preflight'));
      assert.equal(preflightWarnOrError.length, 0);
    } finally {
      await ctx.cleanup();
    }
  }
});

test('startup never runs a text-model preflight: status stays not-run until a manual preflight (even with the old enabled:true config)', async () => {
  const { fetchImpl, calls } = makeFetch((entry) => {
    if (entry.url.endsWith('/models')) return jsonResponse(200, { data: [{ id: 'nex-n2.6' }] });
    return chatOkResponse(`{"ok":true,"marker":"${MODEL_OUTPUT_MARKER}"}`);
  });
  const ctx = await setup({ fetchImpl, mossLlm: { enabled: true, baseUrl: BASE_URL } });
  try {
    await tick(80);
    assert.equal(calls.length, 0, 'no automatic billed request at DSH startup');
    assert.deepEqual(ctx.manager.getMossLlmStatus(), { ok: false, errorCode: 'not-run' });
    const rpcStatus = await ctx.call('mossLlm.status', {});
    assert.equal(rpcStatus.ok, true);
    assert.deepEqual(rpcStatus.value, { ok: false, errorCode: 'not-run' });

    // Only an explicit manual preflight runs GET /models + one chat.
    const rpc = await ctx.call('mossLlm.preflight', {});
    assert.equal(rpc.ok, true);
    assert.equal(rpc.value.ok, true);
    assert.equal(rpc.value.baseUrl, BASE_URL);
    assert.equal(rpc.value.model, 'nex-n2.6');
    assert.equal(rpc.value.modelVisible, true);
    assert.equal(rpc.value.chatOk, true);
    assert.equal(rpc.value.finishReason, 'stop');
    assert.deepEqual(rpc.value.usage, { promptTokens: 12, completionTokens: 4, totalTokens: 16 });
    assert.equal(rpc.value.errorCode, null);
    assert.equal(calls.length, 2);
    leakFree(rpc.value, API_KEY, MODEL_OUTPUT_MARKER, PROMPT_SECRET);
    leakFree(ctx.fake.logs, API_KEY, MODEL_OUTPUT_MARKER, PROMPT_SECRET);
    const dump = JSON.stringify(ctx.fake.logs);
    assert.equal(dump.includes('只输出 JSON'), false);
    assert.equal(dump.includes('返回'), false);
    const mirrored = await ctx.call('mossLlm.status', {});
    assert.deepEqual(mirrored.value, rpc.value);
  } finally {
    await ctx.cleanup();
  }
});

test('no startup preflight with a hanging or throwing fetch: nothing is ever called until the RPC', async () => {
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return jsonResponse(200, {});
  };
  const ctx = await setup({ fetchImpl, mossLlm: { baseUrl: BASE_URL } });
  try {
    await tick(120);
    assert.equal(called, 0);
    assert.deepEqual(ctx.manager.getMossLlmStatus(), { ok: false, errorCode: 'not-run' });
  } finally {
    await ctx.cleanup();
  }
});
