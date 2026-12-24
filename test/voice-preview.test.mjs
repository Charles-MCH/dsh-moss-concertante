// Settings-page voice preview (RPC `voices.preview`, MOSS TTS POST /v1/audio/speech).
//
// Everything here is mock-fetch only: NO real MOSS request is made and no
// billing account is touched. Real TTS output is a manual acceptance item.
//
// Run with the rest of the suite: npx tsc -p tsconfig.json && node --test test/voice-preview.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
// Registers the `.js` -> `.ts` resolve hook so the TypeScript sources under
// src/ can be imported directly by Node's built-in type stripping.
import { registerTsSourceImports } from './helpers/mock-dsh.mjs';

registerTsSourceImports();

const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const {
  MOSS_SPEECH_URL,
  MOSS_PREVIEW_MODEL,
  MOSS_PREVIEW_FALLBACK_MODEL,
  DEFAULT_VOICE_PREVIEW_TEXT,
  VOICE_PREVIEW_SAMPLE_RATE,
  VOICE_PREVIEW_MIME_TYPE,
  VOICE_PREVIEW_MAX_TEXT_CHARS,
  VOICE_PREVIEW_MAX_VOICE_ID_CHARS,
  MAX_VOICE_PREVIEW_AUDIO_BYTES,
  VOICE_PREVIEW_TIMEOUT_MS,
  VOICE_PREVIEW_CACHE_TTL_MS,
  normalizeVoicePreviewInput,
  fetchMossVoicePreview,
} = await import('../src/rpc.ts');

const API_KEY = 'sk-test-voice-preview-secret-987654321';
const OWNER = { principal: { kind: 'owner' } };
const PHONE_PEER = { principal: { kind: 'phone' } };
// A fake "mp3": ID3 header + a deterministic pattern (never decoded as real audio here).
const AUDIO_BYTES = Uint8Array.from({ length: 320 }, (_, index) => (index * 7 + 3) & 0xff);
const AUDIO_BASE64 = Buffer.from(AUDIO_BYTES).toString('base64');

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function audioResponse(bytes = AUDIO_BYTES, headers = {}) {
  return new Response(bytes, { status: 200, headers: { 'content-type': 'audio/mpeg', ...headers } });
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** Recording fetch mock: `handler(entry, index)` returns a Response (or a Promise of one). */
function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const entry = {
      url: String(url),
      method: init?.method,
      headers: init?.headers ?? {},
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      signal: init?.signal,
    };
    calls.push(entry);
    return handler(entry, calls.length - 1);
  };
  return { fetchImpl, calls };
}

