// Shared review-model foundation: MOSS wrapper over src/moss/chat.ts +
// tolerant JSON parsing + model selection. Mock fetch only; no real request,
// no real key, no build/dist.
//
//   node --test --test-concurrency=4 test/moss-review-model.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTsSourceImports } from './helpers/mock-dsh.mjs';

registerTsSourceImports();

const { createMossReviewModel, createReviewModel, parseReviewJson } = await import('../src/moss/review-model.ts');

const API_KEY = 'sk-test-review-model-secret-0123456789';
const BASE_URL = 'https://llm.invalid/v1';
const SYSTEM_PROMPT = 'SYSTEM-PROMPT-BODY-MUST-NOT-LEAK';
const USER_PROMPT = 'USER-PROMPT-BODY-MUST-NOT-LEAK';
const UPSTREAM_BODY = 'UPSTREAM-ERROR-BODY-MUST-NOT-LEAK';

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function chatOkResponse(content = '{"decision":"pass"}') {
  return jsonResponse(200, {
    model: 'nex-n2.6',
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  });
}

function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const entry = {
      url: String(url),
      method: init?.method,
      headers: init?.headers ?? {},
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      rawBody: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(entry);
    return handler(entry, calls.length - 1);
  };
  return { fetchImpl, calls };
}

function assertNoLeak(result) {
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(API_KEY), 'result must never contain the API key');
  assert.ok(!serialized.includes(SYSTEM_PROMPT), 'result must never contain the system prompt');
  assert.ok(!serialized.includes(USER_PROMPT), 'result must never contain the user prompt');
  assert.ok(!serialized.includes(UPSTREAM_BODY), 'result must never contain an upstream error body');
}

test('moss review client: success sends json/low/0 JSON request and maps the result', async () => {
  const { fetchImpl, calls } = makeFetch(() => chatOkResponse('{"decision":"pass","reasonCode":"ok"}'));
  const client = createMossReviewModel({ getApiKey: () => API_KEY, baseUrl: BASE_URL, fetchImpl });
  assert.equal(client.kind, 'moss');
  assert.equal(typeof client.complete, 'function');

  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(result.ok, true);
  assert.equal(result.content, '{"decision":"pass","reasonCode":"ok"}');
  assert.equal(result.errorCode, null);
  assert.equal(result.model, 'nex-n2.6');
  assert.equal(typeof result.latencyMs, 'number');
  assert.ok(result.latencyMs >= 0);

  assert.equal(calls.length, 1);
  const request = calls[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.url, `${BASE_URL}/chat/completions`);
  assert.equal(request.headers.Authorization, `Bearer ${API_KEY}`);
  assert.ok(!request.url.includes(API_KEY), 'key must not be in the URL');
  assert.ok(!request.rawBody.includes(API_KEY), 'key must not be in the request body');
  assert.deepEqual(request.body.messages, [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: USER_PROMPT },
  ]);
  assert.deepEqual(request.body.response_format, { type: 'json_object' });
  assert.equal(request.body.reasoning_effort, 'low');
  assert.equal(request.body.temperature, 0);
  assert.equal(request.body.max_tokens, 1024);
  assert.equal(request.body.stream, false);
  assert.deepEqual(request.body.thinking, { type: 'enabled' });
  assertNoLeak(result);
  assert.ok(!JSON.stringify(result).includes('USER-PROMPT'));
});

test('moss review client: maxTokens override and custom model/baseUrl are forwarded', async () => {
  const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, {
    model: 'nex-n2.6',
    choices: [{ message: { role: 'assistant', content: '{"a":1}' }, finish_reason: 'stop' }],
  }));
  const client = createMossReviewModel({
    getApiKey: async () => API_KEY,
    baseUrl: 'https://llm.invalid/custom/v1',
    model: 'nex-custom',
    fetchImpl,
  });
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT, maxTokens: 321 });
  assert.equal(result.ok, true);
  assert.equal(result.model, 'nex-n2.6');
  assert.equal(calls[0].url, 'https://llm.invalid/custom/v1/chat/completions');
  assert.equal(calls[0].body.model, 'nex-custom');
  assert.equal(calls[0].body.max_tokens, 321);
});

