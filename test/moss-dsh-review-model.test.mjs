// DSH auxiliary-model review client (src/moss/dsh-review-model.ts).
// Fake slot / fake llm only; no network, no real key, no build/dist.
//
//   node --test --test-concurrency=4 test/moss-dsh-review-model.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTsSourceImports } from './helpers/mock-dsh.mjs';

registerTsSourceImports();

const { createDshAuxiliaryReviewModel } = await import('../src/moss/dsh-review-model.ts');

const SYSTEM_PROMPT = 'SYSTEM-PROMPT-BODY-MUST-NOT-LEAK';
const USER_PROMPT = 'USER-PROMPT-BODY-MUST-NOT-LEAK';
const FAILURE_MESSAGE = 'FAILURE-MESSAGE-MUST-NOT-LEAK';
const UPSTREAM_BODY = 'UPSTREAM-ERROR-BODY-MUST-NOT-LEAK';
const PARTIAL_OUTPUT = 'PARTIAL-MODEL-OUTPUT-MUST-NOT-LEAK';

const DEFAULT_ROUTE = { provider: 'fake-provider', model: 'fake-model' };
const OK_CHUNKS = [
  { type: 'text-delta', index: 0, text: '{"decision":"pass"}' },
  { type: 'finish', reason: { kind: 'stop' } },
];

function codedError(code, message = FAILURE_MESSAGE) {
  const error = new Error(message);
  if (code !== undefined) error.code = code;
  return error;
}

function makeAdapter(overrides = {}) {
  const calls = { resolve: [], prepare: [], stream: [], consent: 0, local: 0 };
  const route = 'route' in overrides ? overrides.route : DEFAULT_ROUTE;
  const slot = {
    async resolve(primary, signal) {
      calls.resolve.push({ primary, signal });
      if (overrides.resolve) return overrides.resolve(primary, signal, calls);
      if (overrides.resolveError) throw overrides.resolveError;
      if (route === undefined || route === null) return undefined;
      return { route, configure: overrides.configure };
    },
  };
  const llm = {
    async prepareCall(config, signal, configure) {
      calls.prepare.push({ config, signal, configure });
      if (overrides.prepareError) throw overrides.prepareError;
      if (overrides.prepareResult !== undefined) return overrides.prepareResult;
      return {
        config: { ...config },
        stream(options) {
          calls.stream.push(options);
          if (overrides.streamError) throw overrides.streamError;
          if (overrides.stream) return overrides.stream(options);
          const chunks = overrides.chunks ?? OK_CHUNKS;
          return (async function* () {
            for (const chunk of chunks) yield chunk;
          })();
        },
      };
    },
  };
  const client = createDshAuxiliaryReviewModel({
    slot,
    llm,
    getConsent: () => {
      calls.consent += 1;
      if (overrides.consentError) throw overrides.consentError;
      return 'consent' in overrides ? overrides.consent : true;
    },
    isLocalProvider: (providerId) => {
      calls.local += 1;
      if (overrides.isLocalError) throw overrides.isLocalError;
      if (overrides.isLocalProvider) return overrides.isLocalProvider(providerId);
      return overrides.local === true;
    },
    getPrimary: overrides.getPrimary ?? (() => ({ provider: 'primary-provider', model: 'primary-model' })),
  });
  return { client, calls, route };
}

function assertNoPromptLeak(result) {
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(SYSTEM_PROMPT), false, 'result must never contain the system prompt');
  assert.equal(serialized.includes(USER_PROMPT), false, 'result must never contain the user prompt');
  assert.equal(serialized.includes(FAILURE_MESSAGE), false, 'result must never contain failure.message');
  assert.equal(serialized.includes(UPSTREAM_BODY), false, 'result must never contain an upstream body');
}