/** Minimal structural fake Cordis ctx for a real GlobalVoiceManager (no DSH mock needed). */
function createFakeHost(options = {}) {
  const credentials = new Map(Object.entries(options.credentials ?? { MOSS_LIVE_API_KEY: API_KEY }));
  const listeners = new Map();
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
    logger: { debug: makeLogger('debug'), info: makeLogger('info'), warn: makeLogger('warn'), error: makeLogger('error') },
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return () => {
        const current = listeners.get(event);
        if (!current) return;
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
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
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-preview-'));
  const fake = createFakeHost(options);
  const store = new JsonStore({ dataDir: dir });
  const clock = { value: 1_800_000_000_000 };
  const manager = new GlobalVoiceManager({
    ctx: fake.ctx,
    logger: fake.ctx.logger,
    store,
    ...(typeof options.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {}),
    now: () => clock.value,
    voicePreviewTimeoutMs: options.timeoutMs ?? 3000,
    voicePreviewCacheTtlMs: options.cacheTtlMs ?? VOICE_PREVIEW_CACHE_TTL_MS,
    createToolRegistry: () => null,
  });
  await manager.ensureReady();
  const call = (endpoint, payload, signal, peer = OWNER) =>
    manager.handleRpc(endpoint, payload, signal ?? new AbortController().signal, peer);
  return {
    dir,
    fake,
    store,
    clock,
    manager,
    call,
    async cleanup() {
      await manager.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Assert an error carries a stable preview code and never leaks the key. */
function isPreviewError(code, pattern) {
  return (error) => {
    assert.equal(error.code, `moss-concertante/${code}`);
    assert.equal(String(error.message).includes(API_KEY), false, 'the MOSS key must never appear in an error');
    if (pattern) assert.match(error.message, pattern);
    return true;
  };
}

/* -------------------------------------------------------------------------- */
/* Input normalization (shared by client mirror + Host)                        */
/* -------------------------------------------------------------------------- */

test('normalizeVoicePreviewInput: defaults to the short Chinese sentence, trims, enforces 100 code points and voiceId limits', () => {
  assert.equal(VOICE_PREVIEW_MAX_TEXT_CHARS, 100);
  assert.equal(VOICE_PREVIEW_CACHE_TTL_MS, 5 * 60_000);
  assert.equal(VOICE_PREVIEW_TIMEOUT_MS, 15_000);
  assert.equal(VOICE_PREVIEW_SAMPLE_RATE, 24_000);
  assert.equal(VOICE_PREVIEW_MIME_TYPE, 'audio/mpeg');
  assert.ok(Array.from(DEFAULT_VOICE_PREVIEW_TEXT).length > 0 && Array.from(DEFAULT_VOICE_PREVIEW_TEXT).length <= 100);
  assert.deepEqual(normalizeVoicePreviewInput('  xiaomo  '), { voiceId: 'xiaomo', text: DEFAULT_VOICE_PREVIEW_TEXT });
  assert.deepEqual(normalizeVoicePreviewInput('xiaomo', null), { voiceId: 'xiaomo', text: DEFAULT_VOICE_PREVIEW_TEXT });
  assert.deepEqual(normalizeVoicePreviewInput('xiaomo', '  你好呀  '), { voiceId: 'xiaomo', text: '你好呀' });
  assert.equal(normalizeVoicePreviewInput('v', '字'.repeat(100)).text.length, 100);
  // Code points, not UTF-16 code units: 100 emoji are allowed, 101 are not.
  assert.equal(Array.from(normalizeVoicePreviewInput('v', '😀'.repeat(100)).text).length, 100);
  assert.equal(normalizeVoicePreviewInput('x'.repeat(VOICE_PREVIEW_MAX_VOICE_ID_CHARS)).voiceId.length, 128);

  for (const [voiceId, text] of [
    [undefined, undefined],
    [null, undefined],
    [123, undefined],
    ['', undefined],
    ['   ', undefined],
    ['v'.repeat(VOICE_PREVIEW_MAX_VOICE_ID_CHARS + 1), undefined],
    ['bad\u0000voice', undefined],
    ['bad\nvoice', undefined],
    ['v', 42],
    ['v', '   '],
    ['v', '字'.repeat(101)],
    ['v', '😀'.repeat(101)],
  ]) {
    assert.throws(() => normalizeVoicePreviewInput(voiceId, text), (error) => error.code === 'moss-concertante/bad-request', `expected bad-request for ${String(voiceId)} / ${String(text)}`);
  }
});

/* -------------------------------------------------------------------------- */
/* Core MOSS TTS client (fetchMossVoicePreview)                                */
/* -------------------------------------------------------------------------- */

test('fetchMossVoicePreview: POSTs JSON to /v1/audio/speech with Bearer key in the header only, returns base64 mp3 + model', async () => {
  const { fetchImpl, calls } = makeFetch(() => audioResponse());
  const result = await fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'xiaomo', fetchImpl });
  assert.deepEqual(result, {
    audioBase64: AUDIO_BASE64,
    mimeType: 'audio/mpeg',
    sampleRate: 24000,
    model: MOSS_PREVIEW_MODEL,
  });
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, MOSS_SPEECH_URL);
  assert.equal(call.url, 'https://api.mosi.cn/v1/audio/speech');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.Authorization, `Bearer ${API_KEY}`);
  assert.equal(call.headers['Content-Type'], 'application/json');
  assert.equal(call.headers.Accept, 'audio/mpeg');
  assert.deepEqual(call.body, {
    model: 'moss-tts-2.0-flash-preview',
    input: DEFAULT_VOICE_PREVIEW_TEXT,
    voice: 'xiaomo',
    response_format: 'mp3',
    sample_rate: 24000,
  });
  // Key never in the URL, body, or returned payload.
  assert.equal(call.url.includes(API_KEY), false);
  assert.equal(JSON.stringify(call.body).includes(API_KEY), false);
  assert.equal(JSON.stringify(result).includes(API_KEY), false);
  assert.equal(Object.keys(result).includes('apiKey'), false);
});