test('moss review client: HTTP error becomes http-<status> and leaks nothing', async () => {
  const { fetchImpl } = makeFetch(() => jsonResponse(500, { error: UPSTREAM_BODY, message: UPSTREAM_BODY }));
  const client = createMossReviewModel({ getApiKey: () => API_KEY, baseUrl: BASE_URL, fetchImpl });
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(result.ok, false);
  assert.equal(result.content, '');
  assert.equal(result.errorCode, 'http-500');
  assert.equal(result.model, 'nex-n2.6');
  assertNoLeak(result);
});

test('moss review client: timeout becomes timeout (client-level timeoutMs)', async () => {
  const { fetchImpl } = makeFetch(() => new Promise(() => {}));
  const client = createMossReviewModel({ getApiKey: () => API_KEY, baseUrl: BASE_URL, fetchImpl, timeoutMs: 20 });
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(result.ok, false);
  assert.equal(result.content, '');
  assert.equal(result.errorCode, 'timeout');
  assertNoLeak(result);
});

test('moss review client: per-call timeoutMs wins over the client default', async () => {
  const { fetchImpl } = makeFetch(() => new Promise(() => {}));
  const client = createMossReviewModel({ getApiKey: () => API_KEY, baseUrl: BASE_URL, fetchImpl, timeoutMs: 60_000 });
  const started = Date.now();
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT, timeoutMs: 20 });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'timeout');
  assert.ok(Date.now() - started < 5_000, 'per-call timeout must be honored promptly');
});

test('moss review client: empty / blank content becomes empty-content', async () => {
  for (const content of ['', '   ', '\n\t']) {
    const { fetchImpl } = makeFetch(() => chatOkResponse(content));
    const client = createMossReviewModel({ getApiKey: () => API_KEY, baseUrl: BASE_URL, fetchImpl });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.ok, false, `content ${JSON.stringify(content)}`);
    assert.equal(result.content, '');
    assert.equal(result.errorCode, 'empty-content');
    assertNoLeak(result);
  }
});

test('moss review client: missing key (undefined / blank) becomes missing-key without any request', async () => {
  for (const value of [undefined, '', '   ']) {
    const { fetchImpl, calls } = makeFetch(() => chatOkResponse());
    const client = createMossReviewModel({ getApiKey: () => value, baseUrl: BASE_URL, fetchImpl });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.ok, false, `key ${JSON.stringify(value)}`);
    assert.equal(result.content, '');
    assert.equal(result.errorCode, 'missing-key');
    assert.equal(result.model, 'nex-n2.6');
    assert.equal(calls.length, 0, 'no network request without a key');
    assertNoLeak(result);
  }
});

test('moss review client: getApiKey throwing (sync or async) never throws out and becomes missing-key', async () => {
  const getters = [
    () => {
      throw new Error('SECRET-KEY-STORE-FAILURE');
    },
    async () => {
      throw new Error('SECRET-KEY-STORE-FAILURE');
    },
  ];
  for (const getApiKey of getters) {
    const { fetchImpl, calls } = makeFetch(() => chatOkResponse());
    const client = createMossReviewModel({ getApiKey, baseUrl: BASE_URL, fetchImpl });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.ok, false);
    assert.equal(result.content, '');
    assert.equal(result.errorCode, 'missing-key');
    assert.equal(calls.length, 0);
    assert.ok(!JSON.stringify(result).includes('SECRET-KEY-STORE-FAILURE'));
    assertNoLeak(result);
  }
});

test('moss review client: reads the key lazily on every call', async () => {
  let key;
  const { fetchImpl, calls } = makeFetch(() => chatOkResponse());
  const client = createMossReviewModel({ getApiKey: () => key, baseUrl: BASE_URL, fetchImpl });
  const first = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(first.errorCode, 'missing-key');
  assert.equal(calls.length, 0);
  key = API_KEY;
  const second = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(second.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.Authorization, `Bearer ${API_KEY}`);
});