test('dsh auxiliary review: success accumulates text-delta and requires finish stop', async () => {
  const { client, calls } = makeAdapter();
  assert.equal(client.kind, 'dsh-auxiliary');
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.deepEqual(
    { ok: result.ok, content: result.content, errorCode: result.errorCode, model: result.model },
    { ok: true, content: '{"decision":"pass"}', errorCode: null, model: 'fake-model' },
  );
  assert.equal(typeof result.latencyMs, 'number');
  assert.ok(result.latencyMs >= 0);
  assertNoPromptLeak(result);

  // slot.resolve receives the primary selection and an AbortSignal.
  assert.equal(calls.resolve.length, 1);
  assert.deepEqual(calls.resolve[0].primary, { provider: 'primary-provider', model: 'primary-model' });
  assert.ok(calls.resolve[0].signal instanceof AbortSignal);

  // prepareCall gets the resolved route + temperature 0 + default maxTokens 1536.
  assert.equal(calls.prepare.length, 1);
  assert.deepEqual(calls.prepare[0].config, {
    provider: 'fake-provider',
    model: 'fake-model',
    temperature: 0,
    maxTokens: 1536,
  });
  assert.ok(calls.prepare[0].signal instanceof AbortSignal);

  // stream receives prepared config + system + user content block + signal.
  assert.equal(calls.stream.length, 1);
  const options = calls.stream[0];
  assert.equal(options.provider, 'fake-provider');
  assert.equal(options.model, 'fake-model');
  assert.equal(options.system, SYSTEM_PROMPT);
  assert.deepEqual(options.messages, [{ role: 'user', content: [{ type: 'text', text: USER_PROMPT }] }]);
  assert.ok(options.signal instanceof AbortSignal);
});

test('dsh auxiliary review: maxTokens override and configure callback are forwarded', async () => {
  const configure = (controls) => controls;
  const { client, calls } = makeAdapter({ configure });
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT, maxTokens: 321 });
  assert.equal(result.ok, true);
  assert.equal(calls.prepare[0].config.maxTokens, 321);
  assert.equal(calls.prepare[0].configure, configure);
  assert.equal(calls.stream[0].maxTokens, 321);
});