test('fetchMossVoicePreview: custom text/sampleRate/maxBytes are honored; 200 KiB binary cap is enforced', async () => {
  const custom = makeFetch(() => audioResponse());
  const result = await fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', text: '自定义试听', sampleRate: 16000, fetchImpl: custom.fetchImpl });
  assert.deepEqual(custom.calls[0].body, {
    model: MOSS_PREVIEW_MODEL,
    input: '自定义试听',
    voice: 'v1',
    response_format: 'mp3',
    sample_rate: 16000,
  });
  assert.equal(result.sampleRate, 16000);

  // Exactly at the cap is accepted...
  const atCap = Uint8Array.from({ length: MAX_VOICE_PREVIEW_AUDIO_BYTES }, (_, index) => index & 0xff);
  const ok = await fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', fetchImpl: async () => audioResponse(atCap) });
  assert.equal(Buffer.from(ok.audioBase64, 'base64').byteLength, MAX_VOICE_PREVIEW_AUDIO_BYTES);
  // ...one byte over is rejected as tts-failed without a fallback retry.
  const over = makeFetch(() => audioResponse(new Uint8Array(MAX_VOICE_PREVIEW_AUDIO_BYTES + 1)));
  await assert.rejects(
    fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', fetchImpl: over.fetchImpl }),
    isPreviewError('tts-failed', /200 KiB|204800|上限/u),
  );
  assert.equal(over.calls.length, 1, 'an oversized response is not retried with the fallback model');
});

test('fetchMossVoicePreview: flash-preview voice rejection falls back once to moss-tts-1.0-pro and reports the model actually used', async () => {
  const { fetchImpl, calls } = makeFetch((entry, index) => {
    if (index === 0) {
      return jsonResponse(400, { error: { code: 'voice_unavailable', message: '音色不可用或无权访问' } });
    }
    return audioResponse();
  });
  const result = await fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'xiaomo', fetchImpl });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.body.model), [MOSS_PREVIEW_MODEL, MOSS_PREVIEW_FALLBACK_MODEL]);
  assert.equal(calls[1].body.voice, 'xiaomo');
  assert.equal(calls[1].body.input, DEFAULT_VOICE_PREVIEW_TEXT);
  assert.equal(result.model, MOSS_PREVIEW_FALLBACK_MODEL);
  assert.equal(result.audioBase64, AUDIO_BASE64);
  assert.equal(calls[1].url.includes(API_KEY), false);
});

test('fetchMossVoicePreview: fallback also triggers for 404 voice-not-found, model-unavailable hints and JSON errors inside HTTP 200', async () => {
  // 404 with an opaque text body.
  const notFound = makeFetch((entry, index) => (index === 0
    ? new Response('voice not found', { status: 404, headers: { 'content-type': 'text/plain' } })
    : audioResponse()));
  const r1 = await fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', fetchImpl: notFound.fetchImpl });
  assert.equal(r1.model, MOSS_PREVIEW_FALLBACK_MODEL);
  assert.equal(notFound.calls.length, 2);

  // 400 saying the model is unavailable.
  const modelGone = makeFetch((entry, index) => (index === 0
    ? jsonResponse(400, { error: { code: 'model_not_found', message: 'model moss-tts-2.0-flash-preview is not available' } })
    : audioResponse()));
  const r2 = await fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', fetchImpl: modelGone.fetchImpl });
  assert.equal(r2.model, MOSS_PREVIEW_FALLBACK_MODEL);
  assert.equal(modelGone.calls.length, 2);

  // A JSON error object delivered with HTTP 200 + application/json.
  const json200 = makeFetch((entry, index) => (index === 0
    ? jsonResponse(200, { error: { code: 'voice_unavailable', message: '音色不可用' } })
    : audioResponse()));
  const r3 = await fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', fetchImpl: json200.fetchImpl });
  assert.equal(r3.model, MOSS_PREVIEW_FALLBACK_MODEL);
  assert.equal(json200.calls.length, 2);
});