test('moss review client: network failure never throws and has empty content', async () => {
  const { fetchImpl } = makeFetch(() => {
    throw new TypeError('fetch failed');
  });
  const client = createMossReviewModel({ getApiKey: () => API_KEY, baseUrl: BASE_URL, fetchImpl });
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(result.ok, false);
  assert.equal(result.content, '');
  assert.equal(result.errorCode, 'network');
  assertNoLeak(result);
});

test('parseReviewJson: pure JSON object', () => {
  assert.deepEqual(parseReviewJson('{"decision":"pass","reasonCode":"ok"}'), {
    decision: 'pass',
    reasonCode: 'ok',
  });
});

test('parseReviewJson: ```json and plain ``` code fences', () => {
  assert.deepEqual(parseReviewJson('```json\n{"decision":"summarize","text":"摘要"}\n```'), {
    decision: 'summarize',
    text: '摘要',
  });
  assert.deepEqual(parseReviewJson('```\n{"remind":true}\n```'), { remind: true });
});

test('parseReviewJson: explanation text before and after the object', () => {
  assert.deepEqual(
    parseReviewJson('好的，这是结果：\n{"decision":"dedup","reasonCode":"duplicate"}\n以上。'),
    { decision: 'dedup', reasonCode: 'duplicate' },
  );
});

test('parseReviewJson: nested objects, arrays and braces inside strings', () => {
  assert.deepEqual(
    parseReviewJson('prefix {"a":{"b":[1,2,{"c":3}]},"text":"brace } and { in string","quote":"\\"}"} suffix'),
    { a: { b: [1, 2, { c: 3 }] }, text: 'brace } and { in string', quote: '"}' },
  );
});

test('parseReviewJson: invalid JSON / no balanced object returns undefined', () => {
  const bad = [
    '',
    '   ',
    'no json here',
    '[1,2,3]',
    '{not valid json}',
    '{"a":1',
    null,
    undefined,
    42,
  ];
  for (const value of bad) {
    assert.equal(parseReviewJson(value), undefined, `input ${JSON.stringify(value)}`);
  }
});

test('parseReviewJson: a malformed earlier { does not hide a later balanced valid object', () => {
  assert.deepEqual(
    parseReviewJson('prefix {not json} then {"remind":true,"reasonCode":"uncertain"} suffix'),
    { remind: true, reasonCode: 'uncertain' },
  );
  assert.deepEqual(
    parseReviewJson('prefix { broken {"remind":true} trailing'),
    { remind: true },
  );
  assert.deepEqual(
    parseReviewJson('```json\n{bad} {"remind":false,"reasonCode":"fulfilled"}\n```'),
    { remind: false, reasonCode: 'fulfilled' },
  );
});

test('createReviewModel: moss returns the MOSS client', async () => {
  const { fetchImpl } = makeFetch(() => chatOkResponse());
  const client = createReviewModel('moss', {
    moss: { getApiKey: () => API_KEY, baseUrl: BASE_URL, fetchImpl },
  });
  assert.ok(client);
  assert.equal(client.kind, 'moss');
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(result.ok, true);
});

test('createReviewModel: dsh-auxiliary uses the provided provider, absent/broken provider returns undefined', () => {
  const moss = { getApiKey: () => API_KEY, baseUrl: BASE_URL };
  const auxiliary = {
    kind: 'dsh-auxiliary',
    complete: async () => ({ ok: true, content: '{"x":1}', latencyMs: 1, model: 'aux', errorCode: null }),
  };
  assert.equal(createReviewModel('dsh-auxiliary', { moss, dshAuxiliary: () => auxiliary }), auxiliary);
  assert.equal(createReviewModel('dsh-auxiliary', { moss }), undefined);
  assert.equal(createReviewModel('dsh-auxiliary', { moss, dshAuxiliary: () => undefined }), undefined);
  assert.equal(
    createReviewModel('dsh-auxiliary', {
      moss,
      dshAuxiliary: () => {
        throw new Error('provider unavailable');
      },
    }),
    undefined,
  );
  assert.equal(createReviewModel('bogus', { moss }), undefined);
});