test('dsh auxiliary review: reasoning blocks are ignored; only text-delta enters the content', async () => {
  const { client } = makeAdapter({
    chunks: [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'REASONING-MUST-NOT-ENTER-CONTENT' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'REASONING-MUST-NOT-ENTER-CONTENT' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: '{"decision":' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
      { type: 'text-delta', index: 1, text: '"pass"}' },
      { type: 'block-end', index: 1, block: { type: 'text', text: '{"decision":"pass"}' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  });
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(result.ok, true);
  assert.equal(result.content, '{"decision":"pass"}');
  assert.equal(result.content.includes('REASONING'), false);
});

test('dsh auxiliary review: a stream ending without finish becomes no-finish with empty content', async () => {
  const { client } = makeAdapter({
    chunks: [{ type: 'text-delta', index: 0, text: PARTIAL_OUTPUT }],
  });
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(result.ok, false);
  assert.equal(result.content, '');
  assert.equal(result.errorCode, 'no-finish');
  assert.equal(result.model, 'fake-model');
  assertNoPromptLeak(result);
  assert.equal(JSON.stringify(result).includes(PARTIAL_OUTPUT), false);
});

test('dsh auxiliary review: finish max-tokens becomes truncated', async () => {
  const { client } = makeAdapter({
    chunks: [
      { type: 'text-delta', index: 0, text: PARTIAL_OUTPUT },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
  });
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(result.ok, false);
  assert.equal(result.content, '');
  assert.equal(result.errorCode, 'truncated');
  assert.equal(JSON.stringify(result).includes(PARTIAL_OUTPUT), false);
});

test('dsh auxiliary review: tool-call chunks and non text/reasoning blocks become bad-output', async () => {
  const cases = [
    [
      { type: 'text-delta', index: 0, text: '{"decision":"pass"}' },
      { type: 'tool-call-delta', index: 1, id: 'call_1', name: 'x', argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
    [
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
    [
      { type: 'block-end', index: 1, block: { type: 'tool-call' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
    [
      { type: 'mystery-chunk' },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
    [
      'not-an-object-chunk',
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  ];
  for (const chunks of cases) {
    const { client } = makeAdapter({ chunks });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.ok, false, JSON.stringify(chunks));
    assert.equal(result.content, '', JSON.stringify(chunks));
    assert.equal(result.errorCode, 'bad-output', JSON.stringify(chunks));
    assert.equal(result.model, 'fake-model');
  }
});

test('dsh auxiliary review: blank or missing text with finish stop becomes empty-content', async () => {
  for (const chunks of [
    [{ type: 'text-delta', index: 0, text: '' }, { type: 'finish', reason: { kind: 'stop' } }],
    [{ type: 'text-delta', index: 0, text: '  \n\t ' }, { type: 'finish', reason: { kind: 'stop' } }],
    [{ type: 'finish', reason: { kind: 'stop' } }],
  ]) {
    const { client } = makeAdapter({ chunks });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.ok, false, JSON.stringify(chunks));
    assert.equal(result.content, '');
    assert.equal(result.errorCode, 'empty-content');
  }
});

test('dsh auxiliary review: finish aborted becomes timeout and other kinds become provider-error', async () => {
  {
    const { client } = makeAdapter({
      chunks: [{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: FAILURE_MESSAGE } } }],
    });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.errorCode, 'timeout');
    assert.equal(result.content, '');
    assertNoPromptLeak(result);
  }
  for (const reason of [{ kind: 'tool-calls' }, { kind: 'something-else' }, {}, undefined]) {
    const { client } = makeAdapter({ chunks: [{ type: 'finish', reason }] });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.errorCode, 'provider-error', JSON.stringify(reason));
    assert.equal(result.content, '');
  }
});

test('dsh auxiliary review: resolve AUXILIARY_MODEL_UNAVAILABLE (or missing route) becomes no-model without prepareCall', async () => {
  {
    const { client, calls } = makeAdapter({ resolveError: codedError('AUXILIARY_MODEL_UNAVAILABLE') });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.ok, false);
    assert.equal(result.content, '');
    assert.equal(result.errorCode, 'no-model');
    assert.equal(result.model, 'dsh-auxiliary');
    assert.equal(calls.prepare.length, 0, 'no model call without a route');
    assert.equal(calls.stream.length, 0);
  }
  for (const route of [undefined, null, { provider: 'p' }, { model: 'm' }, { provider: '', model: 'm' }, { provider: 'p', model: ' ' }]) {
    const { client, calls } = makeAdapter({ route });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.errorCode, 'no-model', JSON.stringify(route));
    assert.equal(result.model, 'dsh-auxiliary');
    assert.equal(calls.prepare.length, 0);
  }
});

test('dsh auxiliary review: cloud consent is checked BEFORE prepareCall/stream', async () => {
  const { client, calls } = makeAdapter({ consent: false });
  const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  assert.equal(result.ok, false);
  assert.equal(result.content, '');
  assert.equal(result.errorCode, 'cloud-consent-required');
  assert.equal(result.model, 'fake-model');
  assert.ok(calls.consent >= 1, 'consent was consulted');
  assert.equal(calls.prepare.length, 0, 'prepareCall must not run without consent');
  assert.equal(calls.stream.length, 0, 'stream must not run without consent');
  assertNoPromptLeak(result);
});

test('dsh auxiliary review: consent helpers throwing fail closed; a local provider needs no consent', async () => {
  {
    const { client, calls } = makeAdapter({ consentError: new Error('CONSENT-STORE-FAILED') });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.errorCode, 'cloud-consent-required');
    assert.equal(calls.prepare.length, 0);
    assert.equal(JSON.stringify(result).includes('CONSENT-STORE-FAILED'), false);
  }
  {
    const { client, calls } = makeAdapter({ consent: false, isLocalError: new Error('PROVIDER-METADATA-BROKEN') });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.errorCode, 'cloud-consent-required', 'classification failure is treated as non-local');
    assert.equal(calls.prepare.length, 0);
  }
  {
    const { client, calls } = makeAdapter({ local: true, consent: false });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.ok, true);
    assert.equal(calls.consent, 0, 'local providers are not consent-gated');
    assert.equal(calls.prepare.length, 1);
  }
});

test('dsh auxiliary review: a hanging stream / hanging resolve times out via the owned signal', async () => {
  {
    const { client, calls } = makeAdapter({
      stream: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise(() => {}),
            return: () => Promise.resolve({ done: true, value: undefined }),
          };
        },
      }),
    });
    const started = Date.now();
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT, timeoutMs: 25 });
    assert.equal(result.ok, false);
    assert.equal(result.content, '');
    assert.equal(result.errorCode, 'timeout');
    assert.equal(result.model, 'fake-model');
    assert.ok(Date.now() - started < 3000, 'timeout must resolve promptly');
    assert.ok(calls.prepare[0].signal.aborted === true, 'the owned signal was aborted');
  }
  {
    const { client } = makeAdapter({ resolve: () => new Promise(() => {}) });
    const started = Date.now();
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT, timeoutMs: 25 });
    assert.equal(result.errorCode, 'timeout');
    assert.equal(result.model, 'dsh-auxiliary');
    assert.ok(Date.now() - started < 3000);
  }
});