test('fetchMossVoicePreview: base64 envelope in a JSON 200 response is decoded; non-audio JSON is tts-failed', async () => {
  const envelope = makeFetch(() => jsonResponse(200, { data: [{ b64_json: AUDIO_BASE64 }] }));
  const ok = await fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', fetchImpl: envelope.fetchImpl });
  assert.equal(ok.audioBase64, AUDIO_BASE64);
  assert.equal(ok.model, MOSS_PREVIEW_MODEL);

  const plainJson = makeFetch(() => jsonResponse(200, { ok: true, note: 'no audio here' }));
  await assert.rejects(
    fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', fetchImpl: plainJson.fetchImpl }),
    isPreviewError('tts-failed', /非音频|JSON/u),
  );
  assert.equal(plainJson.calls.length, 1);
});

test('fetchMossVoicePreview: both models rejecting the voice -> voice-unavailable after exactly two calls', async () => {
  const { fetchImpl, calls } = makeFetch(() => jsonResponse(404, { error: { code: 'voice_unavailable', message: '音色不可用或无权访问' } }));
  await assert.rejects(
    fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'alloy', fetchImpl }),
    isPreviewError('voice-unavailable', /音色不可用|voice_unavailable/u),
  );
  assert.equal(calls.length, 2, 'only one fallback retry');
  assert.deepEqual(calls.map((call) => call.body.model), [MOSS_PREVIEW_MODEL, MOSS_PREVIEW_FALLBACK_MODEL]);
});

test('fetchMossVoicePreview: 401/403 -> invalid-moss-key (no fallback retry); 429/5xx/network -> tts-failed; key is redacted from upstream text', async () => {
  for (const status of [401, 403]) {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(status, { error: { code: 'unauthorized', message: `bad key ${API_KEY}` } }));
    await assert.rejects(fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', fetchImpl }), isPreviewError('invalid-moss-key', /MOSS API Key/u));
    assert.equal(calls.length, 1, 'an invalid key is never retried with another model');
  }
  for (const status of [429, 500, 503]) {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(status, { error: { code: 'server_error', message: 'try later' } }));
    await assert.rejects(fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', fetchImpl }), isPreviewError('tts-failed', new RegExp(String(status), 'u')));
    assert.equal(calls.length, 1);
  }
  const network = await fetchMossVoicePreview({
    apiKey: API_KEY,
    voiceId: 'v1',
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  }).then(() => null, (error) => error);
  assert.equal(network?.code, 'moss-concertante/tts-failed');
  assert.match(network.message, /fetch failed/u);

  // Upstream echoes the key back in an otherwise retryable 400: it must be redacted.
  const echo = makeFetch(() => jsonResponse(400, { error: { code: 'bad_request', message: `rejected Authorization: Bearer ${API_KEY}` } }));
  const echoed = await fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', models: [MOSS_PREVIEW_MODEL], fetchImpl: echo.fetchImpl }).then(() => null, (error) => error);
  assert.equal(echoed?.code, 'moss-concertante/voice-unavailable');
  assert.equal(echoed.message.includes(API_KEY), false, 'upstream-echoed key is redacted from the error message');
  assert.ok(echoed.message.includes('***'));
});

test('fetchMossVoicePreview: empty audio body -> tts-failed; missing/blank key -> invalid-moss-key without any fetch call', async () => {
  const empty = makeFetch(() => new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
  await assert.rejects(fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', fetchImpl: empty.fetchImpl }), isPreviewError('tts-failed', /空/u));

  let called = 0;
  const countingFetch = async () => {
    called += 1;
    return audioResponse();
  };
  await assert.rejects(fetchMossVoicePreview({ apiKey: '', voiceId: 'v1', fetchImpl: countingFetch }), isPreviewError('invalid-moss-key'));
  assert.equal(called, 0);
});

test('fetchMossVoicePreview: timeout (15s default, configurable) rejects even when the fetch promise never settles; no fallback retry', async () => {
  assert.equal(VOICE_PREVIEW_TIMEOUT_MS, 15_000);
  let calls = 0;
  const hanging = () => {
    calls += 1;
    return new Promise(() => {});
  };
  const startedAt = Date.now();
  await assert.rejects(
    fetchMossVoicePreview({ apiKey: API_KEY, voiceId: 'v1', timeoutMs: 30, fetchImpl: hanging }),
    isPreviewError('timeout', /超时/u),
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(calls, 1, 'a timed-out request is not retried with the fallback model');
  assert.ok(elapsed < 2000, `timeout should fire promptly (took ${elapsed}ms)`);
  assert.equal(API_KEY.length > 0, true);
});

test('fetchMossVoicePreview: caller abort -> cancelled (during the request or already aborted), never timeout', async () => {
  // Already aborted before the call: no fetch at all.
  const before = new AbortController();
  before.abort();
  let called = 0;
  await assert.rejects(
    fetchMossVoicePreview({
      apiKey: API_KEY,
      voiceId: 'v1',
      signal: before.signal,
      fetchImpl: async () => {
        called += 1;
        return audioResponse();
      },
    }),
    isPreviewError('cancelled'),
  );
  assert.equal(called, 0);

  // Aborted while in flight: fetch rejects with AbortError like real fetch.
  const controller = new AbortController();
  let requests = 0;
  const pending = fetchMossVoicePreview({
    apiKey: API_KEY,
    voiceId: 'v1',
    signal: controller.signal,
    timeoutMs: 5000,
    fetchImpl: (url, init) => {
      requests += 1;
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    },
  });
  await tick(10);
  assert.equal(requests, 1);
  controller.abort();
  await assert.rejects(pending, isPreviewError('cancelled'));
  assert.equal(requests, 1);
});

/* -------------------------------------------------------------------------- */
/* RPC `voices.preview` through the real ControlPlane/GlobalVoiceManager        */
/* -------------------------------------------------------------------------- */

test('voices.preview RPC: owner-only, validates payloads before touching the network, works without any live call', async () => {
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    return audioResponse();
  };
  const env = await setup({ fetchImpl });
  try {
    const denied = await env.call('voices.preview', { voiceId: 'xiaomo' }, undefined, PHONE_PEER);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'moss-concertante/forbidden');
    const noPeer = await env.manager.handleRpc('voices.preview', { voiceId: 'xiaomo' }, new AbortController().signal, undefined);
    assert.equal(noPeer.ok, false);
    assert.equal(noPeer.error.code, 'moss-concertante/forbidden');
    assert.equal(fetchCount, 0);

    for (const payload of [
      {},
      { voiceId: '' },
      { voiceId: '   ' },
      { voiceId: 12 },
      { voiceId: 'v1', text: 12 },
      { voiceId: 'v1', text: '' },
      { voiceId: 'v1', text: '字'.repeat(101) },
      { voiceId: 'v'.repeat(VOICE_PREVIEW_MAX_VOICE_ID_CHARS + 1) },
      { voiceId: 'bad\u0000id' },
    ]) {
      const bad = await env.call('voices.preview', payload);
      assert.equal(bad.ok, false, JSON.stringify(payload));
      assert.equal(bad.error.code, 'moss-concertante/bad-request', JSON.stringify(payload));
    }
    assert.equal(fetchCount, 0, 'invalid payloads never trigger a billed TTS call');

    // No call is active; the preview still works and does not change call state.
    const before = await env.call('state', {});
    assert.equal(before.ok, true);
    assert.equal(before.value.state, 'idle');
    const res = await env.call('voices.preview', { voiceId: 'xiaomo' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.value, {
      audioBase64: AUDIO_BASE64,
      mimeType: 'audio/mpeg',
      sampleRate: 24000,
      model: MOSS_PREVIEW_MODEL,
      cached: false,
    });
    assert.equal(fetchCount, 1);
    const after = await env.call('state', {});
    assert.equal(after.value.state, 'idle');
    assert.equal(after.value.call.callId, null);
  } finally {
    await env.cleanup();
  }
});

test('voices.preview RPC: response never contains the MOSS key; invalid/missing key surface as stable codes', async () => {
  const { fetchImpl, calls } = makeFetch(() => audioResponse());
  const env = await setup({ fetchImpl });
  try {
    const res = await env.call('voices.preview', { voiceId: 'xiaomo', text: '  你好  ' });
    assert.equal(res.ok, true, JSON.stringify(res));
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes(API_KEY), false, 'the key must never appear in the RPC response');
    assert.equal(serialized.includes('Authorization'), false);
    assert.equal(serialized.includes('Bearer'), false);
    assert.deepEqual(Object.keys(res.value).sort(), ['audioBase64', 'cached', 'mimeType', 'model', 'sampleRate']);
    assert.equal(calls[0].body.input, '你好');
    assert.equal(calls[0].url.includes(API_KEY), false);
    // Keys never reach the logger either.
    assert.equal(JSON.stringify(env.fake.logs).includes(API_KEY), false);
  } finally {
    await env.cleanup();
  }

  // Upstream 401 -> invalid-moss-key.
  const rejected = makeFetch(() => jsonResponse(401, { error: { code: 'unauthorized', message: 'invalid api key' } }));
  const env2 = await setup({ fetchImpl: rejected.fetchImpl });
  try {
    const res = await env2.call('voices.preview', { voiceId: 'xiaomo' });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'moss-concertante/invalid-moss-key');
    assert.equal(JSON.stringify(res).includes(API_KEY), false);
  } finally {
    await env2.cleanup();
  }

  // No MOSS key configured -> missing-moss-key, zero fetch calls.
  let fetchCount = 0;
  const env3 = await setup({
    credentials: {},
    fetchImpl: async () => {
      fetchCount += 1;
      return audioResponse();
    },
  });
  try {
    const res = await env3.call('voices.preview', { voiceId: 'xiaomo' });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'moss-concertante/missing-moss-key');
    assert.equal(fetchCount, 0);
  } finally {
    await env3.cleanup();
  }
});