test('dsh auxiliary review: a hanging prepareCall times out via the owned signal without throwing or leaking', async () => {
  const { client, calls } = makeAdapter({ prepareResult: new Promise(() => {}) });
  const started = Date.now();
  let result;
  await assert.doesNotReject(async () => {
    result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT, timeoutMs: 25 });
  });
  assert.equal(result.ok, false);
  assert.equal(result.content, '');
  assert.equal(result.errorCode, 'timeout');
  assert.equal(result.model, 'fake-model');
  assert.ok(Date.now() - started < 3000, 'timeout must resolve promptly');
  assert.equal(calls.resolve.length, 1, 'slot.resolve succeeded before prepareCall hung');
  assert.equal(calls.prepare.length, 1);
  assert.ok(calls.prepare[0].signal.aborted === true, 'the owned signal was aborted');
  assert.equal(calls.stream.length, 0, 'a hung prepareCall never reaches stream');
  assertNoPromptLeak(result);
});

test('dsh auxiliary review: provider failure machine codes map to stable error codes', async () => {
  const cases = [
    ['AUXILIARY_MODEL_UNAVAILABLE', 'no-model'],
    ['UNSUPPORTED_REASONING_EFFORT', 'bad-config'],
    ['INVALID_CONFIG', 'bad-config'],
    ['INVALID_PREPARED_CALL', 'bad-config'],
    ['NO_ADAPTER', 'bad-config'],
    ['UNKNOWN_MODEL', 'bad-config'],
    ['ABORTED', 'timeout'],
    ['TIMEOUT', 'timeout'],
    ['TRANSPORT', 'network'],
    ['STREAM_CLOSED', 'network'],
    ['SERVER', 'network'],
    ['HTTP_5xx', 'network'],
    ['HTTP_500', 'network'],
    ['HTTP_502', 'network'],
    ['HTTP_429', 'http-429'],
    ['HTTP_404', 'http-404'],
    ['AUTH', 'auth'],
    ['MISSING_CREDENTIAL', 'auth'],
    ['INVALID_CREDENTIAL', 'auth'],
    ['RATE_LIMIT', 'rate-limit'],
    ['QUOTA', 'quota'],
    ['ACCOUNT_QUOTA', 'quota'],
    ['CONTEXT_WINDOW_EXCEEDED', 'too-long'],
    ['SOMETHING_NEW', 'provider-error'],
    ['', 'provider-error'],
    [undefined, 'provider-error'],
  ];
  for (const [code, expected] of cases) {
    // In-band finish error.
    {
      const { client } = makeAdapter({
        chunks: [
          { type: 'text-delta', index: 0, text: PARTIAL_OUTPUT },
          { type: 'finish', reason: { kind: 'error', failure: { code, message: `${FAILURE_MESSAGE} ${UPSTREAM_BODY}` } } },
        ],
      });
      const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
      assert.equal(result.ok, false, `finish code ${code}`);
      assert.equal(result.content, '', `finish code ${code}`);
      assert.equal(result.errorCode, expected, `finish code ${code}`);
      assert.equal(result.model, 'fake-model');
      assertNoPromptLeak(result);
      assert.equal(JSON.stringify(result).includes(PARTIAL_OUTPUT), false, `finish code ${code}`);
    }
    // Thrown error from prepareCall (only the machine code is inspected).
    {
      const { client, calls } = makeAdapter({ prepareError: codedError(code, `${FAILURE_MESSAGE} ${UPSTREAM_BODY}`) });
      const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
      assert.equal(result.ok, false, `thrown code ${code}`);
      assert.equal(result.content, '', `thrown code ${code}`);
      assert.equal(result.errorCode, expected, `thrown code ${code}`);
      assertNoPromptLeak(result);
      assert.equal(calls.stream.length, 0);
    }
    // Thrown error from slot.resolve (only the machine code is inspected).
    if (code !== undefined) {
      const { client, calls } = makeAdapter({ resolveError: codedError(code, `${FAILURE_MESSAGE} ${UPSTREAM_BODY}`) });
      const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
      assert.equal(result.errorCode, expected, `resolve code ${code}`);
      assert.equal(result.model, 'dsh-auxiliary');
      assertNoPromptLeak(result);
      assert.equal(calls.prepare.length, 0);
    }
  }
});