test('voices.preview RPC: stable error codes for voice-unavailable / tts-failed / timeout / cancelled', async () => {
  // voice-unavailable after the fallback retry.
  {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(404, { error: { code: 'voice_unavailable', message: '音色不可用或无权访问' } }));
    const env = await setup({ fetchImpl });
    try {
      const res = await env.call('voices.preview', { voiceId: 'alloy' });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'moss-concertante/voice-unavailable');
      assert.equal(calls.length, 2);
      assert.equal(JSON.stringify(res).includes(API_KEY), false);
    } finally {
      await env.cleanup();
    }
  }
  // tts-failed (HTTP 500).
  {
    const { fetchImpl } = makeFetch(() => jsonResponse(500, { error: { code: 'internal', message: 'boom' } }));
    const env = await setup({ fetchImpl });
    try {
      const res = await env.call('voices.preview', { voiceId: 'xiaomo' });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'moss-concertante/tts-failed');
    } finally {
      await env.cleanup();
    }
  }
  // timeout: fetch never settles; manager-level timeout maps to `timeout`.
  {
    let calls = 0;
    const env = await setup({
      timeoutMs: 30,
      fetchImpl: () => {
        calls += 1;
        return new Promise(() => {});
      },
    });
    try {
      const res = await env.call('voices.preview', { voiceId: 'xiaomo' });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'moss-concertante/timeout');
      assert.match(res.error.message, /超时/u);
      assert.equal(calls, 1);
    } finally {
      await env.cleanup();
    }
  }
  // caller cancellation while queued/in flight.
  {
    const fetchImpl = (url, init) => {
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    };
    const env = await setup({ fetchImpl });
    try {
      const preAborted = new AbortController();
      preAborted.abort();
      const early = await env.call('voices.preview', { voiceId: 'xiaomo' }, preAborted.signal);
      assert.equal(early.ok, false);
      assert.equal(early.error.code, 'moss-concertante/cancelled');

      const controller = new AbortController();
      const pending = env.call('voices.preview', { voiceId: 'xiaomo' }, controller.signal);
      await tick(15);
      controller.abort();
      const res = await pending;
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'moss-concertante/cancelled');
    } finally {
      await env.cleanup();
    }
  }
});

test('voices.preview RPC: successful results are cached per (voiceId, text) for 5 minutes; failures are never cached; fallback model is reported', async () => {
  let mode = 'ok';
  const { fetchImpl, calls } = makeFetch((entry, index) => {
    if (mode === 'fail') return jsonResponse(500, { error: { code: 'internal', message: 'temporary' } });
    if (mode === 'fallback') return entry.body.model === MOSS_PREVIEW_MODEL
      ? jsonResponse(400, { error: { code: 'voice_unavailable', message: '音色不可用或无权访问' } })
      : audioResponse();
    return audioResponse();
  });
  const env = await setup({ fetchImpl });
  try {
    const first = await env.call('voices.preview', { voiceId: 'xiaomo' });
    assert.equal(first.ok, true);
    assert.equal(first.value.cached, false);
    assert.equal(first.value.model, MOSS_PREVIEW_MODEL);
    assert.equal(calls.length, 1);

    // Same voice + same (default) text within 5 minutes: served from memory, no upstream call.
    const second = await env.call('voices.preview', { voiceId: 'xiaomo' });
    assert.equal(second.ok, true);
    assert.equal(second.value.cached, true);
    assert.equal(second.value.audioBase64, AUDIO_BASE64);
    assert.equal(second.value.model, MOSS_PREVIEW_MODEL);
    assert.equal(calls.length, 1, 'a cache hit must not call the billed TTS endpoint again');

    // Still cached just before the 5-minute boundary.
    env.clock.value += VOICE_PREVIEW_CACHE_TTL_MS - 1;
    const nearExpiry = await env.call('voices.preview', { voiceId: 'xiaomo' });
    assert.equal(nearExpiry.value.cached, true);
    assert.equal(calls.length, 1);

    // At the boundary it expires and the upstream is called again.
    env.clock.value += 1;
    const expired = await env.call('voices.preview', { voiceId: 'xiaomo' });
    assert.equal(expired.ok, true);
    assert.equal(expired.value.cached, false);
    assert.equal(calls.length, 2);

    // The cache key includes the text: a different sentence is a new synthesis.
    const custom = await env.call('voices.preview', { voiceId: 'xiaomo', text: '换一句试试' });
    assert.equal(custom.ok, true);
    assert.equal(custom.value.cached, false);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].body.input, '换一句试试');
    // ... and is cached independently.
    const customAgain = await env.call('voices.preview', { voiceId: 'xiaomo', text: '换一句试试' });
    assert.equal(customAgain.value.cached, true);
    assert.equal(calls.length, 3);

    // Different voice -> separate cache entry.
    const other = await env.call('voices.preview', { voiceId: 'v2' });
    assert.equal(other.ok, true);
    assert.equal(other.value.cached, false);
    assert.equal(calls.length, 4);

    // Fallback: first flash-preview call is rejected, pro succeeds; the model actually used is recorded and cached.
    mode = 'fallback';
    const fb = await env.call('voices.preview', { voiceId: 'v3' });
    assert.equal(fb.ok, true, JSON.stringify(fb));
    assert.equal(fb.value.model, MOSS_PREVIEW_FALLBACK_MODEL);
    assert.equal(fb.value.cached, false);
    const beforeCached = calls.length;
    assert.equal(beforeCached, 6, 'flash-preview + pro fallback = two upstream attempts');
    const fbCached = await env.call('voices.preview', { voiceId: 'v3' });
    assert.equal(fbCached.value.cached, true);
    assert.equal(fbCached.value.model, MOSS_PREVIEW_FALLBACK_MODEL);
    assert.equal(calls.length, beforeCached);

    // Failures are not cached: the next call reaches upstream again and succeeds once the service recovers.
    mode = 'fail';
    const failed = await env.call('voices.preview', { voiceId: 'v4' });
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'moss-concertante/tts-failed');
    const countAfterFailure = calls.length;
    mode = 'ok';
    const recovered = await env.call('voices.preview', { voiceId: 'v4' });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.value.cached, false);
    assert.equal(recovered.value.model, MOSS_PREVIEW_MODEL);
    assert.equal(calls.length, countAfterFailure + 1);
  } finally {
    await env.cleanup();
  }
});