test('dsh auxiliary review: broken dependencies never throw out of complete()', async () => {
  const scenarios = [
    { resolveError: new Error('boom') },
    { resolveError: 'string throw' },
    { prepareError: new Error('boom') },
    { streamError: new Error('boom') },
    { prepareResult: null },
    { prepareResult: { config: {} } },
    { stream: () => null },
    { stream: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => { throw codedError('TRANSPORT'); } }) }) },
    { stream: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => { throw new Error('boom'); } }) }) },
  ];
  for (const scenario of scenarios) {
    const { client } = makeAdapter(scenario);
    let result;
    await assert.doesNotReject(async () => {
      result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    }, JSON.stringify(Object.keys(scenario)));
    assert.equal(result.ok, false, JSON.stringify(Object.keys(scenario)));
    assert.equal(result.content, '', JSON.stringify(Object.keys(scenario)));
    assert.equal(typeof result.errorCode, 'string', JSON.stringify(Object.keys(scenario)));
    assert.equal(typeof result.model, 'string');
    assert.equal(typeof result.latencyMs, 'number');
    assertNoPromptLeak(result);
  }
  // A throwing primary reader is not fatal: the call still resolves the slot
  // route without a primary selection.
  {
    const { client, calls } = makeAdapter({ getPrimary: () => { throw new Error('primary-broken'); } });
    const result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
    assert.equal(result.ok, true);
    assert.equal(calls.resolve.length, 1);
    assert.equal(calls.resolve[0].primary, undefined);
  }
});

test('dsh auxiliary review: hostile getters / throwing fields degrade without leaking', async () => {
  const hostile = new Proxy({}, {
    get() {
      throw new Error('HOSTILE-GETTER-MESSAGE');
    },
  });
  const { client } = makeAdapter({
    resolve: () => ({ route: { provider: 'p', model: 'm' }, configure: undefined }),
    prepareError: hostile,
  });
  let result;
  await assert.doesNotReject(async () => {
    result = await client.complete({ system: SYSTEM_PROMPT, user: USER_PROMPT });
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'provider-error');
  assert.equal(JSON.stringify(result).includes('HOSTILE-GETTER-MESSAGE'), false);
});