test('voices.preview RPC: global concurrency 1 — overlapping requests are serialized; a queued duplicate rides the first result without a second billed call', async () => {
  const pending = [];
  let active = 0;
  let maxActive = 0;
  const calls = [];
  const fetchImpl = (url, init) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    calls.push({ url: String(url), body: JSON.parse(init.body), signal: init.signal });
    return new Promise((resolve) => {
      pending.push({
        model: JSON.parse(init.body).model,
        settle: (response) => {
          active -= 1;
          resolve(response);
        },
      });
    });
  };
  const env = await setup({ fetchImpl });
  try {
    const first = env.call('voices.preview', { voiceId: 'v1' });
    const second = env.call('voices.preview', { voiceId: 'v2' });
    const duplicate = env.call('voices.preview', { voiceId: 'v1' });
    await tick(30);
    // Only the first upstream request may be in flight; the rest wait behind it.
    assert.equal(calls.length, 1, 'only one upstream preview request at a time');
    assert.equal(calls[0].body.voice, 'v1');
    assert.equal(maxActive, 1);
    assert.equal(pending.length, 1);

    pending.shift().settle(audioResponse());
    const r1 = await first;
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r1.value.cached, false);
    assert.equal(r1.value.model, MOSS_PREVIEW_MODEL);

    // FIFO: the second, different voice now becomes the single in-flight request.
    let duplicateSettled = false;
    void duplicate.then(() => {
      duplicateSettled = true;
    });
    await tick(30);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.voice, 'v2');
    assert.equal(pending.length, 1);
    assert.equal(maxActive, 1, 'never more than one upstream preview request');
    assert.equal(duplicateSettled, false, 'the duplicate still waits for its turn behind the second request');

    pending.shift().settle(audioResponse());
    const r2 = await second;
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(r2.value.cached, false);

    // The queued duplicate now gets its turn, re-checks the cache and never calls upstream.
    const rDup = await duplicate;
    assert.equal(rDup.ok, true);
    assert.equal(rDup.value.cached, true);
    assert.equal(rDup.value.audioBase64, AUDIO_BASE64);
    assert.equal(rDup.value.model, MOSS_PREVIEW_MODEL);

    await tick(10);
    assert.equal(calls.length, 2);
    assert.equal(active, 0);
  } finally {
    await env.cleanup();
  }
});

test('voices.preview RPC: a queued request aborted while waiting is cancelled without ever calling upstream', async () => {
  const pending = [];
  const calls = [];
  const fetchImpl = (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    return new Promise((resolve) => {
      pending.push({ settle: (response) => resolve(response) });
    });
  };
  const env = await setup({ fetchImpl });
  try {
    const first = env.call('voices.preview', { voiceId: 'v1' });
    const controller = new AbortController();
    const queued = env.call('voices.preview', { voiceId: 'v2' }, controller.signal);
    await tick(30);
    assert.equal(calls.length, 1);
    controller.abort();

    // FIFO: the aborted request still waits for its turn, then cancels before
    // touching the network. The first request is unaffected and completes.
    pending.shift().settle(audioResponse());
    const firstResult = await first;
    assert.equal(firstResult.ok, true, JSON.stringify(firstResult));
    assert.equal(firstResult.value.cached, false);
    const queuedResult = await queued;
    assert.equal(queuedResult.ok, false);
    assert.equal(queuedResult.error.code, 'moss-concertante/cancelled');
    assert.equal(calls.length, 1, 'the aborted queued request never reached the upstream');
    assert.deepEqual(calls.map((body) => body.voice), ['v1']);

    // A later request for v2 is not stuck behind a poisoned queue.
    const retry = env.call('voices.preview', { voiceId: 'v2' });
    await tick(30);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].voice, 'v2');
    pending.shift().settle(audioResponse());
    const retryResult = await retry;
    assert.equal(retryResult.ok, true, JSON.stringify(retryResult));
    assert.equal(retryResult.value.cached, false);
  } finally {
    await env.cleanup();
  }
});

test('voices.preview RPC: audio stays in memory only — the cache is cleared on dispose and nothing is written to the data dir', async () => {
  const { fetchImpl } = makeFetch(() => audioResponse());
  const env = await setup({ fetchImpl });
  try {
    const res = await env.call('voices.preview', { voiceId: 'xiaomo' });
    assert.equal(res.ok, true);
    // The preview audio must not appear in any persisted file under the store dir.
    const { readdir, readFile } = await import('node:fs/promises');
    const entries = await readdir(env.dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const content = await readFile(path.join(env.dir, entry.name), 'utf8');
      assert.equal(content.includes(AUDIO_BASE64), false, `${entry.name} must not contain preview audio`);
      assert.equal(content.includes(API_KEY), false, `${entry.name} must not contain the MOSS key`);
    }
  } finally {
    await env.cleanup();
  }
});
